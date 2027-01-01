import { appendFileSync, mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { BrowserContext, Page, Request, Response } from "patchright";
import {
  DEFAULT_VIEWPORT,
  StealthBrowserManager,
  type ViewportSize,
} from "../browser.js";
import { hasCliFlag, readCliFlag } from "../cli.js";
import {
  parseBooleanEnv,
  parseDurationMs,
  type CoreRuntimeConfig,
  type SecretValue,
} from "../config.js";
import { writeFileAtomic } from "../fs.js";
import { resolveAngleBackend } from "../gpu.js";
import {
  loadSessionCookies,
  saveCookiesToFile,
} from "../auth/session.js";
import { DiagnosticsCollector } from "./diagnostics.js";
import {
  collectBrowserFingerprint,
  formatFingerprintReport,
  pickObservedFingerprintHeaders,
} from "./fingerprint.js";
import { detectHumanIntervention } from "./humanIntervention.js";
import { StructuredLogger, createRunId } from "./logger.js";
import { attachPageEvents } from "./pageEvents.js";
import { runSannysoftCheck } from "./sannysoft.js";

export interface SandboxOptions {
  url?: string;
  timeoutMs: number;
  isolated: boolean;
  loadCookies: boolean;
  saveCookies: boolean;
  fingerprint: boolean;
  sannysoft: boolean;
  pure: boolean;
  recordActions: boolean;
  trace: boolean;
  logAllNetwork: boolean;
  snapshotOnNav: boolean;
  locale?: string;
  timezoneId?: string;
  help: boolean;
}

export interface SelectorCandidate {
  kind:
    | "testId"
    | "role"
    | "ariaLabel"
    | "label"
    | "placeholder"
    | "id"
    | "name"
    | "text"
    | "css";
  value: string;
  role?: string;
}

export interface RecordedSandboxAction {
  timestamp: string;
  tabId: number;
  type: "goto" | "click" | "change" | "keydown" | "submit";
  url: string;
  tag?: string;
  inputType?: string;
  key?: string;
  value?: string;
  checked?: boolean;
  redacted?: boolean;
  valueLength?: number;
  box?: { x: number; y: number; width: number; height: number };
  candidates?: SelectorCandidate[];
}

export interface RunVncSandboxOptions {
  runtime: CoreRuntimeConfig;
  sandbox: SandboxOptions;
  appName?: string;
  secrets?: Array<string | SecretValue | undefined>;
  windowSize?: ViewportSize;
  runId?: string;
  /** Optional hook to terminate early (used by automated tests). */
  signal?: AbortSignal;
}

export interface VncSandboxResult {
  runId: string;
  runDir: string;
  eventsFile: string;
  networkFile: string;
  reproFile?: string;
  fingerprintFile?: string;
  traceFile?: string;
  actionsRecorded: number;
  networkEntries: number;
  exitReason: "signal" | "timeout" | "closed" | "quit" | "abort";
}

function validateHttpUrl(raw: string): string {
  const parsed = new URL(raw);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported sandbox URL protocol: "${parsed.protocol}"`);
  }
  return parsed.href;
}

function resolveBooleanOption(
  argv: readonly string[],
  enableFlags: readonly string[],
  disableFlags: readonly string[],
  envVal: string | undefined,
  defaultValue: boolean,
): boolean {
  if (enableFlags.some((f) => hasCliFlag(argv, f))) {
    return true;
  }
  if (disableFlags.some((f) => hasCliFlag(argv, f))) {
    return false;
  }
  return parseBooleanEnv(envVal, defaultValue);
}

export function parseSandboxOptions(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): SandboxOptions {
  const help = hasCliFlag(argv, "--help", "-h");
  const rawUrl = readCliFlag(argv, "--url") || env.SANDBOX_URL?.trim() || undefined;
  const url = rawUrl ? validateHttpUrl(rawUrl) : undefined;

  const rawTimeout = readCliFlag(argv, "--timeout") ?? env.SANDBOX_TIMEOUT;
  const timeoutMs = parseDurationMs(rawTimeout, 30 * 60_000);

  const isolated = resolveBooleanOption(
    argv,
    ["--isolated", "--private"],
    ["--no-isolated"],
    env.SANDBOX_ISOLATED,
    false,
  );
  const loadCookies = resolveBooleanOption(
    argv,
    ["--load-cookies"],
    ["--no-load-cookies"],
    env.SANDBOX_LOAD_COOKIES,
    !isolated,
  );
  const saveCookies = resolveBooleanOption(
    argv,
    ["--save-cookies"],
    ["--no-save-cookies"],
    env.SANDBOX_SAVE_COOKIES,
    false,
  );
  const fingerprint = resolveBooleanOption(
    argv,
    ["--fingerprint"],
    ["--no-fingerprint"],
    env.SANDBOX_FINGERPRINT,
    false,
  );
  const sannysoft = resolveBooleanOption(
    argv,
    ["--sannysoft"],
    ["--no-sannysoft"],
    env.SANDBOX_SANNYSOFT,
    false,
  );
  const pure = resolveBooleanOption(
    argv,
    ["--pure"],
    ["--no-pure"],
    env.SANDBOX_PURE,
    false,
  );
  const recordActions = pure
    ? false
    : resolveBooleanOption(
        argv,
        ["--record-actions"],
        ["--no-record-actions"],
        env.SANDBOX_RECORD_ACTIONS,
        true,
      );
  const trace = resolveBooleanOption(
    argv,
    ["--trace"],
    ["--no-trace"],
    env.SANDBOX_TRACE,
    !pure,
  );
  const logAllNetwork = resolveBooleanOption(
    argv,
    ["--log-all-network"],
    ["--no-log-all-network"],
    env.SANDBOX_LOG_ALL_NETWORK,
    false,
  );
  const snapshotOnNav = resolveBooleanOption(
    argv,
    ["--snapshot-on-nav"],
    ["--no-snapshot-on-nav"],
    env.SANDBOX_SNAPSHOT_ON_NAV,
    false,
  );

  const locale =
    readCliFlag(argv, "--locale") || env.BROWSER_LOCALE?.trim() || undefined;
  const timezoneId =
    readCliFlag(argv, "--timezone") ||
    env.BROWSER_TIMEZONE?.trim() ||
    undefined;

  return {
    ...(url ? { url } : {}),
    timeoutMs,
    isolated,
    loadCookies,
    saveCookies,
    fingerprint,
    sannysoft,
    pure,
    recordActions,
    trace,
    logAllNetwork,
    snapshotOnNav,
    ...(locale ? { locale } : {}),
    ...(timezoneId ? { timezoneId } : {}),
    help,
  };
}

const REDACTED_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "x-auth-token",
]);

function extractSetCookieNames(rawValue: string): string[] {
  const names: string[] = [];
  for (const line of rawValue.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0) {
      const name = trimmed.slice(0, eqIdx).trim();
      if (name && !names.includes(name)) {
        names.push(name);
      }
    }
  }
  return names;
}

/**
 * Redacts sensitive request/response headers while preserving safe cookie names
 * from `Set-Cookie` headers for debugging.
 */
export function sanitizeNetworkHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (REDACTED_HEADER_NAMES.has(lower)) {
      sanitized[lower] = "[REDACTED]";
    } else if (lower === "set-cookie") {
      const names = extractSetCookieNames(value);
      sanitized[lower] =
        names.length > 0 ? `[cookie-names: ${names.join(", ")}]` : "[REDACTED]";
    } else {
      sanitized[lower] = value;
    }
  }
  return sanitized;
}

function escapeSingleQuoted(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
}

function candidateToLocatorExpr(candidate: SelectorCandidate): string {
  const escaped = escapeSingleQuoted(candidate.value);
  switch (candidate.kind) {
    case "testId":
      return `page.getByTestId('${escaped}')`;
    case "role":
      return `page.getByRole('${escapeSingleQuoted(candidate.role || "button")}', { name: '${escaped}' })`;
    case "ariaLabel":
      return `page.getByLabel('${escaped}')`;
    case "label":
      return `page.getByLabel('${escaped}')`;
    case "placeholder":
      return `page.getByPlaceholder('${escaped}')`;
    case "id":
      return `page.locator('#${escaped}')`;
    case "name":
      return `page.locator('[name="${candidate.value.replaceAll('"', '\\"')}"]')`;
    case "text":
      return `page.getByText('${escaped}')`;
    case "css":
    default:
      return `page.locator('${escaped}')`;
  }
}

export function formatPatchrightActionLine(action: RecordedSandboxAction): string {
  if (action.type === "goto") {
    return `await page.goto('${escapeSingleQuoted(action.url)}', { waitUntil: 'domcontentloaded' });`;
  }

  const candidates = action.candidates ?? [];
  const primary = candidates[0] ?? { kind: "css" as const, value: action.tag || "body" };
  const locatorExpr = candidateToLocatorExpr(primary);
  const altComment =
    candidates.length > 1
      ? ` // alt: ${candidates
          .slice(1, 3)
          .map(candidateToLocatorExpr)
          .join(" | ")}`
      : "";

  if (action.type === "click") {
    return `await ${locatorExpr}.click();${altComment}`;
  }

  if (action.type === "change") {
    if (action.inputType === "checkbox" || action.inputType === "radio") {
      return `await ${locatorExpr}.${action.checked ? "check" : "uncheck"}();${altComment}`;
    }
    if (action.redacted) {
      return `await ${locatorExpr}.fill(process.env.SECRET_VALUE ?? ''); // [REDACTED input, length=${action.valueLength ?? 0}]${altComment}`;
    }
    if (action.tag === "select") {
      return `await ${locatorExpr}.selectOption('${escapeSingleQuoted(action.value ?? "")}');${altComment}`;
    }
    return `await ${locatorExpr}.fill('${escapeSingleQuoted(action.value ?? "")}');${altComment}`;
  }

  if (action.type === "keydown") {
    return `await page.keyboard.press('${escapeSingleQuoted(action.key || "Enter")}');`;
  }

  return `// submit observed on ${action.url} (${locatorExpr})`;
}

export function renderReproScript(
  actions: readonly RecordedSandboxAction[],
  meta: { runId: string; startUrl?: string; recordedAt: string },
): string {
  const lines: string[] = [
    `// Auto-generated by @rdartus/patchright-kit VNC sandbox`,
    `// Run ID     : ${meta.runId}`,
    `// Recorded at: ${meta.recordedAt}`,
    ...(meta.startUrl ? [`// Start URL  : ${meta.startUrl}`] : []),
    `import { StealthBrowserManager } from "@rdartus/patchright-kit";`,
    ``,
    `const browser = new StealthBrowserManager({`,
    `  profileDir: process.env.PROFILE_DIR || "./user_data",`,
    `  channel: "chrome",`,
    `  headless: process.env.PLAYWRIGHT_HEADFUL === "0",`,
    `});`,
    ``,
    `const { page } = await browser.launch();`,
    `try {`,
  ];

  for (const action of actions) {
    lines.push(`  ${formatPatchrightActionLine(action)}`);
  }

  lines.push(`} finally {`);
  lines.push(`  await browser.close();`);
  lines.push(`}`);
  lines.push(``);

  return lines.join("\n");
}

const DEFAULT_NETWORK_RESOURCE_TYPES = new Set([
  "document",
  "xhr",
  "fetch",
  "websocket",
]);

/**
 * Plain-JS init script injected only when DOM action recording is active.
 * Kept as a raw string so esbuild/tsx cannot inject `__name` helpers inside
 * browser execution context.
 */
const SANDBOX_RECORDER_INIT_SCRIPT = `(() => {
  if (window.__patchrightSandboxInstalled) return;
  window.__patchrightSandboxInstalled = true;

  const SENSITIVE_RE = /pass|pwd|secret|token|otp|totp|2fa|code|cvv|card/i;

  const isSensitive = (el) => {
    if (!el || !el.getAttribute) return false;
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (type === "password") return true;
    const hay = [
      el.getAttribute("name") || "",
      el.getAttribute("id") || "",
      el.getAttribute("autocomplete") || "",
      el.getAttribute("aria-label") || "",
      el.getAttribute("placeholder") || "",
    ].join(" ");
    return SENSITIVE_RE.test(hay);
  };

  const escapeCssIdent = (val) => {
    try {
      return window.CSS && typeof window.CSS.escape === "function"
        ? window.CSS.escape(val)
        : val.replace(/[^a-zA-Z0-9_-]/g, "\\\\$&");
    } catch {
      return val;
    }
  };

  const buildCandidates = (el) => {
    const out = [];
    if (!el || el.nodeType !== 1) return out;
    const target = el.closest("button, a, input, select, textarea, [role='button'], [data-testid]") || el;

    const testId = target.getAttribute("data-testid") || target.getAttribute("data-test-id");
    if (testId) out.push({ kind: "testId", value: testId });

    const role = target.getAttribute("role") || (target.tagName === "BUTTON" ? "button" : target.tagName === "A" ? "link" : "");
    const ariaLabel = target.getAttribute("aria-label");
    const shortText = (target.innerText || target.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60);

    if (role && (ariaLabel || shortText)) {
      out.push({ kind: "role", role, value: ariaLabel || shortText });
    }
    if (ariaLabel) {
      out.push({ kind: "ariaLabel", value: ariaLabel });
    }
    if (target.id) {
      const lbl = document.querySelector('label[for="' + escapeCssIdent(target.id) + '"]');
      const lblText = lbl ? (lbl.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60) : "";
      if (lblText) out.push({ kind: "label", value: lblText });
      out.push({ kind: "id", value: target.id });
    }
    const placeholder = target.getAttribute("placeholder");
    if (placeholder) out.push({ kind: "placeholder", value: placeholder });
    const nameAttr = target.getAttribute("name");
    if (nameAttr) out.push({ kind: "name", value: nameAttr });
    if (shortText && shortText.length <= 45 && !role) {
      out.push({ kind: "text", value: shortText });
    }

    const parts = [];
    let cur = target;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth += 1) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift("#" + escapeCssIdent(cur.id));
        break;
      }
      if (typeof cur.className === "string" && cur.className.trim()) {
        const cls = cur.className.trim().split(/\\s+/).slice(0, 2).map(escapeCssIdent).join(".");
        if (cls) part += "." + cls;
      }
      parts.unshift(part);
      cur = cur.parentElement;
    }
    if (parts.length > 0) {
      out.push({ kind: "css", value: parts.join(" > ") });
    }
    return out;
  };

  const emit = (payload) => {
    try {
      if (typeof window.__patchrightSandboxRecord === "function") {
        window.__patchrightSandboxRecord(payload);
      }
    } catch {
      // Ignore bridge errors during unload
    }
  };

  document.addEventListener("click", (event) => {
    const el = event.target;
    if (!el || el.nodeType !== 1) return;
    const rect = el.getBoundingClientRect();
    emit({
      type: "click",
      url: location.href,
      tag: el.tagName.toLowerCase(),
      inputType: el.getAttribute("type") || undefined,
      box: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      candidates: buildCandidates(el),
    });
  }, true);

  document.addEventListener("change", (event) => {
    const el = event.target;
    if (!el || el.nodeType !== 1) return;
    const tag = el.tagName.toLowerCase();
    const inputType = (el.getAttribute("type") || "").toLowerCase();
    const sensitive = isSensitive(el);
    const val = typeof el.value === "string" ? el.value : "";
    emit({
      type: "change",
      url: location.href,
      tag,
      inputType: inputType || undefined,
      ...(inputType === "checkbox" || inputType === "radio" ? { checked: Boolean(el.checked) } : {}),
      ...(sensitive
        ? { redacted: true, valueLength: val.length }
        : { value: val.slice(0, 200) }),
      candidates: buildCandidates(el),
    });
  }, true);

  document.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === "Escape" || event.key === "Tab") {
      const el = event.target;
      emit({
        type: "keydown",
        url: location.href,
        key: event.key,
        tag: el && el.tagName ? el.tagName.toLowerCase() : undefined,
        candidates: el && el.nodeType === 1 ? buildCandidates(el) : [],
      });
    }
  }, true);

  document.addEventListener("submit", (event) => {
    const el = event.target;
    emit({
      type: "submit",
      url: location.href,
      tag: el && el.tagName ? el.tagName.toLowerCase() : "form",
      candidates: el && el.nodeType === 1 ? buildCandidates(el) : [],
    });
  }, true);
})();`;

export async function runVncSandbox(
  options: RunVncSandboxOptions,
): Promise<VncSandboxResult> {
  const { runtime, sandbox } = options;
  const runId = options.runId ?? createRunId();
  const appName = options.appName ?? "patchright-sandbox";
  const resolvedAngle = await resolveAngleBackend(runtime.angleBackend);
  const logger = new StructuredLogger({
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
  logger.registerSecret(process.env.REMOTE_UI_PASSWORD);

  const diagnostics = new DiagnosticsCollector(
    runtime.artifactsDir,
    runId,
    logger,
  );
  mkdirSync(diagnostics.runDir, { recursive: true });
  const networkFile = path.join(diagnostics.runDir, "network.jsonl");
  const reproFile = path.join(diagnostics.runDir, "repro.patchright.ts");
  const fingerprintFile = path.join(diagnostics.runDir, "fingerprint.json");

  let effectiveProfileDir = runtime.profileDir;
  let tempProfileDir: string | undefined;
  if (sandbox.isolated) {
    tempProfileDir = await mkdtemp(
      path.join(os.tmpdir(), `${appName}-sandbox-`),
    );
    effectiveProfileDir = tempProfileDir;
  }

  const locale = sandbox.locale ?? runtime.locale;
  const timezoneId = sandbox.timezoneId ?? runtime.timezoneId;

  const browserManager = new StealthBrowserManager({
    profileDir: effectiveProfileDir,
    channel: "chrome",
    headless: false,
    locale,
    acceptLanguages: runtime.acceptLanguages,
    timezoneId,
    viewport: null,
    windowSize: options.windowSize ?? DEFAULT_VIEWPORT,
    gpuMode: runtime.gpuMode,
    angleBackend: resolvedAngle.backend,
    useDevShm: runtime.useDevShm,
  });

  const actions: RecordedSandboxAction[] = [];
  const lastNavByTab = new Map<number, string>();
  const latestDocHeadersByTab = new Map<number, Record<string, string>>();
  const reqTimings = new WeakMap<Request, number>();
  const tabDetachers = new Map<Page, () => void>();
  let nextTabId = 1;
  let networkEntries = 0;
  let fingerprintWritten = false;
  let reproWritten = false;
  let traceFile: string | undefined;
  let stopRequested = false;
  let exitReason: VncSandboxResult["exitReason"] = "closed";
  let activePage: Page | null = null;
  let flushTimer: NodeJS.Timeout | undefined;

  const appendNetworkLine = (entry: Record<string, unknown>): void => {
    networkEntries += 1;
    try {
      appendFileSync(networkFile, `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      // Ignore write failures on shutdown
    }
  };

  const flushRepro = async (): Promise<void> => {
    if (actions.length === 0) {
      return;
    }
    await writeFileAtomic(
      reproFile,
      renderReproScript(actions, {
        runId,
        startUrl: sandbox.url,
        recordedAt: new Date().toISOString(),
      }),
    );
    reproWritten = true;
  };

  const requestStop = (reason: VncSandboxResult["exitReason"]): void => {
    if (!stopRequested) {
      stopRequested = true;
      exitReason = reason;
    }
  };

  const onSigint = (): void => requestStop("signal");
  const onSigterm = (): void => requestStop("signal");
  const onAbort = (): void => requestStop("abort");

  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const { context, page: initialPage } = await browserManager.launch();
  activePage = initialPage;

  const runSnapshotAction = async (label = "manual_snapshot"): Promise<void> => {
    const target = activePage && !activePage.isClosed() ? activePage : null;
    if (!target) {
      logger.warn("SANDBOX_SNAPSHOT", "No active open page to snapshot");
      return;
    }
    const artifacts = await diagnostics.captureBundle(target, label, {
      includeCdpA11y: true,
    });
    logger.info("SANDBOX_SNAPSHOT", `Captured diagnostic bundle (${label})`, {
      url: target.url(),
      artifacts,
    });
  };

  const runFingerprintAction = async (): Promise<void> => {
    const target = activePage && !activePage.isClosed() ? activePage : null;
    if (!target) {
      logger.warn("FINGERPRINT_AUDIT", "No active open page to audit");
      return;
    }
    const tabId = pageTabIds.get(target);
    const observedHeaders =
      tabId !== undefined ? latestDocHeadersByTab.get(tabId) : undefined;
    const report = await collectBrowserFingerprint(target, {
      observedHeaders,
      logger,
      outputPath: fingerprintFile,
    });
    fingerprintWritten = true;
    process.stdout.write(`\n${formatFingerprintReport(report)}\n\n`);
  };

  const onSigusr1 = (): void => {
    void runSnapshotAction("sigusr1_snapshot").catch((error) => {
      logger.warn("SANDBOX_SNAPSHOT", "SIGUSR1 snapshot failed", {
        data: { error: error instanceof Error ? error.message : String(error) },
      });
    });
  };
  process.on("SIGUSR1", onSigusr1);

  const pageTabIds = new WeakMap<Page, number>();

  const attachTab = (tab: Page): void => {
    if (tabDetachers.has(tab)) {
      return;
    }
    const tabId = nextTabId;
    nextTabId += 1;
    pageTabIds.set(tab, tabId);
    activePage = tab;

    const detachPageEvents = attachPageEvents(tab, logger);

    const onRequest = (req: Request): void => {
      reqTimings.set(req, Date.now());
      const resourceType = req.resourceType();
      const headers = req.headers();
      if (resourceType === "document" && req.frame() === tab.mainFrame()) {
        latestDocHeadersByTab.set(
          tabId,
          pickObservedFingerprintHeaders(headers),
        );
      }
      if (!sandbox.logAllNetwork && !DEFAULT_NETWORK_RESOURCE_TYPES.has(resourceType)) {
        return;
      }
      appendNetworkLine({
        timestamp: new Date().toISOString(),
        phase: "request",
        tab_id: tabId,
        method: req.method(),
        url: req.url(),
        resource_type: resourceType,
        redirected_from: req.redirectedFrom()?.url(),
        headers: sanitizeNetworkHeaders(headers),
      });
    };

    const onResponse = (res: Response): void => {
      const req = res.request();
      const status = res.status();
      const resourceType = req.resourceType();
      const interesting =
        sandbox.logAllNetwork ||
        DEFAULT_NETWORK_RESOURCE_TYPES.has(resourceType) ||
        status >= 400;
      if (!interesting) {
        return;
      }
      const started = reqTimings.get(req);
      const resHeaders = res.headers();
      appendNetworkLine({
        timestamp: new Date().toISOString(),
        phase: "response",
        tab_id: tabId,
        method: req.method(),
        url: res.url(),
        resource_type: resourceType,
        status,
        duration_ms: started !== undefined ? Date.now() - started : undefined,
        content_type: resHeaders["content-type"],
        headers: sanitizeNetworkHeaders(resHeaders),
      });
    };

    const onRequestFailed = (req: Request): void => {
      const started = reqTimings.get(req);
      appendNetworkLine({
        timestamp: new Date().toISOString(),
        phase: "failed",
        tab_id: tabId,
        method: req.method(),
        url: req.url(),
        resource_type: req.resourceType(),
        duration_ms: started !== undefined ? Date.now() - started : undefined,
        failure: req.failure()?.errorText ?? "unknown",
      });
    };

    const onFrameNavigated = (frame: unknown): void => {
      if (frame !== tab.mainFrame()) {
        return;
      }
      const url = tab.url();
      if (!url || url === "about:blank" || lastNavByTab.get(tabId) === url) {
        return;
      }
      lastNavByTab.set(tabId, url);
      activePage = tab;
      logger.info("SANDBOX_NAV", `Navigated to ${url}`, {
        url,
        data: { tab_id: tabId },
      });
      actions.push({
        timestamp: new Date().toISOString(),
        tabId,
        type: "goto",
        url,
      });

      void detectHumanIntervention(tab, undefined, 400)
        .then((check) => {
          if (check.needed) {
            logger.warn(
              "SANDBOX_CHALLENGE_DETECTED",
              `Anti-bot challenge detected (${check.selectorText ?? "challenge"})`,
              { url, data: { tab_id: tabId } },
            );
          }
        })
        .catch(() => undefined);

      if (sandbox.snapshotOnNav) {
        void diagnostics
          .captureBundle(tab, `nav_${actions.length}`)
          .catch(() => undefined);
      }
    };

    const onDialog = (dialog: { type: () => string; message: () => string }): void => {
      logger.info("SANDBOX_DIALOG", `${dialog.type()}: ${dialog.message()}`, {
        url: tab.url(),
        data: { tab_id: tabId, dialog_type: dialog.type() },
      });
    };

    const onDownload = (download: { suggestedFilename: () => string; url: () => string }): void => {
      logger.info(
        "SANDBOX_DOWNLOAD",
        `Download started: ${download.suggestedFilename()}`,
        {
          url: download.url(),
          data: { tab_id: tabId, filename: download.suggestedFilename() },
        },
      );
    };

    const onClose = (): void => {
      const remaining = context.pages().filter((p) => !p.isClosed());
      if (activePage === tab) {
        activePage = remaining[remaining.length - 1] ?? null;
      }
      detach();
    };

    tab.on("request", onRequest);
    tab.on("response", onResponse);
    tab.on("requestfailed", onRequestFailed);
    tab.on("framenavigated", onFrameNavigated);
    tab.on("dialog", onDialog);
    tab.on("download", onDownload);
    tab.on("close", onClose);

    const detach = (): void => {
      tab.off("request", onRequest);
      tab.off("response", onResponse);
      tab.off("requestfailed", onRequestFailed);
      tab.off("framenavigated", onFrameNavigated);
      tab.off("dialog", onDialog);
      tab.off("download", onDownload);
      tab.off("close", onClose);
      detachPageEvents();
      tabDetachers.delete(tab);
    };

    tabDetachers.set(tab, detach);
  };

  let rl: readline.Interface | undefined;

  try {
    if (sandbox.trace) {
      await diagnostics.startTracing(context);
    }

    if (sandbox.recordActions && !sandbox.pure) {
      await context.exposeBinding(
        "__patchrightSandboxRecord",
        (source, rawPayload: unknown) => {
          if (!rawPayload || typeof rawPayload !== "object") {
            return;
          }
          const payload = rawPayload as Omit<
            RecordedSandboxAction,
            "timestamp" | "tabId"
          >;
          const tabId = pageTabIds.get(source.page) ?? 0;
          const action: RecordedSandboxAction = {
            timestamp: new Date().toISOString(),
            tabId,
            type: payload.type,
            url: payload.url || source.page.url(),
            ...(payload.tag ? { tag: payload.tag } : {}),
            ...(payload.inputType ? { inputType: payload.inputType } : {}),
            ...(payload.key ? { key: payload.key } : {}),
            ...(payload.checked !== undefined ? { checked: payload.checked } : {}),
            ...(payload.redacted
              ? { redacted: true, valueLength: payload.valueLength ?? 0 }
              : payload.value !== undefined
                ? { value: payload.value }
                : {}),
            ...(payload.box ? { box: payload.box } : {}),
            ...(payload.candidates ? { candidates: payload.candidates } : {}),
          };
          actions.push(action);
          logger.info(
            "SANDBOX_USER_ACTION",
            formatPatchrightActionLine(action),
            {
              url: action.url,
              data: {
                tab_id: tabId,
                action_type: action.type,
                tag: action.tag,
                redacted: action.redacted ?? false,
                candidates: action.candidates,
              },
            },
          );
        },
      );
      await context.addInitScript(SANDBOX_RECORDER_INIT_SCRIPT);
    }

    for (const existing of context.pages()) {
      attachTab(existing);
    }
    context.on("page", attachTab);

    if (sandbox.loadCookies) {
      await loadSessionCookies(context, {
        filePath: runtime.sessionCookiesFile,
        base64: runtime.sessionCookiesB64?.reveal(),
        logger,
      });
    }

    if (sandbox.url) {
      await initialPage.goto(sandbox.url, { waitUntil: "domcontentloaded" });
    }

    if (sandbox.sannysoft) {
      await runSannysoftCheck(initialPage, logger, {
        diagnostics,
        captureOnWarn: true,
        alwaysCapture: true,
      });
    }

    if (sandbox.fingerprint) {
      await runFingerprintAction();
    }

    flushTimer = setInterval(() => {
      void flushRepro().catch(() => undefined);
    }, 5_000);
    flushTimer.unref();

    logger.event({
      step: "SANDBOX_READY",
      status: "START",
      url: initialPage.url(),
      message:
        `VNC sandbox ready (${runtime.remoteUiUrl}). ` +
        `Commands: s=snapshot, f=fingerprint, c=save-cookies, g <url>=goto, r=flush-repro, q=quit (or send SIGUSR1 for snapshot).`,
      data: {
        app_name: appName,
        remote_ui_url: runtime.remoteUiUrl,
        artifacts_dir: diagnostics.runDir,
        events_file: logger.eventsFilePath,
        network_file: networkFile,
        profile_dir: effectiveProfileDir,
        isolated: sandbox.isolated,
        pure: sandbox.pure,
        record_actions: sandbox.recordActions && !sandbox.pure,
        trace_enabled: sandbox.trace,
        log_all_network: sandbox.logAllNetwork,
        gpu_mode: runtime.gpuMode,
        angle_backend: resolvedAngle.backend,
        angle_backend_source: resolvedAngle.source,
        locale,
        timezone_id: timezoneId,
        timeout_ms: sandbox.timeoutMs,
      },
    });

    if (process.stdin.isTTY) {
      rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        prompt: "sandbox> ",
      });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) {
          return;
        }
        const [cmd, ...rest] = trimmed.split(/\s+/);
        const lower = cmd.toLowerCase();
        if (lower === "q" || lower === "quit" || lower === "exit") {
          requestStop("quit");
        } else if (lower === "s" || lower === "snapshot") {
          void runSnapshotAction("manual_snapshot").catch((err) => {
            logger.warn("SANDBOX_SNAPSHOT", String(err));
          });
        } else if (lower === "f" || lower === "fingerprint") {
          void runFingerprintAction().catch((err) => {
            logger.warn("FINGERPRINT_AUDIT", String(err));
          });
        } else if (lower === "c" || lower === "cookies") {
          void saveCookiesToFile(
            context,
            runtime.sessionCookiesFile,
            logger,
            {
              mergeWithExisting: true,
              pruneExpired: true,
              ownerUid: runtime.cookieOwnerUid,
              ownerGid: runtime.cookieOwnerGid,
            },
          ).catch((err) => {
            logger.warn("AUTH_COOKIES_SAVE_WARN", String(err));
          });
        } else if (lower === "r" || lower === "repro") {
          void flushRepro()
            .then(() => {
              logger.info("SANDBOX_REPRO_FLUSH", `Saved ${actions.length} action(s) to ${reproFile}`);
            })
            .catch((err) => logger.warn("SANDBOX_REPRO_FLUSH", String(err)));
        } else if (lower === "g" || lower === "goto") {
          const targetUrl = rest.join(" ");
          if (!targetUrl || !activePage || activePage.isClosed()) {
            logger.warn("SANDBOX_CMD", "Usage: g <https://...>");
          } else {
            try {
              const valid = validateHttpUrl(targetUrl);
              void activePage.goto(valid, { waitUntil: "domcontentloaded" }).catch((err) => {
                logger.warn("SANDBOX_CMD", `Navigation failed: ${String(err)}`);
              });
            } catch (err) {
              logger.warn("SANDBOX_CMD", String(err));
            }
          }
        } else {
          logger.info(
            "SANDBOX_CMD",
            "Unknown command. Available: s|snapshot, f|fingerprint, c|cookies, g <url>, r|repro, q|quit",
          );
        }
      });
    }

    const deadline =
      sandbox.timeoutMs > 0 ? Date.now() + sandbox.timeoutMs : undefined;

    while (!stopRequested) {
      if (deadline !== undefined && Date.now() >= deadline) {
        exitReason = "timeout";
        break;
      }
      const openPages = context.pages().filter((p) => !p.isClosed());
      if (openPages.length === 0) {
        exitReason = "closed";
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }

    if (sandbox.saveCookies && context.pages().some((p) => !p.isClosed())) {
      await saveCookiesToFile(context, runtime.sessionCookiesFile, logger, {
        mergeWithExisting: true,
        pruneExpired: true,
        ownerUid: runtime.cookieOwnerUid,
        ownerGid: runtime.cookieOwnerGid,
      }).catch((err) => {
        logger.warn("AUTH_COOKIES_SAVE_WARN", "Failed to save sandbox cookies", {
          data: { error: err instanceof Error ? err.message : String(err) },
        });
      });
    }
  } finally {
    if (flushTimer) {
      clearInterval(flushTimer);
    }
    rl?.close();
    context.off("page", attachTab);
    for (const detach of [...tabDetachers.values()]) {
      detach();
    }
    await flushRepro().catch(() => undefined);
    if (sandbox.trace) {
      traceFile = await diagnostics.stopTracing(context, true);
    }
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
    process.removeListener("SIGUSR1", onSigusr1);
    options.signal?.removeEventListener("abort", onAbort);

    await browserManager.close();
    if (tempProfileDir) {
      await rm(tempProfileDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }

    logger.event({
      step: "SANDBOX_COMPLETE",
      status: "SUCCESS",
      message: `VNC sandbox ended (${exitReason}) — ${actions.length} action(s), ${networkEntries} network record(s)`,
      data: {
        exit_reason: exitReason,
        actions_recorded: actions.length,
        network_entries: networkEntries,
        events_file: logger.eventsFilePath,
        network_file: networkFile,
        ...(reproWritten ? { repro_file: reproFile } : {}),
        ...(fingerprintWritten ? { fingerprint_file: fingerprintFile } : {}),
        ...(traceFile ? { trace_file: traceFile } : {}),
      },
    });
  }

  return {
    runId,
    runDir: diagnostics.runDir,
    eventsFile: logger.eventsFilePath,
    networkFile,
    ...(reproWritten ? { reproFile } : {}),
    ...(fingerprintWritten ? { fingerprintFile } : {}),
    ...(traceFile ? { traceFile } : {}),
    actionsRecorded: actions.length,
    networkEntries,
    exitReason,
  };
}
