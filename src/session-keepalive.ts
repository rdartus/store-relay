import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserContext, Page } from "patchright";
import {
  DEFAULT_VIEWPORT,
  DiagnosticsCollector,
  Humanizer,
  StealthBrowserManager,
  StructuredLogger,
  applyStartupJitter,
  createRunId,
  detectHumanIntervention,
  findFirstVisible,
  formatStoreCookieHealthReport,
  inspectCookiesData,
  isAnyVisible,
  isDirectExecution,
  loadSessionCookies,
  pruneOldRuns,
  readCliFlag,
  resolveAngleBackend,
  saveCookiesToFile,
  sendNotificationWebhook,
  summarizeCookiesByStore,
  waitForDomStable,
  type CookieInspectionSummary,
  type NtfyMessageOptions,
  type StoreCookieHealth,
} from "@rdartus/patchright-kit";
import {
  loadStoreRelayConfig,
  type StoreRelayConfig,
} from "./store/config.js";
import {
  KNOWN_STORE_IDS,
  getStoreDomainGroups,
  parseStoreIdList,
  type StoreId,
  type StoreTargetConfig,
} from "./store/stores.js";

export type KeepAliveStoreStatus =
  | "AUTHENTICATED"
  | "EXPIRED"
  | "CHALLENGE"
  | "UNVERIFIED"
  | "ERROR";

export interface KeepAliveStoreResult {
  storeId: StoreId;
  url: string;
  finalUrl: string;
  status: KeepAliveStoreStatus;
  reason: string;
  refreshedCookieCount: number;
  checkedAt: string;
  cookieHealth?: StoreCookieHealth;
}

export interface KeepAliveReport {
  runId: string;
  checkedAt: string;
  results: KeepAliveStoreResult[];
  cookieHealth: StoreCookieHealth[];
  reportPath: string;
}

export interface RunKeepAliveInContextOptions {
  config: StoreRelayConfig;
  logger: StructuredLogger;
  humanizer: Humanizer;
  diagnostics: DiagnosticsCollector;
  overrideStores?: StoreId[] | "auto";
  throwOnFailure?: boolean;
  printHealthReport?: boolean;
}

const LOGIN_URL_PATTERN_RE =
  /\/(login|signin|sign-in|ap\/signin|auth\/login|id\/login)\b/i;

/**
 * Selects which stores keep-alive should visit based on explicit override,
 * KEEPALIVE_STORES env config, enabled flags, and configured keepAliveUrl.
 */
export function selectKeepAliveStores(
  config: Pick<StoreRelayConfig, "stores" | "keepAlive">,
  _cookieSummary: CookieInspectionSummary | null,
  overrideStores?: StoreId[] | "auto",
): StoreId[] {
  const mode = overrideStores ?? config.keepAlive.stores;
  if (mode !== "auto") {
    return mode.filter((id) => Boolean(config.stores[id].keepAliveUrl));
  }

  const selected: StoreId[] = [];
  for (const id of KNOWN_STORE_IDS) {
    const store = config.stores[id];
    if (store.enabled && Boolean(store.keepAliveUrl)) {
      selected.push(id);
    }
  }
  return selected;
}

/**
 * Checks a single store's session state in a live page without performing login
 * or bypassing any challenge/CAPTCHA.
 */
export async function checkStoreSession(
  page: Page,
  store: StoreTargetConfig,
  options: {
    logger: StructuredLogger;
    humanizer: Humanizer;
    diagnostics?: DiagnosticsCollector;
  },
): Promise<{
  status: KeepAliveStoreStatus;
  reason: string;
  finalUrl: string;
}> {
  const { logger, humanizer, diagnostics } = options;

  try {
    logger.event({
      step: "KEEPALIVE_VISIT",
      status: "START",
      url: store.keepAliveUrl,
      message: `Checking session keep-alive for ${store.displayName}`,
      data: { store_id: store.id },
    });

    await page.goto(store.keepAliveUrl, { waitUntil: "domcontentloaded" });
    await waitForDomStable(page, { logger, settleDelay: 800 });

    const finalUrl = page.url();

    // Never bypass or solve CAPTCHAs / anti-bot challenges.
    const challenge = await detectHumanIntervention(
      page,
      store.authSelectors.challengeIndicators,
      500,
    );
    if (challenge.needed) {
      const artifacts = diagnostics
        ? await diagnostics.captureBundle(page, `keepalive_challenge_${store.id}`)
        : undefined;
      logger.warn(
        "KEEPALIVE_CHALLENGE",
        `Human verification challenge detected on ${store.displayName}`,
        {
          url: finalUrl,
          artifacts,
          data: { store_id: store.id, selector: challenge.selectorText },
        },
      );
      return {
        status: "CHALLENGE",
        reason: `challenge_detected:${challenge.selectorText ?? "unknown"}`,
        finalUrl,
      };
    }

    // 1. Direct logged-in indicator check.
    const directCheck = await isAnyVisible(
      page,
      store.authSelectors.loggedInIndicators,
      2_000,
    );
    if (directCheck.visible) {
      return {
        status: "AUTHENTICATED",
        reason: `indicator:${directCheck.selectorText}`,
        finalUrl,
      };
    }

    // 2. Optional profile menu check.
    if (
      store.authSelectors.profileMenuTrigger &&
      store.authSelectors.profileMenuTrigger.length > 0
    ) {
      const triggerCheck = await isAnyVisible(
        page,
        store.authSelectors.profileMenuTrigger,
        1_500,
      );
      if (triggerCheck.visible) {
        const trigger = await findFirstVisible(
          page,
          store.authSelectors.profileMenuTrigger,
          { timeoutMs: 2_000 },
        );
        await humanizer.click(page, trigger.locator);
        await humanizer.delay(200, 450);

        const menuCheck = await isAnyVisible(
          page,
          store.authSelectors.loggedInIndicators,
          1_500,
        );
        await page.keyboard.press("Escape").catch(() => undefined);
        await humanizer.delay(150, 300);

        if (menuCheck.visible) {
          return {
            status: "AUTHENTICATED",
            reason: `menu_indicator:${menuCheck.selectorText}`,
            finalUrl,
          };
        }
      }
    }

    // 3. Explicit login redirect or login trigger check.
    if (LOGIN_URL_PATTERN_RE.test(finalUrl)) {
      return {
        status: "EXPIRED",
        reason: `redirected_to_login:${finalUrl}`,
        finalUrl,
      };
    }

    if (
      store.authSelectors.loginTrigger &&
      store.authSelectors.loginTrigger.length > 0
    ) {
      const loginTriggerCheck = await isAnyVisible(
        page,
        store.authSelectors.loginTrigger,
        1_500,
      );
      if (loginTriggerCheck.visible) {
        return {
          status: "EXPIRED",
          reason: `login_trigger_visible:${loginTriggerCheck.selectorText}`,
          finalUrl,
        };
      }
    }

    // 4. Unverified starter selectors should not fail falsely before verification.
    if (!store.authSelectorsVerified) {
      return {
        status: "UNVERIFIED",
        reason: "auth_selectors_not_yet_verified",
        finalUrl,
      };
    }

    const artifacts = diagnostics
      ? await diagnostics.captureBundle(page, `keepalive_expired_${store.id}`)
      : undefined;
    logger.warn(
      "KEEPALIVE_EXPIRED",
      `Authenticated indicator not found for ${store.displayName}`,
      {
        url: finalUrl,
        artifacts,
        data: { store_id: store.id },
      },
    );
    return {
      status: "EXPIRED",
      reason: "no_authenticated_indicator_found",
      finalUrl,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const artifacts = diagnostics
      ? await diagnostics.captureBundle(page, `keepalive_error_${store.id}`)
      : undefined;
    logger.error(
      "KEEPALIVE_ERROR",
      `Keep-alive check failed for ${store.displayName}: ${message}`,
      {
        url: page.url(),
        artifacts,
        data: { store_id: store.id },
      },
    );
    return {
      status: "ERROR",
      reason: message,
      finalUrl: page.url(),
    };
  }
}

async function readCookieSummaryIfAvailable(
  filePath: string,
  base64: string | undefined,
): Promise<CookieInspectionSummary | null> {
  try {
    const raw = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    return inspectCookiesData(raw);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" && base64 && base64.trim().length > 0) {
      const decoded = Buffer.from(base64.trim(), "base64").toString("utf8");
      return inspectCookiesData(JSON.parse(decoded) as unknown);
    }
    if (code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

interface KeepAliveWebhookPayload {
  event: "KEEPALIVE_ATTENTION_REQUIRED";
  run_id: string;
  failing_stores: Array<{
    store_id: string;
    status: string;
    reason?: string;
  }>;
  expiring_stores: Array<{
    store_id: string;
    status: string;
    latest_persistent_expiry?: string | null;
  }>;
  timestamp: string;
}

function formatKeepAliveNtfy(
  payload: KeepAliveWebhookPayload,
): NtfyMessageOptions {
  const sections: string[] = [];
  if (payload.failing_stores.length > 0) {
    sections.push("**Sessions en échec :**");
    for (const store of payload.failing_stores) {
      const reasonSuffix = store.reason ? ` (${store.reason})` : "";
      sections.push(`- **${store.store_id}** : \`${store.status}\`${reasonSuffix}`);
    }
  }
  if (payload.expiring_stores.length > 0) {
    if (sections.length > 0) sections.push("");
    sections.push("**Sessions bientôt expirées :**");
    for (const store of payload.expiring_stores) {
      sections.push(
        `- **${store.store_id}** : expire le ${store.latest_persistent_expiry ?? "bientôt"}`,
      );
    }
  }
  sections.push("");
  sections.push(`**Run** : \`${payload.run_id}\``);
  return {
    title: "store-relay - Sessions à renouveler",
    priority: "high",
    tags: ["key", "warning"],
    message: sections.join("\n"),
  };
}

async function sendKeepAliveWebhook(
  webhookUrl: string,
  payload: KeepAliveWebhookPayload,
  logger: StructuredLogger,
): Promise<void> {
  try {
    const response = await sendNotificationWebhook(webhookUrl, {
      ntfy: formatKeepAliveNtfy(payload),
      jsonPayload: payload,
      timeoutMs: 5_000,
    });
    if (!response.ok) {
      logger.warn(
        "KEEPALIVE_WEBHOOK",
        `Webhook returned HTTP ${response.status}`,
        { data: { status: response.status } },
      );
    }
  } catch (error) {
    logger.warn("KEEPALIVE_WEBHOOK", "Failed to send keep-alive webhook", {
      data: { error: error instanceof Error ? error.message : String(error) },
    });
  }
}

/**
 * Executes keep-alive checks inside an existing BrowserContext/Page and
 * atomically persists refreshed cookies after EACH store so subsequent
 * failures/crashes never lose refreshed tokens.
 */
export async function runKeepAliveInContext(
  context: BrowserContext,
  page: Page,
  options: RunKeepAliveInContextOptions,
): Promise<KeepAliveReport> {
  const {
    config,
    logger,
    humanizer,
    diagnostics,
    overrideStores,
    throwOnFailure = true,
    printHealthReport = false,
  } = options;
  const runId = logger.runId;

  const initialSummary = await readCookieSummaryIfAvailable(
    config.sessionCookiesFile,
    config.sessionCookiesB64?.reveal(),
  );
  const selectedStores = selectKeepAliveStores(
    config,
    initialSummary,
    overrideStores,
  );

  logger.event({
    step: "KEEPALIVE_START",
    status: "START",
    message: `Starting keep-alive for ${selectedStores.length} store(s): ${selectedStores.join(", ") || "none"}`,
    data: {
      stores: selectedStores,
      cookies_file: config.sessionCookiesFile,
      expiry_warn_days: config.keepAlive.expiryWarnDays,
      fail_on_expired: config.keepAlive.failOnExpired,
    },
  });

  const reportPath = path.join(diagnostics.runDir, "keepalive-report.json");
  if (selectedStores.length === 0) {
    const emptyReport: KeepAliveReport = {
      runId,
      checkedAt: new Date().toISOString(),
      results: [],
      cookieHealth: [],
      reportPath,
    };
    await mkdir(diagnostics.runDir, { recursive: true });
    await writeFile(reportPath, JSON.stringify(emptyReport, null, 2), "utf8");
    return emptyReport;
  }

  const results: KeepAliveStoreResult[] = [];
  for (let i = 0; i < selectedStores.length; i += 1) {
    const storeId = selectedStores[i];
    const store = config.stores[storeId];

    if (i > 0 && config.humanize) {
      await humanizer.delay(1_500, 3_500);
    }

    const check = await checkStoreSession(page, store, {
      logger,
      humanizer,
      diagnostics,
    });

    const saveResult = await saveCookiesToFile(
      context,
      config.sessionCookiesFile,
      logger,
      {
        ownerUid: config.cookieOwnerUid,
        ownerGid: config.cookieOwnerGid,
        mergeWithExisting: true,
        pruneExpired: true,
        excludeDomains: config.cookieExcludeDomains,
        storeMetadata: {
          storeId,
          verified: check.status === "AUTHENTICATED",
          status: check.status,
        },
      },
    );

    results.push({
      storeId,
      url: store.keepAliveUrl,
      finalUrl: check.finalUrl,
      status: check.status,
      reason: check.reason,
      refreshedCookieCount: saveResult.savedCount,
      checkedAt: new Date().toISOString(),
    });

    logger.event({
      step: "KEEPALIVE_STORE_RESULT",
      status:
        check.status === "AUTHENTICATED"
          ? "SUCCESS"
          : check.status === "UNVERIFIED"
            ? "INFO"
            : check.status === "ERROR"
              ? "ERROR"
              : "WARN",
      url: check.finalUrl,
      message: `${store.displayName}: ${check.status} (${check.reason})`,
      data: {
        store_id: storeId,
        keepalive_status: check.status,
        reason: check.reason,
        saved_cookie_count: saveResult.savedCount,
      },
    });
  }

  const finalSummary = await readCookieSummaryIfAvailable(
    config.sessionCookiesFile,
    undefined,
  );
  const cookieHealth = finalSummary
    ? summarizeCookiesByStore(finalSummary, getStoreDomainGroups(config.stores), {
        expiringSoonThresholdSeconds: config.keepAlive.expiryWarnDays * 86_400,
      })
    : [];

  for (const result of results) {
    result.cookieHealth = cookieHealth.find((h) => h.storeId === result.storeId);
  }

  const report: KeepAliveReport = {
    runId,
    checkedAt: new Date().toISOString(),
    results,
    cookieHealth,
    reportPath,
  };
  await mkdir(diagnostics.runDir, { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2), "utf8");

  if (printHealthReport && cookieHealth.length > 0) {
    process.stdout.write(`\n${formatStoreCookieHealthReport(cookieHealth)}\n\n`);
  }

  const failingStores = results.filter(
    (r) =>
      r.status === "EXPIRED" ||
      r.status === "CHALLENGE" ||
      r.status === "ERROR",
  );
  const expiringStores = cookieHealth.filter(
    (h) =>
      selectedStores.includes(h.storeId as StoreId) &&
      (h.status === "expiring_soon" || h.status === "expired_only"),
  );

  logger.event({
    step: "KEEPALIVE_COMPLETE",
    status: failingStores.length > 0 ? "WARN" : "SUCCESS",
    message: `Keep-alive finished: ${results.length} checked, ${failingStores.length} issue(s), ${expiringStores.length} expiring soon`,
    data: {
      report_path: reportPath,
      results: results.map((r) => ({
        store_id: r.storeId,
        status: r.status,
        reason: r.reason,
      })),
      cookie_health: cookieHealth.map((h) => ({
        store_id: h.storeId,
        status: h.status,
        valid_count: h.validCount,
        latest_persistent_expiry: h.latestPersistentExpiry,
      })),
    },
  });

  if (
    config.notifyWebhookUrl &&
    (failingStores.length > 0 || expiringStores.length > 0)
  ) {
    await sendKeepAliveWebhook(
      config.notifyWebhookUrl,
      {
        event: "KEEPALIVE_ATTENTION_REQUIRED",
        run_id: runId,
        failing_stores: failingStores.map((r) => ({
          store_id: r.storeId,
          status: r.status,
          reason: r.reason,
        })),
        expiring_stores: expiringStores.map((h) => ({
          store_id: h.storeId,
          status: h.status,
          latest_persistent_expiry: h.latestPersistentExpiry,
        })),
        timestamp: new Date().toISOString(),
      },
      logger,
    );
  }

  if (
    throwOnFailure &&
    config.keepAlive.failOnExpired &&
    failingStores.length > 0
  ) {
    const summaryText = failingStores
      .map((r) => `${r.storeId}=${r.status}`)
      .join(", ");
    throw new Error(`Keep-alive detected session issue(s): ${summaryText}`);
  }

  return report;
}

export async function runKeepAlive(
  argv: string[] = process.argv.slice(2),
): Promise<KeepAliveReport> {
  const storesFlag = readCliFlag(argv, "--stores");
  const overrideStores = storesFlag ? parseStoreIdList(storesFlag) : undefined;

  const config = await loadStoreRelayConfig(process.env, {
    requireCredentials: false,
    requireTargetStoreUrl: false,
  });
  const resolvedAngle = await resolveAngleBackend(config.angleBackend);
  const runId = createRunId();

  const logger = new StructuredLogger({
    runId,
    artifactsDir: config.artifactsDir,
    logLevel: config.logLevel,
  });

  logger.registerSecret(config.login);
  logger.registerSecret(config.password);
  logger.registerSecret(config.totpSecret);
  logger.registerSecret(config.stores.odysseus.login);
  logger.registerSecret(config.stores.odysseus.password);
  logger.registerSecret(config.stores.odysseus.totpSecret);
  logger.registerSecret(config.stores.planet.login);
  logger.registerSecret(config.stores.planet.password);
  logger.registerSecret(config.stores.planet.totpSecret);
  logger.registerSecret(config.stores.goat.login);
  logger.registerSecret(config.stores.goat.password);
  logger.registerSecret(config.stores.goat.totpSecret);
  logger.registerSecret(config.sessionCookiesB64);
  logger.registerSecret(process.env.REMOTE_UI_PASSWORD);

  const diagnostics = new DiagnosticsCollector(
    config.artifactsDir,
    runId,
    logger,
  );

  await pruneOldRuns(config.artifactsDir, config.artifactsRetentionRuns);

  await applyStartupJitter(config.startupJitterMaxMs, logger);

  const browserManager = new StealthBrowserManager({
    profileDir: config.profileDir,
    channel: "chrome",
    headless: !config.headful,
    locale: "fr-FR",
    timezoneId: "Europe/Paris",
    viewport: config.headful ? null : DEFAULT_VIEWPORT,
    windowSize: DEFAULT_VIEWPORT,
    gpuMode: config.gpuMode,
    angleBackend: resolvedAngle.backend,
    useDevShm: config.useDevShm,
  });

  const humanizer = new Humanizer({ enabled: config.humanize });
  const { context, page } = await browserManager.launch();

  try {
    await loadSessionCookies(context, {
      filePath: config.sessionCookiesFile,
      base64: config.sessionCookiesB64?.reveal(),
      logger,
    });

    return await runKeepAliveInContext(context, page, {
      config,
      logger,
      humanizer,
      diagnostics,
      overrideStores,
      throwOnFailure: true,
      printHealthReport: true,
    });
  } finally {
    await browserManager.close();
  }
}

if (isDirectExecution(import.meta.url)) {
  runKeepAlive().catch((error) => {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  });
}
