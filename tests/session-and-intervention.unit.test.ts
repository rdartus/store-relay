import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { BrowserContext } from "patchright";
import {
  StructuredLogger,
  clearDirectoryContents,
  encodeCookiesToBase64,
  formatCookieInspectionReport,
  inspectCookiesData,
  loadCookiesFromBase64,
  loadCookiesFromFile,
  loadSessionCookies,
  normalizeCookieInput,
  normalizeSameSite,
  saveCookiesToFile,
} from "@rdartus/patchright-kit";

describe("cookie normalization, persistence & inspection", () => {
  it("normalizes sameSite values from Playwright and browser extensions", () => {
    assert.equal(normalizeSameSite("Strict"), "Strict");
    assert.equal(normalizeSameSite("lax"), "Lax");
    assert.equal(normalizeSameSite("no_restriction"), "None");
    assert.equal(normalizeSameSite("none"), "None");
    assert.equal(normalizeSameSite("unspecified"), undefined);
    assert.equal(normalizeSameSite(undefined), undefined);
  });

  it("handles arrays, storageState objects, expirationDate, secure enforcement, and expiry filtering", () => {
    const nowSec = 1_700_000_000;
    const raw = {
      cookies: [
        {
          name: "valid_cookie",
          value: "secret_value_123456",
          domain: ".example.com",
          path: "/",
          expirationDate: nowSec + 3600,
          sameSite: "no_restriction",
          secure: false, // Must be promoted to true for SameSite=None
          httpOnly: true,
        },
        {
          name: "expired_cookie",
          value: "old_val",
          domain: ".example.com",
          path: "/",
          expires: nowSec - 60,
        },
        {
          name: "invalid_cookie",
          value: "no_domain",
        },
      ],
    };

    const result = normalizeCookieInput(raw, nowSec);
    assert.equal(result.cookies.length, 1);
    assert.equal(result.skippedExpired, 1);
    assert.equal(result.skippedInvalid, 1);
    assert.equal(result.cookies[0].name, "valid_cookie");
    assert.equal(result.cookies[0].sameSite, "None");
    assert.equal(result.cookies[0].secure, true);
    assert.equal(result.cookies[0].httpOnly, true);
    assert.equal(result.cookies[0].expires, nowSec + 3600);
  });

  it("saves cookies with 0600 permissions, loads them back, redacts values, and ignores ENOENT", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-cookies-"));
    try {
      const cookiesPath = path.join(tmpDir, "cookies.json");
      const logger = new StructuredLogger({
        runId: "run-20261229-000000-test",
        artifactsDir: path.join(tmpDir, "artifacts"),
        logLevel: "debug",
        stdout: () => undefined,
      });

      const added: unknown[] = [];
      const mockContext = {
        cookies: async () => [
          {
            name: "session_tok",
            value: "very_secret_cookie_value_999",
            domain: "127.0.0.1",
            path: "/",
            expires: Math.floor(Date.now() / 1000) + 3600,
            httpOnly: true,
            secure: false,
            sameSite: "Lax" as const,
          },
        ],
        addCookies: async (cookies: unknown[]) => {
          added.push(...cookies);
        },
      } as unknown as BrowserContext;

      // Missing file is silently ignored
      const missing = await loadCookiesFromFile(mockContext, cookiesPath, logger);
      assert.equal(missing.loadedCount, 0);
      assert.equal(missing.source, "none");

      // Save with mode 0600
      const saved = await saveCookiesToFile(mockContext, cookiesPath, logger);
      assert.equal(saved.savedCount, 1);
      assert.deepEqual(saved.cookieNames, ["session_tok"]);

      const fileStat = await stat(cookiesPath);
      assert.equal(fileStat.mode & 0o777, 0o600);

      // Load back
      const loaded = await loadCookiesFromFile(mockContext, cookiesPath, logger);
      assert.equal(loaded.loadedCount, 1);
      assert.equal(loaded.source, "file");
      assert.equal(added.length, 1);

      // Ensure cookie value never appears in events.jsonl
      const logRaw = await readFile(logger.eventsFilePath, "utf8");
      assert.ok(!logRaw.includes("very_secret_cookie_value_999"));
      assert.ok(logRaw.includes("session_tok"));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports Base64 cookies and prefers file over base64 fallback", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-b64-"));
    try {
      const cookiesPath = path.join(tmpDir, "cookies.json");
      const logger = new StructuredLogger({
        runId: "run-20261229-000001-b64",
        artifactsDir: path.join(tmpDir, "artifacts"),
        logLevel: "debug",
        stdout: () => undefined,
      });

      const b64SecretValue = "b64_super_secret_cookie_val";
      const fileSecretValue = "file_super_secret_cookie_val";
      const b64 = encodeCookiesToBase64([
        {
          name: "from_b64",
          value: b64SecretValue,
          domain: ".example.com",
          path: "/",
          expires: Math.floor(Date.now() / 1000) + 3600,
        },
      ]);

      const added: Array<{ name: string }> = [];
      const mockContext = {
        addCookies: async (cookies: Array<{ name: string }>) => {
          added.push(...cookies);
        },
      } as unknown as BrowserContext;

      // Direct base64 load
      const direct = await loadCookiesFromBase64(mockContext, b64, logger);
      assert.equal(direct.source, "base64");
      assert.equal(direct.loadedCount, 1);

      // Fallback when file does not exist
      const fallback = await loadSessionCookies(mockContext, {
        filePath: cookiesPath,
        base64: b64,
        logger,
      });
      assert.equal(fallback.source, "base64");
      assert.deepEqual(fallback.cookieNames, ["from_b64"]);

      // File takes precedence over base64 when present
      await writeFile(
        cookiesPath,
        JSON.stringify([
          {
            name: "from_file",
            value: fileSecretValue,
            domain: ".example.com",
            path: "/",
            expires: Math.floor(Date.now() / 1000) + 3600,
          },
        ]),
        "utf8",
      );

      const fromFile = await loadSessionCookies(mockContext, {
        filePath: cookiesPath,
        base64: b64,
        logger,
      });
      assert.equal(fromFile.source, "file");
      assert.deepEqual(fromFile.cookieNames, ["from_file"]);

      const logRaw = await readFile(logger.eventsFilePath, "utf8");
      assert.ok(!logRaw.includes(b64SecretValue));
      assert.ok(!logRaw.includes(fileSecretValue));
      assert.ok(!logRaw.includes(b64));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("inspects cookies grouped by domain without leaking any values", () => {
    const nowSec = 1_700_000_000;
    const raw = {
      savedAt: "2026-12-29T09:00:00.000Z",
      cookies: [
        {
          name: "auth_token",
          value: "DO_NOT_LEAK_AUTH_VALUE",
          domain: ".store.example",
          path: "/",
          expires: nowSec + 7200,
          httpOnly: true,
          secure: true,
          sameSite: "Lax",
        },
        {
          name: "tab_state",
          value: "DO_NOT_LEAK_TAB_VALUE",
          domain: ".store.example",
          path: "/",
        },
        {
          name: "old_sid",
          value: "DO_NOT_LEAK_OLD_VALUE",
          domain: ".login.example",
          path: "/auth",
          expires: nowSec - 10,
        },
      ],
    };

    const summary = inspectCookiesData(raw, nowSec);
    assert.equal(summary.totalCount, 3);
    assert.equal(summary.validCount, 2);
    assert.equal(summary.expiredCount, 1);
    assert.equal(summary.persistentCount, 2);
    assert.equal(summary.sessionOnlyCount, 1);
    assert.equal(summary.byDomain[".store.example"].length, 2);
    assert.equal(summary.byDomain[".login.example"].length, 1);

    const report = formatCookieInspectionReport(summary, "./secrets/cookies.json");
    assert.ok(report.includes("./secrets/cookies.json"));
    assert.ok(report.includes("auth_token"));
    assert.ok(report.includes("EXPIRED"));
    assert.ok(report.includes("session"));
    assert.ok(!report.includes("DO_NOT_LEAK_"));
  });

  it("clears directory contents without removing the directory itself", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-clear-"));
    try {
      await mkdir(path.join(tmpDir, "sub"), { recursive: true });
      await writeFile(path.join(tmpDir, "file.txt"), "hello", "utf8");
      await writeFile(path.join(tmpDir, "sub", "nested.txt"), "world", "utf8");

      await clearDirectoryContents(tmpDir);
      const remaining = await readdir(tmpDir);
      assert.deepEqual(remaining, []);

      // Directory itself still exists
      const dirStat = await stat(tmpDir);
      assert.equal(dirStat.isDirectory(), true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
