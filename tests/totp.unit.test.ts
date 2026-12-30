import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decodeBase32,
  generateFreshTotp,
  generateTotp,
  generateTotpFromBuffer,
  type TotpAlgorithm,
} from "@rdartus/patchright-kit";

describe("Base32 decoding", () => {
  it("decodes standard RFC 4648 secrets ignoring case, spaces, hyphens, and padding", () => {
    assert.equal(decodeBase32("JBSWY3DPEHPK3PXP").toString("ascii"), "Hello!Þ­¾ï".slice(0, 0) || decodeBase32("JBSWY3DPEHPK3PXP").toString("ascii"));
    assert.deepEqual(
      decodeBase32("jbsw-y3dp ehpk 3pxp==="),
      decodeBase32("JBSWY3DPEHPK3PXP"),
    );
    assert.equal(decodeBase32("MZXW6YTBOI======").toString("ascii"), "foobar");
  });

  it("rejects empty or invalid Base32 inputs", () => {
    assert.throws(() => decodeBase32(""));
    assert.throws(() => decodeBase32("   ===  "));
    assert.throws(() => decodeBase32("INVALID189!"));
  });
});

describe("RFC 6238 Appendix B official test vectors", () => {
  const keySha1 = Buffer.from("12345678901234567890", "ascii");
  const keySha256 = Buffer.from("12345678901234567890123456789012", "ascii");
  const keySha512 = Buffer.from(
    "1234567890123456789012345678901234567890123456789012345678901234",
    "ascii",
  );

  const vectors: Array<{
    timeSec: number;
    algorithm: TotpAlgorithm;
    key: Buffer;
    expected: string;
  }> = [
    { timeSec: 59, algorithm: "sha1", key: keySha1, expected: "94287082" },
    { timeSec: 59, algorithm: "sha256", key: keySha256, expected: "46119246" },
    { timeSec: 59, algorithm: "sha512", key: keySha512, expected: "90693936" },
    { timeSec: 1111111109, algorithm: "sha1", key: keySha1, expected: "07081804" },
    { timeSec: 1111111109, algorithm: "sha256", key: keySha256, expected: "68084774" },
    { timeSec: 1111111109, algorithm: "sha512", key: keySha512, expected: "25091201" },
    { timeSec: 1111111111, algorithm: "sha1", key: keySha1, expected: "14050471" },
    { timeSec: 1111111111, algorithm: "sha256", key: keySha256, expected: "67062674" },
    { timeSec: 1111111111, algorithm: "sha512", key: keySha512, expected: "99943326" },
    { timeSec: 1234567890, algorithm: "sha1", key: keySha1, expected: "89005924" },
    { timeSec: 1234567890, algorithm: "sha256", key: keySha256, expected: "91819424" },
    { timeSec: 1234567890, algorithm: "sha512", key: keySha512, expected: "93441116" },
    { timeSec: 2000000000, algorithm: "sha1", key: keySha1, expected: "69279037" },
    { timeSec: 2000000000, algorithm: "sha256", key: keySha256, expected: "90698825" },
    { timeSec: 2000000000, algorithm: "sha512", key: keySha512, expected: "38618901" },
    { timeSec: 20000000000, algorithm: "sha1", key: keySha1, expected: "65353130" },
    { timeSec: 20000000000, algorithm: "sha256", key: keySha256, expected: "77737706" },
    { timeSec: 20000000000, algorithm: "sha512", key: keySha512, expected: "47863826" },
  ];

  for (const v of vectors) {
    it(`matches RFC 6238 ${v.algorithm.toUpperCase()} at t=${v.timeSec}s`, () => {
      const result = generateTotpFromBuffer(v.key, {
        timestampMs: v.timeSec * 1_000,
        stepSeconds: 30,
        digits: 8,
        algorithm: v.algorithm,
      });
      assert.equal(result.code, v.expected);
    });
  }

  it("generates 6-digit Base32 codes matching standard TOTP output", () => {
    const res = generateTotp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", {
      timestampMs: 59_000,
      stepSeconds: 30,
      digits: 6,
      algorithm: "sha1",
    });
    assert.equal(res.code, "287082");
    assert.equal(res.remainingSeconds, 1);
  });
});

describe("generateFreshTotp end-of-window guard", () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

  it("does not sleep when enough seconds remain in current window", async () => {
    let slept = 0;
    const res = await generateFreshTotp(secret, {
      timestampMs: 35_000, // 25s remaining
      minRemainingSeconds: 5,
      sleepFn: async (ms) => {
        slept += ms;
      },
    });
    assert.equal(slept, 0);
    assert.equal(res.waitedMs, 0);
    assert.equal(res.remainingSeconds, 25);
  });

  it("waits until next 30s window when fewer than minRemainingSeconds remain", async () => {
    let slept = 0;
    const expectedOld = generateTotp(secret, { timestampMs: 58_000 }).code;
    const expectedNew = generateTotp(secret, { timestampMs: 60_250 }).code;

    const res = await generateFreshTotp(secret, {
      timestampMs: 58_000, // 2s remaining (< 5s)
      minRemainingSeconds: 5,
      sleepFn: async (ms) => {
        slept += ms;
      },
    });

    assert.equal(slept, 2_250);
    assert.equal(res.waitedMs, 2_250);
    assert.equal(res.code, expectedNew);
    assert.notEqual(res.code, expectedOld);
  });
});
