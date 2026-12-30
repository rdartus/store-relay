import type { BrowserContext, Page } from "patchright";
import {
  Humanizer,
  findFirstVisible,
  isAnyVisible,
  performSimpleLogin,
  waitForDomStable,
  type DiagnosticsCollector,
  type HumanInterventionLoginConfig,
  type LoginResult,
  type SelectorChain,
  type StructuredLogger,
} from "@rdartus/patchright-kit";
import type { StoreId, StoreTargetConfig } from "./stores.js";

export class StoreAuthRequiredError extends Error {
  readonly storeId: StoreId;

  constructor(storeId: StoreId, message?: string) {
    super(
      message ??
        `Store "${storeId}" requires authentication. Run "npm run docker:session:init:${storeId}" to save session cookies.`,
    );
    this.name = "StoreAuthRequiredError";
    this.storeId = storeId;
  }
}

export interface EnsureStoreAuthenticatedOptions {
  store: StoreTargetConfig;
  targetUrl?: string;
  cookieBannerDismiss?: SelectorChain;
  trustDevice?: boolean;
  logger: StructuredLogger;
  humanizer?: Humanizer;
  diagnostics?: DiagnosticsCollector;
  humanIntervention?: HumanInterventionLoginConfig;
}

/**
 * Ensures the given store session is authenticated using persisted cookies
 * (supporting both direct indicators and profile-menu indicators), or falls
 * back to password+TOTP login if credentials are configured.
 * Throws StoreAuthRequiredError when logged out and no credentials exist.
 */
export async function ensureStoreAuthenticated(
  page: Page,
  context: BrowserContext,
  options: EnsureStoreAuthenticatedOptions,
): Promise<LoginResult> {
  const {
    store,
    targetUrl = store.url,
    cookieBannerDismiss,
    trustDevice = true,
    logger,
    diagnostics,
    humanIntervention,
  } = options;
  const humanizer = options.humanizer ?? new Humanizer({ enabled: false });

  logger.registerSecret(store.login);
  logger.registerSecret(store.password);
  logger.registerSecret(store.totpSecret);

  logger.event({
    step: `${store.id.toUpperCase()}_AUTH_CHECK`,
    status: "START",
    url: targetUrl,
    message: `Checking authentication status for ${store.displayName}`,
  });

  await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
  await waitForDomStable(page, { logger, settleDelay: 800 });

  if (cookieBannerDismiss && cookieBannerDismiss.length > 0) {
    const banner = await isAnyVisible(page, cookieBannerDismiss, 800);
    if (banner.visible) {
      const btn = await findFirstVisible(page, cookieBannerDismiss, {
        timeoutMs: 2_000,
      });
      await humanizer.click(page, btn.locator).catch(() => undefined);
      await humanizer.delay(200, 400);
    }
  }

  // An explicit sign-in trigger is a strong logged-out signal; check it first.
  const loginTriggerVisible =
    store.authSelectors.loginTrigger &&
    store.authSelectors.loginTrigger.length > 0
      ? await isAnyVisible(page, store.authSelectors.loginTrigger, 1_500)
      : { visible: false };

  if (!loginTriggerVisible.visible) {
    // 1. Direct logged-in indicator check.
    const loggedInCheck = await isAnyVisible(
      page,
      store.authSelectors.loggedInIndicators,
      1_500,
    );
    if (loggedInCheck.visible) {
      const cookies = await context.cookies();
      const cookieNames = Array.from(new Set(cookies.map((c) => c.name)));
      logger.event({
        step: `${store.id.toUpperCase()}_AUTH_CHECK`,
        status: "SKIP",
        url: page.url(),
        message: `${store.displayName} already authenticated (${loggedInCheck.selectorText})`,
        data: { cookie_count: cookies.length, cookie_names: cookieNames },
      });
      return { alreadyLoggedIn: true, mfaTriggered: false, cookieNames };
    }

    // 2. Optional profile menu check (for stores where logout lives in a menu).
    if (
      store.authSelectors.profileMenuTrigger &&
      store.authSelectors.profileMenuTrigger.length > 0
    ) {
      const triggerCheck = await isAnyVisible(
        page,
        store.authSelectors.profileMenuTrigger,
        1_500,
      );
      if (triggerCheck.visible) {
        const trigger = await findFirstVisible(
          page,
          store.authSelectors.profileMenuTrigger,
          { timeoutMs: 2_000 },
        );
        await humanizer.click(page, trigger.locator);
        await humanizer.delay(200, 450);

        const menuCheck = await isAnyVisible(
          page,
          store.authSelectors.loggedInIndicators,
          1_500,
        );
        await page.keyboard.press("Escape").catch(() => undefined);
        await humanizer.delay(150, 300);

        if (menuCheck.visible) {
          const cookies = await context.cookies();
          const cookieNames = Array.from(new Set(cookies.map((c) => c.name)));
          logger.event({
            step: `${store.id.toUpperCase()}_AUTH_CHECK`,
            status: "SKIP",
            url: page.url(),
            message: `${store.displayName} already authenticated via profile menu (${menuCheck.selectorText})`,
            data: { cookie_count: cookies.length, cookie_names: cookieNames },
          });
          return { alreadyLoggedIn: true, mfaTriggered: false, cookieNames };
        }
      }
    }
  }

  if (store.login?.reveal() && store.password?.reveal()) {
    return performSimpleLogin(page, context, {
      siteUrl: targetUrl,
      loginUrl: store.loginUrl,
      username: store.login,
      password: store.password,
      totpSecret: store.totpSecret,
      trustDevice,
      selectors: store.authSelectors,
      logger,
      humanizer,
      diagnostics,
      humanIntervention,
    });
  }

  const prefix = store.id.toUpperCase();
  throw new StoreAuthRequiredError(
    store.id,
    `${store.displayName} session is not authenticated and no ${prefix}_LOGIN / ${prefix}_PASSWORD credentials are configured. Run "npm run docker:session:init:${store.id}" to capture cookies via noVNC.`,
  );
}
