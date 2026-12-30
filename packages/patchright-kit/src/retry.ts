import { setTimeout as sleep } from "node:timers/promises";

export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  onRetry?: (
    error: unknown,
    attempt: number,
    delayMs: number,
  ) => void | Promise<void>;
  sleepFn?: (ms: number) => Promise<void>;
  rng?: () => number;
}

/**
 * Executes an async operation with exponential backoff and symmetric jitter.
 */
export async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(
      `Invalid maxAttempts (${maxAttempts}): expected an integer >= 1`,
    );
  }

  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 500);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 10_000);
  const jitterRatio = Math.min(1, Math.max(0, options.jitterRatio ?? 0.25));
  const shouldRetry = options.shouldRetry ?? (() => true);
  const sleepFn = options.sleepFn ?? ((ms: number) => sleep(ms));
  const rng = options.rng ?? Math.random;

  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await fn(attempt);
    } catch (error) {
      if (attempt >= maxAttempts || !shouldRetry(error, attempt)) {
        throw error;
      }

      const rawDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jitterFactor = 1 + (rng() * 2 - 1) * jitterRatio;
      const delayMs = Math.max(0, Math.round(rawDelay * jitterFactor));

      await options.onRetry?.(error, attempt, delayMs);
      if (delayMs > 0) {
        await sleepFn(delayMs);
      }
    }
  }
}
