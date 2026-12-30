import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserContext, Page } from "patchright";
import type { ArtifactRefs, StructuredLogger } from "./logger.js";

const MAX_INLINE_SVG_LENGTH = 512;

/**
 * Strips heavy non-structural tags (<script>, <style>, large inline <svg>)
 * so DOM snapshots stay compact and LLM-friendly while preserving attributes
 * like id, role, aria-*, data-testid, and href.
 */
export function cleanDomHtml(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, (match) =>
      match.length > MAX_INLINE_SVG_LENGTH ? "<!-- svg omitted -->" : match,
    )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function slugifyLabel(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return slug || "capture";
}

export interface CaptureBundleOptions {
  includeCdpA11y?: boolean;
}

export class DiagnosticsCollector {
  readonly artifactsDir: string;
  readonly runId: string;
  readonly runDir: string;
  readonly #logger: StructuredLogger;
  #sequence = 0;
  #tracingActive = false;

  constructor(
    artifactsDir: string,
    runId: string,
    logger: StructuredLogger,
  ) {
    this.artifactsDir = artifactsDir;
    this.runId = runId;
    this.runDir = path.join(artifactsDir, runId);
    this.#logger = logger;
  }

  async #ensureRunDir(): Promise<void> {
    await mkdir(this.runDir, { recursive: true });
  }

  async startTracing(context: BrowserContext): Promise<void> {
    if (this.#tracingActive) {
      return;
    }
    try {
      await context.tracing.start({
        screenshots: true,
        snapshots: true,
        sources: false,
      });
      this.#tracingActive = true;
      this.#logger.debug("DIAGNOSTICS_TRACE", "Playwright tracing started");
    } catch (error) {
      this.#logger.warn("DIAGNOSTICS_TRACE", "Failed to start tracing", {
        error_type: error instanceof Error ? error.name : "Error",
        data: { error: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  async stopTracing(
    context: BrowserContext,
    persist: boolean,
  ): Promise<string | undefined> {
    if (!this.#tracingActive) {
      return undefined;
    }
    this.#tracingActive = false;

    try {
      if (persist) {
        await this.#ensureRunDir();
        const tracePath = path.join(this.runDir, "trace.zip");
        await context.tracing.stop({ path: tracePath });
        this.#logger.info("DIAGNOSTICS_TRACE", "Trace saved", {
          artifacts: { trace: tracePath },
        });
        return tracePath;
      }

      await context.tracing.stop();
      this.#logger.debug("DIAGNOSTICS_TRACE", "Tracing stopped without saving");
      return undefined;
    } catch (error) {
      this.#logger.warn("DIAGNOSTICS_TRACE", "Failed to stop tracing", {
        error_type: error instanceof Error ? error.name : "Error",
        data: { error: error instanceof Error ? error.message : String(error) },
      });
      return undefined;
    }
  }

  async captureBundle(
    page: Page,
    label: string,
    options: CaptureBundleOptions = {},
  ): Promise<ArtifactRefs> {
    await this.#ensureRunDir();
    this.#sequence += 1;
    const prefix = path.join(
      this.runDir,
      `${String(this.#sequence).padStart(2, "0")}_${slugifyLabel(label)}`,
    );

    const refs: ArtifactRefs = {};

    // 1. Full-page screenshot
    try {
      const screenshotPath = `${prefix}.png`;
      await page.screenshot({
        path: screenshotPath,
        fullPage: true,
        animations: "disabled",
        timeout: 10_000,
      });
      refs.screenshot = screenshotPath;
    } catch (error) {
      this.#logger.warn("DIAGNOSTICS_SCREENSHOT", "Screenshot capture failed", {
        data: { error: error instanceof Error ? error.message : String(error) },
      });
    }

    // 2. Cleaned DOM snapshot
    try {
      const htmlPath = `${prefix}.html`;
      const rawHtml = await page.content();
      await writeFile(htmlPath, cleanDomHtml(rawHtml), "utf8");
      refs.dom_snapshot = htmlPath;
    } catch (error) {
      this.#logger.warn("DIAGNOSTICS_DOM", "DOM snapshot capture failed", {
        data: { error: error instanceof Error ? error.message : String(error) },
      });
    }

    // 3. ARIA snapshot (compact YAML, ideal for LLM diagnostics)
    try {
      const ariaPath = `${prefix}.aria.yaml`;
      const aria = await page.locator("body").ariaSnapshot({ timeout: 5_000 });
      await writeFile(ariaPath, aria, "utf8");
      refs.aria_snapshot = ariaPath;
    } catch (error) {
      this.#logger.warn("DIAGNOSTICS_ARIA", "ARIA snapshot capture failed", {
        data: { error: error instanceof Error ? error.message : String(error) },
      });
    }

    // 4. Optional full CDP Accessibility tree
    if (options.includeCdpA11y) {
      try {
        const a11yPath = `${prefix}.a11y.json`;
        const cdp = await page.context().newCDPSession(page);
        try {
          const tree = await cdp.send("Accessibility.getFullAXTree");
          await writeFile(a11yPath, JSON.stringify(tree, null, 2), "utf8");
          refs.a11y_tree = a11yPath;
        } finally {
          await cdp.detach().catch(() => undefined);
        }
      } catch (error) {
        this.#logger.warn("DIAGNOSTICS_A11Y", "CDP A11y tree capture failed", {
          data: { error: error instanceof Error ? error.message : String(error) },
        });
      }
    }

    return refs;
  }
}

/**
 * Deletes oldest run-* directories under artifactsDir, keeping at most maxRuns.
 * Returns the list of removed directory paths.
 */
export async function pruneOldRuns(
  artifactsDir: string,
  maxRuns: number,
): Promise<string[]> {
  if (maxRuns < 1) {
    return [];
  }

  let entries;
  try {
    entries = await readdir(artifactsDir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const runDirs = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("run-"))
    .map((entry) => entry.name)
    .sort(); // run-YYYYMMDD-HHMMSS-xxxx sorts chronologically

  if (runDirs.length <= maxRuns) {
    return [];
  }

  const toRemove = runDirs.slice(0, runDirs.length - maxRuns);
  const removedPaths: string[] = [];
  for (const dirName of toRemove) {
    const fullPath = path.join(artifactsDir, dirName);
    await rm(fullPath, { recursive: true, force: true });
    removedPaths.push(fullPath);
  }
  return removedPaths;
}
