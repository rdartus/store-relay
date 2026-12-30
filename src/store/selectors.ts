import type {
  AuthSelectors,
  MfaSelectors,
  SelectorChain,
} from "@rdartus/patchright-kit";
import type { StoreTargetFileOverride } from "./stores.js";

export interface ScannerSelectors {
  freeGamesSection?: SelectorChain;
  offerCard: SelectorChain;
  ownedIndicators: SelectorChain;
  ageGateIndicators: SelectorChain;
  priceSelectors: SelectorChain;
  discountSelectors: SelectorChain;
  freeActionIndicators: SelectorChain;
}

export interface AgeGateSelectors {
  gateIndicators: SelectorChain;
  dayField: SelectorChain;
  monthField: SelectorChain;
  yearField: SelectorChain;
  singleDateInput: SelectorChain;
  continueButton: SelectorChain;
}

export interface CheckoutSelectors {
  purchaseCtaButton: SelectorChain;
  cartLink: SelectorChain;
  cartCheckoutButton: SelectorChain;
  checkoutIframe: SelectorChain;
  checkoutTotalPrice: SelectorChain;
  checkoutDiscount: SelectorChain;
  eulaAcceptButton: SelectorChain;
  checkoutAgreementCheckbox: SelectorChain;
  placeOrderButton: SelectorChain;
  orderSuccessIndicators: SelectorChain;
}

export interface StoreSelectorsConfig {
  auth: AuthSelectors;
  scanner: ScannerSelectors;
  ageGate: AgeGateSelectors;
  checkout: CheckoutSelectors;
}

export interface PartialStoreSelectorsConfig {
  auth?: Partial<Omit<AuthSelectors, "mfa">> & {
    mfa?: Partial<MfaSelectors>;
  };
  scanner?: Partial<ScannerSelectors>;
  ageGate?: Partial<AgeGateSelectors>;
  checkout?: Partial<CheckoutSelectors>;
}

export interface StoreConfigFile {
  loginUrl?: string;
  freeGamesUrl?: string;
  selectors?: PartialStoreSelectorsConfig;
  stores?: Partial<Record<string, StoreTargetFileOverride>>;
}

/**
 * Default store-agnostic selectors. Override per target store via
 * /config/store.json, /app/secrets/store.json, or ./store.json.
 */
export const DEFAULT_STORE_SELECTORS: StoreSelectorsConfig = {
  auth: {
    profileMenuTrigger: [
      { role: "button", name: "account\\s*menu|profile|account|compte|profil" },
      { css: "button[aria-label*='profile' i]" },
    ],
    loggedInIndicators: [
      { role: "link", name: "se\\s*déconnecter|log\\s*out|sign\\s*out|déconnexion" },
      { role: "button", name: "se\\s*déconnecter|log\\s*out|sign\\s*out|déconnexion" },
      { css: "a[href*='/logout']" },
      { text: "Log out", exact: true },
      { css: "[data-testid='user-menu']" },
    ],
    loginTrigger: [
      { role: "button", name: "^(log\\s*in|sign\\s*in|connexion|se\\s*connecter)$" },
      { role: "link", name: "^(log\\s*in|sign\\s*in|connexion|se\\s*connecter)$" },
      { css: "a[href*='login' i]" },
    ],
    usernameInput: [
      { css: "input[type='email']" },
      { css: "#Username" },
      { css: "input[name='email']" },
      { css: "input[name='username']" },
    ],
    nextButton: [
      { role: "button", name: "^(continue|next|continuer|suivant)$" },
      { css: "button[type='submit']" },
    ],
    passwordInput: [
      { css: "input[type='password']" },
      { css: "#Password" },
      { css: "input[name='password']" },
    ],
    submitButton: [
      { css: "button[type='submit']" },
      { css: "button[value='login']" },
      { role: "button", name: "^(log\\s*in|sign\\s*in|submit|connexion|se\\s*connecter)$" },
    ],
    postLoginIndicators: [],
    mfa: {
      promptIndicators: [
        {
          text: "two-factor|verification code|authenticator|code de vérification|double authentification",
          exact: false,
        },
      ],
      codeInput: [
        { css: "input[autocomplete='one-time-code']" },
        { css: "input[name='code']" },
        { css: "input[name*='totp' i]" },
        { css: "input[name*='otp' i]" },
        { css: "input[inputmode='numeric']" },
      ],
      multiDigitInputs: [
        { css: "input[name^='code-input-']" },
        { css: "input[maxlength='1'][inputmode='numeric']" },
        { css: "input[maxlength='1'][type='text']" },
      ],
      submitButton: [
        {
          role: "button",
          name: "^(continue|verify|submit|confirm|valider|vérifier|continuer)$",
        },
        { css: "button[type='submit']" },
      ],
      rememberDeviceCheckbox: [
        { label: "remember|trust this device|se souvenir|faire confiance" },
        { css: "input[type='checkbox'][name*='remember' i]" },
      ],
    },
  },
  scanner: {
    freeGamesSection: [
      { css: "section[aria-label*='gratuit' i]" },
      { css: "section[aria-label*='free' i]" },
      { css: "[data-testid='free-games-section']" },
      { css: "main" },
    ],
    offerCard: [
      { css: "a[href*='/p/'], a[href*='/bundles/']" },
    ],
    ownedIndicators: [
      { css: "[data-testid='purchase-cta-button']:has-text('Dans la bibliothèque')" },
      { css: "[data-testid='purchase-cta-button']:has-text('In Library')" },
      { css: "[data-testid='purchase-cta-button']:has-text('Owned')" },
      { text: "Dans la bibliothèque", exact: false },
      { text: "En bibliothèque", exact: false },
      { text: "In Library", exact: false },
      { text: "Possédé", exact: false },
      { text: "Owned", exact: false },
    ],
    ageGateIndicators: [
      { css: "[data-testid='content-gate']" },
      { css: "input[name*='birth' i]" },
      { css: "select[name*='year' i]" },
      { text: "date de naissance", exact: false },
      { text: "vérifier votre âge", exact: false },
      { text: "contenu réservé aux adultes", exact: false },
      { text: "enter your date of birth", exact: false },
      { text: "mature content", exact: false },
    ],
    priceSelectors: [
      { css: "[data-testid*='price' i]" },
      { css: "[data-component*='Price' i]" },
      { css: "[data-testid='purchase-cta-price']" },
    ],
    discountSelectors: [
      { css: "[data-testid*='discount' i]" },
      { css: "[data-component*='Discount' i]" },
    ],
    freeActionIndicators: [
      { role: "button", name: "^(obtenir|get|gratuit|free)$" },
      { css: "[data-testid='purchase-cta-button']" },
    ],
  },
  ageGate: {
    gateIndicators: [
      { css: "[data-testid='content-gate']" },
      { css: "input[name*='birth' i]" },
      { css: "select[name*='year' i]" },
      { text: "Saisissez votre date de naissance", exact: false },
      { text: "date de naissance", exact: false },
      { text: "enter your date of birth", exact: false },
      { text: "contenu réservé aux adultes", exact: false },
      { text: "mature content", exact: false },
    ],
    dayField: [
      { css: "[data-testid='content-gate'] [role='combobox'][aria-label='Jour' i]" },
      { css: "[data-testid='content-gate'] [role='combobox'][aria-label='Day' i]" },
      { role: "combobox", name: "^(jour|day)$" },
      { css: "select[name*='day' i], select[aria-label*='jour' i], select[aria-label*='day' i]" },
      { css: "input[name*='day' i], input[aria-label*='jour' i], input[aria-label*='day' i]" },
    ],
    monthField: [
      { css: "[data-testid='content-gate'] [role='combobox'][aria-label='Mois' i]" },
      { css: "[data-testid='content-gate'] [role='combobox'][aria-label='Month' i]" },
      { role: "combobox", name: "^(mois|month)$" },
      { css: "select[name*='month' i], select[aria-label*='mois' i], select[aria-label*='month' i]" },
      { css: "input[name*='month' i], input[aria-label*='mois' i], input[aria-label*='month' i]" },
    ],
    yearField: [
      { css: "[data-testid='content-gate'] [role='combobox'][aria-label='Année' i]" },
      { css: "[data-testid='content-gate'] [role='combobox'][aria-label='Year' i]" },
      { role: "combobox", name: "^(ann[eé]e|year)$" },
      { css: "select[name*='year' i], select[aria-label*='ann' i], select[aria-label*='year' i]" },
      { css: "input[name*='year' i], input[aria-label*='ann' i], input[aria-label*='year' i]" },
    ],
    singleDateInput: [
      { css: "[data-testid='content-gate'] input[type='date']" },
      { css: "input[type='date']" },
    ],
    continueButton: [
      { css: "[data-testid='content-gate'] button:has-text('Continuer')" },
      { css: "[data-testid='content-gate'] button:has-text('Continue')" },
      { role: "button", name: "^(continuer|continue|valider|confirm|submit|voir la page|view page)$" },
      { css: "[data-testid='content-gate'] button[type='submit']" },
    ],
  },
  checkout: {
    purchaseCtaButton: [
      { css: "[data-testid='purchase-cta-button']" },
      { role: "button", name: "^(obtenir|get|ajouter\\s+au\\s+panier|add\\s+to\\s+cart)$" },
    ],
    cartLink: [
      { role: "button", name: "^(voir\\s+dans\\s+le\\s+panier|view\\s+in\\s+cart)$" },
      { role: "link", name: "^(voir\\s+dans\\s+le\\s+panier|view\\s+in\\s+cart)$" },
    ],
    cartCheckoutButton: [
      { role: "button", name: "^(passer\\s+la\\s+commande|check\\s*out|proc[eé]der\\s+au\\s+paiement)$" },
      { css: "[data-testid='cart-checkout-button']" },
    ],
    checkoutIframe: [
      { css: "#webPurchaseContainer iframe" },
      { css: "iframe[src*='purchase' i]" },
      { css: "iframe[src*='checkout' i]" },
      { css: "[role='dialog'] iframe[title='Paiement' i]" },
      { css: "[role='dialog'] iframe[title='Checkout' i]" },
      { css: "[role='dialog'] iframe[title='Payment' i]" },
      { css: "iframe[title='Paiement' i]" },
    ],
    checkoutTotalPrice: [
      { css: "[data-testid='order-summary-total']" },
      { css: "[data-testid='checkout-total']" },
      { css: ".payment-order-summary .payment-price__value--YOUPAY" },
      { css: ".payment-price__value--YOUPAY" },
      { css: "[data-testid*='total-price' i]" },
      { css: "[data-testid='purchase-price']" },
      {
        css: "#purchase-app span:text-matches('^\\\\s*(?:\\\\d+(?:[.,]\\\\d{1,2})?\\\\s*(?:€|\\\\$|£|EUR|USD|GBP|CAD|CHF|\\\\$US)|(?:€|\\\\$|£|EUR|USD|GBP|CAD|CHF|\\\\$US)\\\\s*\\\\d+(?:[.,]\\\\d{1,2})?)\\\\s*$', 'i')",
      },
    ],
    checkoutDiscount: [
      { css: "[data-testid*='discount' i]" },
      { css: "[data-component*='Discount' i]" },
    ],
    eulaAcceptButton: [
      {
        role: "button",
        name: "^(j['’]accepte|accepter|accept|i\\s+accept|i\\s+agree)$",
      },
    ],
    checkoutAgreementCheckbox: [
      { css: "input[type='checkbox'][name*='refund' i]" },
      { css: "input[type='checkbox'][name*='agree' i]" },
      { css: "input[type='checkbox'][name*='eula' i]" },
    ],
    placeOrderButton: [
      { css: "button.payment-btn" },
      { css: "[data-testid='place-order-button']" },
      {
        role: "button",
        name: "^(passer\\s+la\\s+commande|place\\s+order|confirmer\\s+la\\s+commande|confirm\\s+order|valider\\s+la\\s+commande|ajouter\\s+[àa]\\s+la\\s+biblioth[eè]que|add\\s+to\\s+library)$",
      },
    ],
    orderSuccessIndicators: [
      { css: "[data-testid='order-confirmation']" },
      { css: "[class*='_sidebarBuyButton_']:has-text('Dans la bibliothèque')" },
      { css: "[class*='_sidebarBuyButton_']:has-text('In Library')" },
      { css: "[data-testid='purchase-cta-button']:has-text('Dans la bibliothèque')" },
      { css: "[data-testid='purchase-cta-button']:has-text('In Library')" },
      { text: "Votre commande a été confirmée", exact: false },
      { text: "Your order is confirmed", exact: false },
      { text: "Order confirmed", exact: false },
      { text: "Nous vous remercions pour votre achat", exact: false },
      { text: "C'est dans la boîte", exact: false },
      { text: "Voir dans la bibliothèque", exact: false },
      { text: "Merci pour votre commande", exact: false },
      { text: "Merci d'avoir acheté", exact: false },
      { text: "Thank you for buying", exact: false },
      { text: "Thank you for your order", exact: false },
      { text: "Commande terminée", exact: false },
      { text: "Order complete", exact: false },
      { text: "Afficher dans la bibliothèque", exact: false },
      { text: "View in Library", exact: false },
    ],
  },
};

function mergeSelectorChainWithDefaults(
  overrides: SelectorChain | undefined,
  defaults: SelectorChain,
): SelectorChain {
  if (!overrides) {
    return defaults;
  }
  const seen = new Set<string>();
  const merged: SelectorChain = [];
  for (const spec of [...overrides, ...defaults]) {
    const key = JSON.stringify(spec);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(spec);
    }
  }
  return merged;
}

export function mergeAuthSelectors(
  defaults: AuthSelectors,
  overrides?: Partial<Omit<AuthSelectors, "mfa">> & {
    mfa?: Partial<MfaSelectors>;
  },
): AuthSelectors {
  const defaultMfa = defaults.mfa;
  const overrideMfa = overrides?.mfa;

  const mergedMfa: MfaSelectors | undefined =
    defaultMfa || overrideMfa
      ? {
          promptIndicators:
            overrideMfa?.promptIndicators ?? defaultMfa?.promptIndicators,
          codeInput: overrideMfa?.codeInput ?? defaultMfa?.codeInput ?? [],
          multiDigitInputs:
            overrideMfa?.multiDigitInputs ?? defaultMfa?.multiDigitInputs,
          submitButton: overrideMfa?.submitButton ?? defaultMfa?.submitButton,
          rememberDeviceCheckbox:
            overrideMfa?.rememberDeviceCheckbox ??
            defaultMfa?.rememberDeviceCheckbox,
        }
      : undefined;

  return {
    profileMenuTrigger:
      overrides?.profileMenuTrigger ?? defaults.profileMenuTrigger,
    loggedInIndicators:
      overrides?.loggedInIndicators ?? defaults.loggedInIndicators,
    loginTrigger: overrides?.loginTrigger ?? defaults.loginTrigger,
    usernameInput: overrides?.usernameInput ?? defaults.usernameInput,
    nextButton: overrides?.nextButton ?? defaults.nextButton,
    passwordInput: overrides?.passwordInput ?? defaults.passwordInput,
    submitButton: overrides?.submitButton ?? defaults.submitButton,
    postLoginIndicators:
      overrides?.postLoginIndicators ?? defaults.postLoginIndicators,
    challengeIndicators:
      overrides?.challengeIndicators ?? defaults.challengeIndicators,
    mfa: mergedMfa,
  };
}

export function mergeStoreSelectors(
  defaults: StoreSelectorsConfig,
  overrides?: PartialStoreSelectorsConfig,
): StoreSelectorsConfig {
  const auth = mergeAuthSelectors(defaults.auth, overrides?.auth);

  const scanner: ScannerSelectors = {
    freeGamesSection:
      overrides?.scanner?.freeGamesSection ?? defaults.scanner.freeGamesSection,
    offerCard: overrides?.scanner?.offerCard ?? defaults.scanner.offerCard,
    ownedIndicators:
      overrides?.scanner?.ownedIndicators ?? defaults.scanner.ownedIndicators,
    ageGateIndicators:
      overrides?.scanner?.ageGateIndicators ?? defaults.scanner.ageGateIndicators,
    priceSelectors:
      overrides?.scanner?.priceSelectors ?? defaults.scanner.priceSelectors,
    discountSelectors:
      overrides?.scanner?.discountSelectors ?? defaults.scanner.discountSelectors,
    freeActionIndicators:
      overrides?.scanner?.freeActionIndicators ??
      defaults.scanner.freeActionIndicators,
  };

  const ageGate: AgeGateSelectors = {
    gateIndicators:
      overrides?.ageGate?.gateIndicators ?? defaults.ageGate.gateIndicators,
    dayField: overrides?.ageGate?.dayField ?? defaults.ageGate.dayField,
    monthField: overrides?.ageGate?.monthField ?? defaults.ageGate.monthField,
    yearField: overrides?.ageGate?.yearField ?? defaults.ageGate.yearField,
    singleDateInput:
      overrides?.ageGate?.singleDateInput ?? defaults.ageGate.singleDateInput,
    continueButton:
      overrides?.ageGate?.continueButton ?? defaults.ageGate.continueButton,
  };

  const checkout: CheckoutSelectors = {
    purchaseCtaButton:
      overrides?.checkout?.purchaseCtaButton ??
      defaults.checkout.purchaseCtaButton,
    cartLink: overrides?.checkout?.cartLink ?? defaults.checkout.cartLink,
    cartCheckoutButton:
      overrides?.checkout?.cartCheckoutButton ??
      defaults.checkout.cartCheckoutButton,
    checkoutIframe: mergeSelectorChainWithDefaults(
      overrides?.checkout?.checkoutIframe,
      defaults.checkout.checkoutIframe,
    ),
    checkoutTotalPrice: mergeSelectorChainWithDefaults(
      overrides?.checkout?.checkoutTotalPrice,
      defaults.checkout.checkoutTotalPrice,
    ),
    checkoutDiscount:
      overrides?.checkout?.checkoutDiscount ??
      defaults.checkout.checkoutDiscount,
    eulaAcceptButton: mergeSelectorChainWithDefaults(
      overrides?.checkout?.eulaAcceptButton,
      defaults.checkout.eulaAcceptButton,
    ),
    checkoutAgreementCheckbox:
      overrides?.checkout?.checkoutAgreementCheckbox ??
      defaults.checkout.checkoutAgreementCheckbox,
    placeOrderButton: mergeSelectorChainWithDefaults(
      overrides?.checkout?.placeOrderButton,
      defaults.checkout.placeOrderButton,
    ),
    orderSuccessIndicators: mergeSelectorChainWithDefaults(
      overrides?.checkout?.orderSuccessIndicators,
      defaults.checkout.orderSuccessIndicators,
    ),
  };

  return { auth, scanner, ageGate, checkout };
}
