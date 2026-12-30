import { readdir, readFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import type { BrowserContext } from "patchright";
import { writeFileAtomic } from "../fs.js";
import type { StructuredLogger } from "../observability/logger.js";

export const DEFAULT_NOISE_COOKIE_DOMAINS: readonly string[] = [
  "sannysoft.com",
  "yandex.com",
  "yandex.ru",
  "mc.yandex.com",
];

export type NormalizedCookie = Parameters<
  BrowserContext["addCookies"]
>[0][number];

export interface StoreCookieMetadata {
  updatedAt: string;
  lastVerifiedAt?: string;
  status?: string;
}

export interface CookieJarFile {
  version?: number;
  savedAt: string;
  stores?: Record<string, StoreCookieMetadata>;
  cookies: NormalizedCookie[];
}

export interface NormalizeCookieOptions {
  nowSeconds?: number;
  pruneExpired?: boolean;
}

export interface NormalizeCookieResult {
  cookies: NormalizedCookie[];
  skippedExpired: number;
  skippedInvalid: number;
}

export interface MergeCookiesOptions {
  nowSeconds?: number;
  pruneExpired?: boolean;
  excludeDomains?: readonly string[];
  incomingIncludeDomains?: readonly string[];
  existingIncludeDomains?: readonly string[];
}

export interface MergeCookiesResult {
  cookies: NormalizedCookie[];
  existingCount: number;
  incomingCount: number;
  addedCount: number;
  updatedCount: number;
  preservedCount: number;
  removedExpired: number;
  removedExcluded: number;
  deduplicatedCount: number;
}

export interface LoadCookiesResult {
  loadedCount: number;
  cookieNames: string[];
  skippedExpired: number;
  skippedInvalid: number;
  source: "file" | "base64" | "none";
}

export interface SaveCookiesOptions {
  mode?: number;
  ownerUid?: number;
  ownerGid?: number;
  mergeWithExisting?: boolean;
  pruneExpired?: boolean;
  excludeDomains?: readonly string[];
  incomingIncludeDomains?: readonly string[];
  storeMetadata?: {
    storeId: string;
    verified?: boolean;
    status?: string;
  };
}

export interface SaveCookiesResult {
  savedCount: number;
  cookieNames: string[];
  merged?: boolean;
  addedCount?: number;
  updatedCount?: number;
  preservedCount?: number;
  removedExpired?: number;
  removedExcluded?: number;
  deduplicatedCount?: number;
}

export interface CookieInspectionEntry {
  name: string;
  path: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  expiresAt: string | "session";
  expired: boolean;
  remainingSeconds: number | null;
}

export interface CookieInspectionSummary {
  savedAt?: string;
  stores?: Record<string, StoreCookieMetadata>;
  totalCount: number;
  validCount: number;
  expiredCount: number;
  persistentCount: number;
  sessionOnlyCount: number;
  byDomain: Record<string, CookieInspectionEntry[]>;
}

export type StoreCookieHealthStatus =
  | "ok"
  | "expiring_soon"
  | "expired_only"
  | "missing";

export interface StoreCookieHealth {
  storeId: string;
  status: StoreCookieHealthStatus;
  totalCount: number;
  validCount: number;
  expiredCount: number;
  persistentCount: number;
  sessionOnlyCount: number;
  expiringSoonCount: number;
  earliestPersistentExpiry: string | null;
  latestPersistentExpiry: string | null;
  minRemainingSeconds: number | null;
  domains: string[];
  metadata?: StoreCookieMetadata;
}

export function normalizeCookieDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/^\.+/, "");
}

export function cookieMatchesDomain(
  cookieDomain: string,
  pattern: string,
): boolean {
  const normCookie = normalizeCookieDomain(cookieDomain);
  const normPattern = normalizeCookieDomain(pattern);
  if (!normCookie || !normPattern) {
    return false;
  }
  return normCookie === normPattern || normCookie.endsWith(`.${normPattern}`);
}

function getCookieDomainOrHost(cookie: NormalizedCookie): string {
  if (cookie.domain) {
    return cookie.domain;
  }
  if (cookie.url) {
    try {
      return new URL(cookie.url).hostname;
    } catch {
      return "";
    }
  }
  return "";
}

export function cookieMatchesAnyDomain(
  cookie: NormalizedCookie,
  patterns: readonly string[],
): boolean {
  if (patterns.length === 0) {
    return false;
  }
  const domain = getCookieDomainOrHost(cookie);
  if (!domain) {
    return false;
  }
  return patterns.some((pattern) => cookieMatchesDomain(domain, pattern));
}

export function getCookieKey(cookie: NormalizedCookie): string {
  const domainOrHost = getCookieDomainOrHost(cookie).toLowerCase();
  const cookiePath = cookie.path && cookie.path.length > 0 ? cookie.path : "/";
  return `${domainOrHost}|${cookiePath}|${cookie.name}`;
}

export function normalizeSameSite(
  raw: unknown,
): "Strict" | "Lax" | "None" | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  switch (normalized) {
    case "strict":
      return "Strict";
    case "lax":
      return "Lax";
    case "none":
    case "no_restriction":
      return "None";
    case "unspecified":
    default:
      return undefined;
  }
}

function extractStoreMetadataMap(
  raw: unknown,
): Record<string, StoreCookieMetadata> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const result: Record<string, StoreCookieMetadata> = {};
  for (const [storeId, meta] of Object.entries(raw as Record<string, unknown>)) {
    if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
      continue;
    }
    const obj = meta as Record<string, unknown>;
    if (typeof obj.updatedAt !== "string") {
      continue;
    }
    result[storeId] = {
      updatedAt: obj.updatedAt,
      ...(typeof obj.lastVerifiedAt === "string"
        ? { lastVerifiedAt: obj.lastVerifiedAt }
        : {}),
      ...(typeof obj.status === "string" ? { status: obj.status } : {}),
    };
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function extractRawCookieArray(raw: unknown): {
  entries: unknown[];
  savedAt?: string;
  stores?: Record<string, StoreCookieMetadata>;
} {
  if (Array.isArray(raw)) {
    return { entries: raw };
  }
  if (
    raw !== null &&
    typeof raw === "object" &&
    Array.isArray((raw as Record<string, unknown>).cookies)
  ) {
    const obj = raw as Record<string, unknown>;
    return {
      entries: obj.cookies as unknown[],
      savedAt: typeof obj.savedAt === "string" ? obj.savedAt : undefined,
      stores: extractStoreMetadataMap(obj.stores),
    };
  }
  throw new Error(
    "Cookie data must be a JSON array or an object containing a 'cookies' array",
  );
}

/**
 * Normalizes cookie exports from Playwright cookies(), Playwright storageState,
 * or browser extensions (e.g., Cookie-Editor using expirationDate / no_restriction).
 */
export function normalizeCookieInput(
  raw: unknown,
  nowOrOptions: number | NormalizeCookieOptions = Math.floor(Date.now() / 1000),
): NormalizeCookieResult {
  const nowSeconds =
    typeof nowOrOptions === "number"
      ? nowOrOptions
      : (nowOrOptions.nowSeconds ?? Math.floor(Date.now() / 1000));
  const pruneExpired =
    typeof nowOrOptions === "number"
      ? true
      : (nowOrOptions.pruneExpired ?? true);

  const { entries } = extractRawCookieArray(raw);

  const cookies: NormalizedCookie[] = [];
  let skippedExpired = 0;
  let skippedInvalid = 0;

  for (const item of entries) {
    if (item === null || typeof item !== "object") {
      skippedInvalid += 1;
      continue;
    }

    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name : "";
    const value = typeof obj.value === "string" ? obj.value : "";
    const domain = typeof obj.domain === "string" ? obj.domain : undefined;
    const url = typeof obj.url === "string" ? obj.url : undefined;
    const cookiePath =
      typeof obj.path === "string" && obj.path.length > 0 ? obj.path : "/";

    if (!name || (!domain && !url)) {
      skippedInvalid += 1;
      continue;
    }

    // Handle both Playwright `expires` and browser extension `expirationDate`.
    const rawExpires =
      typeof obj.expires === "number"
        ? obj.expires
        : typeof obj.expirationDate === "number"
          ? obj.expirationDate
          : undefined;

    if (
      pruneExpired &&
      rawExpires !== undefined &&
      Number.isFinite(rawExpires) &&
      rawExpires > 0 &&
      rawExpires < nowSeconds
    ) {
      skippedExpired += 1;
      continue;
    }

    const sameSite = normalizeSameSite(obj.sameSite);
    // Chromium requires Secure=true whenever SameSite=None.
    const secure = sameSite === "None" ? true : Boolean(obj.secure);
    const httpOnly = Boolean(obj.httpOnly);

    const normalized: NormalizedCookie = {
      name,
      value,
      ...(url ? { url } : { domain: domain!, path: cookiePath }),
      ...(rawExpires !== undefined &&
      Number.isFinite(rawExpires) &&
      rawExpires > 0
        ? { expires: Math.floor(rawExpires) }
        : {}),
      httpOnly,
      secure,
      ...(sameSite ? { sameSite } : {}),
    };

    cookies.push(normalized);
  }

  return { cookies, skippedExpired, skippedInvalid };
}

function isCookieExpired(
  cookie: NormalizedCookie,
  nowSeconds: number,
): boolean {
  return (
    cookie.expires !== undefined &&
    Number.isFinite(cookie.expires) &&
    cookie.expires > 0 &&
    cookie.expires < nowSeconds
  );
}

function pickPreferredCookie(
  current: NormalizedCookie,
  candidate: NormalizedCookie,
  nowSeconds: number,
): NormalizedCookie {
  const currentExpired = isCookieExpired(current, nowSeconds);
  const candidateExpired = isCookieExpired(candidate, nowSeconds);
  if (currentExpired !== candidateExpired) {
    return candidateExpired ? current : candidate;
  }
  if (current.expires !== undefined && candidate.expires !== undefined) {
    return candidate.expires >= current.expires ? candidate : current;
  }
  return candidate;
}

function deduplicateCookies(
  cookies: NormalizedCookie[],
  nowSeconds: number,
): { map: Map<string, NormalizedCookie>; deduplicatedCount: number } {
  const map = new Map<string, NormalizedCookie>();
  let deduplicatedCount = 0;

  for (const cookie of cookies) {
    const key = getCookieKey(cookie);
    const prev = map.get(key);
    if (!prev) {
      map.set(key, cookie);
    } else {
      deduplicatedCount += 1;
      map.set(key, pickPreferredCookie(prev, cookie, nowSeconds));
    }
  }

  return { map, deduplicatedCount };
}

function compareCookies(a: NormalizedCookie, b: NormalizedCookie): number {
  const domainA = getCookieDomainOrHost(a).toLowerCase();
  const domainB = getCookieDomainOrHost(b).toLowerCase();
  if (domainA !== domainB) {
    return domainA.localeCompare(domainB);
  }
  const pathA = a.path ?? "/";
  const pathB = b.path ?? "/";
  if (pathA !== pathB) {
    return pathA.localeCompare(pathB);
  }
  return a.name.localeCompare(b.name);
}

/**
 * Merges incoming cookies onto existing cookies, preserving existing keys from
 * unrelated domains, deduplicating identical (domain, path, name) entries,
 * and optionally pruning expired and excluded noise domains.
 */
export function mergeCookies(
  existingRaw: unknown,
  incomingRaw: unknown,
  options: MergeCookiesOptions = {},
): MergeCookiesResult {
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const pruneExpired = options.pruneExpired ?? true;
  const excludeDomains = options.excludeDomains ?? [];
  const incomingIncludeDomains = options.incomingIncludeDomains ?? [];
  const existingIncludeDomains = options.existingIncludeDomains ?? [];

  const existingNorm =
    existingRaw === null || existingRaw === undefined
      ? { cookies: [] as NormalizedCookie[], skippedExpired: 0, skippedInvalid: 0 }
      : normalizeCookieInput(existingRaw, { nowSeconds, pruneExpired });
  const incomingNorm = normalizeCookieInput(incomingRaw, {
    nowSeconds,
    pruneExpired,
  });

  let removedExcluded = 0;

  const filterExisting: NormalizedCookie[] = [];
  for (const cookie of existingNorm.cookies) {
    if (
      (excludeDomains.length > 0 &&
        cookieMatchesAnyDomain(cookie, excludeDomains)) ||
      (existingIncludeDomains.length > 0 &&
        !cookieMatchesAnyDomain(cookie, existingIncludeDomains))
    ) {
      removedExcluded += 1;
      continue;
    }
    filterExisting.push(cookie);
  }

  const filterIncoming: NormalizedCookie[] = [];
  for (const cookie of incomingNorm.cookies) {
    if (
      (excludeDomains.length > 0 &&
        cookieMatchesAnyDomain(cookie, excludeDomains)) ||
      (incomingIncludeDomains.length > 0 &&
        !cookieMatchesAnyDomain(cookie, incomingIncludeDomains))
    ) {
      removedExcluded += 1;
      continue;
    }
    filterIncoming.push(cookie);
  }

  const existingDedup = deduplicateCookies(filterExisting, nowSeconds);
  const incomingDedup = deduplicateCookies(filterIncoming, nowSeconds);

  const merged = new Map<string, NormalizedCookie>(existingDedup.map);
  let addedCount = 0;
  let updatedCount = 0;

  for (const [key, cookie] of incomingDedup.map.entries()) {
    if (merged.has(key)) {
      updatedCount += 1;
    } else {
      addedCount += 1;
    }
    merged.set(key, cookie);
  }

  const preservedCount = Math.max(0, existingDedup.map.size - updatedCount);
  const cookies = Array.from(merged.values()).sort(compareCookies);

  return {
    cookies,
    existingCount: existingNorm.cookies.length,
    incomingCount: incomingNorm.cookies.length,
    addedCount,
    updatedCount,
    preservedCount,
    removedExpired: existingNorm.skippedExpired + incomingNorm.skippedExpired,
    removedExcluded,
    deduplicatedCount:
      existingDedup.deduplicatedCount + incomingDedup.deduplicatedCount,
  };
}

/**
 * Produces a safe inspection summary grouped by domain.
 * Cookie VALUES are strictly omitted.
 */
export function inspectCookiesData(
  raw: unknown,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): CookieInspectionSummary {
  const { entries, savedAt, stores } = extractRawCookieArray(raw);
  const byDomain: Record<string, CookieInspectionEntry[]> = {};

  let totalCount = 0;
  let validCount = 0;
  let expiredCount = 0;
  let persistentCount = 0;
  let sessionOnlyCount = 0;

  for (const item of entries) {
    if (item === null || typeof item !== "object") {
      continue;
    }
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name : "";
    if (!name) {
      continue;
    }

    let domain = typeof obj.domain === "string" ? obj.domain : "";
    if (!domain && typeof obj.url === "string") {
      try {
        domain = new URL(obj.url).hostname;
      } catch {
        domain = "(invalid-url)";
      }
    }
    if (!domain) {
      domain = "(unknown-domain)";
    }

    const cookiePath =
      typeof obj.path === "string" && obj.path.length > 0 ? obj.path : "/";

    const rawExpires =
      typeof obj.expires === "number"
        ? obj.expires
        : typeof obj.expirationDate === "number"
          ? obj.expirationDate
          : undefined;

    const hasExpiry =
      rawExpires !== undefined && Number.isFinite(rawExpires) && rawExpires > 0;
    const expired = hasExpiry ? rawExpires < nowSeconds : false;
    const remainingSeconds = hasExpiry
      ? Math.max(0, Math.floor(rawExpires - nowSeconds))
      : null;

    totalCount += 1;
    if (expired) {
      expiredCount += 1;
    } else {
      validCount += 1;
    }
    if (hasExpiry) {
      persistentCount += 1;
    } else {
      sessionOnlyCount += 1;
    }

    const entry: CookieInspectionEntry = {
      name,
      path: cookiePath,
      httpOnly: Boolean(obj.httpOnly),
      secure: Boolean(obj.secure),
      sameSite: normalizeSameSite(obj.sameSite),
      expiresAt: hasExpiry
        ? new Date(Math.floor(rawExpires) * 1000).toISOString()
        : "session",
      expired,
      remainingSeconds,
    };

    (byDomain[domain] ??= []).push(entry);
  }

  for (const domain of Object.keys(byDomain)) {
    byDomain[domain].sort((a, b) => a.name.localeCompare(b.name));
  }

  return {
    savedAt,
    ...(stores ? { stores } : {}),
    totalCount,
    validCount,
    expiredCount,
    persistentCount,
    sessionOnlyCount,
    byDomain,
  };
}

/**
 * Summarizes cookie health per store based on configured domain groups.
 * Cookie VALUES are strictly omitted.
 */
export function summarizeCookiesByStore(
  summary: CookieInspectionSummary,
  storeDomainGroups: Record<string, readonly string[]>,
  options: { expiringSoonThresholdSeconds?: number } = {},
): StoreCookieHealth[] {
  const threshold = options.expiringSoonThresholdSeconds ?? 7 * 24 * 3600;
  const results: StoreCookieHealth[] = [];

  for (const [storeId, patterns] of Object.entries(storeDomainGroups)) {
    let totalCount = 0;
    let validCount = 0;
    let expiredCount = 0;
    let persistentCount = 0;
    let sessionOnlyCount = 0;
    let expiringSoonCount = 0;
    let earliestRemaining: number | null = null;
    let earliestExpiry: string | null = null;
    let latestRemaining: number | null = null;
    let latestExpiry: string | null = null;
    const matchedDomains: string[] = [];

    for (const [domain, entries] of Object.entries(summary.byDomain)) {
      if (!patterns.some((pattern) => cookieMatchesDomain(domain, pattern))) {
        continue;
      }
      matchedDomains.push(domain);
      for (const entry of entries) {
        totalCount += 1;
        if (entry.expired) {
          expiredCount += 1;
          continue;
        }
        validCount += 1;
        if (entry.expiresAt === "session" || entry.remainingSeconds === null) {
          sessionOnlyCount += 1;
          continue;
        }
        persistentCount += 1;
        if (entry.remainingSeconds < threshold) {
          expiringSoonCount += 1;
        }
        if (
          earliestRemaining === null ||
          entry.remainingSeconds < earliestRemaining
        ) {
          earliestRemaining = entry.remainingSeconds;
          earliestExpiry = entry.expiresAt;
        }
        if (
          latestRemaining === null ||
          entry.remainingSeconds > latestRemaining
        ) {
          latestRemaining = entry.remainingSeconds;
          latestExpiry = entry.expiresAt;
        }
      }
    }

    matchedDomains.sort();

    let status: StoreCookieHealthStatus;
    if (totalCount === 0) {
      status = "missing";
    } else if (validCount === 0) {
      status = "expired_only";
    } else if (persistentCount === 0) {
      status = "expiring_soon";
    } else if (latestRemaining !== null && latestRemaining < threshold) {
      status = "expiring_soon";
    } else {
      status = "ok";
    }

    results.push({
      storeId,
      status,
      totalCount,
      validCount,
      expiredCount,
      persistentCount,
      sessionOnlyCount,
      expiringSoonCount,
      earliestPersistentExpiry: earliestExpiry,
      latestPersistentExpiry: latestExpiry,
      minRemainingSeconds: earliestRemaining,
      domains: matchedDomains,
      ...(summary.stores?.[storeId] ? { metadata: summary.stores[storeId] } : {}),
    });
  }

  return results;
}

export function formatStoreCookieHealthReport(
  healthList: StoreCookieHealth[],
): string {
  const lines: string[] = ["Store health:"];
  for (const h of healthList) {
    const expiryInfo =
      h.latestPersistentExpiry !== null
        ? ` | latest expiry ${h.latestPersistentExpiry}`
        : "";
    const expiringInfo =
      h.expiringSoonCount > 0
        ? ` | ${h.expiringSoonCount} expiring soon`
        : "";
    const verifiedInfo = h.metadata?.lastVerifiedAt
      ? ` | verified ${h.metadata.lastVerifiedAt}`
      : "";
    lines.push(
      `  - ${h.storeId.padEnd(6)} : ${h.status.toUpperCase().padEnd(13)} (${h.validCount} valid, ${h.expiredCount} expired, ${h.persistentCount} persistent, ${h.sessionOnlyCount} session)${expiryInfo}${expiringInfo}${verifiedInfo}`,
    );
  }
  return lines.join("\n");
}

export function formatCookieInspectionReport(
  summary: CookieInspectionSummary,
  sourceLabel: string,
): string {
  const lines: string[] = [];
  lines.push(`Cookie source : ${sourceLabel}`);
  if (summary.savedAt) {
    lines.push(`Saved at      : ${summary.savedAt}`);
  }
  lines.push(
    `Summary       : ${summary.totalCount} total (${summary.validCount} valid, ${summary.expiredCount} expired, ${summary.persistentCount} persistent, ${summary.sessionOnlyCount} session-only)`,
  );

  const domains = Object.keys(summary.byDomain).sort();
  if (domains.length === 0) {
    lines.push("No cookies found.");
    return lines.join("\n");
  }

  for (const domain of domains) {
    const entries = summary.byDomain[domain];
    lines.push(`\n[${domain}] (${entries.length})`);
    for (const c of entries) {
      const flags = [
        c.httpOnly ? "HttpOnly" : "",
        c.secure ? "Secure" : "",
        c.sameSite ? `SameSite=${c.sameSite}` : "",
      ]
        .filter(Boolean)
        .join(", ");
      const status = c.expired
        ? "EXPIRED"
        : c.expiresAt === "session"
          ? "session"
          : `expires ${c.expiresAt}`;
      lines.push(
        `  - ${c.name} (path=${c.path}) | ${status}${flags ? ` | ${flags}` : ""}`,
      );
    }
  }

  return lines.join("\n");
}

export function encodeCookiesToBase64(raw: unknown): string {
  return Buffer.from(JSON.stringify(raw), "utf8").toString("base64");
}

async function applyNormalizedCookies(
  context: BrowserContext,
  parsed: unknown,
  logger: StructuredLogger,
  source: "file" | "base64",
  sourceLabel: string,
): Promise<LoadCookiesResult> {
  const { cookies, skippedExpired, skippedInvalid } =
    normalizeCookieInput(parsed);

  for (const cookie of cookies) {
    if (cookie.value.length >= 8) {
      logger.registerSecret(cookie.value);
    }
  }

  if (cookies.length > 0) {
    await context.addCookies(cookies);
  }

  const cookieNames = [...new Set(cookies.map((c) => c.name))];
  logger.event({
    step: "AUTH_COOKIES_LOADED",
    status: "INFO",
    message: `Loaded ${cookies.length} cookie(s) from ${source}`,
    data: {
      source,
      source_label: sourceLabel,
      loaded_count: cookies.length,
      skipped_expired: skippedExpired,
      skipped_invalid: skippedInvalid,
      cookie_names: cookieNames,
    },
  });

  return {
    loadedCount: cookies.length,
    cookieNames,
    skippedExpired,
    skippedInvalid,
    source,
  };
}

/**
 * Loads session cookies from disk into a BrowserContext.
 * Silently returns 0 when the file does not exist (ENOENT).
 * Never logs cookie values (registers long values for log redaction).
 */
export async function loadCookiesFromFile(
  context: BrowserContext,
  filePath: string,
  logger: StructuredLogger,
): Promise<LoadCookiesResult> {
  let rawContent: string;
  try {
    rawContent = await readFile(filePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      logger.debug("AUTH_COOKIES_LOADED", "No session cookies file found", {
        data: { path: filePath },
      });
      return {
        loadedCount: 0,
        cookieNames: [],
        skippedExpired: 0,
        skippedInvalid: 0,
        source: "none",
      };
    }
    throw error;
  }

  const parsed: unknown = JSON.parse(rawContent);
  return applyNormalizedCookies(context, parsed, logger, "file", filePath);
}

/**
 * Loads session cookies from a Base64-encoded JSON string (e.g., SESSION_COOKIES_B64).
 */
export async function loadCookiesFromBase64(
  context: BrowserContext,
  base64: string,
  logger: StructuredLogger,
): Promise<LoadCookiesResult> {
  const trimmed = base64.trim();
  if (!trimmed) {
    return {
      loadedCount: 0,
      cookieNames: [],
      skippedExpired: 0,
      skippedInvalid: 0,
      source: "none",
    };
  }

  logger.registerSecret(trimmed);
  const decoded = Buffer.from(trimmed, "base64").toString("utf8");
  const parsed: unknown = JSON.parse(decoded);
  return applyNormalizedCookies(
    context,
    parsed,
    logger,
    "base64",
    "SESSION_COOKIES_B64",
  );
}

/**
 * Loads cookies from filePath first; falls back to base64 if file does not exist.
 */
export async function loadSessionCookies(
  context: BrowserContext,
  options: {
    filePath: string;
    base64?: string;
    logger: StructuredLogger;
  },
): Promise<LoadCookiesResult> {
  const fromFile = await loadCookiesFromFile(
    context,
    options.filePath,
    options.logger,
  );
  if (fromFile.source === "file") {
    return fromFile;
  }
  if (options.base64 && options.base64.trim().length > 0) {
    return loadCookiesFromBase64(context, options.base64, options.logger);
  }
  return fromFile;
}

async function readExistingCookieJar(filePath: string): Promise<unknown | null> {
  let rawContent: string;
  try {
    rawContent = await readFile(filePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return null;
    }
    throw error;
  }
  return JSON.parse(rawContent) as unknown;
}

/**
 * Computes a deterministic in-memory SHA-256 fingerprint of a cookie list
 * without ever exposing cookie values.
 */
export function computeCookiesFingerprint(
  cookies: readonly NormalizedCookie[],
): string {
  const entries = cookies
    .map((c) => {
      const host = (c.domain ?? c.url ?? "").toLowerCase();
      const cookiePath = c.path ?? "/";
      const expires = c.expires ?? 0;
      return `${host}|${cookiePath}|${c.name}|${c.value}|${expires}`;
    })
    .sort();
  return createHash("sha256").update(entries.join("\n")).digest("hex");
}

async function writeCookieJarAtomically(
  filePath: string,
  payload: CookieJarFile,
  options: { mode?: number; ownerUid?: number; ownerGid?: number } = {},
): Promise<void> {
  await writeFileAtomic(filePath, JSON.stringify(payload, null, 2), {
    encoding: "utf8",
    mode: options.mode ?? 0o600,
    ownerUid: options.ownerUid,
    ownerGid: options.ownerGid,
  });
}

function buildUpdatedStoreMetadata(
  existingRaw: unknown | null,
  storeMetadata: SaveCookiesOptions["storeMetadata"],
  nowIso: string,
): Record<string, StoreCookieMetadata> | undefined {
  let existingStores: Record<string, StoreCookieMetadata> | undefined;
  if (existingRaw !== null && existingRaw !== undefined) {
    try {
      existingStores = extractRawCookieArray(existingRaw).stores;
    } catch {
      existingStores = undefined;
    }
  }

  const stores: Record<string, StoreCookieMetadata> = existingStores
    ? { ...existingStores }
    : {};

  if (storeMetadata) {
    const prev = stores[storeMetadata.storeId];
    stores[storeMetadata.storeId] = {
      updatedAt: nowIso,
      ...(storeMetadata.verified
        ? { lastVerifiedAt: nowIso }
        : prev?.lastVerifiedAt
          ? { lastVerifiedAt: prev.lastVerifiedAt }
          : {}),
      ...(storeMetadata.status
        ? { status: storeMetadata.status }
        : prev?.status
          ? { status: prev.status }
          : {}),
    };
  }

  return Object.keys(stores).length > 0 ? stores : undefined;
}

function registerCookieSecrets(
  cookies: NormalizedCookie[],
  logger: StructuredLogger | undefined,
): void {
  if (!logger) {
    return;
  }
  for (const cookie of cookies) {
    if (cookie.value.length >= 8) {
      logger.registerSecret(cookie.value);
    }
  }
}

/**
 * Merges incoming cookie data into an existing cookie jar file atomically
 * with 0600 permissions. Never logs cookie values.
 */
export async function mergeCookieDataIntoFile(
  filePath: string,
  incomingRaw: unknown,
  options: Omit<SaveCookiesOptions, "mergeWithExisting"> & {
    logger?: StructuredLogger;
    nowSeconds?: number;
  } = {},
): Promise<SaveCookiesResult> {
  const existingRaw = await readExistingCookieJar(filePath);
  const nowIso = new Date().toISOString();
  const merged = mergeCookies(existingRaw, incomingRaw, {
    nowSeconds: options.nowSeconds,
    pruneExpired: options.pruneExpired ?? true,
    excludeDomains: options.excludeDomains,
    incomingIncludeDomains: options.incomingIncludeDomains,
  });

  registerCookieSecrets(merged.cookies, options.logger);

  const stores = buildUpdatedStoreMetadata(
    existingRaw,
    options.storeMetadata,
    nowIso,
  );
  await writeCookieJarAtomically(
    filePath,
    {
      version: 2,
      savedAt: nowIso,
      ...(stores ? { stores } : {}),
      cookies: merged.cookies,
    },
    options,
  );

  const cookieNames = [...new Set(merged.cookies.map((c) => c.name))];
  options.logger?.event({
    step: "AUTH_COOKIES_SAVED",
    status: "INFO",
    message: `Merged and saved ${merged.cookies.length} cookie(s) to session file`,
    data: {
      path: filePath,
      saved_count: merged.cookies.length,
      merged: true,
      added_count: merged.addedCount,
      updated_count: merged.updatedCount,
      preserved_count: merged.preservedCount,
      removed_expired: merged.removedExpired,
      removed_excluded: merged.removedExcluded,
      deduplicated_count: merged.deduplicatedCount,
      cookie_names: cookieNames,
      ...(options.storeMetadata ? { store_id: options.storeMetadata.storeId } : {}),
    },
  });

  return {
    savedCount: merged.cookies.length,
    cookieNames,
    merged: true,
    addedCount: merged.addedCount,
    updatedCount: merged.updatedCount,
    preservedCount: merged.preservedCount,
    removedExpired: merged.removedExpired,
    removedExcluded: merged.removedExcluded,
    deduplicatedCount: merged.deduplicatedCount,
  };
}

/**
 * Cleans an existing cookie jar file in place by pruning expired cookies,
 * deduplicating entries, and filtering excluded/non-included domains.
 */
export async function pruneCookiesFile(
  filePath: string,
  options: {
    excludeDomains?: readonly string[];
    includeDomains?: readonly string[];
    pruneExpired?: boolean;
    mode?: number;
    ownerUid?: number;
    ownerGid?: number;
    nowSeconds?: number;
  } = {},
): Promise<MergeCookiesResult & { beforeCount: number; afterCount: number }> {
  const existingRaw = await readExistingCookieJar(filePath);
  if (existingRaw === null) {
    throw new Error(`Cookies file not found: "${filePath}"`);
  }

  const { entries, stores } = extractRawCookieArray(existingRaw);
  const beforeCount = entries.length;
  const result = mergeCookies(existingRaw, [], {
    nowSeconds: options.nowSeconds,
    pruneExpired: options.pruneExpired ?? true,
    excludeDomains: options.excludeDomains,
    existingIncludeDomains: options.includeDomains,
  });

  await writeCookieJarAtomically(
    filePath,
    {
      version: 2,
      savedAt: new Date().toISOString(),
      ...(stores ? { stores } : {}),
      cookies: result.cookies,
    },
    options,
  );

  return {
    ...result,
    beforeCount,
    afterCount: result.cookies.length,
  };
}

/**
 * Persists BrowserContext cookies to disk with restrictive permissions (0600)
 * and optional atomic merge, pruning, domain filtering, and chown so
 * host-mounted files remain readable by the host user.
 * Never logs cookie values.
 */
export async function saveCookiesToFile(
  context: BrowserContext,
  filePath: string,
  logger: StructuredLogger,
  options: SaveCookiesOptions = {},
): Promise<SaveCookiesResult> {
  const incomingCookies = await context.cookies();
  registerCookieSecrets(incomingCookies, logger);

  const shouldMergeOrFilter =
    Boolean(options.mergeWithExisting) ||
    options.pruneExpired !== undefined ||
    (options.excludeDomains !== undefined &&
      options.excludeDomains.length > 0) ||
    (options.incomingIncludeDomains !== undefined &&
      options.incomingIncludeDomains.length > 0) ||
    options.storeMetadata !== undefined;

  if (shouldMergeOrFilter) {
    const existingRaw = options.mergeWithExisting
      ? await readExistingCookieJar(filePath)
      : null;
    const nowIso = new Date().toISOString();
    const merged = mergeCookies(existingRaw, incomingCookies, {
      pruneExpired: options.pruneExpired ?? Boolean(options.mergeWithExisting),
      excludeDomains: options.excludeDomains,
      incomingIncludeDomains: options.incomingIncludeDomains,
    });

    registerCookieSecrets(merged.cookies, logger);

    const stores = buildUpdatedStoreMetadata(
      existingRaw,
      options.storeMetadata,
      nowIso,
    );
    await writeCookieJarAtomically(
      filePath,
      {
        version: 2,
        savedAt: nowIso,
        ...(stores ? { stores } : {}),
        cookies: merged.cookies,
      },
      options,
    );

    const cookieNames = [...new Set(merged.cookies.map((c) => c.name))];
    logger.event({
      step: "AUTH_COOKIES_SAVED",
      status: "INFO",
      message: options.mergeWithExisting
        ? `Merged and saved ${merged.cookies.length} cookie(s) to session file`
        : `Saved ${merged.cookies.length} cookie(s) to session file`,
      data: {
        path: filePath,
        saved_count: merged.cookies.length,
        merged: Boolean(options.mergeWithExisting),
        added_count: merged.addedCount,
        updated_count: merged.updatedCount,
        preserved_count: merged.preservedCount,
        removed_expired: merged.removedExpired,
        removed_excluded: merged.removedExcluded,
        deduplicated_count: merged.deduplicatedCount,
        cookie_names: cookieNames,
        ...(options.storeMetadata
          ? { store_id: options.storeMetadata.storeId }
          : {}),
      },
    });

    return {
      savedCount: merged.cookies.length,
      cookieNames,
      merged: Boolean(options.mergeWithExisting),
      addedCount: merged.addedCount,
      updatedCount: merged.updatedCount,
      preservedCount: merged.preservedCount,
      removedExpired: merged.removedExpired,
      removedExcluded: merged.removedExcluded,
      deduplicatedCount: merged.deduplicatedCount,
    };
  }

  await writeCookieJarAtomically(
    filePath,
    {
      savedAt: new Date().toISOString(),
      cookies: incomingCookies,
    },
    options,
  );

  const cookieNames = [...new Set(incomingCookies.map((c) => c.name))];
  logger.event({
    step: "AUTH_COOKIES_SAVED",
    status: "INFO",
    message: `Saved ${incomingCookies.length} cookie(s) to session file`,
    data: {
      path: filePath,
      saved_count: incomingCookies.length,
      cookie_names: cookieNames,
    },
  });

  return { savedCount: incomingCookies.length, cookieNames };
}

/**
 * Removes all entries inside dirPath without deleting the directory itself
 * (safe for Docker/K8s mount points like /app/profile).
 */
export async function clearDirectoryContents(dirPath: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(dirPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return;
    }
    throw error;
  }

  for (const entry of entries) {
    await rm(path.join(dirPath, entry), { recursive: true, force: true });
  }
}
