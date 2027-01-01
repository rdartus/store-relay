import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "patchright";
import type { Humanizer } from "./human.js";
import type { StructuredLogger } from "./observability/logger.js";

const CF_SUSPECT_STATUSES = new Set([403, 503]);
const CF_DETECT_TIMEOUT_MS = 4_000;
const CF_RESOLVE_TIMEOUT_MS = 20_000;
const CF_POLL_INTERVAL_MS = 200;
const CF_MAX_CLICK_ATTEMPTS = 3;
const CF_CLICK_COOLDOWN_MS = 2_500;
const CF_POST_RESOLVE_SETTLE_MS = 5_000;

export type CloudflareTurnstileOutcome =
  | "no-challenge"
  | "resolved"
  | "unresolved";

export interface ResolveCloudflareTurnstileOptions {
  humanizer?: Humanizer;
  logger?: StructuredLogger;
  statusHint?: number;
  detectTimeoutMs?: number;
  resolveTimeoutMs?: number;
}

/**
 * Cloudflare challenge DOM markers in the main document.
 * evaluate() can fail if the page navigates mid-call: return false in that
 * case and let the resolution loop re-check the URL on the next tick.
 */
async function hasCloudflareChallengeMarkers(page: Page): Promise<boolean> {
  try {
    return await page.evaluate(() => {
      if (
        document.querySelector(
          'iframe[src*="challenges.cloudflare.com"], #challenge-running, #challenge-form, #challenge-stage, script[src*="/cdn-cgi/challenge-platform/"]',
        )
      ) {
        return true;
      }
      return /just a moment|attention required|verify you are human|un instant/i.test(
        document.title || "",
      );
    });
  } catch {
    return false;
  }
}

/**
 * cf_clearance is httpOnly: invisible via document.cookie. Read its value
 * through the browser context to detect a *change* (a cookie already present
 * at load time does not prove the current challenge is resolved).
 */
async function readCfClearance(page: Page): Promise<string | undefined> {
  try {
    const cookies = await page.context().cookies(page.url());
    return cookies.find((cookie) => cookie.name === "cf_clearance")?.value;
  } catch {
    return undefined;
  }
}

/**
 * Humanized attempt to click the Turnstile checkbox. Never throws: a failed
 * click is logged and the resolution loop will retry.
 * Returns true if an attempt was made (checkbox visible), false if the
 * checkbox is not (yet) visible — the iframe may load after the goto.
 */
async function tryClickTurnstileCheckbox(
  page: Page,
  humanizer: Humanizer | undefined,
  logger: StructuredLogger | undefined,
): Promise<boolean> {
  try {
    const checkbox = page
      .frameLocator('iframe[src*="challenges.cloudflare.com"]')
      .locator('input[type="checkbox"]')
      .first();

    if (!(await checkbox.isVisible().catch(() => false))) {
      return false;
    }

    if (humanizer) {
      await humanizer.delay(800, 1500);
    } else {
      await sleep(800 + Math.random() * 700);
    }

    const box = await checkbox.boundingBox();
    if (box) {
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y, { steps: 15 });
      if (humanizer) {
        await humanizer.delay(300, 600);
      } else {
        await sleep(300 + Math.random() * 300);
      }
      // Click via the already-positioned mouse: locator.click() would
      // re-teleport the cursor and cancel the humanized approach.
      await page.mouse.click(x, y);
    } else {
      await checkbox.click({ timeout: 2_000 });
    }
    logger?.info("CF_TURNSTILE_CLICKED", "Turnstile checkbox clicked.");
    return true;
  } catch (error) {
    logger?.warn(
      "CF_TURNSTILE_CLICK_FAILED",
      "Turnstile checkbox click failed (will retry).",
      {
        data: { error: error instanceof Error ? error.message : String(error) },
      },
    );
    return true;
  }
}

/**
 * Detects a Cloudflare/Turnstile challenge and waits for its resolution.
 *
 * - Normal page (OK status, no markers): immediate return, no delay.
 * - Suspect status (403/503) or DOM markers: bounded polling loop that clicks
 *   the checkbox when it appears and waits for a real resolution signal
 *   (navigation away from the interstitial, new cf_clearance cookie,
 *   markers disappearing).
 * - Detection and resolution timeouts are separate: a timeout never means
 *   "resolved". On failure, returns "unresolved" so the caller can delegate
 *   to its human-challenge guard (see gotoWithChallengeGuard in nav.ts).
 */
export async function resolveCloudflareTurnstile(
  page: Page,
  options: ResolveCloudflareTurnstileOptions = {},
): Promise<CloudflareTurnstileOutcome> {
  const { humanizer, logger } = options;
  const detectTimeoutMs = options.detectTimeoutMs ?? CF_DETECT_TIMEOUT_MS;
  const resolveTimeoutMs = options.resolveTimeoutMs ?? CF_RESOLVE_TIMEOUT_MS;
  const suspiciousStatus =
    options.statusHint !== undefined &&
    CF_SUSPECT_STATUSES.has(options.statusHint);

  const startUrl = page.url();
  const initialClearance = await readCfClearance(page);
  const startedAt = Date.now();

  let markersSeen = false;
  let markerFreeStreak = 0;
  let clickAttempts = 0;
  let lastClickAt = 0;

  const settleAfterNavigation = async (): Promise<void> => {
    await page
      .waitForLoadState("domcontentloaded", { timeout: 10_000 })
      .catch(() => undefined);
  };

  while (!page.isClosed()) {
    const elapsed = Date.now() - startedAt;
    const markers = await hasCloudflareChallengeMarkers(page);

    // Fast path: normal page, no suspicion → return without waiting.
    if (!markers && !markersSeen && !suspiciousStatus) {
      return "no-challenge";
    }

    // Signal 1: the interstitial navigated to the real page (auto-resolution
    // or redirect). This covers 403 interstitials that redirect.
    if (page.url() !== startUrl) {
      await settleAfterNavigation();
      logger?.info(
        "CF_TURNSTILE_RESOLVED",
        "Cloudflare challenge resolved by navigation to the target page.",
      );
      return "resolved";
    }

    // Signal 2: new/changed cf_clearance cookie (challenge validated).
    const clearance = await readCfClearance(page);
    if (clearance && clearance !== initialClearance) {
      // Cloudflare often reloads the page after validation: give the
      // navigation a short window so the current document is up to date.
      const settleDeadline = Date.now() + CF_POST_RESOLVE_SETTLE_MS;
      while (
        Date.now() < settleDeadline &&
        !page.isClosed() &&
        page.url() === startUrl &&
        (await hasCloudflareChallengeMarkers(page))
      ) {
        await sleep(CF_POLL_INTERVAL_MS);
      }
      if (page.url() !== startUrl) {
        await settleAfterNavigation();
      }
      logger?.info(
        "CF_TURNSTILE_RESOLVED",
        "cf_clearance cookie obtained: Cloudflare challenge resolved.",
      );
      return "resolved";
    }

    if (markers) {
      if (!markersSeen) {
        logger?.info(
          "CF_TURNSTILE_DETECTED",
          "Cloudflare challenge detected. Attempting automatic resolution...",
        );
      }
      markersSeen = true;
      markerFreeStreak = 0;

      if (
        clickAttempts < CF_MAX_CLICK_ATTEMPTS &&
        Date.now() - lastClickAt >= CF_CLICK_COOLDOWN_MS
      ) {
        const attempted = await tryClickTurnstileCheckbox(page, humanizer, logger);
        if (attempted) {
          clickAttempts += 1;
          lastClickAt = Date.now();
        }
      }
    } else if (markersSeen) {
      // Signal 3: markers disappeared without navigation (invisible challenge
      // resolved in place). Two consecutive ticks to avoid false positives
      // while an iframe reloads.
      markerFreeStreak += 1;
      if (markerFreeStreak >= 2) {
        logger?.info(
          "CF_TURNSTILE_RESOLVED",
          "Cloudflare challenge markers gone (invisible resolution).",
        );
        return "resolved";
      }
    } else if (elapsed >= detectTimeoutMs) {
      // 403/503 status without any challenge marker: a real HTTP error,
      // let assertOkOrThrowHttpStatus decide (retry or throw).
      return "no-challenge";
    }

    if (markersSeen && elapsed >= resolveTimeoutMs) {
      logger?.warn(
        "CF_TURNSTILE_UNRESOLVED",
        `Cloudflare challenge still present after ${resolveTimeoutMs}ms — delegating to the human-challenge guard.`,
      );
      return "unresolved";
    }

    await sleep(CF_POLL_INTERVAL_MS);
  }

  return "unresolved";
}
