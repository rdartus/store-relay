import { readFile } from "node:fs/promises";
import path from "node:path";
import { inspect } from "node:util";

export type GpuMode = "hardware" | "auto" | "software";
export type ConcreteAngleBackend = "gl-egl" | "vulkan" | "gl" | "swiftshader";
export type AngleBackend = "auto" | ConcreteAngleBackend;
export type LogLevel = "info" | "debug" | "trace";

const REDACTED_VALUE = "[REDACTED]";

/**
 * Wrapper ensuring credentials and secrets are never accidentally printed
 * via logs, JSON serialization, or util.inspect().
 */
export class SecretValue {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return REDACTED_VALUE;
  }

  toJSON(): string {
    return REDACTED_VALUE;
  }

  [inspect.custom](): string {
    return REDACTED_VALUE;
  }
}

export interface CoreRuntimeConfig {
  profileDir: string;
  sessionCookiesFile: string;
  sessionCookiesB64?: SecretValue;
  cookieOwnerUid?: number;
  cookieOwnerGid?: number;
  sessionInitTimeoutMs: number;
  sessionResetProfile: boolean;
  artifactsDir: string;
  artifactsRetentionRuns: number;
  headful: boolean;
  gpuMode: GpuMode;
  angleBackend: AngleBackend;
  useDevShm: boolean;
  humanize: boolean;
  runSannysoftCheck: boolean;
  traceEnabled: boolean;
  dryRun: boolean;
  logLevel: LogLevel;
  startupJitterMaxMs: number;
  remoteUiEnabled: boolean;
  remoteUiPort: number;
  remoteUiUrl: string;
  humanInterventionTimeoutMs: number;
  notifyWebhookUrl?: string;
  locale: string;
  acceptLanguages?: string[];
  timezoneId: string;
}

export function parseAcceptLanguagesEnv(
  value: string | undefined,
): string[] | undefined {
  if (value === undefined || value.trim() === "") {
    return undefined;
  }
  const items = value
    .split(",")
    .map((item) => item.trim().split(";")[0].trim())
    .filter((item) => item.length > 0);
  if (items.length === 0) {
    return undefined;
  }
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const item of items) {
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(item);
    }
  }
  return deduped;
}

export function parseBooleanEnv(
  value: string | undefined,
  defaultValue: boolean,
): boolean {
  if (value === undefined || value.trim() === "") {
    return defaultValue;
  }

  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }

  throw new Error(`Invalid boolean env value: "${value}"`);
}

export function parseDurationMs(
  value: string | undefined,
  defaultMs: number,
): number {
  if (value === undefined || value.trim() === "") {
    return defaultMs;
  }

  const trimmed = value.trim();
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid duration "${value}" (expected integer ms or suffix ms/s/m/h)`,
    );
  }

  const amount = Number(match[1]);
  const unit = (match[2] ?? "ms").toLowerCase();

  let multiplier = 1;
  switch (unit) {
    case "ms":
      multiplier = 1;
      break;
    case "s":
      multiplier = 1_000;
      break;
    case "m":
      multiplier = 60_000;
      break;
    case "h":
      multiplier = 3_600_000;
      break;
    default:
      throw new Error(`Unsupported duration unit "${unit}" in "${value}"`);
  }

  const result = Math.round(amount * multiplier);
  if (!Number.isFinite(result) || result < 0) {
    throw new Error(`Duration must be a non-negative finite number: "${value}"`);
  }
  return result;
}

export function parsePositiveIntEnv(
  value: string | undefined,
  defaultValue: number,
  name: string,
): number {
  if (value === undefined || value.trim() === "") {
    return defaultValue;
  }

  const parsed = Number(value.trim());
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid integer for ${name}: "${value}" (expected >= 1)`);
  }
  return parsed;
}

export function parseGpuMode(value: string | undefined): GpuMode {
  if (value === undefined || value.trim() === "") {
    return "hardware";
  }
  const normalized = value.trim().toLowerCase();
  if (
    normalized === "hardware" ||
    normalized === "auto" ||
    normalized === "software"
  ) {
    return normalized;
  }
  throw new Error(
    `Invalid BROWSER_GPU_MODE "${value}" (expected: hardware, auto, software)`,
  );
}

export function parseAngleBackend(value: string | undefined): AngleBackend {
  if (value === undefined || value.trim() === "") {
    return "auto";
  }
  const normalized = value.trim().toLowerCase();
  if (
    normalized === "auto" ||
    normalized === "gl-egl" ||
    normalized === "vulkan" ||
    normalized === "gl" ||
    normalized === "swiftshader"
  ) {
    return normalized;
  }
  throw new Error(
    `Invalid BROWSER_ANGLE_BACKEND "${value}" (expected: auto, gl-egl, vulkan, gl, swiftshader)`,
  );
}

export function parseLogLevel(value: string | undefined): LogLevel {
  if (value === undefined || value.trim() === "") {
    return "info";
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "info" || normalized === "debug" || normalized === "trace") {
    return normalized;
  }
  throw new Error(
    `Invalid LOG_LEVEL "${value}" (expected: info, debug, trace)`,
  );
}

export async function loadJsonConfig<T>(
  candidatePaths: string[],
  validate: (raw: unknown) => T,
): Promise<{ path: string; data: T } | null> {
  for (const configPath of candidatePaths) {
    let rawContent: string;
    try {
      rawContent = await readFile(configPath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        continue;
      }
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawContent);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new SyntaxError(`Invalid JSON in "${configPath}": ${detail}`);
    }
    const data = validate(parsed);
    return { path: configPath, data };
  }

  return null;
}

function parseOptionalUidGid(
  value: string | undefined,
  name: string,
): number | undefined {
  if (value === undefined || value.trim() === "") {
    return undefined;
  }
  const parsed = Number(value.trim());
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid ${name}: "${value}" (expected integer >= 0)`);
  }
  return parsed;
}

export function loadCoreRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
): CoreRuntimeConfig {
  const profileDir = env.PROFILE_DIR?.trim() || "./user_data";
  const remoteUiEnabled = parseBooleanEnv(env.REMOTE_UI_ENABLED, false);
  const remoteUiPort = parsePositiveIntEnv(
    env.REMOTE_UI_PORT,
    6080,
    "REMOTE_UI_PORT",
  );
  const defaultRemoteUiUrl = `http://127.0.0.1:${remoteUiPort}/vnc.html?autoconnect=true&resize=scale`;
  const notifyWebhookUrl = env.NOTIFY_WEBHOOK_URL?.trim() || undefined;
  const rawCookiesB64 = env.SESSION_COOKIES_B64?.trim();
  const logLevel = parseLogLevel(env.LOG_LEVEL);
  const traceEnabled = parseBooleanEnv(
    env.TRACE_ENABLED,
    logLevel !== "info",
  );

  return {
    profileDir,
    sessionCookiesFile:
      env.SESSION_COOKIES_FILE?.trim() || "./secrets/cookies.json",
    sessionCookiesB64: rawCookiesB64 ? new SecretValue(rawCookiesB64) : undefined,
    cookieOwnerUid: parseOptionalUidGid(env.COOKIE_OWNER_UID, "COOKIE_OWNER_UID"),
    cookieOwnerGid: parseOptionalUidGid(env.COOKIE_OWNER_GID, "COOKIE_OWNER_GID"),
    sessionInitTimeoutMs: parseDurationMs(env.SESSION_INIT_TIMEOUT, 600_000),
    sessionResetProfile: parseBooleanEnv(env.SESSION_RESET_PROFILE, false),
    artifactsDir: env.ARTIFACTS_DIR?.trim() || "./artifacts",
    artifactsRetentionRuns: parsePositiveIntEnv(
      env.ARTIFACTS_RETENTION_RUNS,
      20,
      "ARTIFACTS_RETENTION_RUNS",
    ),
    headful: parseBooleanEnv(env.PLAYWRIGHT_HEADFUL, true),
    gpuMode: parseGpuMode(env.BROWSER_GPU_MODE),
    angleBackend: parseAngleBackend(env.BROWSER_ANGLE_BACKEND),
    useDevShm: parseBooleanEnv(env.USE_DEV_SHM, true),
    humanize: parseBooleanEnv(env.HUMANIZE, true),
    runSannysoftCheck: parseBooleanEnv(env.RUN_SANNYSOFT_CHECK, false),
    traceEnabled,
    dryRun: parseBooleanEnv(env.DRY_RUN, true),
    logLevel,
    startupJitterMaxMs: parseDurationMs(env.STARTUP_JITTER_MAX, 0),
    remoteUiEnabled,
    remoteUiPort,
    remoteUiUrl: env.REMOTE_UI_PUBLIC_URL?.trim() || defaultRemoteUiUrl,
    humanInterventionTimeoutMs: parseDurationMs(
      env.HUMAN_INTERVENTION_TIMEOUT,
      remoteUiEnabled ? 300_000 : 0,
    ),
    notifyWebhookUrl,
    locale: env.BROWSER_LOCALE?.trim() || "fr-FR",
    acceptLanguages: parseAcceptLanguagesEnv(env.BROWSER_ACCEPT_LANGUAGES),
    timezoneId: env.BROWSER_TIMEZONE?.trim() || env.TZ?.trim() || "Europe/Paris",
  };
}
