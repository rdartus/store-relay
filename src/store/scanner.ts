import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "patchright";
import {
  Humanizer,
  detectHumanIntervention,
  formatSelector,
  isAnyVisible,
  resolveSelector,
  waitForDomStable,
  type DiagnosticsCollector,
  type SelectorChain,
  type StructuredLogger,
} from "@rdartus/patchright-kit";
import {
  evaluateFreeOfferSafety,
  type PriceGuardVerdict,
} from "./priceGuard.js";
import type { ScannerSelectors } from "./selectors.js";

export type GameOfferStatus =
  | "ALREADY_OWNED"
  | "ELIGIBLE_FREE"
  | "AGE_GATED"
  | "SKIPPED_PAID"
  | "UNKNOWN";

export type GameOfferSubstatus =
  | "ACTIVE_FREE"
  | "OWNED"
  | "AGE_GATE"
  | "PAID"
  | "UPCOMING"
  | "PRICE_GUARD_REJECTED"
  | "PARSE_ERROR"
  | "CAPTCHA_BLOCKED";

export interface ScannedGameOffer {
  title: string;
  url: string;
  status: GameOfferStatus;
  substatus: GameOfferSubstatus;
  reason: string;
  priceText?: string;
  discountText?: string;
  freeBadgeText?: string;
  verdict?: PriceGuardVerdict;
}

export interface FreeGamesScanCounts {
  total: number;
  alreadyOwned: number;
  eligibleFree: number;
  ageGated: number;
  skippedPaid: number;
  unknown: number;
}

export interface FreeGamesScanReport {
  runId: string;
  scannedAt: string;
  freeGamesUrl: string;
  counts: FreeGamesScanCounts;
  offers: ScannedGameOffer[];
  reportPath: string;
}

export interface CardExtractedMeta {
  isUpcoming: boolean;
  isOwned: boolean;
  freeBadgeText?: string;
  discountText?: string;
  priceText?: string;
}

const UPCOMING_RE =
  /\b(?:bient[oô]t|coming\s+soon|gratuit\s+du|free\s+(?:from|on)\s+[a-z0-9]|d[eé]bloque\s+(?:le|dans)|unlocks|jeu\s+myst[eè]re|mystery\s+game)\b/i;

const ACTIVE_FREE_RE =
  /\b(gratuit\s+maintenant|free\s+now|gratuit|free)\b/i;

const OWNED_RE =
  /\b(dans\s+la\s+biblioth[eè]que|en\s+biblioth[eè]que|in\s+library|poss[eé]d[eé]|owned)\b/i;

const DISCOUNT_RE = /-\s*\d{1,3}\s*%/;

const PRICE_TOKEN_RE =
  /(?:\d+(?:[.,]\d{1,2})\s*(?:\$US|USD|EUR|GBP|CAD|CHF|€|\$|£)|(?:\$US|USD|EUR|GBP|CAD|CHF|€|\$|£)\s*\d+(?:[.,]\d{1,2}))/gi;

function normalizeInline(text: string): string {
  return text
    .replace(/[\u00A0\u202F\u2009]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48) || "game"
  );
}

/**
 * Pure helper extracting free/upcoming/owned/discount/price metadata from a card's text.
 */
export function extractOfferMetaFromCardText(cardText: string): CardExtractedMeta {
  const normalized = normalizeInline(cardText);
  const isOwned = OWNED_RE.test(normalized);
  const hasActiveNow = /\b(?:gratuit\s+maintenant|free\s+now)\b/i.test(normalized);
  const isUpcoming = !hasActiveNow && UPCOMING_RE.test(normalized);

  let freeBadgeText: string | undefined;
  if (!isUpcoming) {
    const freeMatch = ACTIVE_FREE_RE.exec(normalized);
    if (freeMatch) {
      freeBadgeText = freeMatch[1];
    }
  }

  const discountMatch = DISCOUNT_RE.exec(normalized);
  const discountText = discountMatch ? discountMatch[0] : undefined;

  // When a card lists crossed-out price then final price, take the last price token.
  const priceMatches = normalized.match(PRICE_TOKEN_RE);
  const priceText =
    priceMatches && priceMatches.length > 0
      ? priceMatches[priceMatches.length - 1]
      : undefined;

  return {
    isUpcoming,
    isOwned,
    freeBadgeText,
    discountText,
    priceText,
  };
}

interface RawCardCandidate {
  title: string;
  url: string;
  cardText: string;
}

interface CollectedCandidatesResult {
  candidates: RawCardCandidate[];
  matchedOfferSelector?: string;
  scopeSelector: string;
}

async function collectOfferCandidates(
  page: Page,
  freeGamesUrl: string,
  selectors: ScannerSelectors,
): Promise<CollectedCandidatesResult> {
  let scope: Page | Locator = page;
  let scopeSelector = "page";
  if (selectors.freeGamesSection && selectors.freeGamesSection.length > 0) {
    for (const spec of selectors.freeGamesSection) {
      const candidate = resolveSelector(page, spec).first();
      if (await candidate.isVisible().catch(() => false)) {
        scope = candidate;
        scopeSelector = formatSelector(spec);
        break;
      }
    }
  }

  const baseUrl = new URL(freeGamesUrl);

  // Treat selectors.offerCard as a prioritized fallback chain:
  // return immediately from the first selector that yields >= 1 visible card.
  for (const spec of selectors.offerCard) {
    const locator = resolveSelector(scope, spec);

    // Extract all visible candidate card fields in a single browser-side pass
    // so missing child headings never trigger Playwright's 60s default timeout.
    const rawItems = await locator
      .evaluateAll((elements) =>
        elements.map((el) => {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          const visible =
            rect.width > 0 &&
            rect.height > 0 &&
            style.visibility !== "hidden" &&
            style.display !== "none";
          const heading = el.querySelector("h1, h2, h3, h4, h5, h6");
          return {
            visible,
            href: el.getAttribute("href"),
            ariaLabel: el.getAttribute("aria-label"),
            headingText: heading?.textContent ?? "",
            innerText: (el as HTMLElement).innerText ?? el.textContent ?? "",
          };
        }),
      )
      .catch(() => []);

    const seen = new Set<string>();
    const results: RawCardCandidate[] = [];

    for (const item of rawItems) {
      if (!item.visible || !item.href) continue;

      let resolvedUrl: string;
      try {
        const parsed = new URL(item.href, baseUrl);
        parsed.hash = "";
        resolvedUrl = parsed.toString();
      } catch {
        continue;
      }

      if (seen.has(resolvedUrl)) {
        continue;
      }

      const cardText = normalizeInline(item.innerText);
      if (!cardText) continue;

      const headingText = normalizeInline(item.headingText);
      const ariaLabel = normalizeInline(item.ariaLabel ?? "");
      const title =
        headingText ||
        ariaLabel.slice(0, 80) ||
        cardText.split(" ").slice(0, 8).join(" ");

      seen.add(resolvedUrl);
      results.push({ title, url: resolvedUrl, cardText });
    }

    if (results.length > 0) {
      return {
        candidates: results,
        matchedOfferSelector: formatSelector(spec),
        scopeSelector,
      };
    }
  }

  return {
    candidates: [],
    scopeSelector,
  };
}

async function readFirstVisibleText(
  page: Page,
  chain: SelectorChain,
): Promise<string | undefined> {
  for (const spec of chain) {
    const loc = resolveSelector(page, spec);
    const texts = await loc
      .evaluateAll((elements) =>
        elements.slice(0, 5).map((el) => {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          const visible =
            rect.width > 0 &&
            rect.height > 0 &&
            style.visibility !== "hidden" &&
            style.display !== "none";
          return visible
            ? ((el as HTMLElement).innerText ?? el.textContent ?? "")
            : "";
        }),
      )
      .catch(() => []);

    for (const raw of texts) {
      const txt = normalizeInline(raw);
      if (txt) {
        return txt;
      }
    }
  }
  return undefined;
}

function computeCounts(offers: ScannedGameOffer[]): FreeGamesScanCounts {
  const counts: FreeGamesScanCounts = {
    total: offers.length,
    alreadyOwned: 0,
    eligibleFree: 0,
    ageGated: 0,
    skippedPaid: 0,
    unknown: 0,
  };
  for (const offer of offers) {
    switch (offer.status) {
      case "ALREADY_OWNED":
        counts.alreadyOwned += 1;
        break;
      case "ELIGIBLE_FREE":
        counts.eligibleFree += 1;
        break;
      case "AGE_GATED":
        counts.ageGated += 1;
        break;
      case "SKIPPED_PAID":
        counts.skippedPaid += 1;
        break;
      case "UNKNOWN":
      default:
        counts.unknown += 1;
        break;
    }
  }
  return counts;
}

export interface ScanFreeGamesOptions {
  freeGamesUrl: string;
  selectors: ScannerSelectors;
  logger: StructuredLogger;
  diagnostics: DiagnosticsCollector;
  humanizer?: Humanizer;
  visitProductPages?: boolean;
  verboseCapture?: boolean;
  maxOffersToVisit?: number;
}

/**
 * Strictly read-only free games scanner.
 * Never clicks any purchase, add-to-cart, or checkout button.
 */
export async function scanFreeGames(
  page: Page,
  options: ScanFreeGamesOptions,
): Promise<FreeGamesScanReport> {
  const {
    freeGamesUrl,
    selectors,
    logger,
    diagnostics,
    visitProductPages = true,
    verboseCapture = false,
    maxOffersToVisit = 12,
  } = options;
  const humanizer = options.humanizer ?? new Humanizer({ enabled: false });

  logger.event({
    step: "SCAN_START",
    status: "START",
    url: freeGamesUrl,
    message: "Navigating to free games section (read-only)",
  });

  await page.goto(freeGamesUrl, { waitUntil: "domcontentloaded" });
  await waitForDomStable(page, { logger, settleDelay: 1_200 });

  // Asymmetric progressive scroll to trigger lazy-loaded offer cards.
  const scrollDown = 480 + Math.round(Math.random() * 160);
  const scrollUp = 280 + Math.round(Math.random() * 140);
  await humanizer.scroll(page, scrollDown).catch(() => undefined);
  await humanizer.delay(450, 950);
  await humanizer.scroll(page, -scrollUp).catch(() => undefined);
  await humanizer.delay(250, 550);

  const { candidates, matchedOfferSelector, scopeSelector } =
    await collectOfferCandidates(page, freeGamesUrl, selectors);

  if (candidates.length === 0 || verboseCapture) {
    const artifacts = await diagnostics.captureBundle(page, "free_games_page");
    logger.event({
      step: "SCAN_PAGE_CAPTURE",
      status: candidates.length === 0 ? "WARN" : "INFO",
      url: page.url(),
      message:
        candidates.length === 0
          ? "No offer cards detected on free games page"
          : `Captured free games page (${candidates.length} card(s))`,
      artifacts,
    });
  }

  logger.info(
    "SCAN_CANDIDATES",
    `Found ${candidates.length} offer card candidate(s)`,
    {
      url: page.url(),
      data: {
        candidate_count: candidates.length,
        scope_selector: scopeSelector,
        ...(matchedOfferSelector
          ? { matched_offer_selector: matchedOfferSelector }
          : {}),
      },
    },
  );

  const offers: ScannedGameOffer[] = [];
  let visitedProductPages = 0;

  for (const candidate of candidates) {
    const meta = extractOfferMetaFromCardText(candidate.cardText);

    // 1. Upcoming offers (not active yet) — skip navigation.
    if (meta.isUpcoming) {
      const offer: ScannedGameOffer = {
        title: candidate.title,
        url: candidate.url,
        status: "UNKNOWN",
        substatus: "UPCOMING",
        reason: "upcoming_offer",
        priceText: meta.priceText,
        discountText: meta.discountText,
        freeBadgeText: meta.freeBadgeText,
      };
      offers.push(offer);
      logger.event({
        step: "SCAN_GAME_CLASSIFIED",
        status: "SKIP",
        game_title: offer.title,
        url: offer.url,
        message: `Classified as ${offer.status}/${offer.substatus}`,
        data: { status: offer.status, substatus: offer.substatus, reason: offer.reason },
      });
      continue;
    }

    // 2. Already owned on card.
    if (meta.isOwned) {
      const offer: ScannedGameOffer = {
        title: candidate.title,
        url: candidate.url,
        status: "ALREADY_OWNED",
        substatus: "OWNED",
        reason: "owned_on_card",
        priceText: meta.priceText,
        discountText: meta.discountText,
        freeBadgeText: meta.freeBadgeText,
      };
      offers.push(offer);
      logger.event({
        step: "SCAN_GAME_CLASSIFIED",
        status: "SKIP",
        game_title: offer.title,
        url: offer.url,
        message: `Classified as ${offer.status}`,
        data: { status: offer.status, substatus: offer.substatus, reason: offer.reason },
      });
      continue;
    }

    // 3. Card-only classification if product page visits are disabled or limit reached.
    if (!visitProductPages || visitedProductPages >= maxOffersToVisit) {
      const verdict = evaluateFreeOfferSafety({
        priceText: meta.priceText,
        discountText: meta.discountText,
        freeBadgeText: meta.freeBadgeText,
        cardText: candidate.cardText,
      });
      const isPaid =
        verdict.reason.startsWith("nonzero_price") ||
        verdict.reason.startsWith("partial_discount") ||
        verdict.reason.startsWith("card_contains_nonzero") ||
        verdict.reason.startsWith("card_contains_partial");

      const offer: ScannedGameOffer = {
        title: candidate.title,
        url: candidate.url,
        status: verdict.eligible
          ? "ELIGIBLE_FREE"
          : isPaid
            ? "SKIPPED_PAID"
            : "UNKNOWN",
        substatus: verdict.eligible
          ? "ACTIVE_FREE"
          : isPaid
            ? "PAID"
            : "PRICE_GUARD_REJECTED",
        reason: verdict.reason,
        priceText: meta.priceText,
        discountText: meta.discountText,
        freeBadgeText: meta.freeBadgeText,
        verdict,
      };
      offers.push(offer);
      logger.event({
        step: "SCAN_GAME_CLASSIFIED",
        status: verdict.eligible ? "SUCCESS" : "INFO",
        game_title: offer.title,
        url: offer.url,
        message: `Classified from card as ${offer.status} (${offer.reason})`,
        data: { status: offer.status, substatus: offer.substatus, reason: offer.reason },
      });
      continue;
    }

    // 4. Inspect product page strictly in read-only mode.
    visitedProductPages += 1;
    let offer: ScannedGameOffer;

    try {
      await page.goto(candidate.url, {
        waitUntil: "domcontentloaded",
        referer: freeGamesUrl,
      });
      await waitForDomStable(page, { logger, settleDelay: 800 });

      const challenge = await detectHumanIntervention(page, undefined, 400);
      if (challenge.needed) {
        const artifacts = await diagnostics.captureBundle(
          page,
          `scan_captcha_${slugify(candidate.title)}`,
        );
        offer = {
          title: candidate.title,
          url: candidate.url,
          status: "UNKNOWN",
          substatus: "CAPTCHA_BLOCKED",
          reason: challenge.selectorText ?? "challenge_detected",
        };
        offers.push(offer);
        logger.warn(
          "SCAN_GAME_CLASSIFIED",
          `Blocked by challenge on ${offer.title}`,
          {
            game_title: offer.title,
            url: offer.url,
            artifacts,
            data: { status: offer.status, substatus: offer.substatus, reason: offer.reason },
          },
        );
        continue;
      }

      const ageGateCheck = await isAnyVisible(
        page,
        selectors.ageGateIndicators,
        800,
      );
      if (ageGateCheck.visible) {
        offer = {
          title: candidate.title,
          url: candidate.url,
          status: "AGE_GATED",
          substatus: "AGE_GATE",
          reason: ageGateCheck.selectorText ?? "age_gate_detected",
        };
        offers.push(offer);
        logger.event({
          step: "SCAN_GAME_CLASSIFIED",
          status: "INFO",
          game_title: offer.title,
          url: offer.url,
          message: `Classified as AGE_GATED (${offer.reason})`,
          data: { status: offer.status, substatus: offer.substatus, reason: offer.reason },
        });
        continue;
      }

      const ownedCheck = await isAnyVisible(
        page,
        selectors.ownedIndicators,
        800,
      );
      if (ownedCheck.visible) {
        offer = {
          title: candidate.title,
          url: candidate.url,
          status: "ALREADY_OWNED",
          substatus: "OWNED",
          reason: ownedCheck.selectorText ?? "owned_on_product_page",
        };
        offers.push(offer);
        logger.event({
          step: "SCAN_GAME_CLASSIFIED",
          status: "SKIP",
          game_title: offer.title,
          url: offer.url,
          message: `Classified as ALREADY_OWNED (${offer.reason})`,
          data: { status: offer.status, substatus: offer.substatus, reason: offer.reason },
        });
        continue;
      }

      const pagePriceText =
        (await readFirstVisibleText(page, selectors.priceSelectors)) ??
        meta.priceText;
      const pageDiscountText =
        (await readFirstVisibleText(page, selectors.discountSelectors)) ??
        meta.discountText;
      const freeActionText = await readFirstVisibleText(
        page,
        selectors.freeActionIndicators,
      );
      const effectiveFreeBadge =
        freeActionText && /\b(?:gratuit|free)\b/i.test(freeActionText)
          ? freeActionText
          : meta.freeBadgeText;

      const verdict = evaluateFreeOfferSafety({
        priceText: pagePriceText,
        discountText: pageDiscountText,
        freeBadgeText: effectiveFreeBadge,
      });

      const isPaid =
        verdict.reason.startsWith("nonzero_price") ||
        verdict.reason.startsWith("partial_discount");

      const status: GameOfferStatus = verdict.eligible
        ? "ELIGIBLE_FREE"
        : isPaid
          ? "SKIPPED_PAID"
          : "UNKNOWN";
      const substatus: GameOfferSubstatus = verdict.eligible
        ? "ACTIVE_FREE"
        : isPaid
          ? "PAID"
          : "PRICE_GUARD_REJECTED";

      offer = {
        title: candidate.title,
        url: candidate.url,
        status,
        substatus,
        reason: verdict.reason,
        priceText: pagePriceText,
        discountText: pageDiscountText,
        freeBadgeText: effectiveFreeBadge,
        verdict,
      };

      const artifacts =
        status === "UNKNOWN"
          ? await diagnostics.captureBundle(
              page,
              `scan_unknown_${slugify(candidate.title)}`,
            )
          : undefined;

      offers.push(offer);
      logger.event({
        step: "SCAN_GAME_CLASSIFIED",
        status: status === "ELIGIBLE_FREE" ? "SUCCESS" : status === "UNKNOWN" ? "WARN" : "INFO",
        game_title: offer.title,
        url: offer.url,
        message: `Classified as ${offer.status} (${offer.reason})`,
        ...(artifacts ? { artifacts } : {}),
        data: {
          status: offer.status,
          substatus: offer.substatus,
          reason: offer.reason,
          price_text: offer.priceText,
          discount_text: offer.discountText,
        },
      });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      const artifacts = await diagnostics.captureBundle(
        page,
        `scan_err_${slugify(candidate.title)}`,
      );
      offer = {
        title: candidate.title,
        url: candidate.url,
        status: "UNKNOWN",
        substatus: "PARSE_ERROR",
        reason: err.message,
      };
      offers.push(offer);
      logger.warn("SCAN_GAME_CLASSIFIED", `Error inspecting ${offer.title}: ${err.message}`, {
        game_title: offer.title,
        url: offer.url,
        error_type: err.name,
        artifacts,
        data: { status: offer.status, substatus: offer.substatus },
      });
    }

    await humanizer.delay(250, 550);
  }

  const counts = computeCounts(offers);
  const reportPath = path.join(diagnostics.runDir, "scan-report.json");
  const report: FreeGamesScanReport = {
    runId: logger.runId,
    scannedAt: new Date().toISOString(),
    freeGamesUrl,
    counts,
    offers,
    reportPath,
  };

  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2), "utf8");

  logger.event({
    step: "SCAN_REPORT",
    status: "SUCCESS",
    url: freeGamesUrl,
    message: `Scan completed: ${counts.total} total (${counts.eligibleFree} eligible, ${counts.alreadyOwned} owned, ${counts.ageGated} age-gated, ${counts.skippedPaid} paid, ${counts.unknown} unknown)`,
    data: {
      report_path: reportPath,
      counts,
    },
  });

  return report;
}
