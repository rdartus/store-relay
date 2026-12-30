import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "patchright";
import {
  Humanizer,
  findFirstVisible,
  isAnyVisible,
  waitForDomStable,
  type DiagnosticsCollector,
  type SelectorChain,
  type StructuredLogger,
} from "@rdartus/patchright-kit";
import {
  DEFAULT_PLANET_PLATFORM_PATTERNS,
  type PlanetPlatformPattern,
  type PlanetPlatformPatterns,
  type PlanetScannerSelectors,
} from "./selectors.js";

export type PlanetOfferPlatform = "GOAT" | "ODYSSEUS" | "PLANET" | "OTHER";
export type PlanetOfferStatus =
  | "ELIGIBLE"
  | "ALREADY_COLLECTED"
  | "SKIPPED_UNSUPPORTED_STORE";

export interface ScannedPlanetOffer {
  title: string;
  url: string;
  itemId: string;
  platform: PlanetOfferPlatform;
  status: PlanetOfferStatus;
  reason: string;
  ctaText?: string;
  rawSlug?: string;
}

export interface PlanetScanCounts {
  total: number;
  eligible: number;
  alreadyCollected: number;
  skippedUnsupported: number;
  byPlatform: Record<PlanetOfferPlatform, number>;
}

export interface PlanetScanReport {
  runId: string;
  scannedAt: string;
  planetUrl: string;
  authenticated: boolean;
  counts: PlanetScanCounts;
  offers: ScannedPlanetOffer[];
  reportPath: string;
}

export interface ScanPlanetOptions {
  planetUrl: string;
  selectors: PlanetScannerSelectors;
  loginTriggerSelectors?: SelectorChain;
  logger: StructuredLogger;
  diagnostics: DiagnosticsCollector;
  humanizer?: Humanizer;
  maxScrollSteps?: number;
}

const COLLECTED_RE =
  /\b(?:collected|claimed|r[eé]cup[eé]r[eé]|d[eé]j[àa]\s+r[eé]cup[eé]r[eé])\b/i;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STRIP_QUERY_PARAMS = new Set(["ingress", "ref_", "ref", "tag"]);

export function isCollectedCtaText(text: string): boolean {
  return COLLECTED_RE.test(text.trim());
}

/**
 * Normalizes a Planet claim offer URL, strips tracking query parameters, and
 * extracts the stable itemId from `/dp/<id>` and offer slug.
 */
export function normalizePlanetOfferUrl(
  rawHref: string,
  baseUrl: string,
): { url: string; itemId: string; slug: string } {
  const resolved = new URL(rawHref.trim(), baseUrl);
  for (const key of [...resolved.searchParams.keys()]) {
    if (STRIP_QUERY_PARAMS.has(key)) {
      resolved.searchParams.delete(key);
    }
  }

  const slugMatch = /\/claims\/([^/?#]+)\/dp\//i.exec(resolved.pathname);
  const slug = slugMatch ? slugMatch[1] : "";

  const itemMatch = /\/dp\/([^/?#]+)/i.exec(resolved.pathname);
  const itemId = itemMatch
    ? itemMatch[1].toLowerCase()
    : resolved.pathname.replace(/\/+$/, "").toLowerCase();

  return {
    url: resolved.toString(),
    itemId,
    slug,
  };
}

function matchesPattern(
  pattern: PlanetPlatformPattern | undefined,
  target: string,
  field: "slugRegex" | "textRegex",
): boolean {
  const raw = pattern?.[field];
  if (!raw || raw.trim() === "") {
    return false;
  }
  return new RegExp(raw, "i").test(target);
}

/**
 * Classifies the redemption store platform of a Planet offer from its slug/URL
 * and optional text context using configurable regex patterns.
 */
export function classifyPlanetPlatform(
  urlOrSlug: string,
  textContext?: string,
  patterns: PlanetPlatformPatterns = DEFAULT_PLANET_PLATFORM_PATTERNS,
): PlanetOfferPlatform {
  const target = urlOrSlug.toLowerCase();

  if (matchesPattern(patterns.goat, target, "slugRegex")) {
    return "GOAT";
  }
  if (matchesPattern(patterns.odysseus, target, "slugRegex")) {
    return "ODYSSEUS";
  }
  if (matchesPattern(patterns.planet, target, "slugRegex")) {
    return "PLANET";
  }
  if (matchesPattern(patterns.other, target, "slugRegex")) {
    return "OTHER";
  }

  if (textContext) {
    if (matchesPattern(patterns.goat, textContext, "textRegex")) {
      return "GOAT";
    }
    if (matchesPattern(patterns.odysseus, textContext, "textRegex")) {
      return "ODYSSEUS";
    }
    if (matchesPattern(patterns.planet, textContext, "textRegex")) {
      return "PLANET";
    }
  }

  return "OTHER";
}

function isLikelyGoatCode(candidate: string): boolean {
  const upper = candidate.trim().toUpperCase();
  if (!upper || upper.includes(".") || UUID_RE.test(upper)) {
    return false;
  }

  // Standard redemption codes are 12-24 uppercase alphanumeric characters
  // (sometimes displayed in hyphenated groups like XXXX-XXXX-XXXX-XXXX).
  const isCompact = /^[A-Z0-9]{12,24}$/.test(upper);
  const isHyphenated = /^[A-Z0-9]{4,6}(?:-[A-Z0-9]{4,6}){2,4}$/.test(upper);
  if (!isCompact && !isHyphenated) {
    return false;
  }

  const stripped = upper.replace(/-/g, "");
  const digitCount = (stripped.match(/\d/g) ?? []).length;
  const letterCount = (stripped.match(/[A-Z]/g) ?? []).length;
  return digitCount >= 1 && letterCount >= 1;
}

/**
 * Extracts a GOAT redemption code from an input value or surrounding text,
 * rejecting UUIDs, dotted item IDs, and plain words.
 */
export function extractGoatCodeFromText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) {
    return undefined;
  }

  if (isLikelyGoatCode(trimmed)) {
    return trimmed.toUpperCase();
  }

  const tokens =
    trimmed.match(
      /\b[A-Z0-9]{4,6}(?:-[A-Z0-9]{4,6}){2,4}\b|\b[A-Z0-9]{12,24}\b/gi,
    ) ?? [];
  for (const token of tokens) {
    if (!isLikelyGoatCode(token)) {
      continue;
    }
    const stripped = token.replace(/-/g, "");
    const digitCount = (stripped.match(/\d/g) ?? []).length;
    const letterCount = (stripped.match(/[A-Z]/g) ?? []).length;
    if (digitCount >= 2 && letterCount >= 2) {
      return token.toUpperCase();
    }
  }

  return undefined;
}

function isSamePlanetHomeUrl(currentUrl: string, targetUrl: string): boolean {
  try {
    const a = new URL(currentUrl);
    const b = new URL(targetUrl);
    const norm = (p: string) => p.replace(/\/+$/, "") || "/";
    return a.origin === b.origin && norm(a.pathname) === norm(b.pathname);
  } catch {
    return false;
  }
}

interface RawExtractedPlanetCard {
  title: string;
  href: string;
  ctaText: string;
  actionText: string;
  cardText: string;
  hasCollectedBadge: boolean;
}

/**
 * Scans the Planet "Claim games" tab and classifies all claimable game
 * offers by store platform (GOAT / ODYSSEUS / PLANET / OTHER), optionally
 * excluding streaming-only tiles via `streamingExcludeSelector`.
 */
export async function scanPlanetFreeGames(
  page: Page,
  options: ScanPlanetOptions,
): Promise<PlanetScanReport> {
  const {
    planetUrl,
    selectors,
    loginTriggerSelectors,
    logger,
    diagnostics,
    maxScrollSteps = 5,
  } = options;
  const humanizer = options.humanizer ?? new Humanizer({ enabled: false });

  logger.event({
    step: "PLANET_SCAN_START",
    status: "START",
    url: planetUrl,
    message: "Starting Planet free games scan",
  });

  if (!isSamePlanetHomeUrl(page.url(), planetUrl)) {
    await page.goto(planetUrl, { waitUntil: "domcontentloaded" });
    await waitForDomStable(page, { logger, settleDelay: 1_000 });
  }

  // Dismiss cookie policy banner if present.
  if (selectors.cookieBannerDismiss.length > 0) {
    const banner = await isAnyVisible(page, selectors.cookieBannerDismiss, 800);
    if (banner.visible) {
      const btn = await findFirstVisible(page, selectors.cookieBannerDismiss, {
        timeoutMs: 2_000,
      });
      await humanizer.click(page, btn.locator).catch(() => undefined);
      await humanizer.delay(200, 400);
    }
  }

  const signInCheck =
    loginTriggerSelectors && loginTriggerSelectors.length > 0
      ? await isAnyVisible(page, loginTriggerSelectors, 1_200)
      : { visible: false };
  const authenticated = !signInCheck.visible;

  // Click the "Claim games" tab if not already active.
  const tabAlreadySelected = await isAnyVisible(
    page,
    selectors.claimGamesTabSelected,
    1_000,
  );
  if (!tabAlreadySelected.visible) {
    const tabCheck = await isAnyVisible(page, selectors.claimGamesTab, 4_000);
    if (tabCheck.visible) {
      const tabBtn = await findFirstVisible(page, selectors.claimGamesTab, {
        timeoutMs: 4_000,
      });
      logger.info(
        "PLANET_SCAN_TAB",
        `Selecting Claim games tab (${tabBtn.selectorText})`,
      );
      await humanizer.click(page, tabBtn.locator);
      await waitForDomStable(page, { logger, settleDelay: 1_000 });
    } else {
      logger.warn(
        "PLANET_SCAN_TAB",
        "Claim games tab selector not found; scanning visible offer cards",
      );
    }
  }

  // Progressive scroll to trigger lazy-loaded offer cards.
  for (let i = 0; i < maxScrollSteps; i += 1) {
    if (humanizer.enabled) {
      await humanizer.scroll(page, 650);
      await humanizer.delay(250, 450);
    } else {
      await page.evaluate(() => window.scrollBy(0, 700));
      await page.waitForTimeout(200);
    }
  }
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => undefined);
  await page.waitForTimeout(300);

  const rawCards = await page.evaluate(
    (domCfg): RawExtractedPlanetCard[] => {
      const cards = Array.from(
        document.querySelectorAll(domCfg.cardContainerSelector),
      );
      const out: RawExtractedPlanetCard[] = [];

      for (const card of cards) {
        const primaryLink = domCfg.primaryOfferLinkSelector
          ? card.querySelector(domCfg.primaryOfferLinkSelector)
          : null;
        const claimsLink = card.querySelector("a[href*='/claims/'][href*='/dp/']");

        // Explicitly ignore streaming-only cards when configured.
        if (
          domCfg.streamingExcludeSelector &&
          card.querySelector(domCfg.streamingExcludeSelector) &&
          !primaryLink &&
          !claimsLink
        ) {
          continue;
        }

        const learnAnchor = domCfg.learnMoreLinkSelector
          ? (card.closest(domCfg.learnMoreLinkSelector) ??
            card.querySelector(domCfg.learnMoreLinkSelector))
          : null;

        const anchor = primaryLink ?? learnAnchor ?? claimsLink;
        const href = anchor?.getAttribute("href") ?? "";
        if (!href || !/\/claims\/.+\/dp\//i.test(href)) {
          continue;
        }

        const heading = card.querySelector(
          "h1, h2, h3, [data-a-target='item-card-title']",
        );
        const imgAlt = card.querySelector("img[alt]")?.getAttribute("alt") ?? "";
        const learnLabel = learnAnchor?.getAttribute("aria-label") ?? "";
        const title = (
          heading?.textContent?.trim() ||
          learnLabel.trim() ||
          imgAlt.trim() ||
          card.textContent?.trim() ||
          ""
        )
          .replace(/\s+/g, " ")
          .slice(0, 120);

        const container = card.closest(".item-card__action") ?? card;
        const ctaText = (primaryLink?.textContent ?? "")
          .replace(/\s+/g, " ")
          .trim();
        const cardText = (container.textContent ?? "")
          .replace(/\s+/g, " ")
          .trim();
        const actionText = title
          ? cardText.replace(title, "").trim()
          : cardText;
        const hasCollectedBadge = domCfg.collectedBadgeSelector
          ? Boolean(container.querySelector(domCfg.collectedBadgeSelector))
          : false;

        out.push({
          title,
          href,
          ctaText,
          actionText,
          cardText,
          hasCollectedBadge,
        });
      }

      return out;
    },
    {
      cardContainerSelector: selectors.cardContainerSelector,
      streamingExcludeSelector: selectors.streamingExcludeSelector,
      primaryOfferLinkSelector: selectors.primaryOfferLinkSelector,
      learnMoreLinkSelector: selectors.learnMoreLinkSelector,
      collectedBadgeSelector: selectors.collectedBadgeSelector,
    },
  );

  const byItemId = new Map<string, ScannedPlanetOffer>();
  for (const card of rawCards) {
    const normalized = normalizePlanetOfferUrl(card.href, planetUrl);
    if (byItemId.has(normalized.itemId)) {
      continue;
    }

    const platform = classifyPlanetPlatform(
      normalized.slug || normalized.url,
      card.cardText,
      selectors.platformPatterns,
    );
    const collected =
      card.hasCollectedBadge ||
      isCollectedCtaText(card.ctaText) ||
      isCollectedCtaText(card.actionText);

    let status: PlanetOfferStatus;
    let reason: string;
    if (collected) {
      status = "ALREADY_COLLECTED";
      reason = card.hasCollectedBadge
        ? "collected_badge_present"
        : `collected_cta:${card.ctaText}`;
    } else if (platform === "OTHER") {
      status = "SKIPPED_UNSUPPORTED_STORE";
      reason = `unsupported_platform_slug:${normalized.slug || "unknown"}`;
    } else {
      status = "ELIGIBLE";
      reason = `claimable_${platform.toLowerCase()}`;
    }

    byItemId.set(normalized.itemId, {
      title: card.title || normalized.slug || normalized.itemId,
      url: normalized.url,
      itemId: normalized.itemId,
      platform,
      status,
      reason,
      ...(card.ctaText ? { ctaText: card.ctaText } : {}),
      ...(normalized.slug ? { rawSlug: normalized.slug } : {}),
    });
  }

  const offers = Array.from(byItemId.values());
  const byPlatform: Record<PlanetOfferPlatform, number> = {
    GOAT: 0,
    ODYSSEUS: 0,
    PLANET: 0,
    OTHER: 0,
  };
  let eligible = 0;
  let alreadyCollected = 0;
  let skippedUnsupported = 0;

  for (const offer of offers) {
    byPlatform[offer.platform] += 1;
    if (offer.status === "ELIGIBLE") {
      eligible += 1;
    } else if (offer.status === "ALREADY_COLLECTED") {
      alreadyCollected += 1;
    } else {
      skippedUnsupported += 1;
    }
  }

  const counts: PlanetScanCounts = {
    total: offers.length,
    eligible,
    alreadyCollected,
    skippedUnsupported,
    byPlatform,
  };

  const reportPath = path.join(diagnostics.runDir, "planet-scan-report.json");
  const report: PlanetScanReport = {
    runId: logger.runId,
    scannedAt: new Date().toISOString(),
    planetUrl,
    authenticated,
    counts,
    offers,
    reportPath,
  };

  await mkdir(diagnostics.runDir, { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2), "utf8");

  logger.event({
    step: "PLANET_SCAN_COMPLETE",
    status: "SUCCESS",
    url: page.url(),
    message: `Planet scan found ${counts.total} claimable offer(s): ${counts.eligible} eligible, ${counts.alreadyCollected} collected, ${counts.skippedUnsupported} unsupported`,
    data: {
      authenticated,
      counts,
      report_path: reportPath,
    },
  });

  return report;
}
