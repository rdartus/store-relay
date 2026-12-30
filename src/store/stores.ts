import type {
  AuthSelectors,
  MfaSelectors,
  SecretValue,
} from "@rdartus/patchright-kit";
import type {
  GoatRedeemSelectors,
  PlanetScannerSelectors,
} from "./planet/selectors.js";

export const KNOWN_STORE_IDS = ["odysseus", "planet", "goat"] as const;
export type StoreId = (typeof KNOWN_STORE_IDS)[number];

export interface StoreTargetConfig {
  id: StoreId;
  displayName: string;
  enabled: boolean;
  url: string;
  freeGamesUrl?: string;
  loginUrl?: string;
  keepAliveUrl: string;
  redeemUrl?: string;
  cookieDomains: string[];
  login?: SecretValue;
  password?: SecretValue;
  totpSecret?: SecretValue;
  authSelectors: AuthSelectors;
  /** True once auth selectors are verified for automated login/keepalive checks. */
  authSelectorsVerified: boolean;
}

export interface StoreTargetFileOverride {
  enabled?: boolean;
  url?: string;
  freeGamesUrl?: string;
  loginUrl?: string;
  keepAliveUrl?: string;
  redeemUrl?: string;
  cookieDomains?: string[];
  auth?: Partial<Omit<AuthSelectors, "mfa">> & {
    mfa?: Partial<MfaSelectors>;
  };
  scanner?: Partial<PlanetScannerSelectors>;
  redeem?: Partial<GoatRedeemSelectors>;
  authSelectorsVerified?: boolean;
}

export const DEFAULT_STORE_COOKIE_DOMAINS: Record<StoreId, string[]> = {
  odysseus: [],
  planet: [],
  goat: [],
};

export const DEFAULT_PLANET_AUTH_SELECTORS: AuthSelectors = {
  loggedInIndicators: [
    { css: "[data-testid='user-menu']" },
    { css: "[data-a-target='user-menu']" },
    {
      css: "[data-a-target='auth-cluster']:has(button):not(:has([data-a-target='sign-in-button']))",
    },
    { role: "button", name: "se\\s*d[eé]connecter|sign\\s*out|log\\s*out" },
  ],
  loginTrigger: [
    { css: "button[data-a-target='sign-in-button']" },
    { role: "button", name: "^(sign\\s*in|se\\s*connecter|connexion)$" },
    { role: "link", name: "^(sign\\s*in|se\\s*connecter|connexion)$" },
    { css: "a[href*='signin' i]" },
  ],
  usernameInput: [
    { css: "input[name='email']" },
    { css: "input[type='email']" },
  ],
  nextButton: [
    { css: "#continue" },
    { css: "input#continue" },
    { role: "button", name: "^(continuer|continue)$" },
  ],
  passwordInput: [
    { css: "input[name='password']" },
    { css: "input[type='password']" },
  ],
  submitButton: [
    { css: "#signInSubmit" },
    { css: "input#signInSubmit" },
    { css: "button[type='submit']" },
  ],
  postLoginIndicators: [],
  mfa: {
    promptIndicators: [
      { css: "input[name='otpCode']" },
      { text: "vérification en deux étapes", exact: false },
      { text: "two-step verification", exact: false },
      { text: "code à usage unique", exact: false },
      { text: "one-time password", exact: false },
    ],
    codeInput: [
      { css: "input[name='otpCode']" },
      { css: "input[autocomplete='one-time-code']" },
    ],
    rememberDeviceCheckbox: [
      { css: "input[name='rememberDevice']" },
      { label: "ne pas demander", exact: false },
      { label: "remember", exact: false },
      { label: "don't require", exact: false },
    ],
    submitButton: [
      { role: "button", name: "^(se\\s*connecter|sign\\s*in|valider|verify)$" },
      { css: "button[type='submit']" },
    ],
  },
};

export const DEFAULT_GOAT_AUTH_SELECTORS: AuthSelectors = {
  loggedInIndicators: [
    { css: "nav.menu-v3--logged-in" },
    { css: "[data-testid='user-menu']" },
    { css: "a[href*='/logout' i]" },
  ],
  loginTrigger: [
    { role: "button", name: "connectez-vous|se\\s*connecter|sign\\s*in" },
    { role: "link", name: "connectez-vous|se\\s*connecter|sign\\s*in" },
    { css: "a[href*='login' i]" },
  ],
  usernameInput: [
    { css: "#login_username" },
    { css: "input[name='login[username]']" },
    { css: "input[type='email']" },
  ],
  passwordInput: [
    { css: "#login_password" },
    { css: "input[name='login[password]']" },
    { css: "input[type='password']" },
  ],
  submitButton: [
    { css: "#login_login" },
    { css: "button[type='submit']" },
  ],
  postLoginIndicators: [],
  mfa: {
    promptIndicators: [
      { css: "#second_step_authentication_token_letter_0" },
      { css: "input[name*='token' i]" },
      { text: "two-step", exact: false },
      { text: "verification code", exact: false },
      { text: "code de vérification", exact: false },
      { text: "double authentification", exact: false },
    ],
    codeInput: [
      { css: "input[name*='token' i]" },
      { css: "input[autocomplete='one-time-code']" },
    ],
    multiDigitInputs: [
      { css: "input[id^='second_step_authentication_token_letter_']" },
      { css: "input[maxlength='1'][type='text']" },
    ],
    submitButton: [
      { css: "#second_step_authentication_send" },
      { role: "button", name: "^(continue|verify|submit|valider|continuer)$" },
      { css: "button[type='submit']" },
    ],
  },
};

export function parseStoreId(raw: string): StoreId {
  const normalized = raw.trim().toLowerCase();
  if ((KNOWN_STORE_IDS as readonly string[]).includes(normalized)) {
    return normalized as StoreId;
  }
  throw new Error(
    `Unknown store id "${raw}" (expected one of: ${KNOWN_STORE_IDS.join(", ")})`,
  );
}

export function parseStoreIdList(
  raw: string | undefined,
): StoreId[] | "auto" {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed || trimmed === "auto") {
    return "auto";
  }
  if (trimmed === "all") {
    return [...KNOWN_STORE_IDS];
  }
  const ids = trimmed
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map(parseStoreId);
  if (ids.length === 0) {
    return "auto";
  }
  return [...new Set(ids)];
}

export function getStoreDomainGroups(
  stores: Record<StoreId, StoreTargetConfig>,
): Record<string, string[]> {
  const groups: Record<string, string[]> = {};
  for (const id of KNOWN_STORE_IDS) {
    groups[id] = [...stores[id].cookieDomains];
  }
  return groups;
}
