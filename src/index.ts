import { randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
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
  pruneOldRuns,
  resolveAngleBackend,
  runSannysoftCheck,
  saveCookiesToFile,
} from "@rdartus/patchright-kit";
import {
  runKeepAliveInContext,
  type KeepAliveStoreResult,
} from "./session-keepalive.js";
import { ensureStoreAuthenticated } from "./store/auth.js";
import { claimFreeGames, type ClaimReportCounts } from "./store/checkout.js";
import { loadStoreRelayConfig } from "./store/config.js";
import {
  claimPlanetFreeGames,
  type PlanetClaimCounts,
} from "./store/planet/claimer.js";
import {
  scanPlanetFreeGames,
  type PlanetScanCounts,
} from "./store/planet/scanner.js";
import { scanFreeGames, type FreeGamesScanCounts } from "./store/scanner.js";
import type { StoreId } from "./store/stores.js";

export async function main(): Promise<void> {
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

  logger.event({
    step: "RUN_START",
    status: "START",
    url: config.targetStoreUrl || undefined,
    message: "Starting store-relay run",
    data: {
      version: "0.9.0",
      headful: config.headful,
      gpu_mode: config.gpuMode,
      angle_backend: resolvedAngle.backend,
      angle_backend_source: resolvedAngle.source,
      ...(resolvedAngle.vendorId ? { gpu_vendor_id: resolvedAngle.vendorId } : {}),
      ...(resolvedAngle.drmNode ? { gpu_drm_node: resolvedAngle.drmNode } : {}),
      use_dev_shm: config.useDevShm,
      humanize: config.humanize,
      dry_run: config.dryRun,
      claim_free_games: config.claimFreeGames,
      age_gate_birthdate: config.ageGateBirthdate.raw,
      sannysoft_check: config.runSannysoftCheck,
      trace_enabled: config.traceEnabled,
      keepalive_on_start: config.keepAlive.onStart,
      stores_enabled: {
        odysseus: config.stores.odysseus.enabled,
        planet: config.stores.planet.enabled,
        goat: config.stores.goat.enabled,
      },
      stores_configured: {
        odysseus: Boolean(config.stores.odysseus.url),
        planet: Boolean(config.stores.planet.url),
        goat: Boolean(config.stores.goat.redeemUrl || config.stores.goat.url),
      },
      totp_configured: Boolean(config.totpSecret),
      trust_device: config.trustDevice,
      free_games_url: config.freeGamesUrl,
      remote_ui_enabled: config.remoteUiEnabled,
      remote_ui_url: config.remoteUiEnabled ? config.remoteUiUrl : undefined,
      session_cookies_file: config.sessionCookiesFile,
      log_level: config.logLevel,
      config_file: config.configFilePath ?? "defaults",
      profile_dir: config.profileDir,
      artifacts_dir: diagnostics.runDir,
    },
  });

  // Housekeeping: prune old run-* artifact directories.
  const pruned = await pruneOldRuns(
    config.artifactsDir,
    config.artifactsRetentionRuns,
  );
  if (pruned.length > 0) {
    logger.debug("ARTIFACTS_PRUNE", `Pruned ${pruned.length} old run(s)`, {
      data: { removed: pruned },
    });
  }

  // Optional startup jitter for CronJob anti-periodicity.
  if (config.startupJitterMaxMs > 0) {
    const jitterMs = randomInt(0, config.startupJitterMaxMs + 1);
    logger.info("STARTUP_JITTER", `Sleeping ${jitterMs}ms before browser launch`, {
      data: { jitter_ms: jitterMs, max_ms: config.startupJitterMaxMs },
    });
    await sleep(jitterMs);
  }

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
  const humanIntervention = {
    enabled: config.remoteUiEnabled,
    timeoutMs: config.humanInterventionTimeoutMs,
    remoteUiUrl: config.remoteUiUrl,
    notifyWebhookUrl: config.notifyWebhookUrl,
  };

  let detachEvents: (() => void) | undefined;
  let hadError = false;
  const storeErrors: Array<{ storeId: StoreId; message: string }> = [];

  const { context, page } = await browserManager.launch();
  try {
    detachEvents = attachPageEvents(page, logger);
    if (config.traceEnabled) {
      await diagnostics.startTracing(context);
    }

    // Restore persisted session cookies (file first, then SESSION_COOKIES_B64 fallback).
    await loadSessionCookies(context, {
      filePath: config.sessionCookiesFile,
      base64: config.sessionCookiesB64?.reveal(),
      logger,
    });

    if (config.runSannysoftCheck) {
      await runSannysoftCheck(page, logger, {
        diagnostics,
        captureOnWarn: true,
        alwaysCapture: config.logLevel !== "info",
      });
    }

    // 1. Keep-alive FIRST on every run (isolated so cookies stay refreshed even if later steps fail).
    let keepAliveResults: KeepAliveStoreResult[] | undefined;
    if (config.keepAlive.onStart) {
      try {
        const keepAliveReport = await runKeepAliveInContext(context, page, {
          config,
          logger,
          humanizer,
          diagnostics,
          throwOnFailure: false,
          printHealthReport: false,
        });
        keepAliveResults = keepAliveReport.results;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(
          "KEEPALIVE_START_ERROR",
          `Keep-alive failed unexpectedly (continuing to store checks): ${message}`,
          { url: page.url() },
        );
      }
    }

    // 2. Odysseus free games scan & claim (enabled by default when URL configured).
    let odysseusScanCounts: FreeGamesScanCounts | undefined;
    let odysseusClaimCounts: ClaimReportCounts | undefined;
    let odysseusAlreadyLoggedIn: boolean | undefined;
    let odysseusMfaTriggered: boolean | undefined;
    if (config.stores.odysseus.enabled) {
      if (!config.stores.odysseus.url) {
        logger.info(
          "ODYSSEUS_SKIP",
          "Odysseus enabled but no URL configured (set ODYSSEUS_STORE_URL / TARGET_STORE_URL or stores.odysseus.url)",
        );
      } else {
        try {
          const authResult = await ensureStoreAuthenticated(page, context, {
            store: config.stores.odysseus,
            trustDevice: config.trustDevice,
            logger,
            humanizer,
            diagnostics,
            humanIntervention,
          });
          odysseusAlreadyLoggedIn = authResult.alreadyLoggedIn;
          odysseusMfaTriggered = authResult.mfaTriggered;

          await saveCookiesToFile(context, config.sessionCookiesFile, logger, {
            ownerUid: config.cookieOwnerUid,
            ownerGid: config.cookieOwnerGid,
            mergeWithExisting: true,
            pruneExpired: true,
            excludeDomains: config.cookieExcludeDomains,
            storeMetadata: {
              storeId: "odysseus",
              verified: true,
              status: "AUTHENTICATED",
            },
          });

          if (config.freeGamesUrl) {
            const scanReport = await scanFreeGames(page, {
              freeGamesUrl: config.freeGamesUrl,
              selectors: config.selectors.scanner,
              logger,
              diagnostics,
              humanizer,
              visitProductPages: config.scanVisitProductPages,
              verboseCapture: config.logLevel === "trace",
            });
            odysseusScanCounts = scanReport.counts;

            const hasActionableOffers = scanReport.offers.some(
              (offer) =>
                offer.status === "ELIGIBLE_FREE" ||
                offer.status === "AGE_GATED",
            );
            if (config.claimFreeGames && hasActionableOffers) {
              const claimReport = await claimFreeGames(page, {
                offers: scanReport.offers,
                birthdate: config.ageGateBirthdate,
                dryRun: config.dryRun,
                selectors: {
                  scanner: config.selectors.scanner,
                  ageGate: config.selectors.ageGate,
                  checkout: config.selectors.checkout,
                },
                logger,
                diagnostics,
                humanizer,
                referer: config.freeGamesUrl,
                humanIntervention,
              });
              odysseusClaimCounts = claimReport.counts;
              if (
                odysseusClaimCounts.abortedPriceGuard > 0 ||
                odysseusClaimCounts.abortedAgeGate > 0 ||
                odysseusClaimCounts.errors > 0
              ) {
                hadError = true;
                storeErrors.push({
                  storeId: "odysseus",
                  message: `Odysseus claim finished with issue(s): errors=${odysseusClaimCounts.errors}, price_guard=${odysseusClaimCounts.abortedPriceGuard}, age_gate=${odysseusClaimCounts.abortedAgeGate}`,
                });
              }
            }

            await saveCookiesToFile(context, config.sessionCookiesFile, logger, {
              ownerUid: config.cookieOwnerUid,
              ownerGid: config.cookieOwnerGid,
              mergeWithExisting: true,
              pruneExpired: true,
              excludeDomains: config.cookieExcludeDomains,
              storeMetadata: {
                storeId: "odysseus",
                verified: true,
                status: "AUTHENTICATED",
              },
            });
          }
        } catch (error) {
          hadError = true;
          const message = error instanceof Error ? error.message : String(error);
          storeErrors.push({ storeId: "odysseus", message });
          logger.error("ODYSSEUS_RUN_ERROR", message, {
            url: page.url(),
            data: { store_id: "odysseus" },
          });
        }
      }
    }

    // 3. Planet (+ GOAT code redeem) free games scan & claim (enabled by default when URL configured).
    let planetScanCounts: PlanetScanCounts | undefined;
    let planetClaimCounts: PlanetClaimCounts | undefined;
    if (config.stores.planet.enabled) {
      if (!config.stores.planet.url) {
        logger.info(
          "PLANET_SKIP",
          "Planet enabled but no URL configured (set PLANET_STORE_URL or stores.planet.url)",
        );
      } else {
        try {
          await ensureStoreAuthenticated(page, context, {
            store: config.stores.planet,
            cookieBannerDismiss: config.planetSelectors.cookieBannerDismiss,
            trustDevice: config.trustDevice,
            logger,
            humanizer,
            diagnostics,
            humanIntervention,
          });

          const planetScan = await scanPlanetFreeGames(page, {
            planetUrl: config.stores.planet.url,
            selectors: config.planetSelectors,
            loginTriggerSelectors: config.stores.planet.authSelectors.loginTrigger,
            logger,
            diagnostics,
            humanizer,
          });
          planetScanCounts = planetScan.counts;

          let goatRedeemAttempted = false;
          if (config.claimFreeGames && planetScan.counts.eligible > 0) {
            const planetClaim = await claimPlanetFreeGames(page, {
              offers: planetScan.offers,
              goatStore: config.stores.goat,
              selectors: {
                scanner: config.planetSelectors,
                goatRedeem: config.goatRedeemSelectors,
              },
              dryRun: config.dryRun,
              titleFilter: config.planetTitleFilter,
              logger,
              diagnostics,
              humanizer,
              humanIntervention,
            });
            planetClaimCounts = planetClaim.counts;
            goatRedeemAttempted = planetClaim.goatRedeemAttempted;
            if (
              planetClaimCounts.errors > 0 ||
              planetClaimCounts.authRequired > 0 ||
              planetClaimCounts.captchaBlocked > 0
            ) {
              hadError = true;
              storeErrors.push({
                storeId: "planet",
                message: `Planet claim finished with issue(s): errors=${planetClaimCounts.errors}, auth_required=${planetClaimCounts.authRequired}, captcha=${planetClaimCounts.captchaBlocked}`,
              });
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
              verified: planetScan.authenticated,
              status: planetScan.authenticated
                ? "AUTHENTICATED"
                : "ANONYMOUS_SCAN",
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
        } catch (error) {
          hadError = true;
          const message = error instanceof Error ? error.message : String(error);
          storeErrors.push({ storeId: "planet", message });
          logger.error("PLANET_RUN_ERROR", message, {
            url: page.url(),
            data: { store_id: "planet" },
          });
        }
      }
    }

    if (config.logLevel === "trace") {
      const traceArtifacts = await diagnostics.captureBundle(
        page,
        "post_run_trace",
      );
      logger.trace("DIAGNOSTICS_VERBOSE", "Captured verbose post-run bundle", {
        url: page.url(),
        artifacts: traceArtifacts,
      });
    }

    logger.event({
      step: "RUN_COMPLETE",
      status: storeErrors.length > 0 ? "WARN" : "SUCCESS",
      url: page.url(),
      message:
        storeErrors.length > 0
          ? `store-relay run completed with ${storeErrors.length} store error(s)`
          : "store-relay run completed successfully",
      data: {
        ...(keepAliveResults
          ? {
              keepalive_results: keepAliveResults.map((r) => ({
                store_id: r.storeId,
                status: r.status,
              })),
            }
          : {}),
        ...(odysseusAlreadyLoggedIn !== undefined
          ? { already_logged_in: odysseusAlreadyLoggedIn }
          : {}),
        ...(odysseusMfaTriggered !== undefined
          ? { mfa_triggered: odysseusMfaTriggered }
          : {}),
        ...(odysseusScanCounts ? { odysseus_scan_counts: odysseusScanCounts } : {}),
        ...(odysseusClaimCounts ? { odysseus_claim_counts: odysseusClaimCounts } : {}),
        ...(planetScanCounts ? { planet_scan_counts: planetScanCounts } : {}),
        ...(planetClaimCounts ? { planet_claim_counts: planetClaimCounts } : {}),
        ...(storeErrors.length > 0 ? { store_errors: storeErrors } : {}),
      },
    });

    if (storeErrors.length > 0) {
      throw new Error(
        `store-relay completed with store error(s): ${storeErrors.map((e) => `${e.storeId}: ${e.message}`).join(" | ")}`,
      );
    }
  } catch (error) {
    hadError = true;
    throw error;
  } finally {
    const persistTrace =
      config.traceEnabled && (hadError || config.logLevel === "trace");
    await diagnostics.stopTracing(context, persistTrace);
    detachEvents?.();
    await browserManager.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  });
}
