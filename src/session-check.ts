import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import dotenv from "dotenv";
import {
  DEFAULT_NOISE_COOKIE_DOMAINS,
  encodeCookiesToBase64,
  formatCookieInspectionReport,
  formatStoreCookieHealthReport,
  inspectCookiesData,
  loadJsonConfig,
  mergeCookieDataIntoFile,
  pruneCookiesFile,
  summarizeCookiesByStore,
} from "@rdartus/patchright-kit";
import {
  DEFAULT_STORE_COOKIE_DOMAINS,
  KNOWN_STORE_IDS,
} from "./store/stores.js";

function readFlagValue(argv: string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1).trim();
    }
    if (arg === flag && i + 1 < argv.length) {
      return argv[i + 1].trim();
    }
  }
  return undefined;
}

function parseOptionalUidGid(value: string | undefined): number | undefined {
  if (!value || !value.trim()) {
    return undefined;
  }
  const parsed = Number(value.trim());
  if (!Number.isInteger(parsed) || parsed < 0) {
    return undefined;
  }
  return parsed;
}

function parseExcludeDomainsEnv(value: string | undefined): string[] {
  if (value === undefined) {
    return [...DEFAULT_NOISE_COOKIE_DOMAINS];
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "none") {
    return [];
  }
  return trimmed
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

function parseDomainsEnv(value: string | undefined): string[] | undefined {
  if (!value || !value.trim()) {
    return undefined;
  }
  const list = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

async function resolveStoreDomainGroups(): Promise<Record<string, string[]>> {
  const groups: Record<string, string[]> = {};
  for (const id of KNOWN_STORE_IDS) {
    groups[id] = [...DEFAULT_STORE_COOKIE_DOMAINS[id]];
  }

  try {
    const candidates = [
      ...(process.env.STORE_CONFIG_FILE?.trim()
        ? [process.env.STORE_CONFIG_FILE.trim()]
        : []),
      "/config/store.json",
      "/app/secrets/store.json",
      "./secrets/store.json",
      "./store.json",
    ];
    const loaded = await loadJsonConfig(candidates, (raw) => {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        return {} as { stores?: Record<string, { cookieDomains?: unknown }> };
      }
      return raw as { stores?: Record<string, { cookieDomains?: unknown }> };
    });

    const stores = loaded?.data.stores;
    if (stores && typeof stores === "object") {
      for (const id of KNOWN_STORE_IDS) {
        const custom = stores[id]?.cookieDomains;
        if (Array.isArray(custom) && custom.length > 0) {
          groups[id] = custom.filter((d): d is string => typeof d === "string");
        }
      }
    }
  } catch {
    // Keep defaults if optional store.json cannot be parsed during CLI inspection.
  }

  for (const id of KNOWN_STORE_IDS) {
    const envDomains = parseDomainsEnv(
      process.env[`${id.toUpperCase()}_COOKIE_DOMAINS`],
    );
    if (envDomains) {
      groups[id] = envDomains;
    }
  }

  return groups;
}

/**
 * Host CLI to inspect, prune, merge, or export persisted session cookies
 * WITHOUT printing cookie values.
 *
 * Flags:
 *   --b64            Output SESSION_COOKIES_B64=... for .env or K8s Secret
 *   --prune|--clean  Remove expired, duplicate, and noise-domain cookies in place
 *   --merge <path>   Merge another cookies JSON file into the cookie jar
 *   --file <path>    Override SESSION_COOKIES_FILE
 */
async function main(): Promise<void> {
  dotenv.config({ quiet: true });

  const argv = process.argv.slice(2);
  const exportB64 = argv.includes("--b64");
  const shouldPrune = argv.includes("--prune") || argv.includes("--clean");
  const mergePath = readFlagValue(argv, "--merge");
  const filePath =
    readFlagValue(argv, "--file") ||
    process.env.SESSION_COOKIES_FILE?.trim() ||
    "./secrets/cookies.json";
  const b64Env = process.env.SESSION_COOKIES_B64?.trim();
  const excludeDomains = parseExcludeDomainsEnv(process.env.COOKIE_EXCLUDE_DOMAINS);
  const ownerUid = parseOptionalUidGid(process.env.COOKIE_OWNER_UID);
  const ownerGid = parseOptionalUidGid(process.env.COOKIE_OWNER_GID);
  const warnDaysRaw = Number(process.env.KEEPALIVE_EXPIRY_WARN_DAYS || "7");
  const expiryWarnSeconds =
    (Number.isInteger(warnDaysRaw) && warnDaysRaw >= 1 ? warnDaysRaw : 7) * 86_400;

  if (mergePath) {
    const incomingRaw = JSON.parse(await readFile(mergePath, "utf8")) as unknown;
    const merged = await mergeCookieDataIntoFile(filePath, incomingRaw, {
      pruneExpired: true,
      excludeDomains,
      ownerUid,
      ownerGid,
    });
    process.stdout.write(
      `Merged "${mergePath}" into "${filePath}": ${merged.savedCount} total (+${merged.addedCount ?? 0} added, ~${merged.updatedCount ?? 0} updated, ${merged.preservedCount ?? 0} preserved, -${merged.removedExpired ?? 0} expired, -${merged.removedExcluded ?? 0} excluded, -${merged.deduplicatedCount ?? 0} deduped)\n\n`,
    );
  }

  if (shouldPrune) {
    const pruned = await pruneCookiesFile(filePath, {
      excludeDomains,
      pruneExpired: true,
      ownerUid,
      ownerGid,
    });
    process.stdout.write(
      `Pruned "${filePath}": ${pruned.beforeCount} -> ${pruned.afterCount} (-${pruned.removedExpired} expired, -${pruned.removedExcluded} excluded, -${pruned.deduplicatedCount} deduped)\n\n`,
    );
  }

  let raw: unknown;
  let sourceLabel: string;

  try {
    const content = await readFile(filePath, "utf8");
    raw = JSON.parse(content);
    sourceLabel = filePath;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" && b64Env) {
      const decoded = Buffer.from(b64Env, "base64").toString("utf8");
      raw = JSON.parse(decoded);
      sourceLabel = "SESSION_COOKIES_B64 (.env)";
    } else if (code === "ENOENT") {
      process.stderr.write(
        `No cookies found at "${filePath}" and SESSION_COOKIES_B64 is not set.\n` +
          `Run "npm run docker:session:init" to create a fresh session.\n`,
      );
      process.exit(1);
    } else {
      throw error;
    }
  }

  const summary = inspectCookiesData(raw);
  const storeGroups = await resolveStoreDomainGroups();
  const storeHealth = summarizeCookiesByStore(summary, storeGroups, {
    expiringSoonThresholdSeconds: expiryWarnSeconds,
  });

  process.stdout.write(
    `${formatStoreCookieHealthReport(storeHealth)}\n\n` +
      `${formatCookieInspectionReport(summary, sourceLabel)}\n`,
  );

  if (exportB64) {
    process.stdout.write(
      `\n# Copy the line below into .env or a Kubernetes Secret (NEVER commit it):\n` +
        `SESSION_COOKIES_B64=${encodeCookiesToBase64(raw)}\n`,
    );
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  });
}
