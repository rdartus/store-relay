import type { Response } from "patchright";

export const MAX_RETRY_AFTER_MS = 60_000;
export const NON_RETRYABLE_STATUSES = new Set([404, 410]);
export const TRANSIENT_STATUSES = new Set([
  429, 502, 503, 504, 520, 521, 522, 523, 524,
]);

export class HttpStatusError extends Error {
  readonly status: number;
  readonly url: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;

  constructor(
    status: number,
    url: string,
    retryable: boolean,
    retryAfterMs?: number,
  ) {
    super(
      `HTTP ${status} while fetching ${url}${retryAfterMs ? ` (Retry-After ${retryAfterMs}ms)` : ""}`,
    );
    this.name = "HttpStatusError";
    this.status = status;
    this.url = url;
    this.retryable = retryable;
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

/**
 * Parses an HTTP `Retry-After` header (delta-seconds or HTTP-date) into ms,
 * capped at `maxMs`.
 */
export function parseRetryAfterMs(
  headerValue: string | undefined,
  maxMs = MAX_RETRY_AFTER_MS,
): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1_000, maxMs);
    }
    return undefined;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = Math.max(0, parsedDate - Date.now());
    return Math.min(delta, maxMs);
  }
  return undefined;
}

/**
 * Throws an HttpStatusError for 4xx/5xx responses, classifying retryability:
 * 404/410 are permanent, known transient statuses (429, 5xx, Cloudflare 52x)
 * are retryable and carry a parsed Retry-After when present.
 */
export function assertOkOrThrowHttpStatus(
  response: Response | null,
  url: string,
): { retryAfterMs?: number } {
  if (!response) {
    return {};
  }
  const status = response.status();
  if (status < 400) {
    return {};
  }
  if (NON_RETRYABLE_STATUSES.has(status)) {
    throw new HttpStatusError(status, url, false);
  }
  if (TRANSIENT_STATUSES.has(status)) {
    const retryAfterMs = parseRetryAfterMs(response.headers()["retry-after"]);
    throw new HttpStatusError(status, url, true, retryAfterMs);
  }
  throw new HttpStatusError(status, url, status >= 500);
}
