import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "patchright";
import {
  Humanizer,
  findFirstVisible,
  isAnyVisible,
  resolveSelector,
  waitForDomStable,
  type ArtifactRefs,
  type DiagnosticsCollector,
  type HumanInterventionLoginConfig,
  type StructuredLogger,
} from "@rdartus/patchright-kit";
import type { StoreTargetConfig } from "../stores.js";
import { maskRedeemCode, redeemGoatCode } from "./goatRedeem.js";
import {
  extractGoatCodeFromText,
  type PlanetOfferPlatform,
  type ScannedPlanetOffer,
} from "./scanner.js";
import type {
  GoatRedeemSelectors,
  PlanetScannerSelectors,
} from "./selectors.js";

export type PlanetClaimStatus =
  | "CLAIMED_SUCCESS"
  | "DRY_RUN_STOP"
  | "ALREADY_COLLECTED"
  | "SKIPPED_UNSUPPORTED_STORE"
  | "GOAT_CODE_PENDING_REDEEM"
  | "CAPTCHA_BLOCKED"
  | "AUTH_REQUIRED"
  | "ERROR";

export interface PlanetClaimResult {
  title: string;
  url: string;
  itemId: string;
  platform: PlanetOfferPlatform;
  status: PlanetClaimStatus;
  reason: string;
  maskedGoatCode?: string;
  artifacts?: ArtifactRefs;
}

export interface PlanetClaimCounts {
  total: number;
  claimed: number;
  dryRunStopped: number;
  alreadyCollected: number;
  skippedUnsupported: number;
  pendingRedeem: number;
  captchaBlocked: number;
  authRequired: number;
  errors: number;
}

export interface PlanetClaimReport {
  runId: string;
  claimedAt: string;
  dryRun: boolean;
  goatRedeemAttempted: boolean;
  counts: PlanetClaimCounts;
  results: PlanetClaimResult[];
  reportPath: string;
}

export interface ClaimPlanetOptions {
  offers: ScannedPlanetOffer[];
  goatStore: StoreTargetConfig;
  selectors: {
    scanner: PlanetScannerSelectors;
    goatRedeem: GoatRedeemSelectors;
  };
  dryRun: boolean;
  retryCollectedGoat?: boolean;
  titleFilter?: string[];
  logger: StructuredLogger;
  diagnostics: DiagnosticsCollector;
  humanizer?: Humanizer;
  humanIntervention?: HumanInterventionLoginConfig;
  claimTimeoutMs?: number;
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 40) || "offer"
  );
}

async function tryExtractGoatCodeFromPage(
  page: Page,
  selectors: PlanetScannerSelectors,
): Promise<string | undefined> {
  // 1. Check dedicated code inputs / containers first.
  for (const spec of selectors.goatCodeElements) {
    const loc = resolveSelector(page, spec);
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < Math.min(count, 5); i += 1) {
      const el = loc.nth(i);
      const visible = await el.isVisible().catch(() => false);
      if (!visible) continue;
      const href = (await el.getAttribute("href").catch(() => "")) || "";
      const hrefCodeMatch = /\/redeem\/([A-Z0-9-]{12,24})/i.exec(href);
      const val =
        hrefCodeMatch?.[1] ||
        (await el.inputValue().catch(() => "")) ||
        (await el.innerText().catch(() => "")) ||
        (await el.textContent().catch(() => "")) ||
        "";
      const code = extractGoatCodeFromText(val);
      if (code) {
        return code;
      }
    }
  }

  // 2. Fallback scan inside main content text.
  const bodyText = await page
    .locator("main")
    .first()
    .innerText()
    .catch(async () => page.locator("body").innerText().catch(() => ""));
  return extractGoatCodeFromText(bodyText);
}

/**
 * Claims eligible free games discovered on Planet:
 * - ODYSSEUS & PLANET: instant claim on Planet offer page
 * - GOAT: generate code on Planet offer page, then redeem on GOAT redeem URL
 * - OTHER: skipped safely without interaction
 */
export async function claimPlanetFreeGames(
  page: Page,
  options: ClaimPlanetOptions,
): Promise<PlanetClaimReport> {
  const {
    offers,
    goatStore,
    selectors,
    dryRun,
    retryCollectedGoat = false,
    titleFilter,
    logger,
    diagnostics,
    humanIntervention,
    claimTimeoutMs = 15_000,
  } = options;
  const humanizer = options.humanizer ?? new Humanizer({ enabled: false });

  const normalizedFilters = (titleFilter ?? [])
    .map((f) => f.trim().toLowerCase())
    .filter(Boolean);

  const selectedOffers =
    normalizedFilters.length > 0
      ? offers.filter((offer) => {
          const hay = `${offer.title} ${offer.rawSlug ?? ""}`.toLowerCase();
          return normalizedFilters.some((needle) => hay.includes(needle));
        })
      : offers;

  const results: PlanetClaimResult[] = [];
  let goatRedeemAttempted = false;

  for (const offer of selectedOffers) {
    const slug = slugify(offer.title);

    const shouldRetryCollectedGoat =
      offer.status === "ALREADY_COLLECTED" &&
      offer.platform === "GOAT" &&
      retryCollectedGoat;

    if (offer.status === "ALREADY_COLLECTED" && !shouldRetryCollectedGoat) {
      results.push({
        title: offer.title,
        url: offer.url,
        itemId: offer.itemId,
        platform: offer.platform,
        status: "ALREADY_COLLECTED",
        reason: offer.reason,
      });
      continue;
    }

    if (
      offer.status === "SKIPPED_UNSUPPORTED_STORE" ||
      offer.platform === "OTHER"
    ) {
      results.push({
        title: offer.title,
        url: offer.url,
        itemId: offer.itemId,
        platform: offer.platform,
        status: "SKIPPED_UNSUPPORTED_STORE",
        reason: offer.reason,
      });
      continue;
    }

    if (
      offer.platform === "GOAT" &&
      (!goatStore.enabled || !goatStore.redeemUrl?.trim())
    ) {
      results.push({
        title: offer.title,
        url: offer.url,
        itemId: offer.itemId,
        platform: offer.platform,
        status: "SKIPPED_UNSUPPORTED_STORE",
        reason: !goatStore.enabled
          ? "goat_store_disabled"
          : "goat_redeem_url_not_configured",
      });
      continue;
    }

    logger.event({
      step: "PLANET_OFFER_START",
      status: "START",
      url: offer.url,
      message: `Processing Planet offer "${offer.title}" [${offer.platform}]`,
      data: {
        title: offer.title,
        platform: offer.platform,
        item_id: offer.itemId,
        dry_run: dryRun,
      },
    });

    try {
      const targetVisitUrl = shouldRetryCollectedGoat
        ? `${offer.url.replace(/\/+$/, "")}/details`
        : offer.url;
      await page.goto(targetVisitUrl, { waitUntil: "domcontentloaded" });
      await waitForDomStable(page, { logger, settleDelay: 800 });

      if (/\/signin\b|\/login\b/i.test(page.url())) {
        results.push({
          title: offer.title,
          url: offer.url,
          itemId: offer.itemId,
          platform: offer.platform,
          status: "AUTH_REQUIRED",
          reason: `redirected_to_signin:${page.url()}`,
        });
        break;
      }

      const platform = offer.platform;

      // If a GOAT code is already displayed on the detail page, reuse it directly.
      if (platform === "GOAT") {
        let existingCode = await tryExtractGoatCodeFromPage(
          page,
          selectors.scanner,
        );
        if (
          !existingCode &&
          shouldRetryCollectedGoat &&
          page.url() !== offer.url
        ) {
          await page.goto(offer.url, { waitUntil: "domcontentloaded" });
          await waitForDomStable(page, { logger, settleDelay: 800 });
          existingCode = await tryExtractGoatCodeFromPage(
            page,
            selectors.scanner,
          );
        }
        if (existingCode) {
          logger.registerSecret(existingCode);
          const maskedGoatCode = maskRedeemCode(existingCode);
          goatRedeemAttempted = true;
          const redeemResult = await redeemGoatCode(page, {
            code: existingCode,
            title: offer.title,
            goatStore,
            selectors: selectors.goatRedeem,
            dryRun,
            logger,
            diagnostics,
            humanizer,
            humanIntervention,
          });
          results.push({
            title: offer.title,
            url: offer.url,
            itemId: offer.itemId,
            platform,
            status:
              redeemResult.status === "REDEEMED"
                ? "CLAIMED_SUCCESS"
                : redeemResult.status === "ALREADY_REDEEMED"
                  ? "ALREADY_COLLECTED"
                  : redeemResult.status === "DRY_RUN_STOP"
                    ? "DRY_RUN_STOP"
                    : redeemResult.status === "CAPTCHA_BLOCKED"
                      ? "CAPTCHA_BLOCKED"
                      : redeemResult.status === "AUTH_REQUIRED"
                        ? "AUTH_REQUIRED"
                        : "ERROR",
            reason: `existing_goat_code:${redeemResult.reason}`,
            maskedGoatCode,
            artifacts: redeemResult.artifacts,
          });
          continue;
        }
      }

      // Check if already collected on detail page (when no active claim CTA exists).
      const claimBtnCheck = await isAnyVisible(
        page,
        selectors.scanner.detailClaimButton,
        2_500,
      );
      const collectedCheck = await isAnyVisible(
        page,
        selectors.scanner.collectedIndicators,
        800,
      );
      if (collectedCheck.visible && !claimBtnCheck.visible) {
        results.push({
          title: offer.title,
          url: offer.url,
          itemId: offer.itemId,
          platform,
          status: "ALREADY_COLLECTED",
          reason: `detail_collected:${collectedCheck.selectorText}`,
        });
        continue;
      }

      if (!claimBtnCheck.visible) {
        const artifacts = await diagnostics.captureBundle(
          page,
          `planet_no_cta_${slug}`,
        );
        results.push({
          title: offer.title,
          url: offer.url,
          itemId: offer.itemId,
          platform,
          status: "ERROR",
          reason: "claim_cta_button_not_found",
          artifacts,
        });
        continue;
      }

      if (dryRun) {
        const artifacts = await diagnostics.captureBundle(
          page,
          `planet_dry_run_${slug}`,
        );
        logger.event({
          step: "PLANET_OFFER_DRY_RUN",
          status: "SKIP",
          url: page.url(),
          message: `DRY_RUN=true — stopped before claiming "${offer.title}" [${platform}]`,
          artifacts,
          data: { title: offer.title, platform },
        });
        results.push({
          title: offer.title,
          url: offer.url,
          itemId: offer.itemId,
          platform,
          status: "DRY_RUN_STOP",
          reason: "dry_run_guard_before_claim",
          artifacts,
        });
        continue;
      }

      const claimBtn = await findFirstVisible(
        page,
        selectors.scanner.detailClaimButton,
        { timeoutMs: 5_000 },
      );
      await humanizer.click(page, claimBtn.locator);
      await waitForDomStable(page, { logger, settleDelay: 1_000 });

      if (/\/signin\b|\/login\b/i.test(page.url())) {
        const artifacts = await diagnostics.captureBundle(
          page,
          `planet_auth_required_${slug}`,
        );
        results.push({
          title: offer.title,
          url: offer.url,
          itemId: offer.itemId,
          platform,
          status: "AUTH_REQUIRED",
          reason: `redirected_to_signin_after_click:${page.url()}`,
          artifacts,
        });
        break;
      }

      if (platform === "GOAT") {
        const deadline = Date.now() + claimTimeoutMs;
        let goatCode: string | undefined;
        while (Date.now() < deadline && !goatCode) {
          goatCode = await tryExtractGoatCodeFromPage(page, selectors.scanner);
          if (!goatCode) {
            await page.waitForTimeout(500);
          }
        }

        if (!goatCode) {
          const artifacts = await diagnostics.captureBundle(
            page,
            `planet_goat_no_code_${slug}`,
          );
          results.push({
            title: offer.title,
            url: offer.url,
            itemId: offer.itemId,
            platform,
            status: "GOAT_CODE_PENDING_REDEEM",
            reason: "goat_code_not_detected_after_claim_click",
            artifacts,
          });
          continue;
        }

        logger.registerSecret(goatCode);
        const maskedGoatCode = maskRedeemCode(goatCode);
        const codeArtifacts = await diagnostics.captureBundle(
          page,
          `planet_goat_code_${slug}`,
        );
        logger.event({
          step: "PLANET_GOAT_CODE_OBTAINED",
          status: "SUCCESS",
          url: page.url(),
          message: `Obtained GOAT code for "${offer.title}" (${maskedGoatCode})`,
          artifacts: codeArtifacts,
          data: { title: offer.title, masked_code: maskedGoatCode },
        });

        goatRedeemAttempted = true;
        const redeemResult = await redeemGoatCode(page, {
          code: goatCode,
          title: offer.title,
          goatStore,
          selectors: selectors.goatRedeem,
          dryRun: false,
          logger,
          diagnostics,
          humanizer,
          humanIntervention,
        });

        results.push({
          title: offer.title,
          url: offer.url,
          itemId: offer.itemId,
          platform,
          status:
            redeemResult.status === "REDEEMED"
              ? "CLAIMED_SUCCESS"
              : redeemResult.status === "ALREADY_REDEEMED"
                ? "ALREADY_COLLECTED"
                : redeemResult.status === "CAPTCHA_BLOCKED"
                  ? "CAPTCHA_BLOCKED"
                  : redeemResult.status === "AUTH_REQUIRED"
                    ? "AUTH_REQUIRED"
                    : "GOAT_CODE_PENDING_REDEEM",
          reason: `goat_redeem:${redeemResult.reason}`,
          maskedGoatCode,
          artifacts: redeemResult.artifacts ?? codeArtifacts,
        });
        continue;
      }

      // ODYSSEUS / PLANET instant claim confirmation.
      const confirmed = await Promise.any([
        findFirstVisible(page, selectors.scanner.claimSuccessIndicators, {
          timeoutMs: claimTimeoutMs,
        }).then((found) => `success:${found.selectorText}`),
        findFirstVisible(page, selectors.scanner.collectedIndicators, {
          timeoutMs: claimTimeoutMs,
        }).then((found) => `collected:${found.selectorText}`),
      ]).catch(() => null);

      const artifacts = await diagnostics.captureBundle(
        page,
        confirmed
          ? `planet_claimed_${slug}`
          : `planet_claim_unconfirmed_${slug}`,
      );

      if (confirmed) {
        logger.event({
          step: "PLANET_OFFER_CLAIMED",
          status: "SUCCESS",
          url: page.url(),
          message: `Claimed "${offer.title}" [${platform}] (${confirmed})`,
          artifacts,
          data: { title: offer.title, platform, signal: confirmed },
        });
        results.push({
          title: offer.title,
          url: offer.url,
          itemId: offer.itemId,
          platform,
          status: "CLAIMED_SUCCESS",
          reason: confirmed,
          artifacts,
        });
      } else {
        results.push({
          title: offer.title,
          url: offer.url,
          itemId: offer.itemId,
          platform,
          status: "ERROR",
          reason: `claim_confirmation_timeout_after_${claimTimeoutMs}ms`,
          artifacts,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const artifacts = await diagnostics.captureBundle(
        page,
        `planet_offer_err_${slug}`,
      );
      logger.error("PLANET_OFFER_ERROR", message, {
        url: page.url(),
        artifacts,
        data: { title: offer.title, platform: offer.platform },
      });
      results.push({
        title: offer.title,
        url: offer.url,
        itemId: offer.itemId,
        platform: offer.platform,
        status: "ERROR",
        reason: message,
        artifacts,
      });
    }
  }

  const counts: PlanetClaimCounts = {
    total: results.length,
    claimed: 0,
    dryRunStopped: 0,
    alreadyCollected: 0,
    skippedUnsupported: 0,
    pendingRedeem: 0,
    captchaBlocked: 0,
    authRequired: 0,
    errors: 0,
  };

  for (const r of results) {
    switch (r.status) {
      case "CLAIMED_SUCCESS":
        counts.claimed += 1;
        break;
      case "DRY_RUN_STOP":
        counts.dryRunStopped += 1;
        break;
      case "ALREADY_COLLECTED":
        counts.alreadyCollected += 1;
        break;
      case "SKIPPED_UNSUPPORTED_STORE":
        counts.skippedUnsupported += 1;
        break;
      case "GOAT_CODE_PENDING_REDEEM":
        counts.pendingRedeem += 1;
        break;
      case "CAPTCHA_BLOCKED":
        counts.captchaBlocked += 1;
        break;
      case "AUTH_REQUIRED":
        counts.authRequired += 1;
        break;
      case "ERROR":
        counts.errors += 1;
        break;
    }
  }

  const reportPath = path.join(diagnostics.runDir, "planet-claim-report.json");
  const report: PlanetClaimReport = {
    runId: logger.runId,
    claimedAt: new Date().toISOString(),
    dryRun,
    goatRedeemAttempted,
    counts,
    results,
    reportPath,
  };

  await mkdir(diagnostics.runDir, { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2), "utf8");

  logger.event({
    step: "PLANET_CLAIM_COMPLETE",
    status:
      counts.errors > 0 || counts.authRequired > 0 || counts.captchaBlocked > 0
        ? "WARN"
        : "SUCCESS",
    message: `Planet claim finished: ${counts.claimed} claimed, ${counts.dryRunStopped} dry-run, ${counts.alreadyCollected} already collected, ${counts.skippedUnsupported} skipped, ${counts.errors} error(s)`,
    data: {
      dry_run: dryRun,
      goat_redeem_attempted: goatRedeemAttempted,
      counts,
      report_path: reportPath,
    },
  });

  return report;
}
