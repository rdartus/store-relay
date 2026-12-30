import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  DiagnosticsCollector,
  HumanInterventionRequiredError,
  Humanizer,
  SecretValue,
  StealthBrowserManager,
  StructuredLogger,
  attachPageEvents,
  createRunId,
  generateTotp,
  loadCookiesFromFile,
  performSimpleLogin,
  saveCookiesToFile,
  type AuthSelectors,
} from "@rdartus/patchright-kit";
import { scanFreeGames } from "../src/store/scanner.js";
import { DEFAULT_STORE_SELECTORS } from "../src/store/selectors.js";

const SESSION_COOKIE_VALUE = "sess_tok_very_secret_xyz789";
const MFA_TICKET_COOKIE = "mfa_pending_ticket_123";
const TEST_USER = "tester@example.com";
const TEST_PASS = "hunter2-SuperSecret!";
const TEST_TOTP_SECRET = "JBSWY3DPEHPK3PXP";

const STORE_SELECTORS: AuthSelectors = {
  loggedInIndicators: [{ role: "button", name: "log\\s*out" }],
  loginTrigger: [{ role: "button", name: "log\\s*in" }],
  usernameInput: [{ css: "#Username" }],
  nextButton: [{ css: "#NextStep" }],
  passwordInput: [{ css: "#Password" }],
  submitButton: [{ css: "button[type='submit']" }],
  mfa: {
    promptIndicators: [{ text: "Two-factor verification" }],
    codeInput: [{ css: "input[name='totp']" }],
    submitButton: [{ css: "button[type='submit']" }],
    rememberDeviceCheckbox: [{ css: "input[name='trustDevice']" }],
  },
};

function startFixtureServer(): Promise<{ server: Server; baseUrl: string }> {
  const bigSvgPath = "M10 10 L100 100 ".repeat(80);
  const server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    const cookieHeader = req.headers.cookie ?? "";
    const loggedIn = cookieHeader.includes(`session_id=${SESSION_COOKIE_VALUE}`);

    if (req.method === "POST" && url === "/login") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const params = new URLSearchParams(body);
        if (
          params.get("username") === TEST_USER &&
          params.get("password") === TEST_PASS
        ) {
          res.writeHead(302, {
            Location: "/",
            "Set-Cookie": `session_id=${SESSION_COOKIE_VALUE}; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax`,
          });
          res.end();
        } else {
          res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<html><body><p>Invalid credentials</p></body></html>");
        }
      });
      return;
    }

    if (req.method === "POST" && url === "/login-2fa") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const params = new URLSearchParams(body);
        if (
          params.get("username") === TEST_USER &&
          params.get("password") === TEST_PASS
        ) {
          res.writeHead(302, {
            Location: "/mfa",
            "Set-Cookie": `mfa_ticket=${MFA_TICKET_COOKIE}; Path=/; Max-Age=300; HttpOnly; SameSite=Lax`,
          });
          res.end();
        } else {
          res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<html><body><p>Invalid credentials</p></body></html>");
        }
      });
      return;
    }

    if (req.method === "POST" && url === "/mfa") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const params = new URLSearchParams(body);
        const submittedCode = params.get("totp") ?? "";
        const trusted = params.get("trustDevice") === "on";
        const hasTicket = cookieHeader.includes(`mfa_ticket=${MFA_TICKET_COOKIE}`);
        const now = Date.now();
        const validCodes = [
          generateTotp(TEST_TOTP_SECRET, { timestampMs: now }).code,
          generateTotp(TEST_TOTP_SECRET, { timestampMs: now - 30_000 }).code,
        ];

        if (hasTicket && trusted && validCodes.includes(submittedCode)) {
          res.writeHead(302, {
            Location: "/",
            "Set-Cookie": [
              `session_id=${SESSION_COOKIE_VALUE}; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax`,
              "mfa_ticket=; Path=/; Max-Age=0",
            ],
          });
          res.end();
        } else {
          res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<html><body><p>Invalid 2FA code or missing trust flag</p></body></html>");
        }
      });
      return;
    }

    if (url === "/login-2fa") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="fr">
          <head><title>Login 2FA Fixture</title></head>
          <body>
            <h1>Sign in (2FA)</h1>
            <form method="POST" action="/login-2fa">
              <label for="Username">Email</label>
              <input id="Username" name="username" type="email" required />
              <label for="Password">Password</label>
              <input id="Password" name="password" type="password" required />
              <button type="submit">Continue</button>
            </form>
          </body>
        </html>`);
      return;
    }

    if (url === "/mfa") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="fr">
          <head><title>2FA Challenge</title></head>
          <body>
            <h1>Two-factor verification</h1>
            <form method="POST" action="/mfa">
              <label for="totp">Verification code</label>
              <input id="totp" name="totp" inputmode="numeric" autocomplete="one-time-code" required />
              <label><input type="checkbox" name="trustDevice" /> Remember this device</label>
              <button type="submit">Verify</button>
            </form>
          </body>
        </html>`);
      return;
    }

    if (url === "/login-captcha") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="fr">
          <head><title>Captcha Fixture</title></head>
          <body>
            <h1>Sign in</h1>
            <form method="POST" action="/challenge">
              <label for="Username">Email</label>
              <input id="Username" name="username" type="email" required />
              <label for="Password">Password</label>
              <input id="Password" name="password" type="password" required />
              <button type="submit">Continue</button>
            </form>
          </body>
        </html>`);
      return;
    }

    if (req.method === "POST" && url === "/challenge") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="fr">
          <head><title>Security Check</title></head>
          <body>
            <h1>Additional step</h1>
            <iframe title="hCaptcha challenge" src="about:blank" width="320" height="240"></iframe>
          </body>
        </html>`);
      return;
    }

    if (url === "/free-games") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="fr">
          <head><title>Free Games</title></head>
          <body>
            <main>
              <section data-testid="free-games-section">
                <a href="/p/game-free">
                  <h3>Free Quest</h3>
                  <span>Gratuit maintenant</span>
                </a>
                <a href="/p/game-owned">
                  <h3>Owned Classic</h3>
                  <span>Dans la bibliothèque</span>
                </a>
                <a href="/p/game-age">
                  <h3>Mature Adventure</h3>
                  <span>Gratuit maintenant</span>
                </a>
                <a href="/p/game-paid">
                  <h3>Discounted Game</h3>
                  <span>-75% 59,99 € 14,99 €</span>
                </a>
                <a href="/p/game-upcoming">
                  <h3>Next Week Game</h3>
                  <span>Bientôt Gratuit du 05 janv.</span>
                </a>
              </section>
            </main>
          </body>
        </html>`);
      return;
    }

    if (url === "/p/game-free") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="fr"><body>
          <h1>Free Quest</h1>
          <span data-testid="discount-badge">-100%</span>
          <span data-testid="purchase-price">0,00 €</span>
          <button data-testid="purchase-cta-button">Obtenir</button>
        </body></html>`);
      return;
    }

    if (url === "/p/game-owned") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="fr"><body>
          <h1>Owned Classic</h1>
          <button data-testid="purchase-cta-button">Dans la bibliothèque</button>
        </body></html>`);
      return;
    }

    if (url === "/p/game-age") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="fr"><body>
          <h1>Mature Adventure</h1>
          <p>Veuillez saisir votre date de naissance</p>
          <input name="birthYear" type="text" />
        </body></html>`);
      return;
    }

    if (url === "/p/game-paid") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="fr"><body>
          <h1>Discounted Game</h1>
          <span data-testid="discount-badge">-75%</span>
          <span data-testid="purchase-price">14,99 €</span>
          <button data-testid="purchase-cta-button">Acheter</button>
        </body></html>`);
      return;
    }

    if (url === "/login") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html lang="fr">
          <head>
            <title>Login Fixture</title>
            <style>body { font-family: sans-serif; padding: 2rem; }</style>
            <script>console.info("fixture-login-loaded");</script>
          </head>
          <body>
            <h1>Sign in</h1>
            <svg width="100" height="100"><path d="${bigSvgPath}"/></svg>
            <form method="POST" action="/login">
              <label for="Username">Email</label>
              <input id="Username" name="username" type="email" required />
              <label for="Password">Password</label>
              <input id="Password" name="password" type="password" required />
              <button type="submit">Submit login</button>
            </form>
          </body>
        </html>`);
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (loggedIn) {
      res.end(`<!doctype html>
        <html lang="fr">
          <head><title>Store Home</title></head>
          <body>
            <h1>Welcome back</h1>
            <button type="button">Log out</button>
          </body>
        </html>`);
    } else {
      res.end(`<!doctype html>
        <html lang="fr">
          <head>
            <title>Store Home</title>
            <style>.hero { padding: 1rem; }</style>
            <script>window.__fixture = true;</script>
          </head>
          <body>
            <main class="hero">
              <h1>Demo Store</h1>
              <svg width="150" height="150"><path d="${bigSvgPath}"/></svg>
              <a href="/login"><button type="button">Log in</button></a>
            </main>
          </body>
        </html>`);
    }
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("patchright E2E (v0 login, v1 diagnostics, v2 humanizer)", () => {
  let server: Server;
  let baseUrl: string;
  let tmpRoot: string;

  before(async () => {
    const started = await startFixtureServer();
    server = started.server;
    baseUrl = started.baseUrl;
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "store-relay-e2e-"));
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("logs in via Humanizer, redacts secrets, and skips login on 2nd run with persistent profile", async () => {
    const profileDir = path.join(tmpRoot, "profile-login");
    const artifactsDir = path.join(tmpRoot, "artifacts-login");
    const userSecret = new SecretValue(TEST_USER);
    const passSecret = new SecretValue(TEST_PASS);

    // Run 1: fresh profile -> performs humanized login
    const run1Id = createRunId();
    const logger1 = new StructuredLogger({
      runId: run1Id,
      artifactsDir,
      logLevel: "debug",
      stdout: () => undefined,
    });
    const manager1 = new StealthBrowserManager({
      profileDir,
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { context: ctx1, page: page1 } = await manager1.launch();
    const detach1 = attachPageEvents(page1, logger1);
    try {
      const result1 = await performSimpleLogin(page1, ctx1, {
        siteUrl: baseUrl,
        loginUrl: `${baseUrl}/login`,
        username: userSecret,
        password: passSecret,
        selectors: STORE_SELECTORS,
        logger: logger1,
        humanizer: new Humanizer({ enabled: true }),
      });

      assert.equal(result1.alreadyLoggedIn, false);
      assert.ok(result1.cookieNames.includes("session_id"));
    } finally {
      detach1();
      await manager1.close();
    }

    const logContent1 = await readFile(logger1.eventsFilePath, "utf8");
    assert.ok(!logContent1.includes(TEST_USER));
    assert.ok(!logContent1.includes(TEST_PASS));
    assert.ok(!logContent1.includes(SESSION_COOKIE_VALUE));
    assert.ok(logContent1.includes("session_id"));

    // Run 2: same profileDir -> session cookie persisted, login skipped
    const run2Id = createRunId();
    const logger2 = new StructuredLogger({
      runId: run2Id,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const manager2 = new StealthBrowserManager({
      profileDir,
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { context: ctx2, page: page2 } = await manager2.launch();
    const detach2 = attachPageEvents(page2, logger2);
    try {
      const result2 = await performSimpleLogin(page2, ctx2, {
        siteUrl: baseUrl,
        loginUrl: `${baseUrl}/login`,
        username: userSecret,
        password: passSecret,
        selectors: STORE_SELECTORS,
        logger: logger2,
        humanizer: new Humanizer({ enabled: false }),
      });

      assert.equal(result2.alreadyLoggedIn, true);
      assert.ok(result2.cookieNames.includes("session_id"));
    } finally {
      detach2();
      await manager2.close();
    }
  });

  it("captures Agent-Ready diagnostics bundle (.png, cleaned .html, .aria.yaml, trace.zip) on broken selector", async () => {
    const profileDir = path.join(tmpRoot, "profile-diag");
    const artifactsDir = path.join(tmpRoot, "artifacts-diag");
    const runId = createRunId();
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);

    const manager = new StealthBrowserManager({
      profileDir,
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { context, page } = await manager.launch();
    const detach = attachPageEvents(page, logger);
    let hadError = false;
    let tracePath: string | undefined;

    try {
      await diagnostics.startTracing(context);
      await assert.rejects(() =>
        performSimpleLogin(page, context, {
          siteUrl: baseUrl,
          username: new SecretValue(TEST_USER),
          password: new SecretValue(TEST_PASS),
          selectors: {
            ...STORE_SELECTORS,
            loginTrigger: [{ css: "#does-not-exist-trigger" }],
          },
          logger,
          diagnostics,
          elementTimeoutMs: 800,
        }),
      );
    } catch (error) {
      hadError = true;
      throw error;
    } finally {
      tracePath = await diagnostics.stopTracing(context, true);
      detach();
      await manager.close();
    }

    assert.equal(hadError, false);
    assert.ok(tracePath, "trace.zip should be written");
    const traceBuf = await readFile(tracePath);
    assert.equal(traceBuf[0], 0x50); // 'P'
    assert.equal(traceBuf[1], 0x4b); // 'K'

    const eventsRaw = await readFile(logger.eventsFilePath, "utf8");
    const events = eventsRaw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const errorEvent = events.find((e) => e.status === "ERROR");
    assert.ok(errorEvent, "events.jsonl must include an ERROR entry");
    assert.equal(errorEvent.selector_attempted, "css:#does-not-exist-trigger");

    const artifacts = errorEvent.artifacts as Record<string, string>;
    assert.ok(artifacts.screenshot);
    assert.ok(artifacts.dom_snapshot);
    assert.ok(artifacts.aria_snapshot);

    // Validate PNG magic bytes
    const pngBuf = await readFile(artifacts.screenshot);
    assert.deepEqual([...pngBuf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

    // Validate cleaned DOM snapshot
    const html = await readFile(artifacts.dom_snapshot, "utf8");
    assert.ok(!html.includes("<script"));
    assert.ok(!html.includes("<style"));
    assert.ok(html.includes("<!-- svg omitted -->"));
    assert.ok(html.includes("Demo Store"));

    // Validate ARIA snapshot
    const aria = await readFile(artifacts.aria_snapshot, "utf8");
    assert.ok(aria.length > 0);
    assert.ok(aria.toLowerCase().includes("heading"));
    assert.ok(aria.toLowerCase().includes("log in"));

    // Verify trace file non-empty
    const traceStat = await stat(tracePath);
    assert.ok(traceStat.size > 100);
  });

  it("completes login + TOTP 2FA challenge with trust-device and redacts TOTP secret/code", async () => {
    const profileDir = path.join(tmpRoot, "profile-mfa");
    const artifactsDir = path.join(tmpRoot, "artifacts-mfa");
    const run1Id = createRunId();
    const logger1 = new StructuredLogger({
      runId: run1Id,
      artifactsDir,
      logLevel: "debug",
      stdout: () => undefined,
    });
    const manager1 = new StealthBrowserManager({
      profileDir,
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const currentCode = generateTotp(TEST_TOTP_SECRET).code;
    const { context: ctx1, page: page1 } = await manager1.launch();
    const detach1 = attachPageEvents(page1, logger1);
    try {
      const result1 = await performSimpleLogin(page1, ctx1, {
        siteUrl: baseUrl,
        loginUrl: `${baseUrl}/login-2fa`,
        username: new SecretValue(TEST_USER),
        password: new SecretValue(TEST_PASS),
        totpSecret: new SecretValue(TEST_TOTP_SECRET),
        trustDevice: true,
        selectors: STORE_SELECTORS,
        logger: logger1,
        humanizer: new Humanizer({ enabled: false }),
      });

      assert.equal(result1.alreadyLoggedIn, false);
      assert.equal(result1.mfaTriggered, true);
      assert.ok(result1.cookieNames.includes("session_id"));
    } finally {
      detach1();
      await manager1.close();
    }

    const logRaw = await readFile(logger1.eventsFilePath, "utf8");
    assert.ok(!logRaw.includes(TEST_TOTP_SECRET));
    assert.ok(!logRaw.includes(currentCode));
    assert.ok(!logRaw.includes(SESSION_COOKIE_VALUE));
    assert.ok(logRaw.includes("AUTH_MFA_COMPLETE"));

    // 2nd run with same profileDir skips both login and 2FA
    const run2Id = createRunId();
    const logger2 = new StructuredLogger({
      runId: run2Id,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const manager2 = new StealthBrowserManager({
      profileDir,
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });
    const { context: ctx2, page: page2 } = await manager2.launch();
    const detach2 = attachPageEvents(page2, logger2);
    try {
      const result2 = await performSimpleLogin(page2, ctx2, {
        siteUrl: baseUrl,
        loginUrl: `${baseUrl}/login-2fa`,
        username: new SecretValue(TEST_USER),
        password: new SecretValue(TEST_PASS),
        totpSecret: new SecretValue(TEST_TOTP_SECRET),
        selectors: STORE_SELECTORS,
        logger: logger2,
        humanizer: new Humanizer({ enabled: false }),
      });

      assert.equal(result2.alreadyLoggedIn, true);
      assert.equal(result2.mfaTriggered, false);
    } finally {
      detach2();
      await manager2.close();
    }
  });

  it("restores session via cookies.json on a fresh profileDir and skips login", async () => {
    const cookiesFile = path.join(tmpRoot, "exported-cookies.json");
    const artifactsDir = path.join(tmpRoot, "artifacts-cookie-restore");

    // Step 1: log in on profile A and save cookies.json
    const logger1 = new StructuredLogger({
      runId: createRunId(),
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const manager1 = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-cookie-a"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });
    const { context: ctx1, page: page1 } = await manager1.launch();
    try {
      const res1 = await performSimpleLogin(page1, ctx1, {
        siteUrl: baseUrl,
        loginUrl: `${baseUrl}/login`,
        username: new SecretValue(TEST_USER),
        password: new SecretValue(TEST_PASS),
        selectors: STORE_SELECTORS,
        logger: logger1,
        humanizer: new Humanizer({ enabled: false }),
      });
      assert.equal(res1.alreadyLoggedIn, false);
      await saveCookiesToFile(ctx1, cookiesFile, logger1);
    } finally {
      await manager1.close();
    }

    // Step 2: fresh empty profile B + loadCookiesFromFile -> skips login
    const logger2 = new StructuredLogger({
      runId: createRunId(),
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const manager2 = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-cookie-b"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });
    const { context: ctx2, page: page2 } = await manager2.launch();
    try {
      const loaded = await loadCookiesFromFile(ctx2, cookiesFile, logger2);
      assert.ok(loaded.loadedCount >= 1);

      const res2 = await performSimpleLogin(page2, ctx2, {
        siteUrl: baseUrl,
        loginUrl: `${baseUrl}/login`,
        username: new SecretValue(TEST_USER),
        password: new SecretValue(TEST_PASS),
        selectors: STORE_SELECTORS,
        logger: logger2,
        humanizer: new Humanizer({ enabled: false }),
      });
      assert.equal(res2.alreadyLoggedIn, true);
    } finally {
      await manager2.close();
    }
  });

  it("detects hCaptcha iframe and fails fast with diagnostics when Remote UI is disabled", async () => {
    const artifactsDir = path.join(tmpRoot, "artifacts-captcha");
    const runId = createRunId();
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-captcha"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { context, page } = await manager.launch();
    try {
      await assert.rejects(
        () =>
          performSimpleLogin(page, context, {
            siteUrl: baseUrl,
            loginUrl: `${baseUrl}/login-captcha`,
            username: new SecretValue(TEST_USER),
            password: new SecretValue(TEST_PASS),
            selectors: STORE_SELECTORS,
            logger,
            diagnostics,
            humanizer: new Humanizer({ enabled: false }),
            humanIntervention: { enabled: false, timeoutMs: 0 },
            loginTimeoutMs: 10_000,
          }),
        (err: unknown) => err instanceof HumanInterventionRequiredError,
      );
    } finally {
      await manager.close();
    }

    const logRaw = await readFile(logger.eventsFilePath, "utf8");
    assert.ok(logRaw.includes("HUMAN_INTERVENTION_REQUIRED"));
    assert.ok(logRaw.includes("hCaptcha"));
  });

  it("scans /free-games in read-only mode and classifies all 5 offer states accurately", async () => {
    const artifactsDir = path.join(tmpRoot, "artifacts-scan");
    const runId = createRunId();
    const logger = new StructuredLogger({
      runId,
      artifactsDir,
      logLevel: "info",
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(artifactsDir, runId, logger);
    const manager = new StealthBrowserManager({
      profileDir: path.join(tmpRoot, "profile-scan"),
      channel: "chrome",
      headless: true,
      gpuMode: "software",
      useDevShm: false,
      viewport: { width: 1280, height: 720 },
    });

    const { page } = await manager.launch();
    try {
      const report = await scanFreeGames(page, {
        freeGamesUrl: `${baseUrl}/free-games`,
        selectors: DEFAULT_STORE_SELECTORS.scanner,
        logger,
        diagnostics,
        humanizer: new Humanizer({ enabled: false }),
        visitProductPages: true,
      });

      assert.equal(report.counts.total, 5);
      assert.equal(report.counts.eligibleFree, 1);
      assert.equal(report.counts.alreadyOwned, 1);
      assert.equal(report.counts.ageGated, 1);
      assert.equal(report.counts.skippedPaid, 1);
      assert.equal(report.counts.unknown, 1);

      const byTitle = new Map(report.offers.map((o) => [o.title, o]));
      assert.equal(byTitle.get("Free Quest")?.status, "ELIGIBLE_FREE");
      assert.equal(byTitle.get("Owned Classic")?.status, "ALREADY_OWNED");
      assert.equal(byTitle.get("Mature Adventure")?.status, "AGE_GATED");
      assert.equal(byTitle.get("Discounted Game")?.status, "SKIPPED_PAID");
      assert.equal(byTitle.get("Next Week Game")?.status, "UNKNOWN");
      assert.equal(byTitle.get("Next Week Game")?.substatus, "UPCOMING");

      const reportOnDisk = JSON.parse(await readFile(report.reportPath, "utf8")) as {
        counts: { total: number; eligibleFree: number };
      };
      assert.equal(reportOnDisk.counts.total, 5);
      assert.equal(reportOnDisk.counts.eligibleFree, 1);

      const logRaw = await readFile(logger.eventsFilePath, "utf8");
      assert.ok(logRaw.includes("SCAN_REPORT"));
    } finally {
      await manager.close();
    }
  });
});
