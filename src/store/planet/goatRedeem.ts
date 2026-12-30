import type { Page } from "patchright";
import {
  HumanInterventionRequiredError,
  Humanizer,
  findFirstVisible,
  isAnyVisible,
  waitForDomStable,
  waitForHumanIntervention,
  type ArtifactRefs,
  type DiagnosticsCollector,
  type HumanInterventionLoginConfig,
  type StructuredLogger,
} from "@rdartus/patchright-kit";
import type { StoreTargetConfig } from "../stores.js";
import type { GoatRedeemSelectors } from "./selectors.js";

export type GoatRedeemStatus =
  | "REDEEMED"
  | "ALREADY_REDEEMED"
  | "DRY_RUN_STOP"
  | "CAPTCHA_BLOCKED"
  | "AUTH_REQUIRED"
  | "ERROR";

export interface GoatRedeemResult {
  status: GoatRedeemStatus;
  reason: string;
  maskedCode: string;
  finalUrl: string;
  artifacts?: ArtifactRefs;
}

export interface RedeemGoatCodeOptions {
  code: string;
  title?: string;
  goatStore: StoreTargetConfig;
  selectors: GoatRedeemSelectors;
  dryRun: boolean;
  logger: StructuredLogger;
  diagnostics: DiagnosticsCollector;
  humanizer?: Humanizer;
  humanIntervention?: HumanInterventionLoginConfig;
  confirmTimeoutMs?: number;
}

export function maskRedeemCode(code: string): string {
  const clean = code.trim();
  if (clean.length <= 8) {
    return "****";
  }
  return `${clean.slice(0, 4)}...${clean.slice(-4)}`;
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 40) || "code"
  );
}

/**
 * Redeems a GOAT product code on the configured `goatStore.redeemUrl`.
 * Strictly redacts the raw code from all logs and NEVER bypasses Cloudflare Turnstile.
 */
export async function redeemGoatCode(
  page: Page,
  options: RedeemGoatCodeOptions,
): Promise<GoatRedeemResult> {
  const {
    code,
    title = "goat_game",
    goatStore,
    selectors,
    dryRun,
    logger,
    diagnostics,
    humanIntervention,
    confirmTimeoutMs = 15_000,
  } = options;
  const humanizer = options.humanizer ?? new Humanizer({ enabled: false });
  const maskedCode = maskRedeemCode(code);
  const slug = slugify(title);
  const redeemUrl = goatStore.redeemUrl?.trim();

  logger.registerSecret(code);

  if (!redeemUrl) {
    return {
      status: "ERROR",
      reason: "goat_redeem_url_not_configured",
      maskedCode,
      finalUrl: page.url(),
    };
  }

  logger.event({
    step: "GOAT_REDEEM_START",
    status: "START",
    url: redeemUrl,
    message: `Starting GOAT code redemption for "${title}" (${maskedCode})`,
    data: { title, masked_code: maskedCode, dry_run: dryRun },
  });

  try {
    await page.goto(redeemUrl, { waitUntil: "domcontentloaded" });
    await waitForDomStable(page, { logger, settleDelay: 800 });

    const finalUrl = page.url();
    if (/\/login\b|\/signin\b|\/auth\/login\b/i.test(finalUrl)) {
      return {
        status: "AUTH_REQUIRED",
        reason: `redirected_to_goat_login:${finalUrl}`,
        maskedCode,
        finalUrl,
      };
    }

    const loginBtnVisible =
      goatStore.authSelectors.loginTrigger &&
      goatStore.authSelectors.loginTrigger.length > 0
        ? await isAnyVisible(page, goatStore.authSelectors.loginTrigger, 800)
        : { visible: false };
    const loggedInVisible = await isAnyVisible(
      page,
      goatStore.authSelectors.loggedInIndicators,
      1_500,
    );
    if (loginBtnVisible.visible || !loggedInVisible.visible) {
      return {
        status: "AUTH_REQUIRED",
        reason: "goat_session_not_authenticated",
        maskedCode,
        finalUrl,
      };
    }

    const codeField = await findFirstVisible(page, selectors.codeInput, {
      timeoutMs: 10_000,
    });
    await humanizer.type(page, codeField.locator, code);
    await humanizer.delay(400, 900);

    // Wait briefly to see whether Turnstile auto-passes and enables Continue.
    let continueEnabled = await isAnyVisible(
      page,
      selectors.continueButtonEnabled,
      1_800,
    );

    const runTurnstileIntervention = async (): Promise<
      GoatRedeemResult | "continue"
    > => {
      try {
        await waitForHumanIntervention(page, {
          reason: "goat_redeem_turnstile",
          logger,
          diagnostics,
          remoteUiEnabled: humanIntervention?.enabled ?? false,
          remoteUiUrl: humanIntervention?.remoteUiUrl,
          notifyWebhookUrl: humanIntervention?.notifyWebhookUrl,
          timeoutMs: humanIntervention?.timeoutMs ?? 0,
          challengeSelectors: selectors.turnstileContainer,
          resolvedIndicators: [
            ...selectors.successIndicators,
            ...selectors.alreadyRedeemedIndicators,
            { css: "button[aria-label='Redeem the code']" },
          ],
        });
      } catch (error) {
        if (error instanceof HumanInterventionRequiredError) {
          return {
            status: "CAPTCHA_BLOCKED",
            reason: error.reason,
            maskedCode,
            finalUrl: page.url(),
          };
        }
        throw error;
      }

      await waitForDomStable(page, { logger, settleDelay: 800 });

      if (
        (await isAnyVisible(page, selectors.successIndicators, 800)).visible
      ) {
        const artifacts = await diagnostics.captureBundle(
          page,
          `goat_redeem_done_${slug}`,
        );
        return {
          status: "REDEEMED",
          reason: "goat_redeem_confirmed_after_intervention",
          maskedCode,
          finalUrl: page.url(),
          artifacts,
        };
      }
      if (
        (await isAnyVisible(page, selectors.alreadyRedeemedIndicators, 800))
          .visible
      ) {
        return {
          status: "ALREADY_REDEEMED",
          reason: "code_already_redeemed",
          maskedCode,
          finalUrl: page.url(),
        };
      }
      if ((await isAnyVisible(page, selectors.errorIndicators, 800)).visible) {
        const artifacts = await diagnostics.captureBundle(
          page,
          `goat_redeem_err_${slug}`,
        );
        return {
          status: "ERROR",
          reason: "goat_redeem_error_message_displayed",
          maskedCode,
          finalUrl: page.url(),
          artifacts,
        };
      }

      return "continue";
    };

    let handledStep1InIntervention = false;
    if (!continueEnabled.visible) {
      const turnstile = await isAnyVisible(
        page,
        selectors.turnstileContainer,
        800,
      );
      if (turnstile.visible) {
        const outcome = await runTurnstileIntervention();
        if (outcome !== "continue") {
          return outcome;
        }
        const codeInputStillVisible = (
          await isAnyVisible(page, selectors.codeInput, 800)
        ).visible;
        if (!codeInputStillVisible) {
          handledStep1InIntervention = true;
        }
        continueEnabled = await isAnyVisible(
          page,
          selectors.continueButtonEnabled,
          3_000,
        );
      }
    }

    if (dryRun) {
      const artifacts = await diagnostics.captureBundle(
        page,
        `goat_redeem_dry_run_${slug}`,
      );
      logger.event({
        step: "GOAT_REDEEM_DRY_RUN",
        status: "SKIP",
        url: page.url(),
        message: `DRY_RUN=true — stopped before clicking Continue on GOAT redeem page (${maskedCode})`,
        artifacts,
        data: { title, masked_code: maskedCode },
      });
      return {
        status: "DRY_RUN_STOP",
        reason: "dry_run_guard_before_redeem",
        maskedCode,
        finalUrl: page.url(),
        artifacts,
      };
    }

    if (!handledStep1InIntervention) {
      if (!continueEnabled.visible) {
        const artifacts = await diagnostics.captureBundle(
          page,
          `goat_redeem_disabled_${slug}`,
        );
        return {
          status: "ERROR",
          reason: "goat_continue_button_remained_disabled",
          maskedCode,
          finalUrl: page.url(),
          artifacts,
        };
      }

      const continueBtn = await findFirstVisible(
        page,
        selectors.continueButtonEnabled,
        { timeoutMs: 5_000 },
      );
      await humanizer.click(page, continueBtn.locator);
      await waitForDomStable(page, { logger, settleDelay: 1_000 });

      // Wait for step 1 transition: either Redeem button appears or an immediate
      // outcome (already redeemed / error / success) is displayed.
      const step1Transition = await Promise.any([
        findFirstVisible(page, selectors.confirmRedeemButton, {
          timeoutMs: 8_000,
        }).then(() => "step2" as const),
        findFirstVisible(page, selectors.successIndicators, {
          timeoutMs: 8_000,
        }).then(() => "success" as const),
        findFirstVisible(page, selectors.alreadyRedeemedIndicators, {
          timeoutMs: 8_000,
        }).then(() => "already_redeemed" as const),
        findFirstVisible(page, selectors.errorIndicators, {
          timeoutMs: 8_000,
        }).then(() => "error" as const),
      ]).catch(() => "stalled" as const);

      if (step1Transition === "already_redeemed") {
        return {
          status: "ALREADY_REDEEMED",
          reason: "code_already_redeemed",
          maskedCode,
          finalUrl: page.url(),
        };
      }
      if (step1Transition === "error") {
        const artifacts = await diagnostics.captureBundle(
          page,
          `goat_redeem_err_${slug}`,
        );
        return {
          status: "ERROR",
          reason: "goat_redeem_error_message_displayed",
          maskedCode,
          finalUrl: page.url(),
          artifacts,
        };
      }
      if (step1Transition === "success") {
        const artifacts = await diagnostics.captureBundle(
          page,
          `goat_redeem_done_${slug}`,
        );
        return {
          status: "REDEEMED",
          reason: "goat_redeem_confirmed_step1",
          maskedCode,
          finalUrl: page.url(),
          artifacts,
        };
      }

      if (step1Transition === "stalled") {
        const codeInputStillVisible = (
          await isAnyVisible(page, selectors.codeInput, 500)
        ).visible;
        const turnstileIframeVisible = (
          await isAnyVisible(
            page,
            [{ css: "iframe[src*='challenges.cloudflare.com']" }],
            500,
          )
        ).visible;
        if (codeInputStillVisible && turnstileIframeVisible) {
          const outcome = await runTurnstileIntervention();
          if (outcome !== "continue") {
            return outcome;
          }
        }
      }
    }

    // Step-2 confirmation card on GOAT redeem page.
    const confirmCheck = await isAnyVisible(
      page,
      selectors.confirmRedeemButton,
      5_000,
    );
    if (confirmCheck.visible) {
      const confirmBtn = await findFirstVisible(
        page,
        selectors.confirmRedeemButton,
        { timeoutMs: 5_000 },
      );
      await humanizer.click(page, confirmBtn.locator);
      await waitForDomStable(page, { logger, settleDelay: 1_000 });
    }

    const outcome = await Promise.any([
      findFirstVisible(page, selectors.successIndicators, {
        timeoutMs: confirmTimeoutMs,
      }).then(() => "REDEEMED" as const),
      findFirstVisible(page, selectors.alreadyRedeemedIndicators, {
        timeoutMs: confirmTimeoutMs,
      }).then(() => "ALREADY_REDEEMED" as const),
      findFirstVisible(page, selectors.errorIndicators, {
        timeoutMs: confirmTimeoutMs,
      }).then(() => "ERROR" as const),
    ]).catch(() => "TIMEOUT" as const);

    const artifacts = await diagnostics.captureBundle(
      page,
      outcome === "REDEEMED"
        ? `goat_redeem_done_${slug}`
        : `goat_redeem_outcome_${slug}`,
    );

    if (outcome === "REDEEMED") {
      logger.event({
        step: "GOAT_REDEEM_COMPLETE",
        status: "SUCCESS",
        url: page.url(),
        message: `Redeemed GOAT code for "${title}" (${maskedCode})`,
        artifacts,
        data: { title, masked_code: maskedCode },
      });
      return {
        status: "REDEEMED",
        reason: "goat_redeem_confirmed",
        maskedCode,
        finalUrl: page.url(),
        artifacts,
      };
    }

    if (outcome === "ALREADY_REDEEMED") {
      return {
        status: "ALREADY_REDEEMED",
        reason: "code_already_redeemed",
        maskedCode,
        finalUrl: page.url(),
        artifacts,
      };
    }

    return {
      status: "ERROR",
      reason:
        outcome === "TIMEOUT"
          ? "goat_redeem_confirmation_timeout"
          : "goat_redeem_error_message_displayed",
      maskedCode,
      finalUrl: page.url(),
      artifacts,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const artifacts = await diagnostics.captureBundle(
      page,
      `goat_redeem_err_${slug}`,
    );
    logger.error("GOAT_REDEEM_ERROR", message, {
      url: page.url(),
      artifacts,
      data: { title, masked_code: maskedCode },
    });
    return {
      status: "ERROR",
      reason: message,
      maskedCode,
      finalUrl: page.url(),
      artifacts,
    };
  }
}
