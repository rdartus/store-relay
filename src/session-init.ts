import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_VIEWPORT,
  StealthBrowserManager,
  StructuredLogger,
  clearDirectoryContents,
  createRunId,
  formatCookieInspectionReport,
  formatStoreCookieHealthReport,
  inspectCookiesData,
  isAnyVisible,
  mergeCookieDataIntoFile,
  parseBooleanEnv,
  resolveAngleBackend,
  summarizeCookiesByStore,
  waitForDomStable,
  type NormalizedCookie,
  type SaveCookiesOptions,
  type SaveCookiesResult,
} from "@rdartus/patchright-kit";
import { loadStoreRelayConfig } from "./store/config.js";
import {
  getStoreDomainGroups,
  parseStoreId,
  type StoreId,
} from "./store/stores.js";

export interface SessionInitOptions {
  target: StoreId;
  customUrl?: string;
  isolated: boolean;
  manual?: boolean;
  filterDomains: boolean;
  resetCookies: boolean;
}

/**
 * Computes a deterministic in-memory SHA-256 fingerprint of a cookie list
 * without ever exposing cookie values.
 */
export function computeCookiesFingerprint(
  cookies: readonly NormalizedCookie[],
): string {
  const entries = cookies
    .map((c) => {
      const host = (c.domain ?? c.url ?? "").toLowerCase();
      const cookiePath = c.path ?? "/";
      const expires = c.expires ?? 0;
      return `${host}|${cookiePath}|${c.name}|${c.value}|${expires}`;
    })
    .sort();
  return createHash("sha256").update(entries.join("\n")).digest("hex");
}

/**
 * Persists a captured in-memory cookie snapshot into cookies.json atomically.
 * Safe to invoke even after the BrowserContext has closed on SIGTERM/Ctrl+C.
 */
export async function persistCapturedCookies(
  filePath: string,
  cookies: readonly NormalizedCookie[],
  logger: StructuredLogger | undefined,
  options: Omit<SaveCookiesOptions, "mergeWithExisting"> & {
    resetCookies?: boolean;
  } = {},
): Promise<SaveCookiesResult> {
  if (options.resetCookies) {
    await rm(filePath, { force: true });
  }
  return mergeCookieDataIntoFile(filePath, [...cookies], {
    logger,
    mode: options.mode,
    ownerUid: options.ownerUid,
    ownerGid: options.ownerGid,
    pruneExpired: options.pruneExpired ?? true,
    excludeDomains: options.excludeDomains,
    incomingIncludeDomains: options.incomingIncludeDomains,
    storeMetadata: options.storeMetadata,
  });
}

function readFlagValue(argv: string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1).trim();
    }
    if (arg === flag && i + 1 < argv.length) {
      return argv[i + 1].trim();
    }
  }
  return undefined;
}

function hasFlag(argv: string[], ...flags: string[]): boolean {
  return argv.some((arg) => flags.includes(arg));
}

export function parseSessionInitOptions(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): SessionInitOptions {
  const rawTarget =
    readFlagValue(argv, "--target") || env.SESSION_TARGET?.trim() || "odysseus";
  const target = parseStoreId(rawTarget);

  const customUrl =
    readFlagValue(argv, "--url") || env.SESSION_TARGET_URL?.trim() || undefined;
  if (customUrl) {
    const parsed = new URL(customUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(
        `Unsupported protocol for session init URL: "${parsed.protocol}"`,
      );
    }
  }

  const defaultIsolated = target !== "odysseus";
  const isolated = hasFlag(argv, "--isolated", "--private")
    ? true
    : parseBooleanEnv(env.SESSION_ISOLATED, defaultIsolated);

  let manual: boolean | undefined;
  if (hasFlag(argv, "--manual")) {
    manual = true;
  } else if (
    env.SESSION_INIT_MANUAL !== undefined &&
    env.SESSION_INIT_MANUAL.trim() !== ""
  ) {
    manual = parseBooleanEnv(env.SESSION_INIT_MANUAL, false);
  }

  const filterDomains = hasFlag(argv, "--filter-domains")
    ? true
    : parseBooleanEnv(env.SESSION_FILTER_DOMAINS, false);

  const resetCookies = hasFlag(argv, "--reset-cookies")
    ? true
    : parseBooleanEnv(env.SESSION_RESET_COOKIES, false);

  return {
    target,
    customUrl,
    isolated,
    manual,
    filterDomains,
    resetCookies,
  };
}

async function cancellableSleep(
  totalMs: number,
  shouldStop: () => boolean,
): Promise<void> {
  const stepMs = 200;
  let elapsed = 0;
  while (elapsed < totalMs && !shouldStop()) {
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(stepMs, totalMs - elapsed)),
    );
    elapsed += stepMs;
  }
}

/**
 * Interactive multi-store session initializer (human-in-the-loop via noVNC).
 * Uses an ephemeral isolated profile by default for non-Odysseus stores and
 * continuously snapshots/merges cookies into cookies.json so closing Chrome
 * or sending SIGTERM/Ctrl+C can never lose the captured session.
 */
export async function initSession(
  argv: string[] = process.argv.slice(2),
): Promise<void> {
  const options = parseSessionInitOptions(argv, process.env);
  const config = await loadStoreRelayConfig(process.env, {
    requireCredentials: false,
    requireTargetStoreUrl: options.target === "odysseus" && !options.customUrl,
  });
  const store = config.stores[options.target];
  const targetUrl = options.customUrl ?? store.url;
  if (!targetUrl) {
    const prefix = options.target.toUpperCase();
    throw new Error(
      `No URL configured for store "${options.target}". Pass --url=<https://...> or set ${prefix}_STORE_URL or stores.${options.target}.url in store.json.`,
    );
  }

  const manual = options.manual ?? !store.authSelectorsVerified;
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

  let effectiveProfileDir = config.profileDir;
  let tempProfileDir: string | undefined;

  if (options.isolated) {
    tempProfileDir = await mkdtemp(
      path.join(os.tmpdir(), `store-relay-init-${options.target}-`),
    );
    effectiveProfileDir = tempProfileDir;
    logger.info(
      "SESSION_INIT_ISOLATED",
      `Using ephemeral isolated profile for "${options.target}"; existing profile and cookies.json will be preserved and merged`,
      {
        data: {
          target: options.target,
          temp_profile_dir: tempProfileDir,
          cookies_file: config.sessionCookiesFile,
        },
      },
    );
  } else if (config.sessionResetProfile) {
    logger.info(
      "SESSION_RESET",
      "Clearing browser profile directory (cookies.json preserved unless --reset-cookies is set)",
      {
        data: {
          profile_dir: config.profileDir,
          cookies_file: config.sessionCookiesFile,
        },
      },
    );
    await clearDirectoryContents(config.profileDir);
  }

  let resetApplied = false;
  if (options.resetCookies) {
    logger.warn(
      "SESSION_RESET_COOKIES",
      "Explicit --reset-cookies / SESSION_RESET_COOKIES=1 set; removing existing cookies file",
      { data: { cookies_file: config.sessionCookiesFile } },
    );
    await rm(config.sessionCookiesFile, { force: true });
    resetApplied = true;
  }

  const browserManager = new StealthBrowserManager({
    profileDir: effectiveProfileDir,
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

  let stopRequested = false;
  const requestStop = () => {
    stopRequested = true;
  };
  process.once("SIGINT", requestStop);
  process.once("SIGTERM", requestStop);

  let lastCapturedCookies: NormalizedCookie[] = [];
  let lastSavedFingerprint = "";
  let detectedLogin = false;
  const saveState: { last: SaveCookiesResult | null } = { last: null };

  const { context, page } = await browserManager.launch();

  const syncSnapshot = async (
    reason: "poll" | "final",
    verified: boolean,
  ): Promise<SaveCookiesResult | null> => {
    const liveCookies = await context.cookies().catch(() => null);
    if (liveCookies && liveCookies.length > 0) {
      lastCapturedCookies = liveCookies;
    }

    if (lastCapturedCookies.length === 0) {
      return null;
    }

    const fingerprint = computeCookiesFingerprint(lastCapturedCookies);
    if (reason === "poll" && fingerprint === lastSavedFingerprint) {
      return null;
    }

    const saved = await persistCapturedCookies(
      config.sessionCookiesFile,
      lastCapturedCookies,
      reason === "final" ? logger : undefined,
      {
        resetCookies: options.resetCookies && !resetApplied,
        ownerUid: config.cookieOwnerUid,
        ownerGid: config.cookieOwnerGid,
        pruneExpired: true,
        excludeDomains: config.cookieExcludeDomains,
        incomingIncludeDomains: options.filterDomains
          ? store.cookieDomains
          : undefined,
        storeMetadata: {
          storeId: options.target,
          verified,
          status: verified ? "AUTHENTICATED" : "MANUAL_CAPTURE",
        },
      },
    );
    resetApplied = true;
    lastSavedFingerprint = fingerprint;
    saveState.last = saved;

    if (reason === "poll") {
      logger.event({
        step: "SESSION_INIT_SYNCED",
        status: "INFO",
        url: page.isClosed() ? undefined : page.url(),
        message: `Auto-synced ${options.target} cookies (+${saved.addedCount ?? 0} added, ~${saved.updatedCount ?? 0} updated, ${saved.savedCount} total)`,
        data: {
          target: options.target,
          saved_count: saved.savedCount,
          added_count: saved.addedCount ?? 0,
          updated_count: saved.updatedCount ?? 0,
          verified,
        },
      });
    }

    return saved;
  };

  try {
    await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
    await waitForDomStable(page, { logger, settleDelay: 800 });

    const modeHint = manual
      ? "Manual mode active: cookies auto-sync every ~2s (watch for SESSION_INIT_SYNCED). Press Ctrl+C (or close Chrome) when done."
      : "Complete login manually in Remote UI. Auto-detection & continuous cookie sync are active.";

    logger.event({
      step: "SESSION_INIT_READY",
      status: "START",
      url: page.url(),
      message: `${store.displayName} — ${modeHint} (${config.remoteUiUrl}, timeout ${Math.round(config.sessionInitTimeoutMs / 1000)}s)`,
      data: {
        target: options.target,
        isolated: options.isolated,
        manual,
        filter_domains: options.filterDomains,
        reset_cookies: options.resetCookies,
        remote_ui_url: config.remoteUiUrl,
        cookies_file: config.sessionCookiesFile,
        timeout_ms: config.sessionInitTimeoutMs,
      },
    });

    const deadline = Date.now() + config.sessionInitTimeoutMs;

    while (!stopRequested && Date.now() < deadline) {
      if (page.isClosed()) {
        break;
      }

      if (
        !detectedLogin &&
        store.authSelectors.loggedInIndicators.length > 0
      ) {
        const loginTriggerVisible =
          store.authSelectors.loginTrigger &&
          store.authSelectors.loginTrigger.length > 0
            ? (await isAnyVisible(page, store.authSelectors.loginTrigger, 300))
                .visible
            : false;
        if (!loginTriggerVisible) {
          const check = await isAnyVisible(
            page,
            store.authSelectors.loggedInIndicators,
            400,
          );
          if (check.visible) {
            detectedLogin = true;
            logger.event({
              step: "SESSION_INIT_DETECTED",
              status: "SUCCESS",
              url: page.url(),
              message: `Authenticated session detected (${check.selectorText}) — syncing cookies`,
            });
            await syncSnapshot("poll", true);
            if (!manual) {
              await cancellableSleep(
                2_000,
                () => stopRequested || page.isClosed(),
              );
              break;
            }
          }
        }
      }

      await syncSnapshot("poll", detectedLogin);
      await cancellableSleep(2_000, () => stopRequested || page.isClosed());
    }

    // Final flush using live cookies if available, or the last in-memory snapshot.
    try {
      await syncSnapshot("final", detectedLogin);
    } catch (error) {
      logger.warn(
        "SESSION_INIT_FINAL_SAVE",
        `Final cookie flush failed (latest poll snapshot kept): ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    try {
      const savedRaw = JSON.parse(
        await readFile(config.sessionCookiesFile, "utf8"),
      ) as unknown;
      const summary = inspectCookiesData(savedRaw);
      const health = summarizeCookiesByStore(
        summary,
        getStoreDomainGroups(config.stores),
        {
          expiringSoonThresholdSeconds: config.keepAlive.expiryWarnDays * 86_400,
        },
      );

      process.stdout.write(
        `\nMerge stats   : +${saveState.last?.addedCount ?? 0} added, ~${saveState.last?.updatedCount ?? 0} updated, ${saveState.last?.preservedCount ?? 0} preserved, -${saveState.last?.removedExpired ?? 0} expired, -${saveState.last?.removedExcluded ?? 0} excluded, -${saveState.last?.deduplicatedCount ?? 0} deduped\n` +
          `${formatStoreCookieHealthReport(health)}\n\n` +
          `${formatCookieInspectionReport(summary, config.sessionCookiesFile)}\n\n`,
      );
    } catch {
      // Nothing saved yet if session ended before any cookies were captured.
    }

    if (!manual && !detectedLogin && !stopRequested) {
      logger.warn(
        "SESSION_INIT_TIMEOUT",
        "Timed out before auto-detecting logged-in state; captured cookies were still merged and saved",
      );
    }
  } finally {
    process.removeListener("SIGINT", requestStop);
    process.removeListener("SIGTERM", requestStop);
    await browserManager.close();
    if (tempProfileDir) {
      await rm(tempProfileDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  initSession().catch((error) => {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  });
}
