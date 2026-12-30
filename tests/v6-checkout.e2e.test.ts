import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  DiagnosticsCollector,
  Humanizer,
  StealthBrowserManager,
  StructuredLogger,
  createRunId,
} from "@rdartus/patchright-kit";
import { handleAgeGateIfPresent } from "../src/store/ageGate.js";
import { claimFreeGames, claimSingleOffer } from "../src/store/checkout.js";
import { parseBirthdate } from "../src/store/config.js";
import { scanFreeGames, type ScannedGameOffer } from "../src/store/scanner.js";
import {
  DEFAULT_STORE_SELECTORS,
  mergeStoreSelectors,
} from "../src/store/selectors.js";

function renderReactAriaAgeGateHtml(title: string, targetPath: string): string {
  return `<!doctype html>
<html lang="fr">
  <head>
    <meta charset="utf-8" />
    <title>${title}</title>
    <style>
      [role="listbox"] {
        position: fixed;
        top: 80px;
        left: 80px;
        width: 220px;
        max-height: 200px;
        overflow-y: auto;
        background: #fff;
        border: 1px solid #333;
        z-index: 9999;
      }
      [role="option"] {
        padding: 4px 8px;
        cursor: pointer;
      }
      [role="combobox"] {
        display: inline-block;
        padding: 6px 12px;
        border: 1px solid #666;
        margin-right: 8px;
        cursor: pointer;
        min-width: 60px;
      }
    </style>
  </head>
  <body>
    <section data-testid="content-gate" role="dialog" aria-label="${title}" tabindex="-1">
      <h4>Saisissez votre date de naissance pour continuer</h4>
      <div>
        <div id="cb-day" role="combobox" aria-label="Jour" aria-expanded="false" aria-haspopup="listbox" tabindex="0"><span>JJ</span></div>
        <div id="cb-month" role="combobox" aria-label="Mois" aria-expanded="false" aria-haspopup="listbox" tabindex="0"><span>MM</span></div>
        <div id="cb-year" role="combobox" aria-label="Année" aria-expanded="false" aria-haspopup="listbox" tabindex="0"><span>AAAA</span></div>
      </div>
      <div>
        <button id="btn-continue" type="button" disabled>Continuer</button>
      </div>
      <div id="portal-day" data-floating-ui-portal=""></div>
      <div id="portal-month" data-floating-ui-portal=""></div>
      <div id="portal-year" data-floating-ui-portal=""></div>
    </section>

    <div id="product-content" style="display: none;">
      <h1>${title}</h1>
      <span data-testid="discount-badge">-100%</span>
      <span data-testid="purchase-price">0,00 €</span>
      <button id="cta-btn" data-testid="purchase-cta-button">Obtenir</button>
    </div>

    <div id="webPurchaseContainer" style="display: none;">
      <iframe id="checkout-frame" width="600" height="400" src="about:blank"></iframe>
    </div>

    <script>
      const state = { day: null, month: null, year: null };
      const months = [
        "01", "02", "03", "04", "05", "06",
        "07", "08", "09", "10", "11", "12"
      ];
      const days = Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, "0"));
      const years = Array.from({ length: 120 }, (_, i) => String(2026 - i));

      const configs = [
        { cbId: "cb-day", portalId: "portal-day", key: "day", items: days },
        { cbId: "cb-month", portalId: "portal-month", key: "month", items: months },
        { cbId: "cb-year", portalId: "portal-year", key: "year", items: years },
      ];

      function closeAll() {
        for (const c of configs) {
          document.getElementById(c.cbId).setAttribute("aria-expanded", "false");
          document.getElementById(c.portalId).innerHTML = "";
        }
      }

      function updateButton() {
        const btn = document.getElementById("btn-continue");
        btn.disabled = !(state.day && state.month && state.year);
      }

      for (const cfg of configs) {
        const cb = document.getElementById(cfg.cbId);
        const portal = document.getElementById(cfg.portalId);
        cb.addEventListener("click", () => {
          const isOpen = cb.getAttribute("aria-expanded") === "true";
          closeAll();
          if (isOpen) return;
          cb.setAttribute("aria-expanded", "true");
          const lb = document.createElement("div");
          lb.setAttribute("role", "listbox");
          for (const val of cfg.items) {
            const opt = document.createElement("div");
            opt.setAttribute("role", "option");
            opt.textContent = val;
            opt.addEventListener("click", (ev) => {
              ev.stopPropagation();
              state[cfg.key] = val;
              cb.querySelector("span").textContent = val;
              closeAll();
              updateButton();
            });
            lb.appendChild(opt);
          }
          portal.appendChild(lb);
        });
      }

      document.getElementById("btn-continue").addEventListener("click", () => {
        if (state.day && state.month && state.year && Number(state.year) <= 2008) {
          document.querySelector('[data-testid="content-gate"]').remove();
          document.getElementById("product-content").style.display = "block";
        }
      });

      document.getElementById("cta-btn").addEventListener("click", () => {
        const container = document.getElementById("webPurchaseContainer");
        container.style.display = "block";
        document.getElementById("checkout-frame").src = "${targetPath}";
      });
    </script>
  </body>
</html>`;
}

describe("v6 E2E: VaultOfferCard isolation, React Aria age gate & safe checkout", () => {
  let server: Server;
  let baseUrl: string;
  let tmpRoot: string;
  let orderCount = 0;
  let cartPageVisits = 0;
  let survivalistsVisits = 0;
  let lastSurvivalistsReferer: string | undefined;
  const claimedGames = new Set<string>();
  const webhookPayloads: Array<Record<string, unknown>> = [];

  before(async () => {
    server = http.createServer((req, res) => {
      const url = req.url ?? "/";

      if (url === "/free-games-vault") {
        const alienOwned = claimedGames.has("alien-isolation");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html lang="fr"><body><main>
            <section>
              <h2>Jeux gratuits</h2>
              <div data-component="VaultOfferCard">
                <a href="/p/alien-isolation">
                  <div><span>${alienOwned ? "Dans la bibliothèque" : "Gratuit"}</span></div>
                  <h6>Alien: Isolation</h6>
                  <p><span>Gratuit jusqu'au <time datetime="2026-12-29T16:00:00.000Z">29 déc.</time> à <time datetime="2026-12-29T16:00:00.000Z">17:00</time></span></p>
                </a>
              </div>
            </section>
            <section>
              <h2>Meilleurs jeux gratuits</h2>
              <a href="/p/arena-royale"><h6>Arena Royale</h6><span>Gratuit</span></a>
              <a href="/p/honkai-star-rail"><h6>Honkai: Star Rail</h6><span>Gratuit</span></a>
            </section>
          </main></body></html>`);
        return;
      }

      if (url === "/free-games-fallback") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html lang="fr"><body><main>
            <section>
              <h2>Jeux gratuits</h2>
              <a href="/p/fallback-timed-game">
                <h6>Timed Free Game</h6>
                <span>Gratuit jusqu'au <time datetime="2026-12-30T16:00:00.000Z">30 déc.</time></span>
              </a>
            </section>
            <section>
              <h2>Meilleurs jeux gratuits</h2>
              <a href="/p/arena-royale"><h6>Arena Royale</h6><span>Gratuit</span></a>
            </section>
          </main></body></html>`);
        return;
      }

      if (url === "/p/deathloop-gate") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          renderReactAriaAgeGateHtml(
            "DEATHLOOP",
            "/checkout-iframe/deathloop-gate",
          ),
        );
        return;
      }

      if (url === "/checkout-iframe/deathloop-gate") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html lang="fr"><body>
            <div class="payment-order-summary">
              <span class="payment-price__value--YOUPAY">0,00 €</span>
              <span data-testid="discount-badge">-100%</span>
            </div>
            <button id="place-order" class="payment-btn">Passer la commande</button>
            <div id="done" style="display: none;">Merci pour votre commande</div>
            <script>
              document.getElementById("place-order").addEventListener("click", async () => {
                await fetch("/api/order/deathloop-gate", { method: "POST" });
                document.getElementById("done").style.display = "block";
              });
            </script>
          </body></html>`);
        return;
      }

      if (url === "/p/alien-isolation") {
        const owned = claimedGames.has("alien-isolation");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html lang="fr"><body>
            <h1>Alien: Isolation</h1>
            <span data-testid="discount-badge">-100%</span>
            <span data-testid="purchase-price">0,00 €</span>
            <button id="cta" data-testid="purchase-cta-button">${owned ? "Dans la bibliothèque" : "Obtenir"}</button>
            <div id="webPurchaseContainer" style="display: none;">
              <iframe id="cf" width="600" height="400" src="about:blank"></iframe>
            </div>
            <script>
              document.getElementById("cta").addEventListener("click", () => {
                document.getElementById("webPurchaseContainer").style.display = "block";
                document.getElementById("cf").src = "/checkout-iframe/alien-isolation";
              });
            </script>
          </body></html>`);
        return;
      }

      if (url === "/checkout-iframe/alien-isolation") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html lang="fr"><body>
            <div class="payment-order-summary">
              <span class="payment-price__value--YOUPAY">0,00 €</span>
            </div>
            <button id="place-order" class="payment-btn">Passer la commande</button>
            <div id="done" style="display: none;">Merci pour votre commande</div>
            <script>
              document.getElementById("place-order").addEventListener("click", async () => {
                await fetch("/api/order/alien-isolation", { method: "POST" });
                document.getElementById("done").style.display = "block";
              });
            </script>
          </body></html>`);
        return;
      }

      if (url === "/p/bait-and-switch") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html lang="fr"><body>
            <h1>Bait Game</h1>
            <span data-testid="discount-badge">-100%</span>
            <span data-testid="purchase-price">0,00 €</span>
            <button id="cta" data-testid="purchase-cta-button">Obtenir</button>
            <div id="webPurchaseContainer" style="display: none;">
              <iframe id="cf" width="600" height="400" src="about:blank"></iframe>
            </div>
            <script>
              document.getElementById("cta").addEventListener("click", () => {
                document.getElementById("webPurchaseContainer").style.display = "block";
                document.getElementById("cf").src = "/checkout-iframe/bait";
              });
            </script>
          </body></html>`);
        return;
      }

      if (url === "/checkout-iframe/bait") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html lang="fr"><body>
            <div class="payment-order-summary">
              <span class="payment-price__value--YOUPAY">4,99 €</span>
            </div>
            <button id="place-order" class="payment-btn">Passer la commande</button>
            <script>
              document.getElementById("place-order").addEventListener("click", async () => {
                await fetch("/api/order/bait", { method: "POST" });
              });
            </script>
          </body></html>`);
        return;
      }

      if (url === "/free-games-vault-survivalists") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html lang="fr"><body><main>
            <section>
              <h2>Jeux gratuits</h2>
              <div data-component="VaultOfferCard">
                <a href="/p/the-survivalists">
                  <div><span>Gratuit</span></div>
                  <h6>The Survivalists</h6>
                  <p><span>Gratuit jusqu'au <time datetime="2026-12-30T16:00:00.000Z">30 déc.</time></span></p>
                </a>
              </div>
            </section>
          </main></body></html>`);
        return;
      }

      if (url === "/scroll-type-fixture") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html lang="fr"><body data-wheel-events="0" style="height: 3000px; margin: 0;">
            <input id="empty-input" type="text" style="margin: 20px; width: 200px; height: 30px;" />
            <script>
              window.addEventListener("wheel", () => {
                const cur = Number(document.body.dataset.wheelEvents || "0");
                document.body.dataset.wheelEvents = String(cur + 1);
              }, { passive: true });
            </script>
          </body></html>`);
        return;
      }

      if (url === "/cart") {
        cartPageVisits += 1;
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html lang="fr"><body><h1>Panier</h1></body></html>`);
        return;
      }

      if (
        url === "/p/the-survivalists" ||
        url === "/p/the-survivalists-bait" ||
        url === "/p/the-survivalists-eu-waiver"
      ) {
        if (url === "/p/the-survivalists") {
          survivalistsVisits += 1;
          lastSurvivalistsReferer = req.headers.referer;
        }
        const iframeSrc =
          url === "/p/the-survivalists-bait"
            ? "/checkout-bait-free?purchaseToken=01a2c2c1&locale=fr#/free-checkout"
            : url === "/p/the-survivalists-eu-waiver"
              ? "/checkout-eu-waiver?purchaseToken=01a2c37e&locale=fr#/free-checkout"
              : "/checkout?purchaseToken=01a2c2c1&locale=fr#/free-checkout";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html lang="fr"><body>
            <nav><a href="/cart">Panier</a></nav>
            <main>
              <h1>The Survivalists</h1>
              <div class="_sidebarPrice_abc">
                <span class="_discountTag_abc">-100&nbsp;%</span>
                <span class="_currentPrice_abc">Gratuit</span>
              </div>
              <button type="button" class="_sidebarBuyButton_123">Obtenir</button>
            </main>
            <script>
              document.querySelector("._sidebarBuyButton_123").addEventListener("click", () => {
                // Simulate invisible hCaptcha + modal mount delay (~1.5s)
                setTimeout(() => {
                  const section = document.createElement("section");
                  section.setAttribute("role", "dialog");
                  section.setAttribute("aria-label", "Paiement");
                  const iframe = document.createElement("iframe");
                  iframe.src = "${iframeSrc}";
                  iframe.title = "Paiement";
                  iframe.width = "800";
                  iframe.height = "600";
                  section.appendChild(iframe);
                  document.body.appendChild(section);
                }, 1500);
              });
            </script>
          </body></html>`);
        return;
      }

      if (
        url === "/checkout" ||
        url.startsWith("/checkout?") ||
        url === "/checkout-bait-free" ||
        url.startsWith("/checkout-bait-free?")
      ) {
        const priceText = url.startsWith("/checkout-bait-free")
          ? "4,99&nbsp;€"
          : "0,00&nbsp;€";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html lang="fr"><body>
            <div id="purchase-app">
              <div id="purchase-app-root">
                <span class="eds_300_title">The Survivalists</span>
                <span class="eds_300_price">${priceText}</span>
                <h5 class="eds_300_heading">C'est gratuit. Ajoutez cela à votre bibliothèque pour commencer.</h5>
                <button id="add-lib-btn" type="button" class="eds_300_btn">
                  <span class="eds-button__label">Ajouter à la bibliothèque</span>
                </button>
                <p class="eds_300_disclaimer">En cliquant sur «&nbsp;Ajouter à la bibliothèque&nbsp;» ci-dessous, vous affirmez avoir plus de 18&nbsp;ans.</p>
                <div id="free-done" style="display: none;">Votre commande a été confirmée&nbsp;!</div>
              </div>
            </div>
            <script>
              document.getElementById("add-lib-btn").addEventListener("click", async () => {
                await fetch("/api/order/the-survivalists", { method: "POST" });
                document.getElementById("free-done").style.display = "block";
              });
            </script>
          </body></html>`);
        return;
      }

      if (
        url === "/checkout-eu-waiver" ||
        url.startsWith("/checkout-eu-waiver?")
      ) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html lang="fr"><body>
            <div id="purchase-app">
              <div id="purchase-app-root">
                <span class="eds_300_title">The Survivalists</span>
                <span class="eds_300_price">0,00&nbsp;€</span>
                <h5 class="eds_300_heading">C'est gratuit. Ajoutez cela à votre bibliothèque pour commencer.</h5>
                <button id="add-lib-btn" type="button" class="eds_300_btn">
                  <span class="eds-button__label">Ajouter à la bibliothèque</span>
                </button>
                <div id="free-done" style="display: none;">Votre commande a été confirmée&nbsp;!</div>
              </div>
            </div>
            <script>
              document.getElementById("add-lib-btn").addEventListener("click", () => {
                document.getElementById("purchase-app").setAttribute("inert", "");
                const section = document.createElement("section");
                section.setAttribute("role", "dialog");
                section.setAttribute("aria-labelledby", "waiver-title");
                section.innerHTML = \`
                  <div class="eds-modal-header__title">
                    <h2 id="waiver-title">Informations sur le droit de rétractation</h2>
                  </div>
                  <div>
                    <span>En sélectionnant «&nbsp;J'accepte&nbsp;», vous donnez votre consentement à la livraison immédiate.</span>
                  </div>
                  <div class="eds-modal-footer">
                    <button id="waiver-cancel" type="button"><span class="eds-button__label">Annuler</span></button>
                    <button id="waiver-accept" type="button"><span class="eds-button__label">J'accepte</span></button>
                  </div>
                \`;
                document.body.appendChild(section);
                document.getElementById("waiver-accept").addEventListener("click", async () => {
                  await fetch("/api/order/the-survivalists-eu-waiver", { method: "POST" });
                  section.remove();
                  document.getElementById("purchase-app").removeAttribute("inert");
                  document.getElementById("free-done").style.display = "block";
                });
              });
            </script>
          </body></html>`);
        return;
      }

      if (req.method === "POST" && url === "/webhook") {
        let body = "";
        req.on("data", (chunk) => {
          body += String(chunk);
        });
        req.on("end", () => {
          try {
            webhookPayloads.push(JSON.parse(body) as Record<string, unknown>);
          } catch {
            // Ignore malformed payload in fixture
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }

      if (
        url === "/p/hcaptcha-blocked" ||
        url === "/p/hcaptcha-transient-resolve" ||
        url === "/p/hcaptcha-persistent"
      ) {
        const mode =
          url === "/p/hcaptcha-transient-resolve" ? "transient" : "persistent";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html lang="fr"><body>
            <main>
              <h1>Challenge Fixture</h1>
              <span data-testid="discount-badge">-100%</span>
              <span data-testid="purchase-price">0,00 €</span>
              <button id="cta" data-testid="purchase-cta-button">Obtenir</button>
            </main>
            <div id="webPurchaseContainer" style="display: none;">
              <iframe id="cf" width="600" height="400" src="about:blank"></iframe>
            </div>
            <div id="challenge-overlay" style="visibility: hidden; opacity: 0; position: fixed; inset: 0; z-index: -1;">
              <div class="h_captcha_challenge" style="width: 520px; height: 570px; background: #222;">
                <iframe id="hc-frame" title="Défi hCaptcha" src="about:blank" style="width: 520px; height: 570px;"></iframe>
              </div>
            </div>
            <script>
              document.getElementById("cta").addEventListener("click", () => {
                const overlay = document.getElementById("challenge-overlay");
                const frame = document.getElementById("hc-frame");
                overlay.style.visibility = "visible";
                overlay.style.opacity = "1";
                overlay.style.zIndex = "100000";
                frame.style.opacity = "1";
                frame.style.visibility = "visible";

                if ("${mode}" === "transient") {
                  // Simulate inner iframe briefly hiding during tile load/round switch while wrapper stays visible
                  setTimeout(() => {
                    frame.style.opacity = "0";
                    frame.style.visibility = "hidden";
                  }, 400);
                  setTimeout(() => {
                    frame.style.removeProperty("opacity");
                    frame.style.removeProperty("visibility");
                    overlay.style.visibility = "hidden";
                    overlay.style.opacity = "0";
                    overlay.style.zIndex = "-1";
                    const container = document.getElementById("webPurchaseContainer");
                    container.style.display = "block";
                    document.getElementById("cf").src = "/checkout-iframe/alien-isolation";
                  }, 1800);
                }
              });
            </script>
          </body></html>`);
        return;
      }

      if (req.method === "POST" && url.startsWith("/api/order/")) {
        const slug = url.slice("/api/order/".length);
        orderCount += 1;
        claimedGames.add(slug);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, slug, orderCount }));
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "store-relay-v6-e2e-"));
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("isolates VaultOfferCard exclusively and falls back to time[datetime]", async () => {
    const artifactsDir = path.join(tmpRoot, "artifacts-vault");
    const runId = createRunId();
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const vaultSelectors = mergeStoreSelectors(DEFAULT_STORE_SELECTORS, {
      scanner: {
        freeGamesSection: [
          { css: "section:has([data-component='VaultOfferCard'])" },
          { css: "section:has(h2:text-is('Jeux gratuits'))" },
          { css: "main" },
        ],
        offerCard: [
          { css: "[data-component='VaultOfferCard'] a[href*='/p/'], [data-component='VaultOfferCard'] a[href*='/bundles/']" },
          { css: "a[href*='/p/']:has(time[datetime]), a[href*='/bundles/']:has(time[datetime])" },
        ],
      },
    });

    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-vault"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { page } = await manager.launch();
    try {
      const vaultReport = await scanFreeGames(page, {
        freeGamesUrl: `${baseUrl}/free-games-vault`,
        selectors: vaultSelectors.scanner,
        logger,
        diagnostics,
        humanizer: new Humanizer({ enabled: false }),
        visitProductPages: false,
      });
      assert.equal(vaultReport.counts.total, 1);
      assert.equal(vaultReport.offers[0].title, "Alien: Isolation");
      assert.equal(vaultReport.offers[0].status, "ELIGIBLE_FREE");

      const fallbackReport = await scanFreeGames(page, {
        freeGamesUrl: `${baseUrl}/free-games-fallback`,
        selectors: vaultSelectors.scanner,
        logger,
        diagnostics,
        humanizer: new Humanizer({ enabled: false }),
        visitProductPages: false,
      });
      assert.equal(fallbackReport.counts.total, 1);
      assert.equal(fallbackReport.offers[0].title, "Timed Free Game");
      assert.equal(fallbackReport.offers[0].status, "ELIGIBLE_FREE");
    } finally {
      await manager.close();
    }
  });

  it("bypasses React Aria + Floating UI age gate (DEATHLOOP HTML pattern)", async () => {
    const artifactsDir = path.join(tmpRoot, "artifacts-agegate");
    const runId = createRunId();
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-agegate"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { page } = await manager.launch();
    try {
      await page.goto(`${baseUrl}/p/deathloop-gate`, {
        waitUntil: "domcontentloaded",
      });
      const res = await handleAgeGateIfPresent(page, {
        birthdate: parseBirthdate("1990-01-01"),
        selectors: DEFAULT_STORE_SELECTORS.ageGate,
        logger,
        diagnostics,
        humanizer: new Humanizer({ enabled: false }),
        gameTitle: "DEATHLOOP",
      });

      assert.equal(res.detected, true);
      assert.equal(res.bypassed, true);
      assert.equal(res.status, "BYPASSED");
      assert.equal(await page.locator("#product-content").isVisible(), true);
    } finally {
      await manager.close();
    }
  });

  it("stops before place order when DRY_RUN=true with proof bundle and 0 orders", async () => {
    orderCount = 0;
    claimedGames.clear();
    const artifactsDir = path.join(tmpRoot, "artifacts-dryrun");
    const runId = createRunId();
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-dryrun"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { page } = await manager.launch();
    try {
      const offer: ScannedGameOffer = {
        title: "Alien: Isolation",
        url: `${baseUrl}/p/alien-isolation`,
        status: "ELIGIBLE_FREE",
        substatus: "ACTIVE_FREE",
        reason: "verified_explicit_free_badge",
      };
      const result = await claimSingleOffer(page, offer, {
        birthdate: parseBirthdate("1990-01-01"),
        dryRun: true,
        selectors: {
          scanner: DEFAULT_STORE_SELECTORS.scanner,
          ageGate: DEFAULT_STORE_SELECTORS.ageGate,
          checkout: DEFAULT_STORE_SELECTORS.checkout,
        },
        logger,
        diagnostics,
        humanizer: new Humanizer({ enabled: false }),
      });

      assert.equal(result.status, "DRY_RUN_STOP");
      assert.equal(result.checkoutTotalText, "0,00 €");
      assert.ok(result.artifacts?.screenshot);
      assert.ok(result.artifacts?.dom_snapshot);
      assert.ok(result.artifacts?.aria_snapshot);
      assert.equal(orderCount, 0);
    } finally {
      await manager.close();
    }
  });

  it("claims an age-gated free game through iframe checkout when DRY_RUN=false", async () => {
    orderCount = 0;
    claimedGames.clear();
    const artifactsDir = path.join(tmpRoot, "artifacts-claim-real");
    const runId = createRunId();
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-claim-real"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { page } = await manager.launch();
    try {
      const offer: ScannedGameOffer = {
        title: "DEATHLOOP",
        url: `${baseUrl}/p/deathloop-gate`,
        status: "AGE_GATED",
        substatus: "AGE_GATE",
        reason: "css:[data-testid='content-gate']",
      };
      const result = await claimSingleOffer(page, offer, {
        birthdate: parseBirthdate("1990-01-01"),
        dryRun: false,
        selectors: {
          scanner: DEFAULT_STORE_SELECTORS.scanner,
          ageGate: DEFAULT_STORE_SELECTORS.ageGate,
          checkout: DEFAULT_STORE_SELECTORS.checkout,
        },
        logger,
        diagnostics,
        humanizer: new Humanizer({ enabled: false }),
      });

      assert.equal(result.status, "CLAIMED_SUCCESS");
      assert.equal(result.ageGateBypassed, true);
      assert.equal(result.checkoutTotalText, "0,00 €");
      assert.equal(orderCount, 1);
      assert.ok(claimedGames.has("deathloop-gate"));
    } finally {
      await manager.close();
    }
  });

  it("aborts bait-and-switch checkout when iframe total is non-zero (4,99 €)", async () => {
    orderCount = 0;
    claimedGames.clear();
    const artifactsDir = path.join(tmpRoot, "artifacts-bait");
    const runId = createRunId();
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-bait"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { page } = await manager.launch();
    try {
      const offer: ScannedGameOffer = {
        title: "Bait Game",
        url: `${baseUrl}/p/bait-and-switch`,
        status: "ELIGIBLE_FREE",
        substatus: "ACTIVE_FREE",
        reason: "verified_free_100_percent_and_zero_price",
      };
      const result = await claimSingleOffer(page, offer, {
        birthdate: parseBirthdate("1990-01-01"),
        dryRun: false,
        selectors: {
          scanner: DEFAULT_STORE_SELECTORS.scanner,
          ageGate: DEFAULT_STORE_SELECTORS.ageGate,
          checkout: DEFAULT_STORE_SELECTORS.checkout,
        },
        logger,
        diagnostics,
        humanizer: new Humanizer({ enabled: false }),
      });

      assert.equal(result.status, "ABORTED_PRICE_GUARD");
      assert.equal(result.checkoutTotalText, "4,99 €");
      assert.ok(result.artifacts?.screenshot);
      assert.equal(orderCount, 0);

      const eventsRaw = await readFile(logger.eventsFilePath, "utf8");
      assert.ok(eventsRaw.includes("CHECKOUT_PRICE_VERIFICATION"));
      assert.ok(eventsRaw.includes("PriceGuardError"));
    } finally {
      await manager.close();
    }
  });

  const vaultCheckoutSelectors = mergeStoreSelectors(
    DEFAULT_STORE_SELECTORS,
    {
      scanner: {
        ownedIndicators: [
          { css: "[class*='_sidebarBuyButton_']:has-text('Dans la bibliothèque')" },
          { css: "[class*='_sidebarBuyButton_']:has-text('In Library')" },
          { css: "[data-testid='purchase-cta-button']:has-text('Dans la bibliothèque')" },
        ],
        priceSelectors: [
          { css: "[class*='_sidebarPrice_'] [class*='_currentPrice_']" },
          { css: "[data-testid*='price' i]" },
        ],
        discountSelectors: [
          { css: "[class*='_sidebarPrice_'] [class*='_discountTag_']" },
          { css: "[data-testid*='discount' i]" },
        ],
        freeActionIndicators: [
          { css: "[class*='_sidebarBuyButton_']" },
          { role: "button", name: "^(obtenir|get|gratuit|free)$" },
        ],
      },
      checkout: {
        purchaseCtaButton: [
          { css: "[class*='_sidebarBuyButton_']" },
          { css: "[data-testid='purchase-cta-button']" },
          { role: "button", name: "^(obtenir|get)$" },
        ],
        cartLink: [
          { role: "button", name: "^(voir\\s+dans\\s+le\\s+panier|view\\s+in\\s+cart)$" },
          { role: "link", name: "^(voir\\s+dans\\s+le\\s+panier|view\\s+in\\s+cart|panier|cart)$" },
          { css: "a[href*='/cart']" },
        ],
        checkoutIframe: [
          { css: "#webPurchaseContainer iframe" },
          { css: "iframe[src*='purchase' i]" },
        ],
        checkoutTotalPrice: [
          { css: ".payment-order-summary .payment-price__value--YOUPAY" },
          { css: ".payment-price__value--YOUPAY" },
          { css: "[data-testid='order-summary-total']" },
        ],
        placeOrderButton: [
          { css: "button.payment-btn" },
          { role: "button", name: "^(passer\\s+la\\s+commande|place\\s+order)$" },
        ],
      },
    },
  );

  it("handles Odysseus #/free-checkout modal in DRY_RUN=true with Vault overrides without clicking navbar Panier", async () => {
    orderCount = 0;
    cartPageVisits = 0;
    claimedGames.clear();
    const artifactsDir = path.join(tmpRoot, "artifacts-free-dryrun");
    const runId = createRunId();
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-free-dryrun"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { page } = await manager.launch();
    try {
      const offer: ScannedGameOffer = {
        title: "The Survivalists",
        url: `${baseUrl}/p/the-survivalists`,
        status: "ELIGIBLE_FREE",
        substatus: "ACTIVE_FREE",
        reason: "verified_free_100_percent_and_zero_price",
      };
      const result = await claimSingleOffer(page, offer, {
        birthdate: parseBirthdate("1990-01-01"),
        dryRun: true,
        selectors: {
          scanner: vaultCheckoutSelectors.scanner,
          ageGate: vaultCheckoutSelectors.ageGate,
          checkout: vaultCheckoutSelectors.checkout,
        },
        logger,
        diagnostics,
        humanizer: new Humanizer({ enabled: false }),
      });

      assert.equal(result.status, "DRY_RUN_STOP");
      assert.equal(result.checkoutTotalText, "0,00 €");
      assert.ok(result.artifacts?.screenshot);
      assert.ok(result.artifacts?.dom_snapshot);
      assert.ok(result.artifacts?.aria_snapshot);
      assert.equal(orderCount, 0);
      assert.equal(cartPageVisits, 0);
    } finally {
      await manager.close();
    }
  });

  it("claims Odysseus #/free-checkout modal when DRY_RUN=false with Vault overrides", async () => {
    orderCount = 0;
    cartPageVisits = 0;
    claimedGames.clear();
    const artifactsDir = path.join(tmpRoot, "artifacts-free-claim");
    const runId = createRunId();
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-free-claim"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { page } = await manager.launch();
    try {
      const offer: ScannedGameOffer = {
        title: "The Survivalists",
        url: `${baseUrl}/p/the-survivalists`,
        status: "ELIGIBLE_FREE",
        substatus: "ACTIVE_FREE",
        reason: "verified_free_100_percent_and_zero_price",
      };
      const result = await claimSingleOffer(page, offer, {
        birthdate: parseBirthdate("1990-01-01"),
        dryRun: false,
        selectors: {
          scanner: vaultCheckoutSelectors.scanner,
          ageGate: vaultCheckoutSelectors.ageGate,
          checkout: vaultCheckoutSelectors.checkout,
        },
        logger,
        diagnostics,
        humanizer: new Humanizer({ enabled: false }),
      });

      assert.equal(result.status, "CLAIMED_SUCCESS");
      assert.equal(result.checkoutTotalText, "0,00 €");
      assert.equal(orderCount, 1);
      assert.equal(cartPageVisits, 0);
      assert.ok(claimedGames.has("the-survivalists"));
    } finally {
      await manager.close();
    }
  });

  it("aborts bait-and-switch (4,99 €) inside Odysseus #/free-checkout modal", async () => {
    orderCount = 0;
    cartPageVisits = 0;
    claimedGames.clear();
    const artifactsDir = path.join(tmpRoot, "artifacts-free-bait");
    const runId = createRunId();
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-free-bait"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { page } = await manager.launch();
    try {
      const offer: ScannedGameOffer = {
        title: "The Survivalists",
        url: `${baseUrl}/p/the-survivalists-bait`,
        status: "ELIGIBLE_FREE",
        substatus: "ACTIVE_FREE",
        reason: "verified_free_100_percent_and_zero_price",
      };
      const result = await claimSingleOffer(page, offer, {
        birthdate: parseBirthdate("1990-01-01"),
        dryRun: false,
        selectors: {
          scanner: vaultCheckoutSelectors.scanner,
          ageGate: vaultCheckoutSelectors.ageGate,
          checkout: vaultCheckoutSelectors.checkout,
        },
        logger,
        diagnostics,
        humanizer: new Humanizer({ enabled: false }),
      });

      assert.equal(result.status, "ABORTED_PRICE_GUARD");
      assert.equal(result.checkoutTotalText, "4,99 €");
      assert.equal(orderCount, 0);
      assert.equal(cartPageVisits, 0);
    } finally {
      await manager.close();
    }
  });

  it("accepts post-submit EU right-of-withdrawal modal inside #/free-checkout iframe", async () => {
    orderCount = 0;
    cartPageVisits = 0;
    claimedGames.clear();
    const artifactsDir = path.join(tmpRoot, "artifacts-free-eu-waiver");
    const runId = createRunId();
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-free-eu-waiver"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { page } = await manager.launch();
    try {
      const offer: ScannedGameOffer = {
        title: "The Survivalists",
        url: `${baseUrl}/p/the-survivalists-eu-waiver`,
        status: "ELIGIBLE_FREE",
        substatus: "ACTIVE_FREE",
        reason: "verified_free_100_percent_and_zero_price",
      };
      const result = await claimSingleOffer(page, offer, {
        birthdate: parseBirthdate("1990-01-01"),
        dryRun: false,
        selectors: {
          scanner: vaultCheckoutSelectors.scanner,
          ageGate: vaultCheckoutSelectors.ageGate,
          checkout: vaultCheckoutSelectors.checkout,
        },
        logger,
        diagnostics,
        humanizer: new Humanizer({ enabled: false }),
      });

      assert.equal(result.status, "CLAIMED_SUCCESS");
      assert.equal(result.checkoutTotalText, "0,00 €");
      assert.equal(orderCount, 1);
      assert.equal(cartPageVisits, 0);
      assert.ok(claimedGames.has("the-survivalists-eu-waiver"));

      const eventsRaw = await readFile(logger.eventsFilePath, "utf8");
      assert.ok(eventsRaw.includes("CHECKOUT_WITHDRAWAL_ACCEPT"));
    } finally {
      await manager.close();
    }
  });

  it("uses native viewport geometry (viewport: null) with coherent screen/window dimensions", async () => {
    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-native-vp"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: null,
      windowSize: { width: 1920, height: 1080 },
    });

    const { page } = await manager.launch();
    try {
      assert.equal(page.viewportSize(), null);
      await page.goto(`${baseUrl}/scroll-type-fixture`, {
        waitUntil: "domcontentloaded",
      });
      const geom = await page.evaluate(() => ({
        screenW: window.screen.width,
        screenH: window.screen.height,
        outerW: window.outerWidth,
        outerH: window.outerHeight,
        innerW: window.innerWidth,
        innerH: window.innerHeight,
      }));
      assert.equal(geom.outerW, 1920, `Expected outerW=1920 from --window-size, got ${geom.outerW}`);
      assert.equal(geom.outerH, 1080, `Expected outerH=1080 from --window-size, got ${geom.outerH}`);
      assert.ok(geom.innerW > 0 && geom.innerH > 0);
    } finally {
      await manager.close();
    }
  });

  it("reuses scanned product page without duplicate goto and preserves Referer header", async () => {
    orderCount = 0;
    cartPageVisits = 0;
    survivalistsVisits = 0;
    lastSurvivalistsReferer = undefined;
    claimedGames.clear();

    const artifactsDir = path.join(tmpRoot, "artifacts-reuse-page");
    const runId = createRunId();
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "debug",
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const vaultSelectors = mergeStoreSelectors(vaultCheckoutSelectors, {
      scanner: {
        freeGamesSection: [
          { css: "section:has([data-component='VaultOfferCard'])" },
          { css: "main" },
        ],
        offerCard: [
          { css: "[data-component='VaultOfferCard'] a[href*='/p/']" },
        ],
      },
    });

    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-reuse-page"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { page } = await manager.launch();
    try {
      const scanReport = await scanFreeGames(page, {
        freeGamesUrl: `${baseUrl}/free-games-vault-survivalists`,
        selectors: vaultSelectors.scanner,
        logger,
        diagnostics,
        humanizer: new Humanizer({ enabled: false }),
        visitProductPages: true,
      });
      assert.equal(scanReport.offers.length, 1);
      assert.equal(scanReport.offers[0].status, "ELIGIBLE_FREE");

      const claimRes = await claimSingleOffer(page, scanReport.offers[0], {
        birthdate: parseBirthdate("1990-01-01"),
        dryRun: true,
        selectors: {
          scanner: vaultSelectors.scanner,
          ageGate: vaultSelectors.ageGate,
          checkout: vaultSelectors.checkout,
        },
        logger,
        diagnostics,
        humanizer: new Humanizer({ enabled: false }),
        referer: `${baseUrl}/free-games-vault-survivalists`,
      });
      assert.equal(claimRes.status, "DRY_RUN_STOP");
      assert.equal(survivalistsVisits, 1);
      assert.ok(
        lastSurvivalistsReferer?.includes("/free-games-vault-survivalists"),
        `Expected referer to include /free-games-vault-survivalists, got ${lastSurvivalistsReferer}`,
      );
      assert.equal(orderCount, 0);
      assert.equal(cartPageVisits, 0);
    } finally {
      await manager.close();
    }
  });

  it("performs progressive Humanizer wheel scroll and smart type on empty inputs", async () => {
    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-humanizer"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: null,
      windowSize: { width: 1280, height: 720 },
    });

    const { page } = await manager.launch();
    try {
      await page.goto(`${baseUrl}/scroll-type-fixture`, {
        waitUntil: "domcontentloaded",
      });
      const humanizer = new Humanizer({ enabled: true });
      await humanizer.scroll(page, 420);
      await page.waitForTimeout(100);
      const scrollStats = await page.evaluate(() => ({
        wheelEvents: Number(document.body.dataset.wheelEvents || "0"),
        scrollY: window.scrollY,
      }));
      assert.ok(scrollStats.wheelEvents >= 3, `Expected >= 3 wheel ticks, got ${scrollStats.wheelEvents}`);
      assert.ok(scrollStats.scrollY >= 300, `Expected scrollY >= 300, got ${scrollStats.scrollY}`);

      const input = page.locator("#empty-input");
      await humanizer.type(page, input, "hello", { clearFirst: true });
      assert.equal(await input.inputValue(), "hello");
    } finally {
      await manager.close();
    }
  });

  it("sends webhook and logs WARN CLAIM_REPORT when hCaptcha blocks with Remote UI disabled", async () => {
    webhookPayloads.length = 0;
    const artifactsDir = path.join(tmpRoot, "artifacts-hc-disabled");
    const runId = createRunId();
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-hc-disabled"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { page } = await manager.launch();
    try {
      const report = await claimFreeGames(page, {
        offers: [
          {
            title: "Challenge Game",
            url: `${baseUrl}/p/hcaptcha-blocked`,
            status: "ELIGIBLE_FREE",
            substatus: "ACTIVE_FREE",
            reason: "verified_free_100_percent_and_zero_price",
          },
        ],
        birthdate: parseBirthdate("1990-01-01"),
        dryRun: true,
        selectors: {
          scanner: DEFAULT_STORE_SELECTORS.scanner,
          ageGate: DEFAULT_STORE_SELECTORS.ageGate,
          checkout: DEFAULT_STORE_SELECTORS.checkout,
        },
        logger,
        diagnostics,
        humanizer: new Humanizer({ enabled: false }),
        humanIntervention: {
          enabled: false,
          timeoutMs: 0,
          notifyWebhookUrl: `${baseUrl}/webhook`,
        },
      });

      assert.equal(report.counts.captchaBlocked, 1);
      assert.equal(report.results[0].status, "CAPTCHA_BLOCKED");
      assert.equal(report.results[0].reason, "challenge_on_checkout");

      const reportJson = JSON.parse(await readFile(report.reportPath, "utf8")) as {
        counts: { captchaBlocked: number };
      };
      assert.equal(reportJson.counts.captchaBlocked, 1);

      assert.ok(webhookPayloads.length >= 1, "Expected webhook alert payload");
      assert.equal(webhookPayloads[0].event, "HUMAN_INTERVENTION_REQUIRED");

      const eventsRaw = await readFile(logger.eventsFilePath, "utf8");
      const claimReportLine = eventsRaw
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { step: string; status: string })
        .find((entry) => entry.step === "CLAIM_REPORT");
      assert.equal(claimReportLine?.status, "WARN");
    } finally {
      await manager.close();
    }
  });

  it("extends checkout deadline across human intervention and survives transient hCaptcha iframe hide", async () => {
    orderCount = 0;
    const artifactsDir = path.join(tmpRoot, "artifacts-hc-transient");
    const runId = createRunId();
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-hc-transient"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { page } = await manager.launch();
    try {
      const result = await claimSingleOffer(
        page,
        {
          title: "Transient Challenge Game",
          url: `${baseUrl}/p/hcaptcha-transient-resolve`,
          status: "ELIGIBLE_FREE",
          substatus: "ACTIVE_FREE",
          reason: "verified_free_100_percent_and_zero_price",
        },
        {
          birthdate: parseBirthdate("1990-01-01"),
          dryRun: true,
          checkoutTimeoutMs: 1_200,
          selectors: {
            scanner: DEFAULT_STORE_SELECTORS.scanner,
            ageGate: DEFAULT_STORE_SELECTORS.ageGate,
            checkout: DEFAULT_STORE_SELECTORS.checkout,
          },
          logger,
          diagnostics,
          humanizer: new Humanizer({ enabled: false }),
          humanIntervention: {
            enabled: true,
            timeoutMs: 10_000,
            remoteUiUrl: "https://relay.example.test",
          },
        },
      );

      assert.equal(result.status, "DRY_RUN_STOP");
      assert.equal(result.checkoutTotalText, "0,00 €");
      assert.equal(orderCount, 0);

      const eventsRaw = await readFile(logger.eventsFilePath, "utf8");
      assert.ok(eventsRaw.includes("HUMAN_INTERVENTION_REQUIRED"));
      assert.ok(eventsRaw.includes("HUMAN_INTERVENTION_RESOLVED"));
    } finally {
      await manager.close();
    }
  });

  it("writes claim-report.json cleanly with CAPTCHA_BLOCKED when Remote UI intervention times out", async () => {
    webhookPayloads.length = 0;
    const artifactsDir = path.join(tmpRoot, "artifacts-hc-timeout");
    const runId = createRunId();
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-hc-timeout"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { page } = await manager.launch();
    try {
      const report = await claimFreeGames(page, {
        offers: [
          {
            title: "Persistent Challenge Game",
            url: `${baseUrl}/p/hcaptcha-persistent`,
            status: "ELIGIBLE_FREE",
            substatus: "ACTIVE_FREE",
            reason: "verified_free_100_percent_and_zero_price",
          },
        ],
        birthdate: parseBirthdate("1990-01-01"),
        dryRun: true,
        selectors: {
          scanner: DEFAULT_STORE_SELECTORS.scanner,
          ageGate: DEFAULT_STORE_SELECTORS.ageGate,
          checkout: DEFAULT_STORE_SELECTORS.checkout,
        },
        logger,
        diagnostics,
        humanizer: new Humanizer({ enabled: false }),
        humanIntervention: {
          enabled: true,
          timeoutMs: 600,
          remoteUiUrl: "https://relay.example.test",
          notifyWebhookUrl: `${baseUrl}/webhook`,
        },
      });

      assert.equal(report.counts.captchaBlocked, 1);
      assert.equal(report.results[0].status, "CAPTCHA_BLOCKED");
      assert.equal(report.results[0].reason, "challenge_on_checkout");

      const reportJson = JSON.parse(await readFile(report.reportPath, "utf8")) as {
        counts: { captchaBlocked: number };
      };
      assert.equal(reportJson.counts.captchaBlocked, 1);
      assert.ok(
        webhookPayloads.some((p) => p.event === "HUMAN_INTERVENTION_TIMEOUT"),
        "Expected timeout webhook payload",
      );
    } finally {
      await manager.close();
    }
  });
});
