import { setTimeout as sleep } from "node:timers/promises";
import type { Frame, Locator, Page } from "patchright";
import type { StructuredLogger } from "./observability/logger.js";

export type AriaRole = Parameters<Page["getByRole"]>[0];
export type SelectorRoot = Page | Frame | Locator;
export type SelectorSurface = Page | Frame;

export interface WaitForDomStableOptions {
  timeout?: number;
  networkIdleTimeout?: number;
  settleDelay?: number;
  logger?: StructuredLogger;
}

export async function waitForDomStable(
  page: Page,
  options: WaitForDomStableOptions = {},
): Promise<void> {
  const {
    timeout = 30_000,
    networkIdleTimeout = 10_000,
    settleDelay = 1_000,
    logger,
  } = options;

  await page.waitForLoadState("domcontentloaded", { timeout });

  // Best-effort: sites with analytics/trackers may never reach networkidle.
  await page
    .waitForLoadState("networkidle", { timeout: networkIdleTimeout })
    .catch(() => {
      logger?.debug("NAV_WAIT", "networkidle not reached — continuing", {
        url: page.url(),
      });
    });

  if (settleDelay > 0) {
    await page.waitForTimeout(settleDelay);
  }
}

export interface EnsureConditionOptions {
  maxReloads?: number;
  waitOptions?: WaitForDomStableOptions;
  logger?: StructuredLogger;
}

/**
 * Generalized replacement for automate-wx:src/utils.ts ensureLoggedIn().
 */
export async function ensureConditionOrReload(
  page: Page,
  checkFn: () => Promise<boolean>,
  options: EnsureConditionOptions = {},
): Promise<boolean> {
  const { maxReloads = 1, waitOptions, logger } = options;

  if (await checkFn().catch(() => false)) {
    return true;
  }

  for (let attempt = 1; attempt <= maxReloads; attempt += 1) {
    logger?.debug("NAV_RELOAD", `Condition not met — reloading (${attempt}/${maxReloads})`, {
      url: page.url(),
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitForDomStable(page, { ...waitOptions, logger });
    if (await checkFn().catch(() => false)) {
      return true;
    }
  }

  return false;
}

export type SelectorSpec =
  | { css: string }
  | { role: AriaRole; name?: string; exact?: boolean }
  | { text: string; exact?: boolean }
  | { label: string; exact?: boolean }
  | { testId: string };

export type SelectorChain = SelectorSpec[];

export function resolveSelector(root: SelectorRoot, spec: SelectorSpec): Locator {
  if ("css" in spec) {
    return root.locator(spec.css);
  }
  if ("role" in spec) {
    if (spec.name !== undefined) {
      const nameMatcher = spec.exact ? spec.name : new RegExp(spec.name, "i");
      return root.getByRole(spec.role, {
        name: nameMatcher,
        ...(spec.exact ? { exact: true } : {}),
      });
    }
    return root.getByRole(spec.role);
  }
  if ("text" in spec) {
    return root.getByText(spec.text, { exact: spec.exact ?? false });
  }
  if ("label" in spec) {
    return root.getByLabel(spec.label, { exact: spec.exact ?? false });
  }
  return root.getByTestId(spec.testId);
}

export function formatSelector(spec: SelectorSpec): string {
  if ("css" in spec) return `css:${spec.css}`;
  if ("role" in spec) {
    return `role:${spec.role}${spec.name ? `[name=${spec.name}]` : ""}`;
  }
  if ("text" in spec) return `text:${spec.text}`;
  if ("label" in spec) return `label:${spec.label}`;
  return `testId:${spec.testId}`;
}

export function formatSelectorChain(chain: SelectorChain): string {
  return chain.map(formatSelector).join(" | ");
}

export class SelectorNotFoundError extends Error {
  readonly selectorAttempted: string;

  constructor(selectorAttempted: string, message?: string) {
    super(
      message ??
        `No matching visible element found for selectors: ${selectorAttempted}`,
    );
    this.name = "SelectorNotFoundError";
    this.selectorAttempted = selectorAttempted;
  }
}

export interface FindSelectorOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export interface MatchedSelector {
  locator: Locator;
  matched: SelectorSpec;
  selectorText: string;
}

export async function findFirstVisible(
  surface: SelectorSurface,
  chain: SelectorChain,
  options: FindSelectorOptions = {},
): Promise<MatchedSelector> {
  if (chain.length === 0) {
    throw new SelectorNotFoundError("(empty chain)");
  }

  const timeoutMs = options.timeoutMs ?? 10_000;
  const pollIntervalMs = options.pollIntervalMs ?? 200;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    for (const spec of chain) {
      const locator = resolveSelector(surface, spec).first();
      const visible = await locator.isVisible().catch(() => false);
      if (visible) {
        return {
          locator,
          matched: spec,
          selectorText: formatSelector(spec),
        };
      }
    }

    if (Date.now() >= deadline) {
      throw new SelectorNotFoundError(formatSelectorChain(chain));
    }

    const remaining = deadline - Date.now();
    await sleep(Math.min(pollIntervalMs, Math.max(10, remaining)));
  }
}

export function resolveSiteUrl(baseUrl: string, relativePath: string): string {
  const trimmedPath = relativePath.trim();
  if (/^https?:\/\//i.test(trimmedPath)) {
    return new URL(trimmedPath).href;
  }
  const normalizedBase = baseUrl.trim();
  if (trimmedPath.startsWith("/")) {
    return new URL(trimmedPath, normalizedBase).href;
  }
  const baseWithSlash = normalizedBase.endsWith("/")
    ? normalizedBase
    : `${normalizedBase}/`;
  return new URL(trimmedPath, baseWithSlash).href;
}

export async function isAnyVisible(
  surface: SelectorSurface,
  chain: SelectorChain,
  timeoutMs = 1_500,
): Promise<{ visible: boolean; matched?: SelectorSpec; selectorText?: string }> {
  try {
    const found = await findFirstVisible(surface, chain, { timeoutMs });
    return {
      visible: true,
      matched: found.matched,
      selectorText: found.selectorText,
    };
  } catch (error) {
    if (error instanceof SelectorNotFoundError) {
      return { visible: false };
    }
    throw error;
  }
}
