import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "patchright";
import type {
  AngleBackend,
  ConcreteAngleBackend,
  GpuMode,
} from "./config.js";
import { writeFileAtomic } from "./fs.js";
import { hasAccessibleRenderNode, resolveAngleBackend } from "./gpu.js";

const CHROMIUM_LOCK_FILES = [
  "SingletonLock",
  "SingletonCookie",
  "SingletonSocket",
] as const;

/**
 * Removes stale Chromium singleton lock files/symlinks left behind when a
 * container exits abruptly, preventing relaunch hangs on persistent profiles.
 */
export async function cleanStaleChromiumLocks(profileDir: string): Promise<void> {
  await Promise.all(
    CHROMIUM_LOCK_FILES.map((name) =>
      rm(path.join(profileDir, name), { force: true }).catch(() => undefined),
    ),
  );
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface ViewportVariance {
  width?: number;
  height?: number;
}

export interface BrowserContextOptions {
  profileDir: string;
  channel?: string;
  headless?: boolean;
  locale?: string;
  acceptLanguages?: string[];
  timezoneId?: string;
  viewport?: ViewportSize | null;
  viewportVariance?: ViewportVariance;
  windowSize?: ViewportSize;
  gpuMode?: GpuMode;
  angleBackend?: AngleBackend;
  useDevShm?: boolean;
  actionTimeoutMs?: number;
  navigationTimeoutMs?: number;
  extraArgs?: string[];
}

export const DEFAULT_VIEWPORT: ViewportSize = {
  width: 1920,
  height: 1080,
};

/**
 * Builds a realistic ordered Accept-Language list from a primary BCP-47 locale.
 * Examples:
 * - "fr-FR" -> ["fr-FR", "fr", "en-US", "en"]
 * - "en-US" -> ["en-US", "en"]
 * - "en"    -> ["en-US", "en"]
 * - "de-DE" -> ["de-DE", "de", "en-US", "en"]
 */
export function buildDefaultAcceptLanguages(locale: string): string[] {
  const normalized = locale.trim() || "en-US";
  const primary = normalized.split(/[-_]/)[0].toLowerCase();
  const candidates: string[] = [];

  if (primary === "en" && normalized.toLowerCase() === "en") {
    candidates.push("en-US", "en");
  } else {
    candidates.push(normalized);
    if (primary && primary !== normalized.toLowerCase()) {
      candidates.push(primary);
    }
    if (primary !== "en") {
      candidates.push("en-US", "en");
    }
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const tag of candidates) {
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(tag);
    }
  }
  return result;
}

/**
 * Removes Patchright's unconditional `--disable-dev-shm-usage` default switch
 * when `useDevShm` is true so containers with a sized `/dev/shm` use it natively.
 */
export function buildIgnoreDefaultArgs(useDevShm: boolean): string[] {
  return useDevShm ? ["--disable-dev-shm-usage"] : [];
}

/**
 * Converts a BCP-47 locale (e.g. "fr-FR") to a POSIX UTF-8 locale ("fr_FR.UTF-8").
 */
export function toPosixUtf8Locale(locale: string): string {
  const cleaned = locale.trim();
  if (!cleaned) {
    return "en_US.UTF-8";
  }
  if (cleaned.includes(".UTF-8") || cleaned.includes(".utf8")) {
    return cleaned.replace("-", "_");
  }
  const parts = cleaned.split(/[-_]/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0].toLowerCase()}_${parts[1].toUpperCase()}.UTF-8`;
  }
  const lang = parts[0].toLowerCase();
  const defaultRegion = lang === "en" ? "US" : lang.toUpperCase();
  return `${lang}_${defaultRegion}.UTF-8`;
}

/**
 * Seeds `intl.accept_languages` in `<profileDir>/Default/Preferences` so Chrome
 * exposes realistic `navigator.languages` and weighted HTTP `Accept-Language`
 * headers natively without CDP `Emulation.setUserAgentOverride` collapsing them
 * to a single language entry.
 */
export async function seedProfileLanguagePreferences(
  profileDir: string,
  acceptLanguages: readonly string[],
): Promise<void> {
  const normalized = acceptLanguages
    .map((lang) => lang.trim())
    .filter((lang) => lang.length > 0);
  if (normalized.length === 0) {
    return;
  }

  const desiredValue = normalized.join(",");
  const defaultDir = path.join(profileDir, "Default");
  const prefsPath = path.join(defaultDir, "Preferences");
  await mkdir(defaultDir, { recursive: true });

  let prefs: Record<string, unknown> = {};
  let fileExisted = false;

  try {
    const raw = await readFile(prefsPath, "utf8");
    fileExisted = true;
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }
    prefs = parsed as Record<string, unknown>;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      // Never overwrite or corrupt a malformed existing Preferences file.
      return;
    }
  }

  const existingIntl =
    prefs.intl !== null &&
    typeof prefs.intl === "object" &&
    !Array.isArray(prefs.intl)
      ? (prefs.intl as Record<string, unknown>)
      : {};

  if (fileExisted && existingIntl.accept_languages === desiredValue) {
    return;
  }

  prefs.intl = {
    ...existingIntl,
    accept_languages: desiredValue,
  };

  await writeFileAtomic(prefsPath, JSON.stringify(prefs), { mode: 0o600 });
}

const DEFAULT_VAAPI_ENABLE_FEATURES =
  "--enable-features=CDPScreenshotNewSurface,VaapiVideoDecoder,VaapiVideoEncoder,VaapiIgnoreDriverChecks";

/**
 * Pure helper building Chromium launch flags aligned with automate-wx:origin/playright.
 */
export function buildChromiumArgs(options: {
  gpuMode: GpuMode;
  angleBackend?: ConcreteAngleBackend;
  hardwareAvailable?: boolean;
  useDevShm: boolean;
  windowSize?: ViewportSize;
  locale?: string;
  extraArgs?: string[];
}): string[] {
  const args: string[] = [];
  const angleBackend = options.angleBackend ?? "gl-egl";
  const extraArgs = options.extraArgs ?? [];

  if (options.gpuMode === "hardware") {
    args.push(
      "--ignore-gpu-blocklist",
      "--enable-gpu-rasterization",
      "--enable-webgl",
      "--enable-zero-copy",
      DEFAULT_VAAPI_ENABLE_FEATURES,
      "--use-gl=angle",
      `--use-angle=${angleBackend}`,
    );
    if (options.hardwareAvailable !== false) {
      args.push("--disable-software-rasterizer");
    }
  } else if (options.gpuMode === "auto") {
    args.push(
      "--ignore-gpu-blocklist",
      "--enable-gpu-rasterization",
      "--enable-webgl",
    );
    if (options.hardwareAvailable === true) {
      args.push(
        "--enable-zero-copy",
        DEFAULT_VAAPI_ENABLE_FEATURES,
        "--use-gl=angle",
        `--use-angle=${angleBackend}`,
      );
    }
  }

  if (!options.useDevShm) {
    args.push("--disable-dev-shm-usage");
  }

  if (options.windowSize) {
    const w = Math.max(800, Math.round(options.windowSize.width));
    const h = Math.max(600, Math.round(options.windowSize.height));
    args.push(`--window-size=${w},${h}`);
    if (!extraArgs.some((arg) => arg.startsWith("--window-position="))) {
      args.push("--window-position=0,0");
    }
  }

  if (
    options.locale &&
    options.locale.trim().length > 0 &&
    !extraArgs.some((arg) => arg.startsWith("--lang="))
  ) {
    args.push(`--lang=${options.locale.trim()}`);
  }

  args.push("--no-sandbox");

  if (extraArgs.length > 0) {
    args.push(...extraArgs);
  }

  return args;
}

/**
 * Applies optional bounded variance around a base viewport size.
 */
export function computeViewport(
  base: ViewportSize,
  variance?: ViewportVariance,
  rng: () => number = Math.random,
): ViewportSize {
  const deltaW = variance?.width
    ? Math.round((rng() * 2 - 1) * Math.abs(variance.width))
    : 0;
  const deltaH = variance?.height
    ? Math.round((rng() * 2 - 1) * Math.abs(variance.height))
    : 0;

  return {
    width: Math.max(800, base.width + deltaW),
    height: Math.max(600, base.height + deltaH),
  };
}

/**
 * Launches a persistent Patchright Chrome context (cookies, cache, localStorage).
 * Patchright natively patches CDP Runtime.enable leaks and navigator.webdriver.
 */
export async function createStealthContext(
  options: BrowserContextOptions,
): Promise<BrowserContext> {
  await mkdir(options.profileDir, { recursive: true });
  await cleanStaleChromiumLocks(options.profileDir);

  const gpuMode = options.gpuMode ?? "hardware";
  const useDevShm = options.useDevShm ?? true;
  const headless = options.headless ?? false;
  const locale = options.locale?.trim() || "fr-FR";
  const acceptLanguages =
    options.acceptLanguages && options.acceptLanguages.length > 0
      ? options.acceptLanguages
      : buildDefaultAcceptLanguages(locale);
  const timezoneId = options.timezoneId?.trim() || "Europe/Paris";

  await seedProfileLanguagePreferences(options.profileDir, acceptLanguages);

  let viewport: ViewportSize | null;
  if (options.viewport === null) {
    viewport = null;
  } else if (options.viewport === undefined) {
    viewport = headless ? DEFAULT_VIEWPORT : null;
  } else {
    viewport = computeViewport(options.viewport, options.viewportVariance);
  }
  const [resolvedAngle, hardwareAvailable] = await Promise.all([
    resolveAngleBackend(options.angleBackend ?? "auto"),
    hasAccessibleRenderNode(),
  ]);
  const args = buildChromiumArgs({
    gpuMode,
    angleBackend: resolvedAngle.backend,
    hardwareAvailable,
    useDevShm,
    windowSize:
      viewport === null ? (options.windowSize ?? DEFAULT_VIEWPORT) : undefined,
    locale,
    extraArgs: options.extraArgs,
  });

  const ignoreDefaultArgs = buildIgnoreDefaultArgs(useDevShm);
  const launchEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      launchEnv[key] = value;
    }
  }
  launchEnv.TZ = timezoneId;
  launchEnv.LANG = toPosixUtf8Locale(locale);
  launchEnv.LANGUAGE = acceptLanguages
    .map((lang) => lang.replaceAll("-", "_"))
    .join(":");

  // Intentionally omit `locale` from launchPersistentContext so Patchright does
  // NOT send CDP Emulation.setUserAgentOverride({ acceptLanguage: locale }),
  // which collapses navigator.languages to a single entry and strips q= weights.
  const context = await chromium.launchPersistentContext(options.profileDir, {
    channel: options.channel ?? "chrome",
    headless,
    ...(process.platform !== "linux" ? { timezoneId } : {}),
    viewport,
    args,
    ...(ignoreDefaultArgs.length > 0 ? { ignoreDefaultArgs } : {}),
    env: launchEnv,
  });

  context.setDefaultTimeout(options.actionTimeoutMs ?? 60_000);
  context.setDefaultNavigationTimeout(options.navigationTimeoutMs ?? 90_000);

  return context;
}

/**
 * Manages the lifecycle of a persistent BrowserContext and supports memory
 * recycling (extracted from automate-wx RECYCLE_EVERY pattern).
 */
export class StealthBrowserManager {
  readonly #options: BrowserContextOptions;
  #context: BrowserContext | null = null;
  #page: Page | null = null;

  constructor(options: BrowserContextOptions) {
    this.#options = options;
  }

  async launch(): Promise<{ context: BrowserContext; page: Page }> {
    if (this.#context && this.#page && !this.#page.isClosed()) {
      return { context: this.#context, page: this.#page };
    }

    this.#context = await createStealthContext(this.#options);
    const existingPages = this.#context.pages();
    this.#page = existingPages[0] ?? (await this.#context.newPage());
    return { context: this.#context, page: this.#page };
  }

  getContext(): BrowserContext {
    if (!this.#context) {
      throw new Error("Browser context has not been launched yet");
    }
    return this.#context;
  }

  getPage(): Page {
    if (!this.#page || this.#page.isClosed()) {
      throw new Error("Browser page is not available");
    }
    return this.#page;
  }

  /**
   * Closes Chrome cleanly to flush profileDir and free RAM, then relaunches.
   */
  async recycle(): Promise<{ context: BrowserContext; page: Page }> {
    await this.close();
    return this.launch();
  }

  async close(): Promise<void> {
    if (this.#page && !this.#page.isClosed()) {
      await this.#page.close().catch(() => undefined);
    }
    this.#page = null;

    if (this.#context) {
      await this.#context.close().catch(() => undefined);
    }
    this.#context = null;
  }
}
