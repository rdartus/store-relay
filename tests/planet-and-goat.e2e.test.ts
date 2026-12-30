import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DiagnosticsCollector,
  Humanizer,
  StealthBrowserManager,
  StructuredLogger,
  saveCookiesToFile,
} from "@rdartus/patchright-kit";
import { loadStoreRelayConfig } from "../src/store/config.js";
import { claimPlanetFreeGames } from "../src/store/planet/claimer.js";
import { maskRedeemCode, redeemGoatCode } from "../src/store/planet/goatRedeem.js";
import {
  classifyPlanetPlatform,
  extractGoatCodeFromText,
  normalizePlanetOfferUrl,
  scanPlanetFreeGames,
} from "../src/store/planet/scanner.js";
import type { PlanetPlatformPatterns } from "../src/store/planet/selectors.js";

describe("Planet scanner pure helpers", () => {
  it("classifies GOAT, ODYSSEUS, PLANET, and OTHER platforms with default codename patterns", () => {
    assert.equal(classifyPlanetPlatform("construction-sim-3-goat"), "GOAT");
    assert.equal(classifyPlanetPlatform("unrailed-odysseus"), "ODYSSEUS");
    assert.equal(classifyPlanetPlatform("alpha-game-planet"), "PLANET");
    assert.equal(classifyPlanetPlatform("beta-game-other"), "OTHER");
    assert.equal(classifyPlanetPlatform("unknown-slug"), "OTHER");
    assert.equal(
      classifyPlanetPlatform("mystery-slug", "Claim and redeem on GOAT"),
      "GOAT",
    );
  });

  it("supports custom store.json platformPatterns", () => {
    const customPatterns: PlanetPlatformPatterns = {
      goat: { slugRegex: "(?:^|/|-)(?:gstore)(?:$|/|-|\\?)", textRegex: "\\bgstore\\b" },
      odysseus: { slugRegex: "(?:^|/|-)(?:ostore)(?:$|/|-|\\?)", textRegex: "\\bostore\\b" },
      planet: { slugRegex: "(?:^|/|-)(?:pstore)(?:$|/|-|\\?)", textRegex: "\\bpstore\\b" },
      other: { slugRegex: "(?:^|/|-)(?:xstore)(?:$|/|-|\\?)" },
    };

    assert.equal(
      classifyPlanetPlatform("sim-game-gstore", undefined, customPatterns),
      "GOAT",
    );
    assert.equal(
      classifyPlanetPlatform("coop-game-ostore", undefined, customPatterns),
      "ODYSSEUS",
    );
    assert.equal(
      classifyPlanetPlatform("indie-game-pstore", undefined, customPatterns),
      "PLANET",
    );
    assert.equal(
      classifyPlanetPlatform("unsupported-xstore", undefined, customPatterns),
      "OTHER",
    );
    assert.equal(
      classifyPlanetPlatform("mystery-slug", "Redeem on gstore", customPatterns),
      "GOAT",
    );
  });

  it("normalizes Planet offer URLs, strips tracking params, and extracts stable itemId", () => {
    const res = normalizePlanetOfferUrl(
      "/claims/unrailed-odysseus/dp/store1.item.1658c16c-6336-4076-a210-d4d58f5a7f89?ingress=home&ref_=SM_Unrailed_TEST",
      "https://planet.example.com/claims/home",
    );
    assert.equal(res.slug, "unrailed-odysseus");
    assert.equal(
      res.itemId,
      "store1.item.1658c16c-6336-4076-a210-d4d58f5a7f89",
    );
    assert.equal(
      res.url,
      "https://planet.example.com/claims/unrailed-odysseus/dp/store1.item.1658c16c-6336-4076-a210-d4d58f5a7f89",
    );
  });

  it("extracts valid GOAT codes while rejecting UUIDs, dotted item IDs, and plain words", () => {
    assert.equal(extractGoatCodeFromText("ABCD1234EFGH5678"), "ABCD1234EFGH5678");
    assert.equal(
      extractGoatCodeFromText("Your code: WXYZ-1234-ABCD-5678 enjoy!"),
      "WXYZ-1234-ABCD-5678",
    );
    assert.equal(
      extractGoatCodeFromText("store1.item.565cd1f5-0c9e-4c0a-94bc-24e6992e2cb9"),
      undefined,
    );
    assert.equal(
      extractGoatCodeFromText("565cd1f5-0c9e-4c0a-94bc-24e6992e2cb9"),
      undefined,
    );
    assert.equal(extractGoatCodeFromText("ABCDEFGHIJKLMNOP"), undefined);
    assert.equal(maskRedeemCode("ABCD1234EFGH5678"), "ABCD...5678");
  });
});

describe("Planet & GOAT mock-server E2E", () => {
  it("scans, filters streaming tiles, guards DRY_RUN, claims ODYSSEUS/PLANET/GOAT, skips GOAT when disabled, and handles Turnstile", async () => {
    const rawGoatCode = "GOAT7X9K2M4P6Q8R";
    const claimsTriggered: string[] = [];
    const redeemedCodes: string[] = [];

    const server = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const p = reqUrl.pathname;

      if (p === "/claims/home") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <div data-a-target="auth-cluster"><button aria-label="Account">User</button></div>
          <button data-a-target="offer-filter-button-Game" onclick="this.setAttribute('data-a-target','offer-filter-button-Game-selected'); document.getElementById('claims-grid').style.display='block';">Claim games</button>
          <div id="streaming-row">
            <div data-a-target="item-card">
              <a data-a-target="learn-more-card" aria-label="Streaming Only" href="/detail/B0TEST">
                <button data-a-target="StreamingOnlyOffer">Play game</button>
              </a>
            </div>
          </div>
          <div id="claims-grid" style="display:none">
            <div data-a-target="item-card">
              <a data-a-target="learn-more-card" aria-label="Unrailed!" href="/claims/unrailed-odysseus/dp/store1.item.1658c16c-6336-4076-a210-d4d58f5a7f89?ref_=test">
                <a data-a-target="FGWPOffer" href="/claims/unrailed-odysseus/dp/store1.item.1658c16c-6336-4076-a210-d4d58f5a7f89?ref_=test">Claim game</a>
              </a>
            </div>
            <div data-a-target="item-card">
              <a data-a-target="learn-more-card" aria-label="Construction Simulator 3" href="/claims/construction-simulator-3-goat/dp/store1.item.565cd1f5-0c9e-4c0a-94bc-24e6992e2cb9?ref_=test">
                <a data-a-target="FGWPOffer" href="/claims/construction-simulator-3-goat/dp/store1.item.565cd1f5-0c9e-4c0a-94bc-24e6992e2cb9?ref_=test">Claim game</a>
              </a>
            </div>
            <div data-a-target="item-card">
              <a data-a-target="learn-more-card" aria-label="Planet Test Game" href="/claims/planet-test-planet/dp/store1.item.11111111-1111-1111-1111-111111111111">
                <a data-a-target="FGWPOffer" href="/claims/planet-test-planet/dp/store1.item.11111111-1111-1111-1111-111111111111">Claim game</a>
              </a>
            </div>
            <div data-a-target="item-card">
              <a data-a-target="learn-more-card" aria-label="Other Test Game" href="/claims/other-test-other/dp/store1.item.22222222-2222-2222-2222-222222222222">
                <a data-a-target="FGWPOffer" href="/claims/other-test-other/dp/store1.item.22222222-2222-2222-2222-222222222222">Claim game</a>
              </a>
            </div>
            <div data-a-target="item-card">
              <a data-a-target="learn-more-card" aria-label="Collected Game" href="/claims/collected-odysseus/dp/store1.item.33333333-3333-3333-3333-333333333333">
                <div data-a-target="ItemCardDetailSuccessStatus"><p>Collected</p></div>
              </a>
            </div>
          </div>
        </body></html>`);
        return;
      }

      if (p.startsWith("/claims/unrailed-odysseus/dp/")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body><main>
          <div data-a-target="buy-box_title"><h1>Unrailed!</h1></div>
          <button data-a-target="buy-box_call-to-action" onclick="fetch('/api/claim/unrailed'); this.outerHTML='<div data-a-target=&quot;claim-success&quot;>Successfully claimed!</div>';">Get game</button>
        </main></body></html>`);
        return;
      }

      if (p.startsWith("/claims/planet-test-planet/dp/")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body><main>
          <div data-a-target="buy-box_title"><h1>Planet Test Game</h1></div>
          <button data-a-target="buy-box_call-to-action" onclick="fetch('/api/claim/planet'); this.outerHTML='<div data-a-target=&quot;claim-success&quot;>Your game is ready!</div>';">Get game</button>
        </main></body></html>`);
        return;
      }

      if (p.startsWith("/claims/construction-simulator-3-goat/dp/")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body><main>
          <div data-a-target="buy-box_title"><h1>Construction Simulator 3</h1></div>
          <button data-a-target="buy-box_call-to-action" onclick="fetch('/api/claim/cs3'); this.outerHTML='<div data-a-target=&quot;code-input&quot;><input readonly value=&quot;${rawGoatCode}&quot; /></div>';">Get game</button>
        </main></body></html>`);
        return;
      }

      if (p.startsWith("/api/claim/")) {
        claimsTriggered.push(p.split("/").pop() ?? "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
        return;
      }

      if (p === "/goat/redeem") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <nav class="menu-v3--logged-in"><button data-testid="user-menu">Compte</button></nav>
          <main id="app">
            <form data-testid="redeemForm" onsubmit="event.preventDefault();">
              <h1 data-testid="formTitle">Redeem code</h1>
              <input id="codeInput" data-testid="input" placeholder="enter code here" />
              <div id="step2" style="display:none">
                <div data-testid="codeInfo">Construction Simulator 3</div>
                <button type="button" data-testid="button" aria-label="Return to the first step" class="button secondary" onclick="
                  document.getElementById('step2').style.display='none';
                  document.getElementById('codeInput').style.display='block';
                  document.getElementById('continueBtn').style.display='inline-block';
                ">Cancel</button>
                <button type="submit" data-testid="button" aria-label="Redeem the code" class="button primary" onclick="
                  const code = document.getElementById('codeInput').value;
                  fetch('/api/goat-redeem?code=' + encodeURIComponent(code));
                  document.getElementById('app').innerHTML = '<h1 data-testid=&quot;formTitle&quot; class=&quot;header&quot;>Code redeemed successfully!</h1><p>Great news! You’ve successfully added 1 item to your account.</p>';
                ">Redeem</button>
              </div>
              <button id="continueBtn" type="submit" data-testid="button" aria-label="Proceed to the next step" class="button primary" onclick="
                document.getElementById('codeInput').style.display='none';
                this.style.display='none';
                document.getElementById('step2').style.display='block';
              ">Continue</button>
            </form>
          </main>
        </body></html>`);
        return;
      }

      if (p === "/api/goat-redeem") {
        redeemedCodes.push(reqUrl.searchParams.get("code") ?? "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
        return;
      }

      if (p === "/goat/redeem-turnstile") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <nav class="menu-v3--logged-in"><button data-testid="user-menu">Compte</button></nav>
          <main id="app">
            <form data-testid="redeemForm">
              <input id="codeInput" data-testid="input" placeholder="enter code here" />
              <div class="turnstileCaptcha"><iframe src="about:blank"></iframe></div>
              <button type="submit" data-testid="button" disabled aria-label="Proceed to the next step">Continue</button>
            </form>
          </main>
        </body></html>`);
        return;
      }

      res.writeHead(404).end("not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-planet-"));
    const browserManager = new StealthBrowserManager({
      profileDir: path.join(tmpDir, "profile"),
      headless: true,
      gpuMode: "software",
      useDevShm: false,
    });

    try {
      const cookiesPath = path.join(tmpDir, "cookies.json");
      const storeJsonPath = path.join(tmpDir, "store.json");
      const futureExp = Math.floor(Date.now() / 1000) + 86_400;
      await writeFile(
        cookiesPath,
        JSON.stringify({
          version: 2,
          savedAt: new Date().toISOString(),
          cookies: [
            {
              name: "ODYSSEUS_KEEP",
              value: "odysseus_preserved_123",
              domain: ".odysseus.example.com",
              path: "/",
              expires: futureExp,
            },
          ],
        }),
        "utf8",
      );
      await writeFile(
        storeJsonPath,
        JSON.stringify({
          stores: {
            planet: {
              scanner: {
                streamingExcludeSelector: "[data-a-target='StreamingOnlyOffer']",
              },
            },
          },
        }),
        "utf8",
      );

      const logger = new StructuredLogger({
        runId: "run-20261230-000002-planet",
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

      const cfg = await loadStoreRelayConfig(
        {
          PLANET_STORE_URL: `${baseUrl}/claims/home`,
          GOAT_REDEEM_URL: `${baseUrl}/goat/redeem`,
        },
        {
          candidateConfigPaths: [storeJsonPath],
          loadDotenv: false,
          requireCredentials: false,
          requireTargetStoreUrl: false,
        },
      );

      const { context, page } = await browserManager.launch();

      // 1. Scan & verify classification (StreamingOnlyOffer ignored!)
      const scan = await scanPlanetFreeGames(page, {
        planetUrl: cfg.stores.planet.url,
        selectors: cfg.planetSelectors,
        loginTriggerSelectors: cfg.stores.planet.authSelectors.loginTrigger,
        logger,
        diagnostics,
        humanizer,
        maxScrollSteps: 1,
      });
      assert.equal(scan.authenticated, true);
      assert.equal(scan.counts.total, 5);
      assert.equal(scan.counts.eligible, 3);
      assert.equal(scan.counts.alreadyCollected, 1);
      assert.equal(scan.counts.skippedUnsupported, 1);
      assert.equal(scan.counts.byPlatform.ODYSSEUS, 2);
      assert.equal(scan.counts.byPlatform.GOAT, 1);
      assert.equal(scan.counts.byPlatform.PLANET, 1);
      assert.equal(scan.counts.byPlatform.OTHER, 1);

      // 2. DRY_RUN=true stops cleanly without triggering any claims
      const dryRunReport = await claimPlanetFreeGames(page, {
        offers: scan.offers,
        goatStore: cfg.stores.goat,
        selectors: {
          scanner: cfg.planetSelectors,
          goatRedeem: cfg.goatRedeemSelectors,
        },
        dryRun: true,
        logger,
        diagnostics,
        humanizer,
      });
      assert.equal(dryRunReport.counts.dryRunStopped, 3);
      assert.equal(dryRunReport.counts.claimed, 0);
      assert.equal(dryRunReport.counts.alreadyCollected, 1);
      assert.equal(dryRunReport.counts.skippedUnsupported, 1);
      assert.equal(claimsTriggered.length, 0);

      // 3. Disabled GOAT store skips GOAT offers without triggering claim
      const goatDisabledReport = await claimPlanetFreeGames(page, {
        offers: scan.offers,
        goatStore: { ...cfg.stores.goat, enabled: false },
        selectors: {
          scanner: cfg.planetSelectors,
          goatRedeem: cfg.goatRedeemSelectors,
        },
        dryRun: true,
        logger,
        diagnostics,
        humanizer,
      });
      assert.equal(goatDisabledReport.counts.dryRunStopped, 2);
      assert.equal(goatDisabledReport.counts.skippedUnsupported, 2);

      // 4. DRY_RUN=false claims ODYSSEUS + PLANET + GOAT (with 2-step redeem)
      const claimReport = await claimPlanetFreeGames(page, {
        offers: scan.offers,
        goatStore: cfg.stores.goat,
        selectors: {
          scanner: cfg.planetSelectors,
          goatRedeem: cfg.goatRedeemSelectors,
        },
        dryRun: false,
        logger,
        diagnostics,
        humanizer,
        claimTimeoutMs: 5_000,
      });
      assert.equal(claimReport.counts.claimed, 3);
      assert.equal(claimReport.counts.errors, 0);
      assert.equal(claimReport.goatRedeemAttempted, true);
      assert.deepEqual(claimsTriggered.sort(), ["cs3", "planet", "unrailed"]);
      assert.deepEqual(redeemedCodes, [rawGoatCode]);

      // 5. Verify raw GOAT code NEVER leaked into events.jsonl
      const eventsLog = await readFile(logger.eventsFilePath, "utf8");
      assert.ok(!eventsLog.includes(rawGoatCode));
      assert.ok(eventsLog.includes("GOAT...6Q8R"));

      // 6. Verify Turnstile blocking returns CAPTCHA_BLOCKED cleanly
      const turnstileResult = await redeemGoatCode(page, {
        code: rawGoatCode,
        title: "Turnstile Test",
        goatStore: {
          ...cfg.stores.goat,
          redeemUrl: `${baseUrl}/goat/redeem-turnstile`,
        },
        selectors: cfg.goatRedeemSelectors,
        dryRun: false,
        logger,
        diagnostics,
        humanizer,
        humanIntervention: { enabled: false, timeoutMs: 0 },
      });
      assert.equal(turnstileResult.status, "CAPTCHA_BLOCKED");

      // 7. Verify Odysseus cookies preserved after merge save
      await saveCookiesToFile(context, cookiesPath, logger, {
        mergeWithExisting: true,
        pruneExpired: true,
        storeMetadata: {
          storeId: "planet",
          verified: true,
          status: "AUTHENTICATED",
        },
      });
      const savedJar = JSON.parse(await readFile(cookiesPath, "utf8")) as {
        cookies: Array<{ name: string }>;
      };
      assert.ok(savedJar.cookies.some((c) => c.name === "ODYSSEUS_KEEP"));
    } finally {
      await browserManager.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
