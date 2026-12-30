import dotenv from "dotenv";
import {
  DEFAULT_NOISE_COOKIE_DOMAINS,
  SecretValue,
  loadCoreRuntimeConfig,
  loadJsonConfig,
  parseBooleanEnv,
  parsePositiveIntEnv,
  type CoreRuntimeConfig,
} from "@rdartus/patchright-kit";
import {
  DEFAULT_STORE_SELECTORS,
  mergeAuthSelectors,
  mergeStoreSelectors,
  type StoreConfigFile,
  type StoreSelectorsConfig,
} from "./selectors.js";
import {
  DEFAULT_GOAT_AUTH_SELECTORS,
  DEFAULT_PLANET_AUTH_SELECTORS,
  DEFAULT_STORE_COOKIE_DOMAINS,
  parseStoreIdList,
  type StoreId,
  type StoreTargetConfig,
  type StoreTargetFileOverride,
} from "./stores.js";
import {
  DEFAULT_GOAT_REDEEM_SELECTORS,
  DEFAULT_PLANET_SCANNER_SELECTORS,
  mergeGoatRedeemSelectors,
  mergePlanetScannerSelectors,
  type GoatRedeemSelectors,
  type PlanetScannerSelectors,
} from "./planet/selectors.js";

export interface Birthdate {
  year: number;
  month: number;
  day: number;
  raw: string;
}

export interface KeepAliveConfig {
  onStart: boolean;
  stores: StoreId[] | "auto";
  expiryWarnDays: number;
  failOnExpired: boolean;
}

export interface StoreRelayConfig extends CoreRuntimeConfig {
  targetStoreUrl: string;
  loginUrl?: string;
  freeGamesUrl?: string;
  scanVisitProductPages: boolean;
  claimFreeGames: boolean;
  ageGateBirthdate: Birthdate;
  login: SecretValue;
  password: SecretValue;
  totpSecret?: SecretValue;
  trustDevice: boolean;
  selectors: StoreSelectorsConfig;
  configFilePath?: string;
  stores: Record<StoreId, StoreTargetConfig>;
  planetSelectors: PlanetScannerSelectors;
  goatRedeemSelectors: GoatRedeemSelectors;
  planetTitleFilter?: string[];
  cookieExcludeDomains: string[];
  keepAlive: KeepAliveConfig;
}

export function parseBirthdate(
  raw: string | undefined,
  defaultValue = "1990-01-01",
  referenceDate: Date = new Date(),
): Birthdate {
  const value = (raw?.trim() || defaultValue).trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    throw new Error(
      `Invalid AGE_GATE_BIRTHDATE "${value}" (expected YYYY-MM-DD)`,
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    throw new Error(
      `Invalid calendar date for AGE_GATE_BIRTHDATE: "${value}"`,
    );
  }

  let age = referenceDate.getUTCFullYear() - year;
  const refMonth = referenceDate.getUTCMonth() + 1;
  const refDay = referenceDate.getUTCDate();
  if (refMonth < month || (refMonth === month && refDay < day)) {
    age -= 1;
  }

  if (age < 18) {
    throw new Error(
      `AGE_GATE_BIRTHDATE "${value}" must represent an adult (>= 18 years old)`,
    );
  }

  return { year, month, day, raw: value };
}

function validateHttpUrl(value: string | undefined, name: string): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL for ${name}: "${trimmed}"`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol for ${name}: "${parsed.protocol}"`);
  }

  return parsed.toString();
}

export function resolveFreeGamesUrl(
  targetStoreUrl: string,
  freeGamesPathOrUrl: string,
): string {
  const base = new URL(targetStoreUrl);
  const resolved = new URL(freeGamesPathOrUrl.trim(), base);
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
    throw new Error(
      `Unsupported protocol for free games URL: "${resolved.protocol}"`,
    );
  }

  // Preserve locale query parameter (e.g. ?lang=fr) from base store URL if omitted.
  if (!resolved.searchParams.has("lang") && base.searchParams.has("lang")) {
    resolved.searchParams.set("lang", base.searchParams.get("lang")!);
  }

  return resolved.toString();
}

function requireSecret(value: string | undefined, name: string): SecretValue {
  if (!value || value.trim() === "") {
    throw new Error(`Missing required secret environment variable: ${name}`);
  }
  return new SecretValue(value);
}

function optionalSecret(value: string | undefined): SecretValue | undefined {
  if (!value || value.trim() === "") {
    return undefined;
  }
  return new SecretValue(value.trim());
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

function parseListEnv(value: string | undefined): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  const list = trimmed
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function validateStoreConfigFile(raw: unknown): StoreConfigFile {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("store.json must be a JSON object");
  }

  const obj = raw as Record<string, unknown>;
  if (obj.loginUrl !== undefined && typeof obj.loginUrl !== "string") {
    throw new Error('store.json field "loginUrl" must be a string');
  }
  if (obj.freeGamesUrl !== undefined && typeof obj.freeGamesUrl !== "string") {
    throw new Error('store.json field "freeGamesUrl" must be a string');
  }
  if (
    obj.selectors !== undefined &&
    (obj.selectors === null ||
      typeof obj.selectors !== "object" ||
      Array.isArray(obj.selectors))
  ) {
    throw new Error('store.json field "selectors" must be an object');
  }
  if (
    obj.stores !== undefined &&
    (obj.stores === null ||
      typeof obj.stores !== "object" ||
      Array.isArray(obj.stores))
  ) {
    throw new Error('store.json field "stores" must be an object');
  }

  return obj as StoreConfigFile;
}

function buildOptionalStoreUrl(
  envValue: string | undefined,
  overrideValue: string | undefined,
  envName: string,
): string {
  const candidate = envValue?.trim() || overrideValue?.trim() || "";
  return candidate ? validateHttpUrl(candidate, envName) : "";
}

function buildStoreTargetOverride(
  storesSection: StoreConfigFile["stores"],
  id: StoreId,
): StoreTargetFileOverride | undefined {
  const entry = storesSection?.[id];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return undefined;
  }
  return entry;
}

export async function loadStoreRelayConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    candidateConfigPaths?: string[];
    loadDotenv?: boolean;
    requireCredentials?: boolean;
    requireTargetStoreUrl?: boolean;
  } = {},
): Promise<StoreRelayConfig> {
  if (options.loadDotenv ?? true) {
    dotenv.config({ quiet: true });
  }

  const requireCredentials = options.requireCredentials ?? true;
  const requireTargetStoreUrl = options.requireTargetStoreUrl ?? true;
  const core = loadCoreRuntimeConfig(env);

  const candidatePaths = options.candidateConfigPaths ?? [
    ...(env.STORE_CONFIG_FILE?.trim() ? [env.STORE_CONFIG_FILE.trim()] : []),
    "/config/store.json",
    "/app/secrets/store.json",
    "./secrets/store.json",
    "./store.json",
  ];
  const loadedFile = await loadJsonConfig(
    candidatePaths,
    validateStoreConfigFile,
  );

  const selectors = mergeStoreSelectors(
    DEFAULT_STORE_SELECTORS,
    loadedFile?.data.selectors,
  );

  const odysseusOverride = buildStoreTargetOverride(
    loadedFile?.data.stores,
    "odysseus",
  );
  const planetOverride = buildStoreTargetOverride(
    loadedFile?.data.stores,
    "planet",
  );
  const goatOverride = buildStoreTargetOverride(
    loadedFile?.data.stores,
    "goat",
  );

  const odysseusEnabled = parseBooleanEnv(
    env.ODYSSEUS_ENABLED,
    odysseusOverride?.enabled ?? true,
  );
  const rawOdysseusUrl =
    env.ODYSSEUS_STORE_URL?.trim() ||
    env.TARGET_STORE_URL?.trim() ||
    odysseusOverride?.url?.trim() ||
    "";
  const odysseusUrl =
    requireTargetStoreUrl || rawOdysseusUrl
      ? validateHttpUrl(
          rawOdysseusUrl,
          env.ODYSSEUS_STORE_URL?.trim()
            ? "ODYSSEUS_STORE_URL"
            : "TARGET_STORE_URL",
        )
      : "";

  const odysseusLoginRaw = env.ODYSSEUS_LOGIN ?? env.STORE_LOGIN;
  const odysseusPasswordRaw = env.ODYSSEUS_PASSWORD ?? env.STORE_PASSWORD;
  const odysseusTotpRaw = env.ODYSSEUS_TOTP_SECRET ?? env.STORE_TOTP_SECRET;
  const login =
    requireCredentials && odysseusEnabled
      ? requireSecret(
          odysseusLoginRaw,
          env.ODYSSEUS_LOGIN !== undefined ? "ODYSSEUS_LOGIN" : "STORE_LOGIN",
        )
      : (optionalSecret(odysseusLoginRaw) ?? new SecretValue(""));
  const password =
    requireCredentials && odysseusEnabled
      ? requireSecret(
          odysseusPasswordRaw,
          env.ODYSSEUS_PASSWORD !== undefined
            ? "ODYSSEUS_PASSWORD"
            : "STORE_PASSWORD",
        )
      : (optionalSecret(odysseusPasswordRaw) ?? new SecretValue(""));
  const totpSecret = optionalSecret(odysseusTotpRaw);
  const trustDevice = parseBooleanEnv(env.TRUST_DEVICE, true);
  const scanVisitProductPages = parseBooleanEnv(
    env.SCAN_VISIT_PRODUCT_PAGES,
    true,
  );
  const claimFreeGames = parseBooleanEnv(env.CLAIM_FREE_GAMES, true);
  const ageGateBirthdate = parseBirthdate(env.AGE_GATE_BIRTHDATE, "1990-01-01");

  const odysseusLoginUrlRaw =
    env.ODYSSEUS_LOGIN_URL?.trim() ||
    odysseusOverride?.loginUrl?.trim() ||
    loadedFile?.data.loginUrl?.trim();
  const odysseusLoginUrl = odysseusLoginUrlRaw
    ? validateHttpUrl(odysseusLoginUrlRaw, "ODYSSEUS_LOGIN_URL")
    : undefined;

  const rawFreeGames =
    env.ODYSSEUS_FREE_GAMES_PATH?.trim() ||
    env.TARGET_FREE_GAMES_PATH?.trim() ||
    odysseusOverride?.freeGamesUrl?.trim() ||
    loadedFile?.data.freeGamesUrl?.trim();
  const freeGamesUrl =
    rawFreeGames && odysseusUrl
      ? resolveFreeGamesUrl(odysseusUrl, rawFreeGames)
      : undefined;

  const odysseusKeepAliveUrl = buildOptionalStoreUrl(
    env.ODYSSEUS_KEEPALIVE_URL,
    odysseusOverride?.keepAliveUrl,
    "ODYSSEUS_KEEPALIVE_URL",
  ) || odysseusUrl;

  const planetEnabled = parseBooleanEnv(
    env.PLANET_ENABLED,
    planetOverride?.enabled ?? true,
  );
  const planetUrl = buildOptionalStoreUrl(
    env.PLANET_STORE_URL,
    planetOverride?.url,
    "PLANET_STORE_URL",
  );
  const planetLoginUrlRaw =
    env.PLANET_LOGIN_URL?.trim() || planetOverride?.loginUrl?.trim();
  const planetLoginUrl = planetLoginUrlRaw
    ? validateHttpUrl(planetLoginUrlRaw, "PLANET_LOGIN_URL")
    : undefined;
  const planetKeepAliveUrl = buildOptionalStoreUrl(
    env.PLANET_KEEPALIVE_URL,
    planetOverride?.keepAliveUrl,
    "PLANET_KEEPALIVE_URL",
  ) || planetUrl;

  const goatEnabled = parseBooleanEnv(
    env.GOAT_ENABLED,
    goatOverride?.enabled ?? true,
  );
  const goatUrl = buildOptionalStoreUrl(
    env.GOAT_STORE_URL,
    goatOverride?.url,
    "GOAT_STORE_URL",
  );
  const goatRedeemUrl = buildOptionalStoreUrl(
    env.GOAT_REDEEM_URL,
    goatOverride?.redeemUrl,
    "GOAT_REDEEM_URL",
  );
  const goatLoginUrlRaw =
    env.GOAT_LOGIN_URL?.trim() || goatOverride?.loginUrl?.trim();
  const goatLoginUrl = goatLoginUrlRaw
    ? validateHttpUrl(goatLoginUrlRaw, "GOAT_LOGIN_URL")
    : undefined;
  const goatKeepAliveUrl = buildOptionalStoreUrl(
    env.GOAT_KEEPALIVE_URL,
    goatOverride?.keepAliveUrl,
    "GOAT_KEEPALIVE_URL",
  ) || goatUrl;

  const stores: Record<StoreId, StoreTargetConfig> = {
    odysseus: {
      id: "odysseus",
      displayName: "Odysseus",
      enabled: odysseusEnabled,
      url: odysseusUrl,
      ...(freeGamesUrl ? { freeGamesUrl } : {}),
      loginUrl: odysseusLoginUrl,
      keepAliveUrl: odysseusKeepAliveUrl,
      cookieDomains:
        parseListEnv(env.ODYSSEUS_COOKIE_DOMAINS) ??
        (odysseusOverride?.cookieDomains?.length
          ? [...odysseusOverride.cookieDomains]
          : [...DEFAULT_STORE_COOKIE_DOMAINS.odysseus]),
      login: login.reveal() ? login : undefined,
      password: password.reveal() ? password : undefined,
      totpSecret,
      authSelectors: mergeAuthSelectors(selectors.auth, odysseusOverride?.auth),
      authSelectorsVerified: odysseusOverride?.authSelectorsVerified ?? true,
    },
    planet: {
      id: "planet",
      displayName: "Planet",
      enabled: planetEnabled,
      url: planetUrl,
      loginUrl: planetLoginUrl,
      keepAliveUrl: planetKeepAliveUrl,
      cookieDomains:
        parseListEnv(env.PLANET_COOKIE_DOMAINS) ??
        (planetOverride?.cookieDomains?.length
          ? [...planetOverride.cookieDomains]
          : [...DEFAULT_STORE_COOKIE_DOMAINS.planet]),
      login: optionalSecret(env.PLANET_LOGIN),
      password: optionalSecret(env.PLANET_PASSWORD),
      totpSecret: optionalSecret(env.PLANET_TOTP_SECRET),
      authSelectors: mergeAuthSelectors(
        DEFAULT_PLANET_AUTH_SELECTORS,
        planetOverride?.auth,
      ),
      authSelectorsVerified: planetOverride?.authSelectorsVerified ?? true,
    },
    goat: {
      id: "goat",
      displayName: "GOAT",
      enabled: goatEnabled,
      url: goatUrl,
      loginUrl: goatLoginUrl,
      keepAliveUrl: goatKeepAliveUrl,
      ...(goatRedeemUrl ? { redeemUrl: goatRedeemUrl } : {}),
      cookieDomains:
        parseListEnv(env.GOAT_COOKIE_DOMAINS) ??
        (goatOverride?.cookieDomains?.length
          ? [...goatOverride.cookieDomains]
          : [...DEFAULT_STORE_COOKIE_DOMAINS.goat]),
      login: optionalSecret(env.GOAT_LOGIN),
      password: optionalSecret(env.GOAT_PASSWORD),
      totpSecret: optionalSecret(env.GOAT_TOTP_SECRET),
      authSelectors: mergeAuthSelectors(
        DEFAULT_GOAT_AUTH_SELECTORS,
        goatOverride?.auth,
      ),
      authSelectorsVerified: goatOverride?.authSelectorsVerified ?? true,
    },
  };

  const planetSelectors = mergePlanetScannerSelectors(
    DEFAULT_PLANET_SCANNER_SELECTORS,
    planetOverride?.scanner,
  );
  const goatRedeemSelectors = mergeGoatRedeemSelectors(
    DEFAULT_GOAT_REDEEM_SELECTORS,
    goatOverride?.redeem,
  );
  const rawTitleFilter = env.PLANET_TITLE_FILTER?.trim();
  const planetTitleFilter = rawTitleFilter
    ? rawTitleFilter
        .split(",")
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean)
    : undefined;

  const cookieExcludeDomains = parseExcludeDomainsEnv(env.COOKIE_EXCLUDE_DOMAINS);
  const keepAlive: KeepAliveConfig = {
    onStart: parseBooleanEnv(env.KEEPALIVE_ON_START, true),
    stores: parseStoreIdList(env.KEEPALIVE_STORES),
    expiryWarnDays: parsePositiveIntEnv(
      env.KEEPALIVE_EXPIRY_WARN_DAYS,
      7,
      "KEEPALIVE_EXPIRY_WARN_DAYS",
    ),
    failOnExpired: parseBooleanEnv(env.KEEPALIVE_FAIL_ON_EXPIRED, true),
  };

  return {
    ...core,
    targetStoreUrl: odysseusUrl,
    loginUrl: odysseusLoginUrl,
    freeGamesUrl,
    scanVisitProductPages,
    claimFreeGames,
    ageGateBirthdate,
    login,
    password,
    totpSecret,
    trustDevice,
    selectors,
    configFilePath: loadedFile?.path,
    stores,
    planetSelectors,
    goatRedeemSelectors,
    ...(planetTitleFilter && planetTitleFilter.length > 0
      ? { planetTitleFilter }
      : {}),
    cookieExcludeDomains,
    keepAlive,
  };
}
