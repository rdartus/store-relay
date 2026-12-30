export interface PriceParseResult {
  valid: boolean;
  isZero: boolean;
  amountCents?: number;
  currency?: string;
  raw: string;
  reason?: string;
}

export interface DiscountParseResult {
  valid: boolean;
  isFullDiscount: boolean;
  percent?: number;
  raw: string;
  reason?: string;
}

export interface FreeOfferPriceInput {
  priceText?: string;
  discountText?: string;
  freeBadgeText?: string;
  cardText?: string;
}

export interface PriceGuardVerdict {
  eligible: boolean;
  reason: string;
  priceCheck?: PriceParseResult;
  discountCheck?: DiscountParseResult;
}

const DISQUALIFYING_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\bessai\s+gratuit\b/i, label: "free_trial_fr" },
  { pattern: /\bd[eé]mo\s+gratuite?\b/i, label: "free_demo_fr" },
  { pattern: /\bfree\s+trial\b/i, label: "free_trial_en" },
  { pattern: /\bfree\s+demo\b/i, label: "free_demo_en" },
  { pattern: /\b[àa]\s+partir\s+de\b/i, label: "starting_at_fr" },
  { pattern: /\bstarting\s+at\b/i, label: "starting_at_en" },
  { pattern: /\babonnement\b/i, label: "subscription_fr" },
  { pattern: /\bsubscription\b/i, label: "subscription_en" },
  { pattern: /\bseason\s+pass\b/i, label: "pass_en" },
  { pattern: /\bgame\s+pass\b/i, label: "pass_en" },
  { pattern: /\bbattle\s+pass\b/i, label: "pass_en" },
];

const AMBIGUOUS_DISCOUNT_PATTERNS: ReadonlyArray<RegExp> = [
  /\bjusqu['’]?[àa]\b/i,
  /\bup\s+to\b/i,
];

const EXPLICIT_FREE_TEXT_RE =
  /^(?:gratuit(?:\s+maintenant)?|free(?:\s+now)?)$/i;

const CURRENCY_TOKEN =
  "(?:\\$US|USD|EUR|GBP|CAD|CHF|€|\\$|£)";

const PRICE_NUMBER_RE = "\\d+(?:[.,]\\d{1,2})?";

const PRICE_BEFORE_CURRENCY_RE = new RegExp(
  `^(${PRICE_NUMBER_RE})\\s*(${CURRENCY_TOKEN})$`,
  "i",
);

const CURRENCY_BEFORE_PRICE_RE = new RegExp(
  `^(${CURRENCY_TOKEN})\\s*(${PRICE_NUMBER_RE})$`,
  "i",
);

// Matches individual numeric amounts inside a text blob (for ambiguity detection)
const ANY_AMOUNT_RE = /\d+(?:[.,]\d{1,2})/g;

function normalizeText(raw: string): string {
  return raw
    .replace(/[\u00A0\u202F\u2009]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function findDisqualifyingQualifier(text: string): string | undefined {
  for (const entry of DISQUALIFYING_PATTERNS) {
    if (entry.pattern.test(text)) {
      return entry.label;
    }
  }
  return undefined;
}

function normalizeCurrency(token: string): string {
  const upper = token.toUpperCase();
  if (upper === "€") return "EUR";
  if (upper === "$" || upper === "$US") return "USD";
  if (upper === "£") return "GBP";
  return upper;
}

function parseAmountToCents(numStr: string): number | null {
  const canonical = numStr.replace(",", ".");
  if (!/^\d+(?:\.\d{1,2})?$/.test(canonical)) {
    return null;
  }
  const [intPart, fracPart = ""] = canonical.split(".");
  const cents = Number(intPart) * 100 + Number(fracPart.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents) || cents < 0) {
    return null;
  }
  return cents;
}

/**
 * Strictly parses a final price string with fail-closed semantics.
 * Only accepts standalone "Gratuit"/"Free" or a single non-negative amount
 * with a recognized currency symbol/code.
 */
export function parsePriceAmount(raw: string): PriceParseResult {
  const normalized = normalizeText(raw);
  if (!normalized) {
    return {
      valid: false,
      isZero: false,
      raw,
      reason: "empty_price",
    };
  }

  const qualifier = findDisqualifyingQualifier(normalized);
  if (qualifier) {
    return {
      valid: false,
      isZero: false,
      raw,
      reason: `disqualified:${qualifier}`,
    };
  }

  if (EXPLICIT_FREE_TEXT_RE.test(normalized)) {
    return {
      valid: true,
      isZero: true,
      amountCents: 0,
      raw,
    };
  }

  // Reject negative numbers immediately.
  if (/^-\s*\d|-\s*[€$£]/.test(normalized)) {
    return {
      valid: false,
      isZero: false,
      raw,
      reason: "negative_price",
    };
  }

  // Reject ambiguous strings containing multiple prices (e.g., crossed-out + final).
  const decimalMatches = normalized.match(ANY_AMOUNT_RE);
  if (decimalMatches && decimalMatches.length > 1) {
    return {
      valid: false,
      isZero: false,
      raw,
      reason: "multiple_amounts",
    };
  }

  let match = PRICE_BEFORE_CURRENCY_RE.exec(normalized);
  let numStr: string | undefined;
  let currencyToken: string | undefined;

  if (match) {
    numStr = match[1];
    currencyToken = match[2];
  } else {
    match = CURRENCY_BEFORE_PRICE_RE.exec(normalized);
    if (match) {
      currencyToken = match[1];
      numStr = match[2];
    }
  }

  if (!numStr || !currencyToken) {
    return {
      valid: false,
      isZero: false,
      raw,
      reason: "unrecognized_price_or_currency",
    };
  }

  const amountCents = parseAmountToCents(numStr);
  if (amountCents === null) {
    return {
      valid: false,
      isZero: false,
      raw,
      reason: "invalid_amount",
    };
  }

  return {
    valid: true,
    isZero: amountCents === 0,
    amountCents,
    currency: normalizeCurrency(currencyToken),
    raw,
  };
}

/**
 * Strictly parses a discount badge string (e.g. "-100%").
 * Rejects ambiguous ranges such as "jusqu'à -100%" / "up to 100%".
 */
export function parseDiscountPercent(raw: string): DiscountParseResult {
  const normalized = normalizeText(raw);
  if (!normalized) {
    return {
      valid: false,
      isFullDiscount: false,
      raw,
      reason: "empty_discount",
    };
  }

  for (const ambiguous of AMBIGUOUS_DISCOUNT_PATTERNS) {
    if (ambiguous.test(normalized)) {
      return {
        valid: false,
        isFullDiscount: false,
        raw,
        reason: "ambiguous_discount_range",
      };
    }
  }

  const match = /^-?\s*(\d{1,3})\s*%$/.exec(normalized);
  if (!match) {
    return {
      valid: false,
      isFullDiscount: false,
      raw,
      reason: "unrecognized_discount",
    };
  }

  const percent = Number(match[1]);
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
    return {
      valid: false,
      isFullDiscount: false,
      raw,
      reason: "discount_out_of_range",
    };
  }

  return {
    valid: true,
    isFullDiscount: percent === 100,
    percent,
    raw,
  };
}

/**
 * Fail-closed financial guard deciding whether an offer is strictly free (0.00 / -100%).
 * Any ambiguity, parsing failure, partial discount, or disqualifying qualifier returns eligible=false.
 */
export function evaluateFreeOfferSafety(
  input: FreeOfferPriceInput,
): PriceGuardVerdict {
  const cardNormalized = input.cardText ? normalizeText(input.cardText) : "";
  if (cardNormalized) {
    const qualifier = findDisqualifyingQualifier(cardNormalized);
    if (qualifier) {
      return {
        eligible: false,
        reason: `disqualified_card:${qualifier}`,
      };
    }
  }

  const priceRaw = input.priceText ? normalizeText(input.priceText) : "";
  const discountRaw = input.discountText ? normalizeText(input.discountText) : "";
  const badgeRaw = input.freeBadgeText ? normalizeText(input.freeBadgeText) : "";

  if (priceRaw) {
    const qualifier = findDisqualifyingQualifier(priceRaw);
    if (qualifier) {
      return {
        eligible: false,
        reason: `disqualified_price:${qualifier}`,
      };
    }
  }

  let discountCheck: DiscountParseResult | undefined;
  if (discountRaw) {
    discountCheck = parseDiscountPercent(discountRaw);
    if (!discountCheck.valid) {
      return {
        eligible: false,
        reason: `invalid_discount:${discountCheck.reason}`,
        discountCheck,
      };
    }
    if (!discountCheck.isFullDiscount) {
      return {
        eligible: false,
        reason: `partial_discount:-${discountCheck.percent}%`,
        discountCheck,
      };
    }
  }

  let priceCheck: PriceParseResult | undefined;
  if (priceRaw) {
    priceCheck = parsePriceAmount(priceRaw);
    if (!priceCheck.valid) {
      return {
        eligible: false,
        reason: `invalid_price:${priceCheck.reason}`,
        priceCheck,
        discountCheck,
      };
    }
    if (!priceCheck.isZero) {
      return {
        eligible: false,
        reason: `nonzero_price:${priceCheck.amountCents}c`,
        priceCheck,
        discountCheck,
      };
    }
    return {
      eligible: true,
      reason: discountCheck
        ? "verified_free_100_percent_and_zero_price"
        : "verified_zero_price",
      priceCheck,
      discountCheck,
    };
  }

  // Fallback when price element is absent: require explicit standalone free badge
  // and no trace of non-zero price or partial discount inside cardText.
  if (badgeRaw && EXPLICIT_FREE_TEXT_RE.test(badgeRaw)) {
    if (cardNormalized) {
      const partialDiscountMatch = /-\s*(\d{1,2})\s*%/.exec(cardNormalized);
      if (partialDiscountMatch) {
        return {
          eligible: false,
          reason: `card_contains_partial_discount:-${partialDiscountMatch[1]}%`,
          discountCheck,
        };
      }
      const nonZeroAmountMatches = cardNormalized.match(
        /(?:\d+(?:[.,]\d{1,2})\s*(?:€|\$|£|EUR|USD|GBP|CAD|CHF)|(?:€|\$|£|EUR|USD|GBP|CAD|CHF)\s*\d+(?:[.,]\d{1,2}))/gi,
      );
      if (nonZeroAmountMatches) {
        const hasPositive = nonZeroAmountMatches.some((token) => {
          const parsed = parsePriceAmount(token);
          return !parsed.valid || !parsed.isZero;
        });
        if (hasPositive) {
          return {
            eligible: false,
            reason: "card_contains_nonzero_price",
            discountCheck,
          };
        }
      }
    }

    return {
      eligible: true,
      reason: "verified_explicit_free_badge",
      discountCheck,
    };
  }

  return {
    eligible: false,
    reason: "missing_price_and_free_badge",
    discountCheck,
  };
}
