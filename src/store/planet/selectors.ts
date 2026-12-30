import type { SelectorChain } from "@rdartus/patchright-kit";

export interface PlanetPlatformPattern {
  slugRegex?: string;
  textRegex?: string;
}

export interface PlanetPlatformPatterns {
  goat: PlanetPlatformPattern;
  odysseus: PlanetPlatformPattern;
  planet: PlanetPlatformPattern;
  other: PlanetPlatformPattern;
}

export interface PlanetScannerSelectors {
  cardContainerSelector: string;
  streamingExcludeSelector: string;
  primaryOfferLinkSelector: string;
  learnMoreLinkSelector: string;
  collectedBadgeSelector: string;
  platformPatterns: PlanetPlatformPatterns;
  cookieBannerDismiss: SelectorChain;
  claimGamesTab: SelectorChain;
  claimGamesTabSelected: SelectorChain;
  offerCard: SelectorChain;
  offerLink: SelectorChain;
  collectedIndicators: SelectorChain;
  detailTitle: SelectorChain;
  detailClaimButton: SelectorChain;
  goatCodeElements: SelectorChain;
  claimSuccessIndicators: SelectorChain;
}

export interface GoatRedeemSelectors {
  redeemForm: SelectorChain;
  codeInput: SelectorChain;
  turnstileContainer: SelectorChain;
  continueButton: SelectorChain;
  continueButtonEnabled: SelectorChain;
  confirmRedeemButton: SelectorChain;
  successIndicators: SelectorChain;
  alreadyRedeemedIndicators: SelectorChain;
  errorIndicators: SelectorChain;
}

export const DEFAULT_PLANET_PLATFORM_PATTERNS: PlanetPlatformPatterns = {
  goat: {
    slugRegex: "(?:^|/|-)(?:goat)(?:$|/|-|\\?)",
    textRegex: "\\bgoat\\b",
  },
  odysseus: {
    slugRegex: "(?:^|/|-)(?:odysseus)(?:$|/|-|\\?)",
    textRegex: "\\bodysseus\\b",
  },
  planet: {
    slugRegex: "(?:^|/|-)(?:planet)(?:$|/|-|\\?)",
    textRegex: "\\bplanet\\b",
  },
  other: {
    slugRegex: "(?:^|/|-)(?:other)(?:$|/|-|\\?)",
  },
};

export const DEFAULT_PLANET_SCANNER_SELECTORS: PlanetScannerSelectors = {
  cardContainerSelector: "[data-a-target='item-card']",
  streamingExcludeSelector: "",
  primaryOfferLinkSelector: "a[data-a-target='FGWPOffer']",
  learnMoreLinkSelector: "a[data-a-target='learn-more-card']",
  collectedBadgeSelector:
    "[data-a-target='ItemCardDetailSuccessStatus'], [data-a-target='offer-claimed-badge'], [data-a-target='buy-box_collected-badge'], [data-a-target='claim-complete'], figure[aria-label='NotificationSuccess']",
  platformPatterns: DEFAULT_PLANET_PLATFORM_PATTERNS,
  cookieBannerDismiss: [
    { css: "button[data-a-target='cookie-policy-banner-dismiss-button']" },
  ],
  claimGamesTab: [
    { css: "button[data-a-target='offer-filter-button-Game']" },
    { css: "button[data-a-target='offer-filter-button-Game-selected']" },
    {
      role: "button",
      name: "^(claim\\s*games|r[eé]cup[eé]rer\\s+des\\s+jeux|jeux\\s+[àa]\\s+r[eé]cup[eé]rer)$",
    },
  ],
  claimGamesTabSelected: [
    { css: "button[data-a-target='offer-filter-button-Game-selected']" },
  ],
  offerCard: [
    { css: "[data-a-target='item-card']:has(a[data-a-target='FGWPOffer'])" },
    { css: "[data-a-target='item-card']:has(a[href*='/claims/'][href*='/dp/'])" },
  ],
  offerLink: [
    { css: "a[data-a-target='FGWPOffer']" },
    { css: "a[data-a-target='learn-more-card'][href*='/claims/']" },
    { css: "a[href*='/claims/'][href*='/dp/']" },
  ],
  collectedIndicators: [
    { css: "[data-a-target='ItemCardDetailSuccessStatus']" },
    { css: "[data-a-target='offer-claimed-badge']" },
    { css: "[data-a-target='buy-box_collected-badge']" },
    { css: "[data-a-target='claim-complete']" },
    { text: "Collected", exact: true },
    { text: "Claimed", exact: true },
    { text: "Récupéré", exact: true },
    { text: "Déjà récupéré", exact: false },
  ],
  detailTitle: [
    { css: "[data-a-target='buy-box_title']" },
    { css: "h1" },
  ],
  detailClaimButton: [
    { css: "button[data-a-target='buy-box_call-to-action']" },
    {
      role: "button",
      name: "^(get\\s*game|claim\\s*game|complete\\s*claim|obtenir\\s+le\\s+jeu|r[eé]cup[eé]rer\\s+le\\s+jeu)$",
    },
  ],
  goatCodeElements: [
    { css: "[data-a-target='claim-code-input'] input" },
    { css: "a[data-a-target='claim-code']" },
    { css: "[data-a-target='claim-summary-claimable-code']" },
    { css: "[data-a-target='code-input'] input" },
    { css: "input[data-a-target*='code' i]" },
    { css: "[data-a-target*='claim-code' i]" },
    { css: "[data-a-target*='redemption-code' i]" },
    { css: "[data-a-target='copy-code-input']" },
    { css: "input[readonly]" },
  ],
  claimSuccessIndicators: [
    { css: "[data-a-target='claim-summary-claimable-code']" },
    { css: "[data-a-target='claim-code-input']" },
    { css: "[data-a-target='claim-success']" },
    { css: "[data-a-target='code-input']" },
    { css: "[data-a-target='buy-box_collected-badge']" },
    { css: "[data-a-target='ItemCardDetailSuccessStatus']" },
    { text: "Success, you received a code", exact: false },
    { text: "Successfully claimed", exact: false },
    { text: "Your game is ready", exact: false },
    { text: "Code copied", exact: false },
    { text: "Récupéré avec succès", exact: false },
    { text: "Votre jeu est prêt", exact: false },
    { text: "You now own", exact: false },
  ],
};

export const DEFAULT_GOAT_REDEEM_SELECTORS: GoatRedeemSelectors = {
  redeemForm: [
    { css: "form[data-testid='redeemForm']" },
  ],
  codeInput: [
    { css: "input#codeInput" },
    { css: "form[data-testid='redeemForm'] input[data-testid='input']" },
    { css: "input[placeholder*='enter code' i]" },
  ],
  turnstileContainer: [
    { css: ".turnstileCaptcha" },
    { css: "iframe[src*='challenges.cloudflare.com']" },
  ],
  continueButton: [
    { css: "button[aria-label='Proceed to the next step']" },
    { css: "form[data-testid='redeemForm'] button[type='submit'][data-testid='button']" },
    { role: "button", name: "^(continue|continuer)$" },
  ],
  continueButtonEnabled: [
    { css: "button[aria-label='Proceed to the next step']:not([disabled])" },
    { css: "form[data-testid='redeemForm'] button[type='submit'][data-testid='button']:not([disabled])" },
  ],
  confirmRedeemButton: [
    { css: "button[aria-label='Redeem the code']:not([disabled])" },
    { css: "form[data-testid='redeemForm'] button[type='submit'][data-testid='button']:not([disabled])" },
    { css: "form[data-testid='redeemForm'] button.primary[data-testid='button']:not([disabled])" },
    {
      role: "button",
      name: "^(redeem|confirm|utiliser|valider|ajouter\\s+[àa]\\s+la\\s+biblioth[eè]que|add\\s+to\\s+library)$",
    },
  ],
  successIndicators: [
    { css: "h1[data-testid='formTitle']:has-text('Code redeemed successfully')" },
    { text: "Code redeemed successfully", exact: false },
    { text: "successfully added", exact: false },
    { text: "has been added to your account", exact: false },
    { text: "a été ajouté à votre compte", exact: false },
    { text: "code redeemed", exact: false },
    { text: "order completed", exact: false },
    { text: "thank you", exact: false },
  ],
  alreadyRedeemedIndicators: [
    { text: "already redeemed", exact: false },
    { text: "already used", exact: false },
    { text: "already own", exact: false },
    { text: "déjà utilisé", exact: false },
    { text: "déjà possédé", exact: false },
    { text: "code has already", exact: false },
  ],
  errorIndicators: [
    { css: "form[data-testid='redeemForm'] .warning:not(:empty)" },
    { text: "invalid code", exact: false },
    { text: "code invalide", exact: false },
    { text: "expired", exact: false },
    { text: "expiré", exact: false },
    { text: "not valid", exact: false },
  ],
};

function mergeChain(
  overrides: SelectorChain | undefined,
  defaults: SelectorChain,
): SelectorChain {
  if (!overrides || overrides.length === 0) {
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

function mergePlatformPatterns(
  defaults: PlanetPlatformPatterns,
  overrides?: Partial<PlanetPlatformPatterns>,
): PlanetPlatformPatterns {
  if (!overrides) {
    return defaults;
  }
  return {
    goat: overrides.goat ?? defaults.goat,
    odysseus: overrides.odysseus ?? defaults.odysseus,
    planet: overrides.planet ?? defaults.planet,
    other: overrides.other ?? defaults.other,
  };
}

export function mergePlanetScannerSelectors(
  defaults: PlanetScannerSelectors,
  overrides?: Partial<PlanetScannerSelectors>,
): PlanetScannerSelectors {
  return {
    cardContainerSelector:
      overrides?.cardContainerSelector ?? defaults.cardContainerSelector,
    streamingExcludeSelector:
      overrides?.streamingExcludeSelector ?? defaults.streamingExcludeSelector,
    primaryOfferLinkSelector:
      overrides?.primaryOfferLinkSelector ?? defaults.primaryOfferLinkSelector,
    learnMoreLinkSelector:
      overrides?.learnMoreLinkSelector ?? defaults.learnMoreLinkSelector,
    collectedBadgeSelector:
      overrides?.collectedBadgeSelector ?? defaults.collectedBadgeSelector,
    platformPatterns: mergePlatformPatterns(
      defaults.platformPatterns,
      overrides?.platformPatterns,
    ),
    cookieBannerDismiss: mergeChain(
      overrides?.cookieBannerDismiss,
      defaults.cookieBannerDismiss,
    ),
    claimGamesTab: mergeChain(overrides?.claimGamesTab, defaults.claimGamesTab),
    claimGamesTabSelected: mergeChain(
      overrides?.claimGamesTabSelected,
      defaults.claimGamesTabSelected,
    ),
    offerCard: mergeChain(overrides?.offerCard, defaults.offerCard),
    offerLink: mergeChain(overrides?.offerLink, defaults.offerLink),
    collectedIndicators: mergeChain(
      overrides?.collectedIndicators,
      defaults.collectedIndicators,
    ),
    detailTitle: mergeChain(overrides?.detailTitle, defaults.detailTitle),
    detailClaimButton: mergeChain(
      overrides?.detailClaimButton,
      defaults.detailClaimButton,
    ),
    goatCodeElements: mergeChain(
      overrides?.goatCodeElements,
      defaults.goatCodeElements,
    ),
    claimSuccessIndicators: mergeChain(
      overrides?.claimSuccessIndicators,
      defaults.claimSuccessIndicators,
    ),
  };
}

export function mergeGoatRedeemSelectors(
  defaults: GoatRedeemSelectors,
  overrides?: Partial<GoatRedeemSelectors>,
): GoatRedeemSelectors {
  return {
    redeemForm: mergeChain(overrides?.redeemForm, defaults.redeemForm),
    codeInput: mergeChain(overrides?.codeInput, defaults.codeInput),
    turnstileContainer: mergeChain(
      overrides?.turnstileContainer,
      defaults.turnstileContainer,
    ),
    continueButton: mergeChain(
      overrides?.continueButton,
      defaults.continueButton,
    ),
    continueButtonEnabled: mergeChain(
      overrides?.continueButtonEnabled,
      defaults.continueButtonEnabled,
    ),
    confirmRedeemButton: mergeChain(
      overrides?.confirmRedeemButton,
      defaults.confirmRedeemButton,
    ),
    successIndicators: mergeChain(
      overrides?.successIndicators,
      defaults.successIndicators,
    ),
    alreadyRedeemedIndicators: mergeChain(
      overrides?.alreadyRedeemedIndicators,
      defaults.alreadyRedeemedIndicators,
    ),
    errorIndicators: mergeChain(
      overrides?.errorIndicators,
      defaults.errorIndicators,
    ),
  };
}
