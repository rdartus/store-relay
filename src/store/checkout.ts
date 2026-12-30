import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Frame, Page } from "patchright";
import {
  HumanInterventionRequiredError,
  Humanizer,
  SelectorNotFoundError,
  detectHumanIntervention,
  findFirstVisible,
  isAnyVisible,
  resolveSelector,
  sendInterventionWebhook,
  waitForDomStable,
  waitForHumanIntervention,
  type ArtifactRefs,
  type DiagnosticsCollector,
  type HumanInterventionLoginConfig,
  type SelectorChain,
  type SelectorSurface,
  type StructuredLogger,
} from "@rdartus/patchright-kit";
import { handleAgeGateIfPresent } from "./ageGate.js";
import type { Birthdate } from "./config.js";
import {
  evaluateFreeOfferSafety,
  parseDiscountPercent,
  parsePriceAmount,
} from "./priceGuard.js";
import type { ScannedGameOffer } from "./scanner.js";
import type {
  AgeGateSelectors,
  CheckoutSelectors,
  ScannerSelectors,
} from "./selectors.js";

export type ClaimOfferStatus =
  | "CLAIMED_SUCCESS"
  | "DRY_RUN_STOP"
  | "ALREADY_OWNED"
  | "ABORTED_PRICE_GUARD"
  | "ABORTED_AGE_GATE"
  | "CAPTCHA_BLOCKED"
  | "ERROR";

export interface ClaimOfferResult {
  title: string;
  url: string;
  status: ClaimOfferStatus;
  reason: string;
  ageGateBypassed: boolean;
  productPriceText?: string;
  productDiscountText?: string;
  checkoutTotalText?: string;
  artifacts?: ArtifactRefs;
}

export interface ClaimReportCounts {
  total: number;
  claimed: number;
  dryRunStopped: number;
  alreadyOwned: number;
  abortedPriceGuard: number;
  abortedAgeGate: number;
  captchaBlocked: number;
  errors: number;
}

export interface ClaimFreeGamesReport {
  runId: string;
  claimedAt: string;
  dryRun: boolean;
  counts: ClaimReportCounts;
  results: ClaimOfferResult[];
  reportPath: string;
}

export interface ClaimSingleOfferOptions {
  birthdate: Birthdate;
  dryRun: boolean;
  selectors: {
    scanner: ScannerSelectors;
    ageGate: AgeGateSelectors;
    checkout: CheckoutSelectors;
  };
  logger: StructuredLogger;
  diagnostics: DiagnosticsCollector;
  humanizer?: Humanizer;
  humanIntervention?: HumanInterventionLoginConfig;
  referer?: string;
  checkoutTimeoutMs?: number;
  confirmTimeoutMs?: number;
}

export interface ClaimFreeGamesOptions extends ClaimSingleOfferOptions {
  offers: ScannedGameOffer[];
}

function normalizeInline(text: string): string {
  return text
    .replace(/[\u00A0\u202F\u2009]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isSameStoreOfferUrl(
  currentUrl: string,
  targetUrl: string,
): boolean {
  try {
    const a = new URL(currentUrl);
    const b = new URL(targetUrl);
    const normPath = (p: string) => p.replace(/\/+$/, "") || "/";
    return a.origin === b.origin && normPath(a.pathname) === normPath(b.pathname);
  } catch {
    return false;
  }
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

async function readFirstVisibleText(
  surface: SelectorSurface,
  chain: SelectorChain,
): Promise<string | undefined> {
  for (const spec of chain) {
    const loc = resolveSelector(surface, spec);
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

interface CheckoutSurfaceResolution {
  surface: SelectorSurface;
  inIframe: boolean;
}

async function findCheckoutSurfaceOnce(
  page: Page,
  selectors: CheckoutSelectors,
): Promise<CheckoutSurfaceResolution | null> {
  // Prefer checkout iframe when present and populated.
  for (const spec of selectors.checkoutIframe) {
    const iframeLoc = resolveSelector(page, spec).first();
    const visible = await iframeLoc.isVisible().catch(() => false);
    if (!visible) continue;

    const handle = await iframeLoc.elementHandle().catch(() => null);
    const frame = handle ? await handle.contentFrame().catch(() => null) : null;
    if (!frame) continue;

    const hasTotal = await isAnyVisible(frame, selectors.checkoutTotalPrice, 150);
    const hasPlaceOrder = await isAnyVisible(
      frame,
      selectors.placeOrderButton,
      150,
    );
    if (hasTotal.visible || hasPlaceOrder.visible) {
      return { surface: frame, inIframe: true };
    }
  }

  // Fallback to checkout elements directly on the main page.
  const pageTotal = await isAnyVisible(page, selectors.checkoutTotalPrice, 150);
  const pagePlaceOrder = await isAnyVisible(
    page,
    selectors.placeOrderButton,
    150,
  );
  if (pageTotal.visible || pagePlaceOrder.visible) {
    return { surface: page, inIframe: false };
  }

  return null;
}

interface ChallengeHandlingResult {
  blocked: boolean;
  waitedMs: number;
  reason?: string;
}

async function handleChallengeIfPresent(
  page: Page,
  options: ClaimSingleOfferOptions,
  gameTitle: string,
  contextLabel: string,
  resolvedIndicators?: SelectorChain,
): Promise<ChallengeHandlingResult> {
  const challenge = await detectHumanIntervention(page, undefined, 400);
  if (!challenge.needed) {
    return { blocked: false, waitedMs: 0 };
  }

  const reasonLabel = `${contextLabel} (${challenge.selectorText ?? "challenge"})`;
  const hi = options.humanIntervention;
  if (hi?.enabled && hi.timeoutMs > 0) {
    try {
      const result = await waitForHumanIntervention(page, {
        reason: reasonLabel,
        logger: options.logger,
        diagnostics: options.diagnostics,
        remoteUiEnabled: hi.enabled,
        remoteUiUrl: hi.remoteUiUrl,
        notifyWebhookUrl: hi.notifyWebhookUrl,
        timeoutMs: hi.timeoutMs,
        ...(resolvedIndicators && resolvedIndicators.length > 0
          ? { resolvedIndicators }
          : {}),
      });
      return { blocked: false, waitedMs: result.waitedMs };
    } catch (error) {
      if (error instanceof HumanInterventionRequiredError) {
        options.logger.warn(
          "CLAIM_CAPTCHA_BLOCKED",
          `Challenge timed out during ${contextLabel} for ${gameTitle}`,
          {
            game_title: gameTitle,
            url: page.url(),
            selector_attempted: challenge.selectorText,
            data: { reason: error.reason, timed_out: true },
          },
        );
        return { blocked: true, waitedMs: hi.timeoutMs, reason: error.reason };
      }
      throw error;
    }
  }

  const artifacts = await options.diagnostics.captureBundle(
    page,
    `claim_captcha_${slugify(gameTitle)}`,
  );
  if (hi?.notifyWebhookUrl) {
    await sendInterventionWebhook(
      hi.notifyWebhookUrl,
      {
        event: "HUMAN_INTERVENTION_REQUIRED",
        run_id: options.logger.runId,
        reason: reasonLabel,
        url: page.url(),
        remote_ui_url: hi.remoteUiUrl,
        timeout_ms: 0,
        timestamp: new Date().toISOString(),
      },
      options.logger,
    );
  }
  options.logger.warn(
    "CLAIM_CAPTCHA_BLOCKED",
    `Challenge detected during ${contextLabel} for ${gameTitle}`,
    {
      game_title: gameTitle,
      url: page.url(),
      selector_attempted: challenge.selectorText,
      artifacts,
    },
  );
  return { blocked: true, waitedMs: 0, reason: challenge.selectorText };
}

const EXPLICIT_CART_VIEW_SELECTORS: SelectorChain = [
  { role: "button", name: "^(voir\\s+dans\\s+le\\s+panier|view\\s+in\\s+cart)$" },
  { role: "link", name: "^(voir\\s+dans\\s+le\\s+panier|view\\s+in\\s+cart)$" },
];

async function hasVisibleCheckoutIframe(
  page: Page,
  selectors: CheckoutSelectors,
): Promise<boolean> {
  for (const spec of selectors.checkoutIframe) {
    const visible = await resolveSelector(page, spec)
      .first()
      .isVisible()
      .catch(() => false);
    if (visible) {
      return true;
    }
  }
  return false;
}

async function resolveCheckoutSurface(
  page: Page,
  options: ClaimSingleOfferOptions,
  gameTitle: string,
  humanizer: Humanizer,
  timeoutMs: number,
  clickedAddToCart: boolean,
): Promise<CheckoutSurfaceResolution | "CAPTCHA_BLOCKED" | null> {
  const { checkout } = options.selectors;
  let deadline = Date.now() + timeoutMs;
  let clickedEula = false;
  let navigatedCart = false;
  let startedAt = Date.now();

  while (Date.now() < deadline) {
    const challengeRes = await handleChallengeIfPresent(
      page,
      options,
      gameTitle,
      "checkout_load",
      checkout.checkoutIframe,
    );
    if (challengeRes.blocked) {
      return "CAPTCHA_BLOCKED";
    }
    if (challengeRes.waitedMs > 0) {
      startedAt += challengeRes.waitedMs;
      deadline = Math.max(deadline, Date.now() + timeoutMs);
    }

    const found = await findCheckoutSurfaceOnce(page, checkout);
    if (found) {
      return found;
    }

    if (!clickedEula) {
      try {
        const eula = await findFirstVisible(page, checkout.eulaAcceptButton, {
          timeoutMs: 150,
        });
        options.logger.info(
          "CHECKOUT_EULA_ACCEPT",
          `Accepting EULA prompt for ${gameTitle}`,
          { game_title: gameTitle, url: page.url() },
        );
        await humanizer.click(page, eula.locator);
        clickedEula = true;
        await sleep(400);
        continue;
      } catch (error) {
        if (!(error instanceof SelectorNotFoundError)) {
          throw error;
        }
      }
    }

    // If product CTA added to cart instead of opening checkout directly,
    // follow cart link -> cart checkout button only when no checkout iframe is already open.
    const cartDelayMs = clickedAddToCart ? 2_000 : 6_000;
    if (
      !navigatedCart &&
      Date.now() - startedAt >= cartDelayMs &&
      !(await hasVisibleCheckoutIframe(page, checkout))
    ) {
      const candidateCartSelectors = clickedAddToCart
        ? checkout.cartLink
        : EXPLICIT_CART_VIEW_SELECTORS;
      try {
        const cartLink = await findFirstVisible(page, candidateCartSelectors, {
          timeoutMs: 200,
        });
        options.logger.info(
          "CHECKOUT_CART_NAV",
          `Navigating to cart for ${gameTitle}`,
          { game_title: gameTitle, url: page.url() },
        );
        await humanizer.click(page, cartLink.locator);
        await waitForDomStable(page, { logger: options.logger, settleDelay: 800 });

        const cartCheckout = await findFirstVisible(
          page,
          checkout.cartCheckoutButton,
          { timeoutMs: 5_000 },
        );
        await humanizer.click(page, cartCheckout.locator);
        navigatedCart = true;
        await sleep(500);
        continue;
      } catch (error) {
        if (!(error instanceof SelectorNotFoundError)) {
          throw error;
        }
      }
    }

    await sleep(300);
  }

  return null;
}

/**
 * Claims a single eligible free game with strict fail-closed double financial verification:
 *   1. Product page must pass evaluateFreeOfferSafety (0,00 € / -100% / standalone free badge)
 *   2. Checkout summary total MUST explicitly parse as valid 0 cents (and any visible discount -100%)
 * When dryRun=true, stops right before clicking placeOrderButton and captures a proof bundle.
 */
export async function claimSingleOffer(
  page: Page,
  offer: ScannedGameOffer,
  options: ClaimSingleOfferOptions,
): Promise<ClaimOfferResult> {
  const {
    birthdate,
    dryRun,
    selectors,
    logger,
    diagnostics,
    checkoutTimeoutMs = 30_000,
    confirmTimeoutMs = 25_000,
  } = options;
  const humanizer = options.humanizer ?? new Humanizer({ enabled: false });

  logger.event({
    step: "CLAIM_START",
    status: "START",
    game_title: offer.title,
    url: offer.url,
    message: `Starting claim flow for ${offer.title} (dry_run=${dryRun})`,
    data: { dry_run: dryRun, initial_status: offer.status },
  });

  let ageGateBypassed = false;

  try {
    if (isSameStoreOfferUrl(page.url(), offer.url)) {
      logger.debug(
        "CLAIM_REUSE_PAGE",
        `Reusing already-loaded product page for ${offer.title}`,
        { game_title: offer.title, url: page.url() },
      );
      await humanizer.delay(400, 900);
    } else {
      await page.goto(offer.url, {
        waitUntil: "domcontentloaded",
        ...(options.referer ? { referer: options.referer } : {}),
      });
      await waitForDomStable(page, { logger, settleDelay: 800 });
    }

    const preBlocked = await handleChallengeIfPresent(
      page,
      options,
      offer.title,
      "product_page",
    );
    if (preBlocked.blocked) {
      return {
        title: offer.title,
        url: offer.url,
        status: "CAPTCHA_BLOCKED",
        reason: "challenge_on_product_page",
        ageGateBypassed,
      };
    }

    const ageGateResult = await handleAgeGateIfPresent(page, {
      birthdate,
      selectors: selectors.ageGate,
      logger,
      diagnostics,
      humanizer,
      gameTitle: offer.title,
    });
    if (ageGateResult.detected && !ageGateResult.bypassed) {
      return {
        title: offer.title,
        url: offer.url,
        status: "ABORTED_AGE_GATE",
        reason: ageGateResult.reason,
        ageGateBypassed: false,
        artifacts: ageGateResult.artifacts,
      };
    }
    ageGateBypassed = ageGateResult.bypassed;

    // Re-check ownership after potential Age Gate dismissal.
    const ownedCheck = await isAnyVisible(
      page,
      selectors.scanner.ownedIndicators,
      800,
    );
    if (ownedCheck.visible) {
      logger.event({
        step: "CLAIM_SKIP_OWNED",
        status: "SKIP",
        game_title: offer.title,
        url: page.url(),
        message: `${offer.title} is already owned`,
        data: { reason: ownedCheck.selectorText },
      });
      return {
        title: offer.title,
        url: offer.url,
        status: "ALREADY_OWNED",
        reason: ownedCheck.selectorText ?? "already_owned",
        ageGateBypassed,
      };
    }

    // Check #1: Product page financial guard (mandatory, fail-closed).
    const productPriceText = await readFirstVisibleText(
      page,
      selectors.scanner.priceSelectors,
    );
    const productDiscountText = await readFirstVisibleText(
      page,
      selectors.scanner.discountSelectors,
    );
    const freeActionText = await readFirstVisibleText(
      page,
      selectors.scanner.freeActionIndicators,
    );
    const effectiveFreeBadge =
      freeActionText && /\b(?:gratuit|free)\b/i.test(freeActionText)
        ? freeActionText
        : offer.freeBadgeText;

    const productVerdict = evaluateFreeOfferSafety({
      priceText: productPriceText,
      discountText: productDiscountText,
      freeBadgeText: effectiveFreeBadge,
    });

    if (!productVerdict.eligible) {
      const artifacts = await diagnostics.captureBundle(
        page,
        `price_guard_product_abort_${slugify(offer.title)}`,
      );
      logger.error(
        "CHECKOUT_PRICE_VERIFICATION",
        `Product page price guard ABORTED claim for ${offer.title}: ${productVerdict.reason}`,
        {
          game_title: offer.title,
          url: page.url(),
          error_type: "PriceGuardError",
          artifacts,
          data: {
            stage: "product_page",
            reason: productVerdict.reason,
            price_text: productPriceText,
            discount_text: productDiscountText,
          },
        },
      );
      return {
        title: offer.title,
        url: offer.url,
        status: "ABORTED_PRICE_GUARD",
        reason: `product_page:${productVerdict.reason}`,
        ageGateBypassed,
        productPriceText,
        productDiscountText,
        artifacts,
      };
    }

    // Click primary purchase / get / add-to-cart CTA.
    const cta = await findFirstVisible(
      page,
      selectors.checkout.purchaseCtaButton,
      { timeoutMs: 8_000 },
    );
    const ctaText = normalizeInline(
      (await cta.locator.innerText().catch(() => "")) || "",
    );
    const clickedAddToCart = /\b(?:panier|cart)\b/i.test(ctaText);
    await humanizer.delay(600, 1_500);
    await humanizer.click(page, cta.locator);

    // Wait for checkout confirmation surface (iframe or main page).
    const resolution = await resolveCheckoutSurface(
      page,
      options,
      offer.title,
      humanizer,
      checkoutTimeoutMs,
      clickedAddToCart,
    );
    if (resolution === "CAPTCHA_BLOCKED") {
      return {
        title: offer.title,
        url: offer.url,
        status: "CAPTCHA_BLOCKED",
        reason: "challenge_on_checkout",
        ageGateBypassed,
        productPriceText,
        productDiscountText,
      };
    }
    if (!resolution) {
      const artifacts = await diagnostics.captureBundle(
        page,
        `checkout_missing_${slugify(offer.title)}`,
      );
      logger.error(
        "CHECKOUT_SURFACE_ERROR",
        `Checkout surface did not appear for ${offer.title}`,
        {
          game_title: offer.title,
          url: page.url(),
          error_type: "TimeoutError",
          artifacts,
        },
      );
      return {
        title: offer.title,
        url: offer.url,
        status: "ERROR",
        reason: "checkout_surface_not_found",
        ageGateBypassed,
        productPriceText,
        productDiscountText,
        artifacts,
      };
    }

    const { surface, inIframe } = resolution;

    // Check #2: Checkout summary financial guard (mandatory, strictly 0 cents).
    // Wait briefly in case the CTA hydrated slightly before the price element.
    await isAnyVisible(surface, selectors.checkout.checkoutTotalPrice, 3_000);
    const checkoutTotalText = await readFirstVisibleText(
      surface,
      selectors.checkout.checkoutTotalPrice,
    );
    if (!checkoutTotalText) {
      const artifacts = await diagnostics.captureBundle(
        page,
        `checkout_price_abort_${slugify(offer.title)}`,
      );
      logger.error(
        "CHECKOUT_PRICE_VERIFICATION",
        `Checkout total missing for ${offer.title} — ABORTING before order`,
        {
          game_title: offer.title,
          url: page.url(),
          error_type: "PriceGuardError",
          artifacts,
          data: { stage: "checkout_summary", in_iframe: inIframe, reason: "missing_total" },
        },
      );
      return {
        title: offer.title,
        url: offer.url,
        status: "ABORTED_PRICE_GUARD",
        reason: "checkout_summary:missing_total",
        ageGateBypassed,
        productPriceText,
        productDiscountText,
        artifacts,
      };
    }

    const totalParsed = parsePriceAmount(checkoutTotalText);
    if (
      !totalParsed.valid ||
      !totalParsed.isZero ||
      totalParsed.amountCents !== 0
    ) {
      const artifacts = await diagnostics.captureBundle(
        page,
        `checkout_price_abort_${slugify(offer.title)}`,
      );
      logger.error(
        "CHECKOUT_PRICE_VERIFICATION",
        `Checkout total rejected for ${offer.title} ("${checkoutTotalText}": ${totalParsed.reason ?? "nonzero_price"}) — ABORTING`,
        {
          game_title: offer.title,
          url: page.url(),
          error_type: "PriceGuardError",
          artifacts,
          data: {
            stage: "checkout_summary",
            in_iframe: inIframe,
            checkout_total_text: checkoutTotalText,
            parsed: totalParsed,
          },
        },
      );
      return {
        title: offer.title,
        url: offer.url,
        status: "ABORTED_PRICE_GUARD",
        reason: `checkout_summary:${totalParsed.reason ?? `nonzero_${totalParsed.amountCents}c`}`,
        ageGateBypassed,
        productPriceText,
        productDiscountText,
        checkoutTotalText,
        artifacts,
      };
    }

    const checkoutDiscountText = await readFirstVisibleText(
      surface,
      selectors.checkout.checkoutDiscount,
    );
    if (checkoutDiscountText) {
      const discParsed = parseDiscountPercent(checkoutDiscountText);
      if (!discParsed.valid || !discParsed.isFullDiscount) {
        const artifacts = await diagnostics.captureBundle(
          page,
          `checkout_price_abort_${slugify(offer.title)}`,
        );
        logger.error(
          "CHECKOUT_PRICE_VERIFICATION",
          `Checkout discount rejected for ${offer.title} ("${checkoutDiscountText}") — ABORTING`,
          {
            game_title: offer.title,
            url: page.url(),
            error_type: "PriceGuardError",
            artifacts,
            data: {
              stage: "checkout_summary",
              in_iframe: inIframe,
              checkout_discount_text: checkoutDiscountText,
              parsed: discParsed,
            },
          },
        );
        return {
          title: offer.title,
          url: offer.url,
          status: "ABORTED_PRICE_GUARD",
          reason: `checkout_discount:${discParsed.reason ?? `partial_${discParsed.percent}%`}`,
          ageGateBypassed,
          productPriceText,
          productDiscountText,
          checkoutTotalText,
          artifacts,
        };
      }
    }

    logger.info(
      "CHECKOUT_PRICE_VERIFIED",
      `Verified checkout total is strictly zero ("${checkoutTotalText}") for ${offer.title}`,
      {
        game_title: offer.title,
        url: page.url(),
        data: {
          in_iframe: inIframe,
          checkout_total_text: checkoutTotalText,
          checkout_discount_text: checkoutDiscountText,
        },
      },
    );

    const placeOrder = await findFirstVisible(
      surface,
      selectors.checkout.placeOrderButton,
      { timeoutMs: 8_000 },
    );

    // DRY_RUN guard: never click final order confirmation button.
    if (dryRun) {
      const artifacts = await diagnostics.captureBundle(
        page,
        `dry_run_checkout_${slugify(offer.title)}`,
      );
      logger.event({
        step: "DRY_RUN_STOP",
        status: "SUCCESS",
        game_title: offer.title,
        url: page.url(),
        message: `DRY_RUN=true: stopped right before final order button for ${offer.title}`,
        artifacts,
        data: {
          in_iframe: inIframe,
          checkout_total_text: checkoutTotalText,
          place_order_selector: placeOrder.selectorText,
        },
      });
      return {
        title: offer.title,
        url: offer.url,
        status: "DRY_RUN_STOP",
        reason: "dry_run_before_place_order",
        ageGateBypassed,
        productPriceText,
        productDiscountText,
        checkoutTotalText,
        artifacts,
      };
    }

    // Check explicit required agreement checkbox only (never touch marketing checkboxes).
    try {
      const agreement = await findFirstVisible(
        surface,
        selectors.checkout.checkoutAgreementCheckbox,
        { timeoutMs: 500 },
      );
      const checked = await agreement.locator.isChecked().catch(() => true);
      if (!checked) {
        await humanizer.click(page, agreement.locator);
        await humanizer.delay(150, 300);
      }
    } catch (error) {
      if (!(error instanceof SelectorNotFoundError)) {
        throw error;
      }
    }

    // Submit verified 0.00 order.
    await humanizer.delay(900, 2_200);
    await humanizer.click(page, placeOrder.locator);

    // Poll for order confirmation on either main page or checkout frame,
    // accepting any post-submit EU right-of-withdrawal / consent modal.
    let confirmDeadline = Date.now() + confirmTimeoutMs;
    let postSubmitConsentClicks = 0;
    const maxPostSubmitConsentClicks = 2;

    while (Date.now() < confirmDeadline) {
      const surfaceAlive = inIframe && !(surface as Frame).isDetached();
      const pageConfirmed = await isAnyVisible(
        page,
        selectors.checkout.orderSuccessIndicators,
        250,
      );
      const surfaceConfirmed = surfaceAlive
        ? await isAnyVisible(
            surface as Frame,
            selectors.checkout.orderSuccessIndicators,
            250,
          )
        : { visible: false };

      if (pageConfirmed.visible || surfaceConfirmed.visible) {
        const matchedSelector =
          pageConfirmed.selectorText ?? surfaceConfirmed.selectorText;
        logger.event({
          step: "CLAIMED_SUCCESS",
          status: "SUCCESS",
          game_title: offer.title,
          url: page.url(),
          message: `Successfully claimed free game ${offer.title}`,
          data: {
            matched_selector: matchedSelector,
            checkout_total_text: checkoutTotalText,
            age_gate_bypassed: ageGateBypassed,
          },
        });
        return {
          title: offer.title,
          url: offer.url,
          status: "CLAIMED_SUCCESS",
          reason: matchedSelector ?? "order_confirmed",
          ageGateBypassed,
          productPriceText,
          productDiscountText,
          checkoutTotalText,
        };
      }

      if (postSubmitConsentClicks < maxPostSubmitConsentClicks) {
        const consentSurfaces: SelectorSurface[] = surfaceAlive
          ? [surface, page]
          : [page];
        let accepted = false;
        for (const consentSurface of consentSurfaces) {
          try {
            const acceptBtn = await findFirstVisible(
              consentSurface,
              selectors.checkout.eulaAcceptButton,
              { timeoutMs: 200 },
            );
            const inCheckoutFrame = consentSurface !== page;
            logger.info(
              "CHECKOUT_WITHDRAWAL_ACCEPT",
              `Accepting post-submit withdrawal/consent modal for ${offer.title}`,
              {
                game_title: offer.title,
                url: page.url(),
                data: {
                  in_iframe: inCheckoutFrame,
                  selector: acceptBtn.selectorText,
                },
              },
            );
            await humanizer.delay(800, 2_000);
            await humanizer.click(page, acceptBtn.locator);
            postSubmitConsentClicks += 1;
            confirmDeadline = Math.max(
              confirmDeadline,
              Date.now() + confirmTimeoutMs,
            );
            accepted = true;
            await sleep(800);
            break;
          } catch (error) {
            if (!(error instanceof SelectorNotFoundError)) {
              throw error;
            }
          }
        }
        if (accepted) {
          continue;
        }
      }

      const postBlocked = await handleChallengeIfPresent(
        page,
        options,
        offer.title,
        "order_confirmation",
        selectors.checkout.orderSuccessIndicators,
      );
      if (postBlocked.blocked) {
        return {
          title: offer.title,
          url: offer.url,
          status: "CAPTCHA_BLOCKED",
          reason: "challenge_on_confirmation",
          ageGateBypassed,
          productPriceText,
          productDiscountText,
          checkoutTotalText,
        };
      }
      if (postBlocked.waitedMs > 0) {
        confirmDeadline = Math.max(
          confirmDeadline,
          Date.now() + confirmTimeoutMs,
        );
      }

      await sleep(350);
    }

    const artifacts = await diagnostics.captureBundle(
      page,
      `checkout_confirm_err_${slugify(offer.title)}`,
    );
    logger.error(
      "CHECKOUT_CONFIRM_ERROR",
      `Timed out waiting for order confirmation for ${offer.title}`,
      {
        game_title: offer.title,
        url: page.url(),
        error_type: "TimeoutError",
        artifacts,
      },
    );
    return {
      title: offer.title,
      url: offer.url,
      status: "ERROR",
      reason: "confirmation_timeout",
      ageGateBypassed,
      productPriceText,
      productDiscountText,
      checkoutTotalText,
      artifacts,
    };
  } catch (error) {
    if (error instanceof HumanInterventionRequiredError) {
      throw error;
    }
    const err = error instanceof Error ? error : new Error(String(error));
    const artifacts = await diagnostics.captureBundle(
      page,
      `claim_err_${slugify(offer.title)}`,
    );
    logger.error("CLAIM_ERROR", `Error claiming ${offer.title}: ${err.message}`, {
      game_title: offer.title,
      url: page.url(),
      error_type: err.name,
      artifacts,
    });
    return {
      title: offer.title,
      url: offer.url,
      status: "ERROR",
      reason: err.message,
      ageGateBypassed,
      artifacts,
    };
  }
}

function computeClaimCounts(results: ClaimOfferResult[]): ClaimReportCounts {
  const counts: ClaimReportCounts = {
    total: results.length,
    claimed: 0,
    dryRunStopped: 0,
    alreadyOwned: 0,
    abortedPriceGuard: 0,
    abortedAgeGate: 0,
    captchaBlocked: 0,
    errors: 0,
  };

  for (const res of results) {
    switch (res.status) {
      case "CLAIMED_SUCCESS":
        counts.claimed += 1;
        break;
      case "DRY_RUN_STOP":
        counts.dryRunStopped += 1;
        break;
      case "ALREADY_OWNED":
        counts.alreadyOwned += 1;
        break;
      case "ABORTED_PRICE_GUARD":
        counts.abortedPriceGuard += 1;
        break;
      case "ABORTED_AGE_GATE":
        counts.abortedAgeGate += 1;
        break;
      case "CAPTCHA_BLOCKED":
        counts.captchaBlocked += 1;
        break;
      case "ERROR":
      default:
        counts.errors += 1;
        break;
    }
  }

  return counts;
}

export async function claimFreeGames(
  page: Page,
  options: ClaimFreeGamesOptions,
): Promise<ClaimFreeGamesReport> {
  const { offers, dryRun, logger, diagnostics } = options;
  const humanizer = options.humanizer ?? new Humanizer({ enabled: false });

  const candidates = offers.filter(
    (offer) => offer.status === "ELIGIBLE_FREE" || offer.status === "AGE_GATED",
  );

  const results: ClaimOfferResult[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const offer = candidates[i];
    const result = await claimSingleOffer(page, offer, options);
    results.push(result);
    if (i < candidates.length - 1) {
      await humanizer.delay(800, 1_800);
    }
  }

  const counts = computeClaimCounts(results);
  const reportPath = path.join(diagnostics.runDir, "claim-report.json");
  const report: ClaimFreeGamesReport = {
    runId: logger.runId,
    claimedAt: new Date().toISOString(),
    dryRun,
    counts,
    results,
    reportPath,
  };

  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2), "utf8");

  logger.event({
    step: "CLAIM_REPORT",
    status:
      counts.abortedPriceGuard > 0 ||
      counts.abortedAgeGate > 0 ||
      counts.captchaBlocked > 0 ||
      counts.errors > 0
        ? "WARN"
        : "SUCCESS",
    message: `Claim completed (dry_run=${dryRun}): ${counts.total} attempted (${counts.claimed} claimed, ${counts.dryRunStopped} dry-run stop, ${counts.alreadyOwned} owned, ${counts.abortedPriceGuard} price-guard abort, ${counts.abortedAgeGate} age-gate abort, ${counts.captchaBlocked} captcha, ${counts.errors} error)`,
    data: {
      report_path: reportPath,
      dry_run: dryRun,
      counts,
    },
  });

  return report;
}
