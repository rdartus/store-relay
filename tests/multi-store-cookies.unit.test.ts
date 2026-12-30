import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { BrowserContext } from "patchright";
import {
  DEFAULT_NOISE_COOKIE_DOMAINS,
  DiagnosticsCollector,
  Humanizer,
  StealthBrowserManager,
  StructuredLogger,
  cookieMatchesDomain,
  formatStoreCookieHealthReport,
  getCookieKey,
  inspectCookiesData,
  mergeCookieDataIntoFile,
  mergeCookies,
  pruneCookiesFile,
  saveCookiesToFile,
  summarizeCookiesByStore,
} from "@rdartus/patchright-kit";
import {
  computeCookiesFingerprint,
  parseSessionInitOptions,
  persistCapturedCookies,
} from "../src/session-init.js";
import {
  checkStoreSession,
  runKeepAliveInContext,
  selectKeepAliveStores,
} from "../src/session-keepalive.js";
import { loadStoreRelayConfig } from "../src/store/config.js";

const TEST_DOMAINS = {
  odysseus: ["odysseus.example.com", "odysseus-cdn.example.com"],
  planet: ["planet.example.com", "planet-games.example.net"],
  goat: ["goat.example.com", "goat-static.example.com"],
};

describe("domain matching & cookie keys", () => {
  it("matches exact domains and subdomains without false suffix collisions", () => {
    assert.equal(cookieMatchesDomain("odysseus.example.com", "odysseus.example.com"), true);
    assert.equal(cookieMatchesDomain(".store.odysseus.example.com", "odysseus.example.com"), true);
    assert.equal(cookieMatchesDomain("claims.planet.example.com", "planet.example.com"), true);
    assert.equal(cookieMatchesDomain(".GOAT.EXAMPLE.COM", "goat.example.com"), true);
    assert.equal(cookieMatchesDomain("notplanet.example.com", "planet.example.com"), false);
    assert.equal(cookieMatchesDomain("notgoat.example.com", "goat.example.com"), false);
    assert.equal(cookieMatchesDomain("odysseus.example.com.evil.test", "odysseus.example.com"), false);
  });

  it("builds canonical keys preserving host-only vs dot-domain distinction", () => {
    const a = getCookieKey({
      name: "cf_clearance",
      value: "v1",
      domain: ".store.odysseus.example.com",
      path: "/",
    });
    const b = getCookieKey({
      name: "cf_clearance",
      value: "v2",
      domain: ".store.odysseus.example.com",
      path: "/",
    });
    const c = getCookieKey({
      name: "cf_clearance",
      value: "v3",
      domain: "store.odysseus.example.com",
      path: "/",
    });
    assert.equal(a, b);
    assert.notEqual(a, c);
  });
});

describe("multi-store cookie merging, deduplication & pruning", () => {
  it("merges Odysseus, Planet and GOAT cookies, updates collisions, dedupes duplicates and prunes noise/expired", () => {
    const nowSec = 1_700_000_000;
    const existing = {
      savedAt: "2026-12-29T09:00:00.000Z",
      cookies: [
        {
          name: "ODYSSEUS_SSO_RM",
          value: "odysseus_secret_val_1",
          domain: ".odysseus.example.com",
          path: "/",
          expires: nowSec + 86_400 * 60,
          httpOnly: true,
          secure: true,
          sameSite: "None",
        },
        {
          name: "cf_clearance",
          value: "old_cf_val",
          domain: ".store.odysseus.example.com",
          path: "/",
          expires: nowSec + 3_600,
        },
        {
          name: "cf_clearance",
          value: "newer_cf_val",
          domain: ".store.odysseus.example.com",
          path: "/",
          expires: nowSec + 7_200,
        },
        {
          name: "ODYSSEUS_BEARER_TOKEN",
          value: "expired_odysseus",
          domain: ".odysseus.example.com",
          path: "/",
          expires: nowSec - 10,
        },
        {
          name: "_ym_uid",
          value: "yandex_tracker",
          domain: ".sannysoft.com",
          path: "/",
          expires: nowSec + 86_400,
        },
        {
          name: "bh",
          value: "yandex_bh",
          domain: ".yandex.ru",
          path: "/",
          expires: nowSec + 86_400,
        },
      ],
    };

    const incomingPlanet = [
      {
        name: "planet_auth",
        value: "planet_secret_token",
        domain: ".planet.example.com",
        path: "/",
        expires: nowSec + 86_400 * 30,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
      {
        name: "unrelated_tracker",
        value: "drop_me_by_include",
        domain: ".doubleclick.net",
        path: "/",
        expires: nowSec + 86_400,
      },
      {
        name: "cf_clearance",
        value: "latest_cf_val",
        domain: ".store.odysseus.example.com",
        path: "/",
        expires: nowSec + 10_000,
      },
    ];

    const result = mergeCookies(existing, incomingPlanet, {
      nowSeconds: nowSec,
      pruneExpired: true,
      excludeDomains: DEFAULT_NOISE_COOKIE_DOMAINS,
      incomingIncludeDomains: [...TEST_DOMAINS.planet, "odysseus.example.com"],
    });

    assert.equal(result.removedExpired, 1);
    assert.equal(result.removedExcluded, 3); // sannysoft + yandex.ru + doubleclick.net
    assert.equal(result.deduplicatedCount, 1); // duplicate cf_clearance in existing
    assert.equal(result.addedCount, 1); // planet_auth
    assert.equal(result.updatedCount, 1); // cf_clearance
    assert.equal(result.preservedCount, 1); // ODYSSEUS_SSO_RM
    assert.equal(result.cookies.length, 3);

    const byName = new Map(result.cookies.map((c) => [c.name, c]));
    assert.equal(byName.get("ODYSSEUS_SSO_RM")?.value, "odysseus_secret_val_1");
    assert.equal(byName.get("planet_auth")?.value, "planet_secret_token");
    assert.equal(byName.get("cf_clearance")?.value, "latest_cf_val");
  });

  it("sequentially merges Odysseus -> Planet -> GOAT via saveCookiesToFile with 0600 mode, metadata and secret redaction", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-merge-"));
    try {
      const cookiesPath = path.join(tmpDir, "cookies.json");
      const logger = new StructuredLogger({
        runId: "run-20261230-000000-merge",
        artifactsDir: path.join(tmpDir, "artifacts"),
        logLevel: "debug",
        stdout: () => undefined,
      });

      const futureExp = Math.floor(Date.now() / 1000) + 86_400 * 30;
      const makeCtx = (cookies: unknown[]) =>
        ({
          cookies: async () => cookies,
        }) as unknown as BrowserContext;

      const odysseusSecret = "odysseus_secret_value_abc123";
      const planetSecret = "planet_secret_value_def456";
      const goatSecret = "goat_secret_value_ghi789";

      await saveCookiesToFile(
        makeCtx([
          {
            name: "ODYSSEUS_SSO_RM",
            value: odysseusSecret,
            domain: ".odysseus.example.com",
            path: "/",
            expires: futureExp,
            httpOnly: true,
            secure: true,
            sameSite: "None",
          },
        ]),
        cookiesPath,
        logger,
        {
          mergeWithExisting: true,
          pruneExpired: true,
          excludeDomains: DEFAULT_NOISE_COOKIE_DOMAINS,
          storeMetadata: { storeId: "odysseus", verified: true, status: "AUTHENTICATED" },
        },
      );

      await saveCookiesToFile(
        makeCtx([
          {
            name: "planet_auth",
            value: planetSecret,
            domain: ".planet.example.com",
            path: "/",
            expires: futureExp,
            httpOnly: true,
            secure: true,
            sameSite: "Lax",
          },
        ]),
        cookiesPath,
        logger,
        {
          mergeWithExisting: true,
          pruneExpired: true,
          excludeDomains: DEFAULT_NOISE_COOKIE_DOMAINS,
          storeMetadata: { storeId: "planet", verified: false, status: "MANUAL_CAPTURE" },
        },
      );

      const goatSave = await saveCookiesToFile(
        makeCtx([
          {
            name: "goat_al",
            value: goatSecret,
            domain: ".goat.example.com",
            path: "/",
            expires: futureExp,
            httpOnly: true,
            secure: true,
            sameSite: "Lax",
          },
        ]),
        cookiesPath,
        logger,
        {
          mergeWithExisting: true,
          pruneExpired: true,
          excludeDomains: DEFAULT_NOISE_COOKIE_DOMAINS,
          storeMetadata: { storeId: "goat", verified: true, status: "AUTHENTICATED" },
        },
      );

      assert.equal(goatSave.savedCount, 3);
      assert.equal(goatSave.addedCount, 1);
      assert.equal(goatSave.preservedCount, 2);

      const fileStat = await stat(cookiesPath);
      assert.equal(fileStat.mode & 0o777, 0o600);

      const saved = JSON.parse(await readFile(cookiesPath, "utf8")) as {
        version: number;
        stores: Record<string, { updatedAt: string; lastVerifiedAt?: string; status?: string }>;
        cookies: Array<{ name: string }>;
      };
      assert.equal(saved.version, 2);
      assert.equal(saved.cookies.length, 3);
      assert.ok(saved.stores.odysseus.lastVerifiedAt);
      assert.equal(saved.stores.planet.lastVerifiedAt, undefined);
      assert.equal(saved.stores.planet.status, "MANUAL_CAPTURE");
      assert.ok(saved.stores.goat.lastVerifiedAt);

      const logRaw = await readFile(logger.eventsFilePath, "utf8");
      assert.ok(!logRaw.includes(odysseusSecret));
      assert.ok(!logRaw.includes(planetSecret));
      assert.ok(!logRaw.includes(goatSecret));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("prunes noise/expired cookies in place and merges external JSON exports", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-prune-"));
    try {
      const cookiesPath = path.join(tmpDir, "cookies.json");
      const nowSec = 1_700_000_000;

      await writeFile(
        cookiesPath,
        JSON.stringify({
          savedAt: "2026-12-29T00:00:00.000Z",
          cookies: [
            {
              name: "ODYSSEUS_DEVICE",
              value: "keep_me",
              domain: ".odysseus.example.com",
              path: "/",
              expires: nowSec + 50_000,
            },
            {
              name: "EXPIRED",
              value: "drop_me",
              domain: ".odysseus.example.com",
              path: "/",
              expires: nowSec - 10,
            },
            {
              name: "NOISE",
              value: "drop_noise",
              domain: ".mc.yandex.com",
              path: "/",
              expires: nowSec + 50_000,
            },
          ],
        }),
        "utf8",
      );

      const pruned = await pruneCookiesFile(cookiesPath, {
        excludeDomains: DEFAULT_NOISE_COOKIE_DOMAINS,
        pruneExpired: true,
        nowSeconds: nowSec,
      });
      assert.equal(pruned.beforeCount, 3);
      assert.equal(pruned.afterCount, 1);
      assert.equal(pruned.removedExpired, 1);
      assert.equal(pruned.removedExcluded, 1);

      const merged = await mergeCookieDataIntoFile(
        cookiesPath,
        [
          {
            name: "goat_al",
            value: "external_goat_val",
            domain: ".goat.example.com",
            path: "/",
            expirationDate: nowSec + 100_000,
          },
        ],
        {
          excludeDomains: DEFAULT_NOISE_COOKIE_DOMAINS,
          pruneExpired: true,
          nowSeconds: nowSec,
        },
      );
      assert.equal(merged.savedCount, 2);
      assert.equal(merged.addedCount, 1);
      assert.equal(merged.preservedCount, 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("per-store cookie health summarization", () => {
  it("classifies ok, expiring_soon, expired_only, and missing without leaking values", () => {
    const nowSec = 1_700_000_000;
    const raw = {
      savedAt: "2026-12-30T08:00:00.000Z",
      stores: {
        odysseus: {
          updatedAt: "2026-12-30T08:00:00.000Z",
          lastVerifiedAt: "2026-12-30T08:00:00.000Z",
        },
      },
      cookies: [
        {
          name: "ODYSSEUS_SSO_RM",
          value: "DO_NOT_LEAK_ODYSSEUS",
          domain: ".odysseus.example.com",
          path: "/",
          expires: nowSec + 86_400 * 60,
        },
        {
          name: "planet_auth",
          value: "DO_NOT_LEAK_PLANET",
          domain: ".planet.example.com",
          path: "/",
          expires: nowSec + 86_400 * 2, // 2 days < 7-day threshold
        },
        {
          name: "goat_al",
          value: "DO_NOT_LEAK_GOAT",
          domain: ".goat.example.com",
          path: "/",
          expires: nowSec - 60,
        },
      ],
    };

    const summary = inspectCookiesData(raw, nowSec);
    const health = summarizeCookiesByStore(
      summary,
      {
        odysseus: TEST_DOMAINS.odysseus,
        planet: TEST_DOMAINS.planet,
        goat: TEST_DOMAINS.goat,
        other: ["other.example"],
      },
      { expiringSoonThresholdSeconds: 7 * 86_400 },
    );

    const byId = new Map(health.map((h) => [h.storeId, h]));
    assert.equal(byId.get("odysseus")?.status, "ok");
    assert.equal(byId.get("planet")?.status, "expiring_soon");
    assert.equal(byId.get("goat")?.status, "expired_only");
    assert.equal(byId.get("other")?.status, "missing");

    const text = formatStoreCookieHealthReport(health);
    assert.ok(text.includes("odysseus"));
    assert.ok(text.includes("EXPIRING_SOON"));
    assert.ok(text.includes("EXPIRED_ONLY"));
    assert.ok(text.includes("MISSING"));
    assert.ok(!text.includes("DO_NOT_LEAK_"));
  });
});

describe("multi-store config, session-init options & keep-alive selection", () => {
  it("enables all 3 stores and keepAlive.onStart by default, supports disabling via env, and supports fallback vars", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-mcfg-"));
    try {
      const storeJsonPath = path.join(tmpDir, "store.json");
      await writeFile(
        storeJsonPath,
        JSON.stringify({
          stores: {
            planet: {
              url: "https://planet.example.com/claims/home",
              authSelectorsVerified: true,
            },
            goat: {
              url: "https://goat.example.com/",
              redeemUrl: "https://goat.example.com/redeem",
              cookieDomains: ["goat.example.com", "auth.goat.example.com"],
            },
          },
        }),
        "utf8",
      );

      const defaultCfg = await loadStoreRelayConfig(
        {
          ODYSSEUS_STORE_URL: "https://odysseus.example.com/",
        },
        {
          candidateConfigPaths: [storeJsonPath],
          loadDotenv: false,
          requireCredentials: false,
          requireTargetStoreUrl: false,
        },
      );
      assert.equal(defaultCfg.stores.odysseus.enabled, true);
      assert.equal(defaultCfg.stores.planet.enabled, true);
      assert.equal(defaultCfg.stores.goat.enabled, true);
      assert.equal(defaultCfg.keepAlive.onStart, true);
      assert.equal(defaultCfg.stores.planet.url, "https://planet.example.com/claims/home");
      assert.equal(defaultCfg.stores.goat.redeemUrl, "https://goat.example.com/redeem");
      assert.deepEqual(defaultCfg.stores.goat.cookieDomains, [
        "goat.example.com",
        "auth.goat.example.com",
      ]);

      const disabledCfg = await loadStoreRelayConfig(
        {
          TARGET_STORE_URL: "https://fallback.example.com/fr/",
          TARGET_FREE_GAMES_PATH: "/free-games",
          STORE_LOGIN: "u@example.com",
          STORE_PASSWORD: "secret",
          ODYSSEUS_ENABLED: "false",
          PLANET_ENABLED: "false",
          GOAT_ENABLED: "false",
          KEEPALIVE_ON_START: "false",
          KEEPALIVE_STORES: "odysseus,planet",
          KEEPALIVE_EXPIRY_WARN_DAYS: "14",
        },
        {
          candidateConfigPaths: [storeJsonPath],
          loadDotenv: false,
          requireCredentials: true,
          requireTargetStoreUrl: false,
        },
      );
      assert.equal(disabledCfg.targetStoreUrl, "https://fallback.example.com/fr/");
      assert.equal(disabledCfg.freeGamesUrl, "https://fallback.example.com/free-games");
      assert.equal(disabledCfg.login.reveal(), "u@example.com");
      assert.equal(disabledCfg.password.reveal(), "secret");
      assert.equal(disabledCfg.stores.odysseus.enabled, false);
      assert.equal(disabledCfg.stores.planet.enabled, false);
      assert.equal(disabledCfg.stores.goat.enabled, false);
      assert.equal(disabledCfg.keepAlive.onStart, false);
      assert.deepEqual(disabledCfg.keepAlive.stores, ["odysseus", "planet"]);
      assert.equal(disabledCfg.keepAlive.expiryWarnDays, 14);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("parses session-init options with safe isolation defaults", () => {
    const odysseusOpts = parseSessionInitOptions([], {});
    assert.equal(odysseusOpts.target, "odysseus");
    assert.equal(odysseusOpts.isolated, false);
    assert.equal(odysseusOpts.resetCookies, false);

    const planetOpts = parseSessionInitOptions(["--target=planet"], {});
    assert.equal(planetOpts.target, "planet");
    assert.equal(planetOpts.isolated, true);
    assert.equal(planetOpts.resetCookies, false);
    assert.equal(planetOpts.filterDomains, false);

    const goatOpts = parseSessionInitOptions(
      ["--target", "goat", "--manual", "--filter-domains", "--reset-cookies"],
      {},
    );
    assert.equal(goatOpts.target, "goat");
    assert.equal(goatOpts.isolated, true);
    assert.equal(goatOpts.manual, true);
    assert.equal(goatOpts.filterDomains, true);
    assert.equal(goatOpts.resetCookies, true);
  });

  it("computes deterministic cookie fingerprints and persists captured snapshots safely", async () => {
    const futureExp = Math.floor(Date.now() / 1000) + 86_400;
    const c1 = { name: "a", value: "val_1", domain: ".planet.example.com", path: "/", expires: futureExp };
    const c2 = { name: "b", value: "val_2", domain: ".planet.example.com", path: "/", expires: futureExp };
    const c2Changed = { ...c2, value: "val_3" };

    assert.equal(
      computeCookiesFingerprint([c1, c2]),
      computeCookiesFingerprint([c2, c1]),
    );
    assert.notEqual(
      computeCookiesFingerprint([c1, c2]),
      computeCookiesFingerprint([c1, c2Changed]),
    );

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-snap-"));
    try {
      const cookiesPath = path.join(tmpDir, "cookies.json");
      await writeFile(
        cookiesPath,
        JSON.stringify({
          version: 2,
          savedAt: new Date().toISOString(),
          cookies: [
            {
              name: "ODYSSEUS_KEEP",
              value: "keep_odysseus",
              domain: ".odysseus.example.com",
              path: "/",
              expires: futureExp,
            },
          ],
        }),
        "utf8",
      );

      const saved = await persistCapturedCookies(
        cookiesPath,
        [c1, c2],
        undefined,
        {
          storeMetadata: { storeId: "planet", verified: true, status: "AUTHENTICATED" },
        },
      );
      assert.equal(saved.savedCount, 3);
      assert.equal(saved.addedCount, 2);
      assert.equal(saved.preservedCount, 1);

      const parsed = JSON.parse(await readFile(cookiesPath, "utf8")) as {
        cookies: Array<{ name: string }>;
        stores: Record<string, { status?: string; lastVerifiedAt?: string }>;
      };
      assert.ok(parsed.cookies.some((c) => c.name === "ODYSSEUS_KEEP"));
      assert.ok(parsed.cookies.some((c) => c.name === "a"));
      assert.equal(parsed.stores.planet.status, "AUTHENTICATED");
      assert.ok(parsed.stores.planet.lastVerifiedAt);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("selects keep-alive stores in auto mode from enabled flags and configured URLs", async () => {
    const cfg = await loadStoreRelayConfig(
      {
        ODYSSEUS_STORE_URL: "https://odysseus.example.com/fr/",
        PLANET_STORE_URL: "https://planet.example.com/claims/home",
        GOAT_STORE_URL: "https://goat.example.com/",
        GOAT_ENABLED: "false",
      },
      {
        candidateConfigPaths: [],
        loadDotenv: false,
        requireCredentials: false,
      },
    );

    assert.deepEqual(selectKeepAliveStores(cfg, null), ["odysseus", "planet"]);
    assert.deepEqual(
      selectKeepAliveStores(cfg, null, ["goat", "odysseus"]),
      ["goat", "odysseus"],
    );
  });
});

describe("checkStoreSession & runKeepAliveInContext E2E", () => {
  it("detects AUTHENTICATED vs EXPIRED sessions and saves refreshed cookies without throwing when throwOnFailure=false", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/planet-ok") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Set-Cookie": "planet_refresh=refreshed_tok_123; Path=/; Max-Age=86400",
        });
        res.end(
          `<!doctype html><html><body><div data-a-target="user-menu">Compte</div></body></html>`,
        );
        return;
      }
      if (req.url === "/goat-expired") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><body><a href="/login">Se connecter</a></body></html>`,
        );
        return;
      }
      res.writeHead(404).end("not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-ka-"));
    const browserManager = new StealthBrowserManager({
      profileDir: path.join(tmpDir, "profile"),
      headless: true,
      gpuMode: "software",
      useDevShm: false,
    });

    try {
      const logger = new StructuredLogger({
        runId: "run-20261230-000001-ka",
        artifactsDir: path.join(tmpDir, "artifacts"),
        logLevel: "info",
        stdout: () => undefined,
      });
      const diagnostics = new DiagnosticsCollector(
        path.join(tmpDir, "artifacts"),
        logger.runId,
        logger,
      );
      const humanizer = new Humanizer({ enabled: false });
      const cookiesPath = path.join(tmpDir, "cookies.json");
      const futureExp = Math.floor(Date.now() / 1000) + 86_400;

      await writeFile(
        cookiesPath,
        JSON.stringify({
          version: 2,
          savedAt: new Date().toISOString(),
          cookies: [
            {
              name: "ODYSSEUS_EXISTING",
              value: "keep_odysseus_val",
              domain: ".odysseus.example.com",
              path: "/",
              expires: futureExp,
            },
          ],
        }),
        "utf8",
      );

      const { context, page } = await browserManager.launch();
      const cfg = await loadStoreRelayConfig(
        {
          ODYSSEUS_ENABLED: "false",
          PLANET_STORE_URL: `${baseUrl}/planet-ok`,
          GOAT_STORE_URL: `${baseUrl}/goat-expired`,
          SESSION_COOKIES_FILE: cookiesPath,
          KEEPALIVE_FAIL_ON_EXPIRED: "true",
        },
        {
          candidateConfigPaths: [],
          loadDotenv: false,
          requireCredentials: false,
          requireTargetStoreUrl: false,
        },
      );

      const report = await runKeepAliveInContext(context, page, {
        config: cfg,
        logger,
        humanizer,
        diagnostics,
        throwOnFailure: false,
      });

      assert.equal(report.results.length, 2);
      assert.equal(report.results[0].storeId, "planet");
      assert.equal(report.results[0].status, "AUTHENTICATED");
      assert.equal(report.results[1].storeId, "goat");
      assert.equal(report.results[1].status, "EXPIRED");

      const directCheck = await checkStoreSession(page, cfg.stores.planet, {
        logger,
        humanizer,
      });
      assert.equal(directCheck.status, "AUTHENTICATED");

      const saved = JSON.parse(await readFile(cookiesPath, "utf8")) as {
        cookies: Array<{ name: string }>;
        stores: Record<string, { status?: string; lastVerifiedAt?: string }>;
      };
      const names = saved.cookies.map((c) => c.name);
      assert.ok(names.includes("ODYSSEUS_EXISTING"));
      assert.ok(names.includes("planet_refresh"));
      assert.equal(saved.stores.planet.status, "AUTHENTICATED");
      assert.ok(saved.stores.planet.lastVerifiedAt);
      assert.equal(saved.stores.goat.status, "EXPIRED");
    } finally {
      await browserManager.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
