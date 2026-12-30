import type { BrowserContext, Page } from "patchright";
import type { SecretValue } from "../config.js";
import { Humanizer } from "../human.js";
import {
  findFirstVisible,
  formatSelectorChain,
  isAnyVisible,
  SelectorNotFoundError,
  waitForDomStable,
  type SelectorChain,
} from "../nav.js";
import type { DiagnosticsCollector } from "../observability/diagnostics.js";
import {
  DEFAULT_HUMAN_CHALLENGE_SELECTORS,
  HumanInterventionRequiredError,
  detectHumanIntervention,
  waitForHumanIntervention,
} from "../observability/humanIntervention.js";
import type { StructuredLogger } from "../observability/logger.js";
import { handleMfaIfPresent, type MfaSelectors } from "./mfa.js";

export interface AuthSelectors {
  profileMenuTrigger?: SelectorChain;
  loggedInIndicators: SelectorChain;
  loginTrigger?: SelectorChain;
  usernameInput: SelectorChain;
  nextButton?: SelectorChain;
  passwordInput: SelectorChain;
  submitButton: SelectorChain;
  postLoginIndicators?: SelectorChain;
  challengeIndicators?: SelectorChain;
  mfa?: MfaSelectors;
}

export interface HumanInterventionLoginConfig {
  enabled: boolean;
  timeoutMs: number;
  remoteUiUrl?: string;
  notifyWebhookUrl?: string;
}

export interface SimpleLoginOptions {
  siteUrl: string;
  loginUrl?: string;
  username: SecretValue;
  password: SecretValue;
  totpSecret?: SecretValue;
  trustDevice?: boolean;
  selectors: AuthSelectors;
  logger: StructuredLogger;
  humanizer?: Humanizer;
  diagnostics?: DiagnosticsCollector;
  humanIntervention?: HumanInterventionLoginConfig;
  loginTimeoutMs?: number;
  elementTimeoutMs?: number;
  mfaDetectionTimeoutMs?: number;
}

export interface LoginResult {
  alreadyLoggedIn: boolean;
  mfaTriggered: boolean;
  cookieNames: string[];
}

/**
 * Performs a generic password login with optional two-step username -> next -> password,
 * persistent session detection, and automatic TOTP 2FA handling.
 */
export async function performSimpleLogin(
  page: Page,
  context: BrowserContext,
  options: SimpleLoginOptions,
): Promise<LoginResult> {
  const {
    siteUrl,
    loginUrl,
    username,
    password,
    totpSecret,
    trustDevice = true,
    selectors,
    logger,
    diagnostics,
    loginTimeoutMs = 20_000,
    elementTimeoutMs = 10_000,
    mfaDetectionTimeoutMs = 2_000,
  } = options;
  const humanizer = options.humanizer ?? new Humanizer({ enabled: false });

  logger.registerSecret(username);
  logger.registerSecret(password);
  logger.registerSecret(totpSecret);

  let lastSelectorAttempted: string | undefined;

  const failWithDiagnostics = async (
    step: string,
    error: unknown,
    selectorAttempted?: string,
  ): Promise<never> => {
    const err = error instanceof Error ? error : new Error(String(error));
    const effectiveSelector =
      selectorAttempted ??
      (err instanceof SelectorNotFoundError ? err.selectorAttempted : undefined);

    const artifacts = diagnostics
      ? await diagnostics.captureBundle(page, "login_err")
      : undefined;

    logger.error(step, err.message, {
      url: page.url(),
      selector_attempted: effectiveSelector,
      error_type: err.name,
      ...(artifacts ? { artifacts } : {}),
    });

    throw err;
  };

  try {
    logger.event({
      step: "AUTH_NAVIGATE",
      status: "START",
      url: siteUrl,
      message: "Navigating to target store URL",
    });
    await page.goto(siteUrl, { waitUntil: "domcontentloaded" });
    await waitForDomStable(page, { logger });

    // 1. Direct check for already-active session.
    const directSession = await isAnyVisible(
      page,
      selectors.loggedInIndicators,
      1_500,
    );
    if (directSession.visible) {
      const cookies = await context.cookies();
      const cookieNames = Array.from(new Set(cookies.map((c) => c.name)));
      logger.event({
        step: "AUTH_SESSION_CHECK",
        status: "SKIP",
        url: page.url(),
        message: "Already logged in — skipping login flow",
        data: { cookie_count: cookies.length, cookie_names: cookieNames },
      });
      return { alreadyLoggedIn: true, mfaTriggered: false, cookieNames };
    }

    // 2. Optionally open profile menu to reveal logged-in or login trigger buttons.
    if (selectors.profileMenuTrigger && selectors.profileMenuTrigger.length > 0) {
      const profileCheck = await isAnyVisible(
        page,
        selectors.profileMenuTrigger,
        2_000,
      );
      if (profileCheck.visible) {
        const trigger = await findFirstVisible(
          page,
          selectors.profileMenuTrigger,
          { timeoutMs: elementTimeoutMs },
        );
        lastSelectorAttempted = trigger.selectorText;
        await humanizer.click(page, trigger.locator);
        await humanizer.delay(200, 450);

        const menuSession = await isAnyVisible(
          page,
          selectors.loggedInIndicators,
          1_500,
        );
        if (menuSession.visible) {
          await page.keyboard.press("Escape").catch(() => undefined);
          await humanizer.delay(150, 350);
          const cookies = await context.cookies();
          const cookieNames = Array.from(new Set(cookies.map((c) => c.name)));
          logger.event({
            step: "AUTH_SESSION_CHECK",
            status: "SKIP",
            url: page.url(),
            message: "Already logged in (detected in profile menu) — skipping login flow",
            data: { cookie_count: cookies.length, cookie_names: cookieNames },
          });
          return { alreadyLoggedIn: true, mfaTriggered: false, cookieNames };
        }
      }
    }

    // 3. Navigate to login form (direct URL or trigger button).
    if (loginUrl) {
      logger.event({
        step: "AUTH_OPEN_LOGIN",
        status: "START",
        url: loginUrl,
        message: "Opening configured login URL",
      });
      await page.goto(loginUrl, { waitUntil: "domcontentloaded" });
      await waitForDomStable(page, { logger });
    } else if (selectors.loginTrigger && selectors.loginTrigger.length > 0) {
      lastSelectorAttempted = formatSelectorChain(selectors.loginTrigger);
      const loginBtn = await findFirstVisible(page, selectors.loginTrigger, {
        timeoutMs: elementTimeoutMs,
      });
      lastSelectorAttempted = loginBtn.selectorText;
      logger.info("AUTH_OPEN_LOGIN", "Clicking login trigger");
      await humanizer.click(page, loginBtn.locator);
      await waitForDomStable(page, { logger, settleDelay: 500 });
    }

    // 4. Fill username/email (and support two-step username -> next -> password flows).
    lastSelectorAttempted = formatSelectorChain(selectors.usernameInput);
    const userField = await findFirstVisible(page, selectors.usernameInput, {
      timeoutMs: elementTimeoutMs,
    });
    lastSelectorAttempted = userField.selectorText;
    logger.info("AUTH_FILL_CREDENTIALS", "Filling login identifier");
    await humanizer.type(page, userField.locator, username.reveal());

    const passwordVisibleCheck = await isAnyVisible(
      page,
      selectors.passwordInput,
      800,
    );
    if (
      !passwordVisibleCheck.visible &&
      selectors.nextButton &&
      selectors.nextButton.length > 0
    ) {
      const nextCheck = await isAnyVisible(page, selectors.nextButton, 2_000);
      if (nextCheck.visible) {
        const nextBtn = await findFirstVisible(page, selectors.nextButton, {
          timeoutMs: elementTimeoutMs,
        });
        lastSelectorAttempted = nextBtn.selectorText;
        logger.info("AUTH_NEXT_STEP", "Advancing to password step");
        await humanizer.click(page, nextBtn.locator);
        await waitForDomStable(page, { logger, settleDelay: 400 });
      }
    }

    lastSelectorAttempted = formatSelectorChain(selectors.passwordInput);
    const passField = await findFirstVisible(page, selectors.passwordInput, {
      timeoutMs: elementTimeoutMs,
    });
    lastSelectorAttempted = passField.selectorText;
    logger.info("AUTH_FILL_CREDENTIALS", "Filling password");
    await humanizer.type(page, passField.locator, password.reveal());

    // 5. Submit login form.
    lastSelectorAttempted = formatSelectorChain(selectors.submitButton);
    const submitBtn = await findFirstVisible(page, selectors.submitButton, {
      timeoutMs: elementTimeoutMs,
    });
    lastSelectorAttempted = submitBtn.selectorText;
    logger.info("AUTH_SUBMIT", "Submitting login form");
    await humanizer.click(page, submitBtn.locator);

    // 6. Wait for success, MFA prompt, OR human verification challenge via Promise.any.
    const successIndicators: SelectorChain = [
      ...selectors.loggedInIndicators,
      ...(selectors.postLoginIndicators ?? []),
    ];
    const mfaDetectionIndicators: SelectorChain = selectors.mfa
      ? [
          ...(selectors.mfa.promptIndicators ?? []),
          ...selectors.mfa.codeInput,
          ...(selectors.mfa.multiDigitInputs ?? []),
        ]
      : [];
    const challengeSelectors: SelectorChain =
      selectors.challengeIndicators ?? DEFAULT_HUMAN_CHALLENGE_SELECTORS;

    logger.info(
      "AUTH_WAIT_RESULT",
      "Waiting for login confirmation, 2FA, or human verification",
    );
    const raceTargets: Promise<string>[] = [
      userField.locator
        .waitFor({ state: "detached", timeout: loginTimeoutMs })
        .then(() => "login_form_detached"),
    ];

    if (successIndicators.length > 0) {
      raceTargets.push(
        findFirstVisible(page, successIndicators, {
          timeoutMs: loginTimeoutMs,
        }).then((found) => `indicator:${found.selectorText}`),
      );
    }

    if (mfaDetectionIndicators.length > 0) {
      raceTargets.push(
        findFirstVisible(page, mfaDetectionIndicators, {
          timeoutMs: loginTimeoutMs,
        }).then((found) => `mfa:${found.selectorText}`),
      );
    }

    if (challengeSelectors.length > 0) {
      raceTargets.push(
        findFirstVisible(page, challengeSelectors, {
          timeoutMs: loginTimeoutMs,
        }).then((found) => `challenge:${found.selectorText}`),
      );
    }

    let signal = await Promise.any(raceTargets).catch(() => {
      throw new Error(
        `No login success or 2FA signal after ${loginTimeoutMs}ms (invalid credentials, captcha, or stale selector)`,
      );
    });

    // 6b. If a human verification / CAPTCHA screen is present, wait via Remote UI or fail fast.
    const postSubmitChallenge = signal.startsWith("challenge:")
      ? { needed: true, selectorText: signal }
      : await detectHumanIntervention(page, challengeSelectors, 400);
    if (postSubmitChallenge.needed) {
      await waitForHumanIntervention(page, {
        reason: postSubmitChallenge.selectorText ?? "challenge_detected",
        logger,
        diagnostics,
        remoteUiEnabled: options.humanIntervention?.enabled ?? false,
        remoteUiUrl: options.humanIntervention?.remoteUiUrl,
        notifyWebhookUrl: options.humanIntervention?.notifyWebhookUrl,
        timeoutMs: options.humanIntervention?.timeoutMs ?? 0,
        challengeSelectors,
        resolvedIndicators: [...successIndicators, ...mfaDetectionIndicators],
      });
      signal = "human_intervention_resolved";
    }

    await waitForDomStable(page, { logger, settleDelay: 500 });

    // 7. Handle 2FA / TOTP challenge if present.
    let mfaTriggered = false;
    if (selectors.mfa) {
      const mfaResult = await handleMfaIfPresent(page, {
        totpSecret,
        selectors: selectors.mfa,
        successIndicators,
        logger,
        humanizer,
        diagnostics,
        trustDevice,
        detectionTimeoutMs: signal.startsWith("mfa:")
          ? Math.max(mfaDetectionTimeoutMs, 5_000)
          : mfaDetectionTimeoutMs,
        verificationTimeoutMs: loginTimeoutMs,
      });
      mfaTriggered = mfaResult.triggered;
      if (mfaTriggered) {
        await waitForDomStable(page, { logger, settleDelay: 500 });
      }
    }

    const cookies = await context.cookies();
    const cookieNames = Array.from(new Set(cookies.map((c) => c.name)));
    logger.event({
      step: "AUTH_LOGIN_COMPLETE",
      status: "SUCCESS",
      url: page.url(),
      message: `Login succeeded (${signal}${mfaTriggered ? " + 2FA" : ""})`,
      data: {
        mfa_triggered: mfaTriggered,
        cookie_count: cookies.length,
        cookie_names: cookieNames,
      },
    });

    return { alreadyLoggedIn: false, mfaTriggered, cookieNames };
  } catch (error) {
    // Preserve specialized errors that already captured their diagnostics bundle.
    if (error instanceof HumanInterventionRequiredError) {
      throw error;
    }
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes("STORE_TOTP_SECRET") || msg.includes("2FA")) {
      throw error;
    }
    return failWithDiagnostics("AUTH_LOGIN", error, lastSelectorAttempted);
  }
}
