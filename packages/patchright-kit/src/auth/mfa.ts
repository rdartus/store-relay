import type { Page } from "patchright";
import type { SecretValue } from "../config.js";
import { Humanizer } from "../human.js";
import {
  findFirstVisible,
  formatSelectorChain,
  isAnyVisible,
  resolveSelector,
  SelectorNotFoundError,
  type SelectorChain,
} from "../nav.js";
import type { DiagnosticsCollector } from "../observability/diagnostics.js";
import type { StructuredLogger } from "../observability/logger.js";
import { generateFreshTotp } from "./totp.js";

export interface MfaSelectors {
  promptIndicators?: SelectorChain;
  codeInput: SelectorChain;
  multiDigitInputs?: SelectorChain;
  submitButton?: SelectorChain;
  rememberDeviceCheckbox?: SelectorChain;
}

export interface MfaOptions {
  totpSecret?: SecretValue;
  selectors: MfaSelectors;
  successIndicators: SelectorChain;
  logger: StructuredLogger;
  humanizer?: Humanizer;
  diagnostics?: DiagnosticsCollector;
  trustDevice?: boolean;
  detectionTimeoutMs?: number;
  verificationTimeoutMs?: number;
  minRemainingSeconds?: number;
}

export interface MfaResult {
  triggered: boolean;
  submitted: boolean;
  trustedDevice: boolean;
}

async function detectMfaScreen(
  page: Page,
  selectors: MfaSelectors,
  timeoutMs: number,
): Promise<{ detected: boolean; selectorText?: string }> {
  const detectionChain: SelectorChain = [
    ...(selectors.promptIndicators ?? []),
    ...selectors.codeInput,
    ...(selectors.multiDigitInputs ?? []),
  ];

  if (detectionChain.length === 0) {
    return { detected: false };
  }

  const check = await isAnyVisible(page, detectionChain, timeoutMs);
  return { detected: check.visible, selectorText: check.selectorText };
}

/**
 * Detects and completes a TOTP 2FA challenge if present.
 * Never logs the TOTP secret or the generated 6-digit code.
 */
export async function handleMfaIfPresent(
  page: Page,
  options: MfaOptions,
): Promise<MfaResult> {
  const {
    totpSecret,
    selectors,
    successIndicators,
    logger,
    diagnostics,
    trustDevice = true,
    detectionTimeoutMs = 2_000,
    verificationTimeoutMs = 20_000,
    minRemainingSeconds = 5,
  } = options;
  const humanizer = options.humanizer ?? new Humanizer({ enabled: false });

  if (totpSecret) {
    logger.registerSecret(totpSecret);
  }

  const detection = await detectMfaScreen(page, selectors, detectionTimeoutMs);
  if (!detection.detected) {
    return { triggered: false, submitted: false, trustedDevice: false };
  }

  logger.event({
    step: "AUTH_MFA_DETECTED",
    status: "START",
    url: page.url(),
    selector_attempted: detection.selectorText,
    message: "2FA / TOTP challenge detected",
  });

  if (!totpSecret) {
    const artifacts = diagnostics
      ? await diagnostics.captureBundle(page, "mfa_missing_secret")
      : undefined;
    const err = new Error("Missing STORE_TOTP_SECRET for 2FA challenge");
    logger.error("AUTH_MFA", err.message, {
      url: page.url(),
      selector_attempted: detection.selectorText,
      error_type: err.name,
      ...(artifacts ? { artifacts } : {}),
    });
    throw err;
  }

  let lastSelectorAttempted = detection.selectorText;

  try {
    const totp = await generateFreshTotp(totpSecret.reveal(), {
      minRemainingSeconds,
    });
    // Register generated code so no error/event line can accidentally leak it.
    logger.registerSecret(totp.code);

    logger.info("AUTH_MFA_CODE_GENERATED", "Generated fresh TOTP code", {
      data: {
        remaining_seconds: totp.remainingSeconds,
        waited_ms: totp.waitedMs,
      },
    });

    // Optional: tick "remember this device" checkbox before submitting.
    let trustedDevice = false;
    if (
      trustDevice &&
      selectors.rememberDeviceCheckbox &&
      selectors.rememberDeviceCheckbox.length > 0
    ) {
      const rememberCheck = await isAnyVisible(
        page,
        selectors.rememberDeviceCheckbox,
        1_000,
      );
      if (rememberCheck.visible) {
        const checkbox = await findFirstVisible(
          page,
          selectors.rememberDeviceCheckbox,
          { timeoutMs: 2_000 },
        );
        lastSelectorAttempted = checkbox.selectorText;
        const alreadyChecked = await checkbox.locator
          .isChecked()
          .catch(() => false);
        if (!alreadyChecked) {
          await humanizer.click(page, checkbox.locator);
          await humanizer.delay(80, 200);
        }
        trustedDevice = true;
        logger.info(
          "AUTH_MFA_TRUST_DEVICE",
          "Enabled remember/trust device option",
        );
      }
    }

    // Fill either a single code input or N individual digit inputs.
    const singleInputCheck = await isAnyVisible(
      page,
      selectors.codeInput,
      1_500,
    );
    let mfaFieldForDetach: ReturnType<typeof resolveSelector> | undefined;

    if (singleInputCheck.visible) {
      const codeField = await findFirstVisible(page, selectors.codeInput, {
        timeoutMs: 5_000,
      });
      lastSelectorAttempted = codeField.selectorText;
      mfaFieldForDetach = codeField.locator;
      await humanizer.type(page, codeField.locator, totp.code);
    } else if (
      selectors.multiDigitInputs &&
      selectors.multiDigitInputs.length > 0
    ) {
      lastSelectorAttempted = formatSelectorChain(selectors.multiDigitInputs);
      const firstMatch = await findFirstVisible(
        page,
        selectors.multiDigitInputs,
        { timeoutMs: 5_000 },
      );
      lastSelectorAttempted = firstMatch.selectorText;
      const allDigits = resolveSelector(page, firstMatch.matched);
      const count = await allDigits.count();
      if (count < totp.code.length) {
        throw new Error(
          `Expected at least ${totp.code.length} MFA digit inputs, found ${count}`,
        );
      }
      mfaFieldForDetach = allDigits.first();
      for (let i = 0; i < totp.code.length; i += 1) {
        await humanizer.type(page, allDigits.nth(i), totp.code[i], {
          clearFirst: false,
        });
      }
    } else {
      throw new SelectorNotFoundError(
        formatSelectorChain([
          ...selectors.codeInput,
          ...(selectors.multiDigitInputs ?? []),
        ]),
        "2FA screen detected but no TOTP input field was found",
      );
    }

    // Click submit if still visible (some stores auto-submit on the 6th digit).
    if (selectors.submitButton && selectors.submitButton.length > 0) {
      const submitCheck = await isAnyVisible(
        page,
        selectors.submitButton,
        1_200,
      );
      if (submitCheck.visible) {
        const submitBtn = await findFirstVisible(page, selectors.submitButton, {
          timeoutMs: 3_000,
        });
        lastSelectorAttempted = submitBtn.selectorText;
        logger.info("AUTH_MFA_SUBMIT", "Submitting 2FA verification code");
        await humanizer.click(page, submitBtn.locator);
      }
    }

    // Wait for MFA verification signal.
    const raceTargets: Promise<string>[] = [];
    if (mfaFieldForDetach) {
      raceTargets.push(
        mfaFieldForDetach
          .waitFor({ state: "detached", timeout: verificationTimeoutMs })
          .then(() => "mfa_form_detached"),
      );
    }
    if (successIndicators.length > 0) {
      raceTargets.push(
        findFirstVisible(page, successIndicators, {
          timeoutMs: verificationTimeoutMs,
        }).then((found) => `indicator:${found.selectorText}`),
      );
    }

    if (raceTargets.length > 0) {
      const signal = await Promise.any(raceTargets).catch(() => {
        throw new Error(
          `No 2FA verification success signal after ${verificationTimeoutMs}ms`,
        );
      });
      logger.event({
        step: "AUTH_MFA_COMPLETE",
        status: "SUCCESS",
        url: page.url(),
        message: `2FA verification succeeded (${signal})`,
        data: { trusted_device: trustedDevice },
      });
    }

    return { triggered: true, submitted: true, trustedDevice };
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    const effectiveSelector =
      err instanceof SelectorNotFoundError
        ? err.selectorAttempted
        : lastSelectorAttempted;

    const artifacts = diagnostics
      ? await diagnostics.captureBundle(page, "mfa_err")
      : undefined;

    logger.error("AUTH_MFA", err.message, {
      url: page.url(),
      selector_attempted: effectiveSelector,
      error_type: err.name,
      ...(artifacts ? { artifacts } : {}),
    });

    throw err;
  }
}
