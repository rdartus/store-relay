import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveFreeGamesUrl } from "../src/store/config.js";
import {
  evaluateFreeOfferSafety,
  parseDiscountPercent,
  parsePriceAmount,
} from "../src/store/priceGuard.js";
import { extractOfferMetaFromCardText } from "../src/store/scanner.js";

describe("parsePriceAmount (fail-closed)", () => {
  it("accepts strictly zero prices and standalone free labels", () => {
    for (const raw of [
      "0,00 €",
      "0.00€",
      "0 €",
      "0\u00A0€",
      "0,00\u202F€",
      "€0.00",
      "$0.00",
      "0.00 USD",
      "0,00 EUR",
      "£0.00",
      "0 CHF",
      "Gratuit",
      "gratuit maintenant",
      "Free",
      "Free Now",
    ]) {
      const res = parsePriceAmount(raw);
      assert.equal(res.valid, true, `Expected valid for "${raw}"`);
      assert.equal(res.isZero, true, `Expected zero for "${raw}"`);
      assert.equal(res.amountCents, 0, `Expected 0 cents for "${raw}"`);
    }
  });

  it("parses positive prices as valid but non-zero", () => {
    for (const [raw, cents, currency] of [
      ["0,99 €", 99, "EUR"],
      ["0.01 €", 1, "EUR"],
      ["19,99 €", 1999, "EUR"],
      ["$14.99", 1499, "USD"],
      ["4,50 GBP", 450, "GBP"],
    ] as const) {
      const res = parsePriceAmount(raw);
      assert.equal(res.valid, true);
      assert.equal(res.isZero, false);
      assert.equal(res.amountCents, cents);
      assert.equal(res.currency, currency);
    }
  });

  it("rejects ambiguous, disqualified, negative, unknown-currency, or empty values", () => {
    for (const raw of [
      "",
      "   ",
      "0",
      "0,00",
      "0,00 XYZ",
      "-0,00 €",
      "-5,00 €",
      "19,99 € 4,99 €",
      "19,99 € 0,00 €",
      "Essai gratuit",
      "Démo gratuite",
      "Free Trial",
      "Free Demo",
      "À partir de 0 €",
      "Starting at $0.00",
      "Abonnement",
      "Season Pass",
      "Voir le prix",
    ]) {
      const res = parsePriceAmount(raw);
      assert.equal(res.valid, false, `Expected invalid for "${raw}"`);
      assert.equal(res.isZero, false, `Expected non-zero for "${raw}"`);
    }
  });
});

describe("parseDiscountPercent (fail-closed)", () => {
  it("accepts exact 100% discount", () => {
    for (const raw of ["-100%", "-100 %", "100%"]) {
      const res = parseDiscountPercent(raw);
      assert.equal(res.valid, true);
      assert.equal(res.isFullDiscount, true);
      assert.equal(res.percent, 100);
    }
  });

  it("marks partial discounts as valid but not full", () => {
    for (const [raw, pct] of [
      ["-90%", 90],
      ["-75 %", 75],
      ["0%", 0],
    ] as const) {
      const res = parseDiscountPercent(raw);
      assert.equal(res.valid, true);
      assert.equal(res.isFullDiscount, false);
      assert.equal(res.percent, pct);
    }
  });

  it("rejects ambiguous range or invalid discounts", () => {
    for (const raw of ["", "Jusqu'à -100%", "Up to 100%", "-120%", "Promo"]) {
      const res = parseDiscountPercent(raw);
      assert.equal(res.valid, false, `Expected invalid for "${raw}"`);
      assert.equal(res.isFullDiscount, false);
    }
  });
});

describe("evaluateFreeOfferSafety (fail-closed)", () => {
  it("approves strictly free offers (-100% + 0,00 € or explicit free badge)", () => {
    assert.equal(
      evaluateFreeOfferSafety({ priceText: "0,00 €", discountText: "-100%" })
        .eligible,
      true,
    );
    assert.equal(
      evaluateFreeOfferSafety({
        priceText: "Gratuit",
        discountText: "-100\u00A0%",
      }).eligible,
      true,
    );
    assert.equal(
      evaluateFreeOfferSafety({ priceText: "Gratuit" }).eligible,
      true,
    );
    assert.equal(
      evaluateFreeOfferSafety({ freeBadgeText: "Gratuit maintenant" }).eligible,
      true,
    );
  });

  it("rejects every risky or ambiguous combination", () => {
    assert.equal(
      evaluateFreeOfferSafety({
        priceText: "9,99\u00A0€",
        discountText: "-50\u00A0%",
      }).eligible,
      false,
    );
    assert.equal(
      evaluateFreeOfferSafety({ priceText: "0,99 €", discountText: "-100%" })
        .eligible,
      false,
    );
    assert.equal(
      evaluateFreeOfferSafety({ priceText: "Gratuit", discountText: "-50%" })
        .eligible,
      false,
    );
    assert.equal(
      evaluateFreeOfferSafety({ priceText: "0,00 €", discountText: "-90%" })
        .eligible,
      false,
    );
    assert.equal(
      evaluateFreeOfferSafety({
        freeBadgeText: "Gratuit",
        cardText: "Gratuit — Essai gratuit ce week-end",
      }).eligible,
      false,
    );
    assert.equal(
      evaluateFreeOfferSafety({
        freeBadgeText: "Gratuit",
        cardText: "Gratuit -75% 4,99 €",
      }).eligible,
      false,
    );
    assert.equal(evaluateFreeOfferSafety({}).eligible, false);
  });
});

describe("extractOfferMetaFromCardText & resolveFreeGamesUrl", () => {
  it("classifies active free, upcoming, owned, and paid cards", () => {
    const active = extractOfferMetaFromCardText(
      "Gratuit maintenant Example Quest -100% 0,00 €",
    );
    assert.equal(active.isUpcoming, false);
    assert.equal(active.isOwned, false);
    assert.equal(active.freeBadgeText, "Gratuit maintenant");
    assert.equal(active.discountText, "-100%");
    assert.equal(active.priceText, "0,00 €");

    const upcoming = extractOfferMetaFromCardText(
      "Bientôt Next Mystery Game Gratuit du 05 janv. au 12 janv.",
    );
    assert.equal(upcoming.isUpcoming, true);
    assert.equal(upcoming.freeBadgeText, undefined);

    const owned = extractOfferMetaFromCardText(
      "Dans la bibliothèque Already Claimed Game",
    );
    assert.equal(owned.isOwned, true);

    const paid = extractOfferMetaFromCardText(
      "Big Deal Game -75% 59,99 € 14,99 €",
    );
    assert.equal(paid.isUpcoming, false);
    assert.equal(paid.discountText, "-75%");
    assert.equal(paid.priceText, "14,99 €");

    const alienIsolation = extractOfferMetaFromCardText(
      "Gratuit Alien: Isolation Gratuit jusqu'au 29 déc. à 17:00",
    );
    assert.equal(alienIsolation.isUpcoming, false);
    assert.equal(alienIsolation.isOwned, false);
    assert.equal(alienIsolation.freeBadgeText, "Gratuit");
    assert.equal(
      evaluateFreeOfferSafety({
        freeBadgeText: alienIsolation.freeBadgeText,
        cardText: "Gratuit Alien: Isolation Gratuit jusqu'au 29 déc. à 17:00",
      }).eligible,
      true,
    );

    const mystery = extractOfferMetaFromCardText(
      "Jeu mystère Débloque dans 12:00:00",
    );
    assert.equal(mystery.isUpcoming, true);
    assert.equal(mystery.freeBadgeText, undefined);
  });

  it("resolves TARGET_FREE_GAMES_PATH while preserving base lang query param", () => {
    assert.equal(
      resolveFreeGamesUrl("https://store.example.com/?lang=fr", "/free-games"),
      "https://store.example.com/free-games?lang=fr",
    );
    assert.equal(
      resolveFreeGamesUrl(
        "https://store.example.com/?lang=fr",
        "https://store.example.com/fr/free-games?lang=en",
      ),
      "https://store.example.com/fr/free-games?lang=en",
    );
  });
});
