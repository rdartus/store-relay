import { createHmac } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export type TotpAlgorithm = "sha1" | "sha256" | "sha512";

export interface TotpOptions {
  timestampMs?: number;
  stepSeconds?: number;
  digits?: number;
  algorithm?: TotpAlgorithm;
}

export interface TotpCodeResult {
  code: string;
  remainingSeconds: number;
  periodEndMs: number;
}

export interface FreshTotpOptions extends TotpOptions {
  minRemainingSeconds?: number;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
}

export interface FreshTotpResult extends TotpCodeResult {
  waitedMs: number;
}

/**
 * Decodes an RFC 4648 Base32 secret (case-insensitive, ignores spaces, hyphens,
 * and '=' padding). Rejects empty strings or invalid characters.
 */
export function decodeBase32(secret: string): Buffer {
  const cleaned = secret.toUpperCase().replace(/[\s-]/g, "").replace(/=+$/g, "");
  if (cleaned.length === 0) {
    throw new Error("TOTP secret is empty after normalization");
  }

  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const char of cleaned) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) {
      throw new Error(`Invalid Base32 character "${char}" in TOTP secret`);
    }
    value = (value << 5) | index;
    bits += 5;

    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  if (bytes.length === 0) {
    throw new Error("Decoded TOTP secret produced zero bytes");
  }

  return Buffer.from(bytes);
}

/**
 * Generates an RFC 6238 / RFC 4226 TOTP code from a raw secret key buffer.
 */
export function generateTotpFromBuffer(
  key: Buffer,
  options: TotpOptions = {},
): TotpCodeResult {
  if (key.length === 0) {
    throw new Error("TOTP key buffer must not be empty");
  }

  const timestampMs = options.timestampMs ?? Date.now();
  const stepSeconds = options.stepSeconds ?? 30;
  const digits = options.digits ?? 6;
  const algorithm = options.algorithm ?? "sha1";

  if (!Number.isInteger(stepSeconds) || stepSeconds < 1) {
    throw new Error(`Invalid TOTP stepSeconds: ${stepSeconds}`);
  }
  if (!Number.isInteger(digits) || digits < 6 || digits > 10) {
    throw new Error(`Invalid TOTP digits: ${digits} (expected 6..10)`);
  }

  const stepMs = stepSeconds * 1_000;
  const counter = BigInt(Math.floor(timestampMs / stepMs));
  const periodEndMs = Number((counter + 1n) * BigInt(stepMs));
  const remainingSeconds = Math.max(
    0,
    Math.ceil((periodEndMs - timestampMs) / 1_000),
  );

  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter);

  const hmac = createHmac(algorithm, key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const code = String(binary % 10 ** digits).padStart(digits, "0");

  return {
    code,
    remainingSeconds,
    periodEndMs,
  };
}

/**
 * Generates an RFC 6238 TOTP code from a Base32-encoded secret string.
 */
export function generateTotp(
  secretBase32: string,
  options: TotpOptions = {},
): TotpCodeResult {
  const key = decodeBase32(secretBase32);
  return generateTotpFromBuffer(key, options);
}

/**
 * Generates a fresh TOTP code, automatically waiting for the next time window
 * if fewer than minRemainingSeconds (default: 5s) remain in the current window.
 */
export async function generateFreshTotp(
  secretBase32: string,
  options: FreshTotpOptions = {},
): Promise<FreshTotpResult> {
  const minRemainingSeconds = options.minRemainingSeconds ?? 5;
  const nowFn = options.nowFn ?? Date.now;
  const sleepFn = options.sleepFn ?? ((ms: number) => sleep(ms));

  const key = decodeBase32(secretBase32);
  const initialNow = options.timestampMs ?? nowFn();
  const initial = generateTotpFromBuffer(key, {
    ...options,
    timestampMs: initialNow,
  });

  if (initial.remainingSeconds >= minRemainingSeconds) {
    return { ...initial, waitedMs: 0 };
  }

  const waitedMs = Math.max(250, initial.periodEndMs - initialNow + 250);
  await sleepFn(waitedMs);

  const refreshedNow =
    options.timestampMs !== undefined ? initialNow + waitedMs : nowFn();
  const refreshed = generateTotpFromBuffer(key, {
    ...options,
    timestampMs: refreshedNow,
  });

  return { ...refreshed, waitedMs };
}
