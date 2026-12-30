import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "patchright";
import type {
  AngleBackend,
  ConcreteAngleBackend,
  GpuMode,
} from "./config.js";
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
 * Pure helper building Chromium launch flags aligned with automate-wx:origin/playright.
 */
export function buildChromiumArgs(options: {
  gpuMode: GpuMode;
  angleBackend?: ConcreteAngleBackend;
  hardwareAvailable?: boolean;
  useDevShm: boolean;
  windowSize?: ViewportSize;
  extraArgs?: string[];
}): string[] {
  const args: string[] = [];
  const angleBackend = options.angleBackend ?? "gl-egl";

  if (options.gpuMode === "hardware") {
    args.push(
      "--ignore-gpu-blocklist",
      "--enable-gpu-rasterization",
      "--enable-webgl",
      "--enable-zero-copy",
      "--enable-features=VaapiVideoDecoder,VaapiVideoEncoder,VaapiIgnoreDriverChecks",
      "--use-gl=angle",
      `--use-angle=${angleBackend}`,
      "--disable-software-rasterizer",
    );
  } else if (options.gpuMode === "auto") {
    args.push(
      "--ignore-gpu-blocklist",
      "--enable-gpu-rasterization",
      "--enable-webgl",
    );
    if (options.hardwareAvailable === true) {
      args.push(
        "--enable-zero-copy",
        "--enable-features=VaapiVideoDecoder,VaapiVideoEncoder,VaapiIgnoreDriverChecks",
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
  }

  args.push("--no-sandbox");

  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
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
    extraArgs: options.extraArgs,
  });

  const context = await chromium.launchPersistentContext(options.profileDir, {
    channel: options.channel ?? "chrome",
    headless,
    locale: options.locale ?? "fr-FR",
    timezoneId: options.timezoneId ?? "Europe/Paris",
    viewport,
    args,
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
