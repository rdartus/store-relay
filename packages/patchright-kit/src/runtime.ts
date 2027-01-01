import { randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { BrowserContext, Page } from "patchright";
import type { HumanInterventionLoginConfig } from "./auth/login.js";
import { loadSessionCookies, type LoadCookiesResult } from "./auth/session.js";
import {
  DEFAULT_VIEWPORT,
  StealthBrowserManager,
  type ViewportSize,
  type ViewportVariance,
} from "./browser.js";
import type { CoreRuntimeConfig, SecretValue } from "./config.js";
import { resolveAngleBackend, type ResolvedAngleBackend } from "./gpu.js";
import { Humanizer } from "./human.js";
import {
  DiagnosticsCollector,
  pruneOldRuns,
} from "./observability/diagnostics.js";
import { StructuredLogger, createRunId } from "./observability/logger.js";
import { attachPageEvents } from "./observability/pageEvents.js";
import { runSannysoftCheck } from "./observability/sannysoft.js";

/**
 * Builds structured RUN_START metadata from runtime config and GPU detection.
 */
export function buildRuntimeLogData(
  runtime: CoreRuntimeConfig,
  resolvedAngle: ResolvedAngleBackend,
  diagnostics: DiagnosticsCollector,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    headful: runtime.headful,
    gpu_mode: runtime.gpuMode,
    angle_backend: resolvedAngle.backend,
    angle_backend_source: resolvedAngle.source,
    ...(resolvedAngle.vendorId ? { gpu_vendor_id: resolvedAngle.vendorId } : {}),
    ...(resolvedAngle.drmNode ? { gpu_drm_node: resolvedAngle.drmNode } : {}),
    use_dev_shm: runtime.useDevShm,
    locale: runtime.locale,
    timezone_id: runtime.timezoneId,
    humanize: runtime.humanize,
    sannysoft_check: runtime.runSannysoftCheck,
    trace_enabled: runtime.traceEnabled,
    remote_ui_enabled: runtime.remoteUiEnabled,
    ...(runtime.remoteUiEnabled ? { remote_ui_url: runtime.remoteUiUrl } : {}),
    session_cookies_file: runtime.sessionCookiesFile,
    log_level: runtime.logLevel,
    profile_dir: runtime.profileDir,
    artifacts_dir: diagnostics.runDir,
    ...extra,
  };
}

/**
 * Builds HumanInterventionLoginConfig from core runtime settings.
 */
export function buildHumanInterventionConfig(
  runtime: CoreRuntimeConfig,
): HumanInterventionLoginConfig {
  return {
    enabled: runtime.remoteUiEnabled,
    timeoutMs: runtime.humanInterventionTimeoutMs,
    remoteUiUrl: runtime.remoteUiUrl,
    notifyWebhookUrl: runtime.notifyWebhookUrl,
  };
}

export interface StartupJitterOptions {
  sleepFn?: (ms: number) => Promise<void>;
  rngInt?: (min: number, maxExclusive: number) => number;
}

/**
 * Sleeps for a random duration in [0, maxMs] before launching the browser.
 * Returns the actual jitter duration applied in milliseconds.
 */
export async function applyStartupJitter(
  maxMs: number,
  logger?: StructuredLogger,
  options: StartupJitterOptions = {},
): Promise<number> {
  if (!Number.isFinite(maxMs) || maxMs <= 0) {
    return 0;
  }
  const roundedMax = Math.floor(maxMs);
  const rngInt = options.rngInt ?? randomInt;
  const sleepFn = options.sleepFn ?? ((ms: number) => sleep(ms));
  const jitterMs = rngInt(0, roundedMax + 1);

  logger?.info("STARTUP_JITTER", `Sleeping ${jitterMs}ms before browser launch`, {
    data: { jitter_ms: jitterMs, max_ms: roundedMax },
  });

  if (jitterMs > 0) {
    await sleepFn(jitterMs);
  }
  return jitterMs;
}

export interface BrowserRunSessionOptions {
  runtime: CoreRuntimeConfig;
  runId?: string;
  logger?: StructuredLogger;
  secrets?: Array<string | SecretValue | undefined>;
  channel?: string;
  locale?: string;
  timezoneId?: string;
  viewport?: ViewportSize | null;
  viewportVariance?: ViewportVariance;
  windowSize?: ViewportSize;
  actionTimeoutMs?: number;
  navigationTimeoutMs?: number;
  extraArgs?: string[];
  pruneArtifacts?: boolean;
  applyJitter?: boolean;
  loadCookies?: boolean;
  runSannysoftOnStart?: boolean;
  installSignalHandlers?: boolean;
}

export interface BrowserRunSession {
  readonly runId: string;
  readonly runtime: CoreRuntimeConfig;
  readonly resolvedAngle: ResolvedAngleBackend;
  readonly logger: StructuredLogger;
  readonly diagnostics: DiagnosticsCollector;
  readonly humanizer: Humanizer;
  readonly humanIntervention: HumanInterventionLoginConfig;
  readonly browserManager: StealthBrowserManager;
  readonly context: BrowserContext;
  readonly page: Page;
  markError(): void;
  restoreSessionCookies(): Promise<LoadCookiesResult>;
  recycle(): Promise<{ context: BrowserContext; page: Page }>;
}

/**
 * Manages the full lifecycle of a stealth browser automation run:
 * GPU ANGLE resolution, logger/secrets, artifact pruning, optional jitter,
 * tracing, page events, cookie restoration, recycling, and clean shutdown.
 */
export async function withStealthBrowserSession<T>(
  options: BrowserRunSessionOptions,
  fn: (session: BrowserRunSession) => Promise<T>,
): Promise<T> {
  const { runtime } = options;
  const resolvedAngle = await resolveAngleBackend(runtime.angleBackend);
  const runId = options.runId ?? createRunId();

  const logger =
    options.logger ??
    new StructuredLogger({
      runId,
      artifactsDir: runtime.artifactsDir,
      logLevel: runtime.logLevel,
    });

  if (options.secrets) {
    for (const secret of options.secrets) {
      logger.registerSecret(secret);
    }
  }
  logger.registerSecret(runtime.sessionCookiesB64);

  const diagnostics = new DiagnosticsCollector(
    runtime.artifactsDir,
    runId,
    logger,
  );
  const humanizer = new Humanizer({ enabled: runtime.humanize });
  const humanIntervention = buildHumanInterventionConfig(runtime);

  if (options.pruneArtifacts !== false) {
    const pruned = await pruneOldRuns(
      runtime.artifactsDir,
      runtime.artifactsRetentionRuns,
    );
    if (pruned.length > 0) {
      logger.debug("ARTIFACTS_PRUNE", `Pruned ${pruned.length} old run(s)`, {
        data: { removed: pruned },
      });
    }
  }

  if (options.applyJitter) {
    await applyStartupJitter(runtime.startupJitterMaxMs, logger);
  }

  const viewport =
    options.viewport !== undefined
      ? options.viewport
      : runtime.headful
        ? null
        : DEFAULT_VIEWPORT;

  const browserManager = new StealthBrowserManager({
    profileDir: runtime.profileDir,
    channel: options.channel ?? "chrome",
    headless: !runtime.headful,
    locale: options.locale ?? runtime.locale,
    acceptLanguages: runtime.acceptLanguages,
    timezoneId: options.timezoneId ?? runtime.timezoneId,
    viewport,
    viewportVariance: options.viewportVariance,
    windowSize: options.windowSize ?? DEFAULT_VIEWPORT,
    gpuMode: runtime.gpuMode,
    angleBackend: resolvedAngle.backend,
    useDevShm: runtime.useDevShm,
    actionTimeoutMs: options.actionTimeoutMs,
    navigationTimeoutMs: options.navigationTimeoutMs,
    extraArgs: options.extraArgs,
  });

  let { context: currentContext, page: currentPage } =
    await browserManager.launch();
  let detachEvents: (() => void) | undefined;
  let hadError = false;
  let shuttingDown = false;

  const installSignals = options.installSignalHandlers !== false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.warn("RUN_SIGNAL", `Received ${signal} — closing browser gracefully`);
    void browserManager.close().finally(() => {
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  };

  if (installSignals) {
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }

  const session: BrowserRunSession = {
    runId,
    runtime,
    resolvedAngle,
    logger,
    diagnostics,
    humanizer,
    humanIntervention,
    browserManager,
    get context() {
      return currentContext;
    },
    get page() {
      return currentPage;
    },
    markError() {
      hadError = true;
    },
    restoreSessionCookies() {
      return loadSessionCookies(currentContext, {
        filePath: runtime.sessionCookiesFile,
        base64: runtime.sessionCookiesB64?.reveal(),
        logger,
      });
    },
    async recycle() {
      logger.info("BROWSER_RECYCLE", "Recycling Chrome to free memory");
      if (runtime.traceEnabled) {
        await diagnostics.stopTracing(currentContext, false);
      }
      detachEvents?.();
      const recycled = await browserManager.recycle();
      currentContext = recycled.context;
      currentPage = recycled.page;
      detachEvents = attachPageEvents(currentPage, logger);
      if (runtime.traceEnabled) {
        await diagnostics.startTracing(currentContext);
      }
      return recycled;
    },
  };

  try {
    detachEvents = attachPageEvents(currentPage, logger);

    if (runtime.traceEnabled) {
      await diagnostics.startTracing(currentContext);
    }

    if (options.loadCookies) {
      await session.restoreSessionCookies();
    }

    if (options.runSannysoftOnStart && runtime.runSannysoftCheck) {
      await runSannysoftCheck(currentPage, logger, {
        diagnostics,
        captureOnWarn: true,
        alwaysCapture: runtime.logLevel !== "info",
      });
    }

    return await fn(session);
  } catch (error) {
    hadError = true;
    throw error;
  } finally {
    if (installSignals) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    const persistTrace =
      runtime.traceEnabled && (hadError || runtime.logLevel === "trace");
    await diagnostics.stopTracing(currentContext, persistTrace);
    detachEvents?.();
    await browserManager.close();
  }
}
