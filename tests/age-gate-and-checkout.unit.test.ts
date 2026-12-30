import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildDayMatchRegex,
  buildMonthMatchRegex,
  buildYearMatchRegex,
} from "../src/store/ageGate.js";
import { isSameStoreOfferUrl } from "../src/store/checkout.js";
import { parseBirthdate } from "../src/store/config.js";

describe("parseBirthdate", () => {
  const ref = new Date("2026-12-29T10:00:00Z");

  it("parses valid adult YYYY-MM-DD dates and applies default", () => {
    const def = parseBirthdate(undefined, "1990-01-01", ref);
    assert.deepEqual(def, { year: 1990, month: 1, day: 1, raw: "1990-01-01" });

    const exact18 = parseBirthdate("2008-12-29", "1990-01-01", ref);
    assert.deepEqual(exact18, {
      year: 2008,
      month: 12,
      day: 29,
      raw: "2008-12-29",
    });
  });

  it("rejects invalid formats, impossible dates, and underage dates", () => {
    assert.throws(() => parseBirthdate("01/01/1990", "1990-01-01", ref), /Invalid AGE_GATE_BIRTHDATE/);
    assert.throws(() => parseBirthdate("1990-02-31", "1990-01-01", ref), /Invalid calendar date/);
    assert.throws(() => parseBirthdate("2008-12-30", "1990-01-01", ref), /adult/);
    assert.throws(() => parseBirthdate("2015-05-10", "1990-01-01", ref), /adult/);
  });
});

describe("age gate date option matchers", () => {
  it("matches padded and unpadded days", () => {
    const day1 = buildDayMatchRegex(1);
    assert.ok(day1.test("1"));
    assert.ok(day1.test("01"));
    assert.ok(!day1.test("11"));
    assert.ok(!day1.test("10"));

    const day29 = buildDayMatchRegex(29);
    assert.ok(day29.test("29"));
    assert.ok(!day29.test("2"));
  });

  it("matches numeric, French, and English month labels", () => {
    const jan = buildMonthMatchRegex(1);
    for (const label of ["1", "01", "Janvier", "janv.", "janv", "January", "Jan", "jan."]) {
      assert.ok(jan.test(label), `Expected January regex to match "${label}"`);
    }
    assert.ok(!jan.test("11"));
    assert.ok(!jan.test("Juin"));

    const feb = buildMonthMatchRegex(2);
    for (const label of ["2", "02", "Février", "fevrier", "févr.", "fev", "February", "Feb"]) {
      assert.ok(feb.test(label), `Expected February regex to match "${label}"`);
    }

    const dec = buildMonthMatchRegex(12);
    for (const label of ["12", "Décembre", "decembre", "déc.", "dec", "December"]) {
      assert.ok(dec.test(label), `Expected December regex to match "${label}"`);
    }
    assert.ok(!dec.test("2"));

    assert.throws(() => buildMonthMatchRegex(0));
    assert.throws(() => buildMonthMatchRegex(13));
  });

  it("matches exact years", () => {
    const y = buildYearMatchRegex(1990);
    assert.ok(y.test("1990"));
    assert.ok(!y.test("1991"));
    assert.ok(!y.test("19900"));
  });
});

describe("isSameStoreOfferUrl", () => {
  it("matches same origin and normalized path ignoring query/hash", () => {
    assert.equal(
      isSameStoreOfferUrl(
        "https://odysseus.example.com/p/game-a?lang=fr#top",
        "https://odysseus.example.com/p/game-a/",
      ),
      true,
    );
    assert.equal(
      isSameStoreOfferUrl(
        "https://odysseus.example.com/p/game-a",
        "https://odysseus.example.com/p/game-b",
      ),
      false,
    );
    assert.equal(
      isSameStoreOfferUrl(
        "https://odysseus.example.com/p/game-a",
        "https://example.com/p/game-a",
      ),
      false,
    );
    assert.equal(isSameStoreOfferUrl("not-a-url", "https://odysseus.example.com/p/game-a"), false);
  });
});
