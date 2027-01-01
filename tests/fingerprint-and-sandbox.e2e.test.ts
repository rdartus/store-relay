import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  StealthBrowserManager,
  StructuredLogger,
  collectBrowserFingerprint,
  createRunId,
  loadCoreRuntimeConfig,
  pickObservedFingerprintHeaders,
  runVncSandbox,
  type FingerprintAuditReport,
} from "@rdartus/patchright-kit";

function startFingerprintTestServer(): Promise<{
  server: Server;
  baseUrl: string;
  getLastHeaders: (pathname: string) => Record<string, string> | undefined;
}> {
  const headersByPath = new Map<string, Record<string, string>>();
  const server = http.createServer((req, res) => {
    const rawUrl = req.url ?? "/";
    const pathname = rawUrl.split("?")[0];
    const flatHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") {
        flatHeaders[k.toLowerCase()] = v;
      } else if (Array.isArray(v)) {
        flatHeaders[k.toLowerCase()] = v.join(", ");
      }
    }
    headersByPath.set(pathname, flatHeaders);

    if (pathname === "/fp") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Set-Cookie": "fp_session=super_secret_cookie_val; Path=/; HttpOnly",
      });
      res.end(`<!doctype html>
<html>
  <head><title>Fingerprint Probe</title></head>
  <body>
    <h1>Fingerprint Probe</h1>
    <form id="login-form">
      <label for="user-email">Email</label>
      <input id="user-email" name="email" type="email" value="" />
      <label for="user-pass">Password</label>
      <input id="user-pass" name="password" type="password" value="" />
      <button id="submit-btn" data-testid="submit-login" type="submit">Sign in</button>
    </form>
  </body>
</html>`);
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<html><body>OK</body></html>");
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        getLastHeaders: (pathname: string) => headersByPath.get(pathname),
      });
    });
  });
}

describe("live Chrome fingerprint & VNC sandbox E2E", () => {
  let server: Server;
  let baseUrl: string;
  let getLastHeaders: (pathname: string) => Record<string, string> | undefined;
  let tmpRoot: string;

  before(async () => {
    const started = await startFingerprintTestServer();
    server = started.server;
    baseUrl = started.baseUrl;
    getLastHeaders = started.getLastHeaders;
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "store-relay-fp-e2e-"));
  });

  after(async () => {
    server.close();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("exposes native weighted Accept-Language, multi-entry navigator.languages, and Europe/Paris TZ", async () => {
    const profileDir = path.join(tmpRoot, "fp-profile");
    const outputPath = path.join(tmpRoot, "fingerprint.json");
    const logger = new StructuredLogger({
      runId: createRunId(),
      artifactsDir: tmpRoot,
      writeToFile: false,
      stdout: () => undefined,
    });

    const browser = new StealthBrowserManager({
      profileDir,
      channel: "chrome",
      headless: true,
      locale: "fr-FR",
      timezoneId: "Europe/Paris",
      gpuMode: "auto",
      useDevShm: true,
    });

    try {
      const { page } = await browser.launch();
      await page.goto(`${baseUrl}/fp`, { waitUntil: "domcontentloaded" });

      const serverHeaders = getLastHeaders("/fp") ?? {};
      const report = await collectBrowserFingerprint(page, {
        observedHeaders: pickObservedFingerprintHeaders(serverHeaders),
        logger,
        outputPath,
      });

      const { snapshot } = report;
      process.stdout.write(
        `\n[E2E FP] ua=${snapshot.userAgent}\n` +
          `[E2E FP] webdriver=${String(snapshot.webdriver)} language=${snapshot.language} languages=${JSON.stringify(snapshot.languages)}\n` +
          `[E2E FP] accept-language=${serverHeaders["accept-language"] ?? "(missing)"}\n` +
          `[E2E FP] intlLocale=${snapshot.intlLocale} timeZone=${snapshot.timeZone}\n` +
          `[E2E FP] webgl=${snapshot.webgl.contextType} | ${snapshot.webgl.unmaskedRenderer}\n`,
      );

      assert.equal(snapshot.webdriver, false);
      assert.equal(snapshot.language, "fr-FR");
      assert.ok(
        snapshot.languages.length >= 2,
        `Expected >= 2 languages, got ${JSON.stringify(snapshot.languages)}`,
      );
      assert.equal(snapshot.languages[0], "fr-FR");
      assert.equal(snapshot.languages[1], "fr");

      const acceptLanguage = serverHeaders["accept-language"] ?? "";
      assert.ok(
        acceptLanguage.includes("fr-FR") &&
          acceptLanguage.includes("fr") &&
          acceptLanguage.includes(";q="),
        `Expected weighted Accept-Language with fallback, got "${acceptLanguage}"`,
      );

      assert.equal(snapshot.timeZone, "Europe/Paris");
      assert.ok(
        snapshot.intlLocale.toLowerCase().startsWith("fr"),
        `Expected Intl locale starting with "fr", got "${snapshot.intlLocale}"`,
      );

      const savedRaw = await readFile(outputPath, "utf8");
      const saved = JSON.parse(savedRaw) as FingerprintAuditReport;
      assert.equal(saved.snapshot.language, "fr-FR");
      assert.equal(
        saved.anomalies.some((a) => a.code === "LANGUAGES_SINGLE_ENTRY"),
        false,
      );
      assert.equal(
        saved.anomalies.some((a) => a.code === "ACCEPT_LANGUAGE_BARE"),
        false,
      );
    } finally {
      await browser.close();
    }
  });

  it("writes sandbox network.jsonl, fingerprint.json, and redacted repro.patchright.ts", async () => {
    const profileDir = path.join(tmpRoot, "sandbox-profile");
    const artifactsDir = path.join(tmpRoot, "sandbox-artifacts");
    const runtime = loadCoreRuntimeConfig({
      PROFILE_DIR: profileDir,
      ARTIFACTS_DIR: artifactsDir,
      PLAYWRIGHT_HEADFUL: "0",
      BROWSER_GPU_MODE: "auto",
      LOG_LEVEL: "debug",
    });

    // Headless is overridden to false inside runVncSandbox; skip when no DISPLAY is available.
    if (!process.env.DISPLAY) {
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_500);
    try {
      const result = await runVncSandbox({
        runtime,
        sandbox: {
          url: `${baseUrl}/fp`,
          timeoutMs: 10_000,
          isolated: true,
          loadCookies: false,
          saveCookies: false,
          fingerprint: true,
          sannysoft: false,
          pure: false,
          recordActions: true,
          trace: false,
          logAllNetwork: false,
          snapshotOnNav: false,
          help: false,
        },
        signal: controller.signal,
      });

      const networkRaw = await readFile(result.networkFile, "utf8");
      assert.ok(!networkRaw.includes("super_secret_cookie_val"));
      assert.ok(networkRaw.includes("fp_session"));
      assert.ok(result.fingerprintFile);
    } finally {
      clearTimeout(timer);
    }
  });
});
