import { pathToFileURL } from "node:url";
import {
  DEFAULT_VIEWPORT,
  DiagnosticsCollector,
  Humanizer,
  StealthBrowserManager,
  StructuredLogger,
  attachPageEvents,
  createRunId,
  loadSessionCookies,
  parseBooleanEnv,
  pruneOldRuns,
  resolveAngleBackend,
  runSannysoftCheck,
  saveCookiesToFile,
} from "@rdartus/patchright-kit";
import {
  StoreAuthRequiredError,
  ensureStoreAuthenticated,
} from "./store/auth.js";
import { loadStoreRelayConfig } from "./store/config.js";
import { claimPlanetFreeGames } from "./store/planet/claimer.js";
import { scanPlanetFreeGames } from "./store/planet/scanner.js";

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

export async function runPlanet(
  argv: string[] = process.argv.slice(2),
): Promise<void> {
  const config = await loadStoreRelayConfig(process.env, {
    requireCredentials: false,
    requireTargetStoreUrl: false,
  });

  if (!config.stores.planet.url) {
    throw new Error(
      "No Planet store URL configured. Set PLANET_STORE_URL or stores.planet.url in store.json.",
    );
  }

  const scanOnly =
    argv.includes("--scan-only") ||
    parseBooleanEnv(process.env.PLANET_SCAN_ONLY, false);

  const retryCollectedGoat =
    argv.includes("--retry-collected-goat") ||
    parseBooleanEnv(process.env.PLANET_RETRY_COLLECTED_GOAT, false);

  let dryRun = config.dryRun;
  if (argv.includes("--dry-run")) {
    dryRun = true;
  } else if (argv.includes("--claim")) {
    dryRun = false;
  } else if (
    process.env.PLANET_DRY_RUN !== undefined &&
    process.env.PLANET_DRY_RUN.trim() !== ""
  ) {
    dryRun = parseBooleanEnv(process.env.PLANET_DRY_RUN, config.dryRun);
  }

  const filterFlag = readFlagValue(argv, "--filter");
  const titleFilter = filterFlag
    ? filterFlag
        .split(",")
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean)
    : config.planetTitleFilter;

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

  logger.event({
    step: "PLANET_RUN_START",
    status: "START",
    url: config.stores.planet.url,
    message: "Starting Planet run",
    data: {
      scan_only: scanOnly,
      dry_run: dryRun,
      retry_collected_goat: retryCollectedGoat,
      title_filter: titleFilter,
      headful: config.headful,
      gpu_mode: config.gpuMode,
      angle_backend: resolvedAngle.backend,
      angle_backend_source: resolvedAngle.source,
      ...(resolvedAngle.vendorId ? { gpu_vendor_id: resolvedAngle.vendorId } : {}),
      ...(resolvedAngle.drmNode ? { gpu_drm_node: resolvedAngle.drmNode } : {}),
      sannysoft_check: config.runSannysoftCheck,
      cookies_file: config.sessionCookiesFile,
    },
  });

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
  const detachEvents = attachPageEvents(page, logger);
  let hadError = false;

  try {
    if (config.traceEnabled) {
      await diagnostics.startTracing(context);
    }

    await loadSessionCookies(context, {
      filePath: config.sessionCookiesFile,
      base64: config.sessionCookiesB64?.reveal(),
      logger,
    });

    if (config.runSannysoftCheck) {
      await runSannysoftCheck(page, logger, {
        diagnostics,
        captureOnWarn: true,
      });
    }

    if (!scanOnly) {
      await ensureStoreAuthenticated(page, context, {
        store: config.stores.planet,
        cookieBannerDismiss: config.planetSelectors.cookieBannerDismiss,
        trustDevice: config.trustDevice,
        logger,
        humanizer,
        diagnostics,
        humanIntervention: {
          enabled: config.remoteUiEnabled,
          timeoutMs: config.humanInterventionTimeoutMs,
          remoteUiUrl: config.remoteUiUrl,
          notifyWebhookUrl: config.notifyWebhookUrl,
        },
      });
    }

    const scanReport = await scanPlanetFreeGames(page, {
      planetUrl: config.stores.planet.url,
      selectors: config.planetSelectors,
      loginTriggerSelectors: config.stores.planet.authSelectors.loginTrigger,
      logger,
      diagnostics,
      humanizer,
    });

    const lines: string[] = [
      `Planet scan (${scanReport.authenticated ? "AUTHENTICATED" : "ANONYMOUS"}): ${scanReport.counts.total} offer(s) — ${scanReport.counts.eligible} eligible, ${scanReport.counts.alreadyCollected} collected, ${scanReport.counts.skippedUnsupported} unsupported`,
    ];
    for (const offer of scanReport.offers) {
      lines.push(
        `  - [${offer.platform.padEnd(8)}] ${offer.status.padEnd(25)} ${offer.title}`,
      );
    }

    let goatRedeemAttempted = false;
    if (!scanOnly) {
      const claimReport = await claimPlanetFreeGames(page, {
        offers: scanReport.offers,
        goatStore: config.stores.goat,
        selectors: {
          scanner: config.planetSelectors,
          goatRedeem: config.goatRedeemSelectors,
        },
        dryRun,
        retryCollectedGoat,
        titleFilter,
        logger,
        diagnostics,
        humanizer,
        humanIntervention: {
          enabled: config.remoteUiEnabled,
          timeoutMs: config.humanInterventionTimeoutMs,
          remoteUiUrl: config.remoteUiUrl,
          notifyWebhookUrl: config.notifyWebhookUrl,
        },
      });
      goatRedeemAttempted = claimReport.goatRedeemAttempted;

      lines.push(
        `\nPlanet claim (dryRun=${dryRun}): ${claimReport.counts.claimed} claimed, ${claimReport.counts.dryRunStopped} dry-run, ${claimReport.counts.alreadyCollected} already collected, ${claimReport.counts.skippedUnsupported} skipped, ${claimReport.counts.captchaBlocked} captcha, ${claimReport.counts.authRequired} auth required, ${claimReport.counts.errors} error(s)`,
      );
      for (const r of claimReport.results) {
        const codePart = r.maskedGoatCode ? ` [${r.maskedGoatCode}]` : "";
        lines.push(
          `  - [${r.platform.padEnd(8)}] ${r.status.padEnd(25)} ${r.title}${codePart} (${r.reason})`,
        );
      }
    }

    await saveCookiesToFile(context, config.sessionCookiesFile, logger, {
      ownerUid: config.cookieOwnerUid,
      ownerGid: config.cookieOwnerGid,
      mergeWithExisting: true,
      pruneExpired: true,
      excludeDomains: config.cookieExcludeDomains,
      storeMetadata: {
        storeId: "planet",
        verified: scanReport.authenticated,
        status: scanReport.authenticated ? "AUTHENTICATED" : "ANONYMOUS_SCAN",
      },
    });
    if (goatRedeemAttempted) {
      await saveCookiesToFile(context, config.sessionCookiesFile, logger, {
        ownerUid: config.cookieOwnerUid,
        ownerGid: config.cookieOwnerGid,
        mergeWithExisting: true,
        pruneExpired: true,
        excludeDomains: config.cookieExcludeDomains,
        storeMetadata: {
          storeId: "goat",
          verified: true,
          status: "AUTHENTICATED",
        },
      });
    }

    process.stdout.write(`${lines.join("\n")}\n`);
  } catch (error) {
    hadError = true;
    if (error instanceof StoreAuthRequiredError) {
      logger.warn("PLANET_AUTH_REQUIRED", error.message, {
        data: { store_id: error.storeId },
      });
    }
    throw error;
  } finally {
    await diagnostics.stopTracing(context, config.traceEnabled || hadError);
    detachEvents();
    await browserManager.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runPlanet().catch((error) => {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  });
}
