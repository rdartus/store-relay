import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { inspect } from "node:util";
import { stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_HUMAN_CHALLENGE_SELECTORS,
  DiagnosticsCollector,
  Humanizer,
  SecretValue,
  StructuredLogger,
  applyStartupJitter,
  buildChromiumArgs,
  buildDefaultAcceptLanguages,
  buildHumanInterventionConfig,
  buildIgnoreDefaultArgs,
  buildRuntimeLogData,
  cleanDomHtml,
  cleanStaleChromiumLocks,
  computeCookiesFingerprint,
  computeFittsSteps,
  computeFingerprintScore,
  computeSafeTargetPoint,
  computeViewport,
  evaluateFingerprintAnomalies,
  evaluateSannysoftResults,
  formatFingerprintReport,
  formatPatchrightActionLine,
  generateBezierPoints,
  hasAccessibleRenderNode,
  hasCliFlag,
  isCloudflareInterstitialTitle,
  isDirectExecution,
  loadCoreRuntimeConfig,
  loadJsonConfig,
  minimumJerk,
  parseAcceptLanguagesEnv,
  parseAngleBackend,
  parseBooleanEnv,
  parseDurationMs,
  parseSandboxOptions,
  pruneOldRuns,
  readCliFlag,
  renderReproScript,
  resolveAngleBackend,
  resolveSiteUrl,
  retryWithBackoff,
  sanitizeNetworkHeaders,
  seedProfileLanguagePreferences,
  writeFileAtomic,
  writeJsonAtomic,
  type BrowserFingerprintSnapshot,
} from "@rdartus/patchright-kit";

function seededRng(seed = 42): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("config & secrets", () => {
  it("redacts SecretValue everywhere except reveal()", () => {
    const secret = new SecretValue("super-secret-password-987!");
    assert.equal(secret.reveal(), "super-secret-password-987!");
    assert.equal(String(secret), "[REDACTED]");
    assert.equal(JSON.stringify({ password: secret }), '{"password":"[REDACTED]"}');
    assert.equal(inspect(secret), "[REDACTED]");
  });

  it("redacts registered secrets in StructuredLogger stdout and events.jsonl", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-log-"));
    const lines: string[] = [];
    try {
      const logger = new StructuredLogger({
        runId: "run-20261228-000000-abcd",
        artifactsDir: tmpDir,
        logLevel: "debug",
        stdout: (line) => lines.push(line),
      });
      const secret = new SecretValue("ultraSecretTok!123");
      logger.registerSecret(secret);
      logger.info("TEST_STEP", "Attempting login with ultraSecretTok!123", {
        data: { nested: { value: "prefix ultraSecretTok!123 suffix", direct: secret } },
      });

      assert.equal(lines.length, 1);
      assert.ok(!lines[0].includes("ultraSecretTok!123"));
      assert.ok(lines[0].includes("[REDACTED]"));

      const fileContent = await readFile(logger.eventsFilePath, "utf8");
      assert.ok(!fileContent.includes("ultraSecretTok!123"));
      const parsed = JSON.parse(fileContent.trim()) as {
        message: string;
        data: { nested: { value: string; direct: string } };
      };
      assert.equal(parsed.message, "Attempting login with [REDACTED]");
      assert.equal(parsed.data.nested.value, "prefix [REDACTED] suffix");
      assert.equal(parsed.data.nested.direct, "[REDACTED]");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("parses boolean and duration env values strictly", () => {
    assert.equal(parseBooleanEnv(undefined, true), true);
    assert.equal(parseBooleanEnv("1", false), true);
    assert.equal(parseBooleanEnv("TRUE", false), true);
    assert.equal(parseBooleanEnv("0", true), false);
    assert.equal(parseBooleanEnv("false", true), false);
    assert.throws(() => parseBooleanEnv("maybe", false));

    assert.equal(parseDurationMs(undefined, 500), 500);
    assert.equal(parseDurationMs("250", 0), 250);
    assert.equal(parseDurationMs("500ms", 0), 500);
    assert.equal(parseDurationMs("30s", 0), 30_000);
    assert.equal(parseDurationMs("20m", 0), 1_200_000);
    assert.equal(parseDurationMs("1.5h", 0), 5_400_000);
    assert.throws(() => parseDurationMs("10d", 0));
    assert.throws(() => parseDurationMs("abc", 0));
  });

  it("enables tracing by default only outside info log level and honors TRACE_ENABLED", () => {
    assert.equal(loadCoreRuntimeConfig({}).traceEnabled, false);
    assert.equal(loadCoreRuntimeConfig({ LOG_LEVEL: "info" }).traceEnabled, false);
    assert.equal(loadCoreRuntimeConfig({ LOG_LEVEL: "debug" }).traceEnabled, true);
    assert.equal(loadCoreRuntimeConfig({ LOG_LEVEL: "trace" }).traceEnabled, true);
    assert.equal(
      loadCoreRuntimeConfig({ LOG_LEVEL: "info", TRACE_ENABLED: "true" }).traceEnabled,
      true,
    );
    assert.equal(
      loadCoreRuntimeConfig({ LOG_LEVEL: "trace", TRACE_ENABLED: "false" }).traceEnabled,
      false,
    );
  });

  it("loads JSON config with fallback, syntax error, and validation handling", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-cfg-"));
    try {
      const missing = path.join(tmpDir, "missing.json");
      const valid = path.join(tmpDir, "valid.json");
      const broken = path.join(tmpDir, "broken.json");

      const none = await loadJsonConfig([missing], (raw) => raw);
      assert.equal(none, null);

      await writeFile(valid, JSON.stringify({ loginUrl: "https://example.com/login" }), "utf8");
      const loaded = await loadJsonConfig([missing, valid], (raw) => {
        const obj = raw as { loginUrl?: unknown };
        if (typeof obj.loginUrl !== "string") throw new Error("invalid");
        return obj as { loginUrl: string };
      });
      assert.equal(loaded?.path, valid);
      assert.equal(loaded?.data.loginUrl, "https://example.com/login");

      await writeFile(broken, "{not json", "utf8");
      await assert.rejects(
        () => loadJsonConfig([broken], (raw) => raw),
        (err: unknown) =>
          err instanceof SyntaxError && err.message.includes(broken),
      );

      await assert.rejects(
        () =>
          loadJsonConfig([valid], () => {
            throw new Error("validation failed");
          }),
        /validation failed/,
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("GPU ANGLE backend resolution", () => {
  it("defaults BROWSER_ANGLE_BACKEND to auto and validates allowed values", () => {
    assert.equal(parseAngleBackend(undefined), "auto");
    assert.equal(parseAngleBackend(""), "auto");
    assert.equal(parseAngleBackend("AUTO"), "auto");
    assert.equal(parseAngleBackend("gl-egl"), "gl-egl");
    assert.equal(parseAngleBackend("VULKAN"), "vulkan");
    assert.equal(parseAngleBackend("gl"), "gl");
    assert.equal(parseAngleBackend("swiftshader"), "swiftshader");
    assert.throws(() => parseAngleBackend("metal"), /Invalid BROWSER_ANGLE_BACKEND/);
    assert.equal(loadCoreRuntimeConfig({}).angleBackend, "auto");
  });

  it("honors explicit backends even when sysfs reports a different vendor", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-gpu-"));
    try {
      const devDriDir = path.join(tmpDir, "dev-dri");
      const sysDrmDir = path.join(tmpDir, "sys-drm");
      await mkdir(devDriDir, { recursive: true });
      await mkdir(path.join(sysDrmDir, "renderD128", "device"), { recursive: true });
      await writeFile(path.join(devDriDir, "renderD128"), "", "utf8");
      await writeFile(path.join(sysDrmDir, "renderD128", "device", "vendor"), "0x8086\n", "utf8");

      const resolved = await resolveAngleBackend("vulkan", { devDriDir, sysDrmDir });
      assert.deepEqual(resolved, { backend: "vulkan", source: "explicit" });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("maps AMD to vulkan and Intel to gl-egl in auto mode", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-gpu-"));
    try {
      const devDriDir = path.join(tmpDir, "dev-dri");
      const sysDrmDir = path.join(tmpDir, "sys-drm");
      await mkdir(devDriDir, { recursive: true });
      await mkdir(path.join(sysDrmDir, "renderD128", "device"), { recursive: true });
      await writeFile(path.join(devDriDir, "renderD128"), "", "utf8");

      await writeFile(path.join(sysDrmDir, "renderD128", "device", "vendor"), "0x1002\n", "utf8");
      assert.deepEqual(await resolveAngleBackend("auto", { devDriDir, sysDrmDir }), {
        backend: "vulkan",
        source: "auto-amd",
        drmNode: "renderD128",
        vendorId: "0x1002",
      });

      await writeFile(path.join(sysDrmDir, "renderD128", "device", "vendor"), "0x8086\n", "utf8");
      assert.deepEqual(await resolveAngleBackend("auto", { devDriDir, sysDrmDir }), {
        backend: "gl-egl",
        source: "auto-intel",
        drmNode: "renderD128",
        vendorId: "0x8086",
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("inspects only render nodes exposed in devDriDir on multi-GPU hosts", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-gpu-"));
    try {
      const devDriDir = path.join(tmpDir, "dev-dri");
      const sysDrmDir = path.join(tmpDir, "sys-drm");
      await mkdir(devDriDir, { recursive: true });
      await mkdir(path.join(sysDrmDir, "renderD128", "device"), { recursive: true });
      await mkdir(path.join(sysDrmDir, "renderD129", "device"), { recursive: true });
      await writeFile(path.join(sysDrmDir, "renderD128", "device", "vendor"), "0x8086\n", "utf8");
      await writeFile(path.join(sysDrmDir, "renderD129", "device", "vendor"), "0x1002\n", "utf8");
      await writeFile(path.join(devDriDir, "renderD129"), "", "utf8");

      assert.deepEqual(await resolveAngleBackend("auto", { devDriDir, sysDrmDir }), {
        backend: "vulkan",
        source: "auto-amd",
        drmNode: "renderD129",
        vendorId: "0x1002",
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back safely to gl-egl when DRM is missing or vendor is unknown", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-gpu-"));
    try {
      const missingResolved = await resolveAngleBackend("auto", {
        devDriDir: path.join(tmpDir, "missing-dev"),
        sysDrmDir: path.join(tmpDir, "missing-sys"),
      });
      assert.deepEqual(missingResolved, { backend: "gl-egl", source: "default" });

      const devDriDir = path.join(tmpDir, "dev-dri");
      const sysDrmDir = path.join(tmpDir, "sys-drm");
      await mkdir(devDriDir, { recursive: true });
      await mkdir(path.join(sysDrmDir, "renderD128", "device"), { recursive: true });
      await writeFile(path.join(devDriDir, "renderD128"), "", "utf8");
      await writeFile(path.join(sysDrmDir, "renderD128", "device", "vendor"), "0x10de\n", "utf8");

      assert.deepEqual(await resolveAngleBackend("auto", { devDriDir, sysDrmDir }), {
        backend: "gl-egl",
        source: "default",
        drmNode: "renderD128",
        vendorId: "0x10de",
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not detect host GPUs from sysfs when devDriDir has no accessible render nodes", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-gpu-"));
    try {
      const emptyDevDriDir = path.join(tmpDir, "empty-dev-dri");
      const missingDevDriDir = path.join(tmpDir, "missing-dev-dri");
      const sysDrmDir = path.join(tmpDir, "sys-drm");
      await mkdir(emptyDevDriDir, { recursive: true });
      await mkdir(path.join(sysDrmDir, "renderD128", "device"), { recursive: true });
      await writeFile(path.join(sysDrmDir, "renderD128", "device", "vendor"), "0x1002\n", "utf8");

      assert.equal(await hasAccessibleRenderNode(missingDevDriDir), false);
      assert.equal(await hasAccessibleRenderNode(emptyDevDriDir), false);
      assert.deepEqual(
        await resolveAngleBackend("auto", { devDriDir: missingDevDriDir, sysDrmDir }),
        { backend: "gl-egl", source: "default" },
      );
      assert.deepEqual(
        await resolveAngleBackend("auto", { devDriDir: emptyDevDriDir, sysDrmDir }),
        { backend: "gl-egl", source: "default" },
      );

      await writeFile(path.join(emptyDevDriDir, "renderD128"), "", "utf8");
      assert.equal(await hasAccessibleRenderNode(emptyDevDriDir), true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("browser args & viewport", () => {
  it("builds expected Chromium args per gpuMode and useDevShm", () => {
    const hwWithShm = buildChromiumArgs({ gpuMode: "hardware", useDevShm: true });
    assert.ok(hwWithShm.includes("--enable-gpu-rasterization"));
    assert.ok(hwWithShm.includes("--enable-webgl"));
    assert.ok(hwWithShm.includes("--enable-zero-copy"));
    assert.ok(hwWithShm.includes("--use-gl=angle"));
    assert.ok(hwWithShm.includes("--use-angle=gl-egl"));
    assert.ok(hwWithShm.includes("--disable-software-rasterizer"));
    assert.ok(!hwWithShm.includes("--disable-dev-shm-usage"));

    const hwVulkan = buildChromiumArgs({
      gpuMode: "hardware",
      angleBackend: "vulkan",
      useDevShm: true,
    });
    assert.ok(hwVulkan.includes("--use-angle=vulkan"));

    const autoNoShm = buildChromiumArgs({ gpuMode: "auto", useDevShm: false });
    assert.ok(autoNoShm.includes("--ignore-gpu-blocklist"));
    assert.ok(autoNoShm.includes("--enable-webgl"));
    assert.ok(!autoNoShm.includes("--use-gl=angle"));
    assert.ok(!autoNoShm.some((arg) => arg.startsWith("--use-angle=")));
    assert.ok(!autoNoShm.includes("--disable-software-rasterizer"));
    assert.ok(autoNoShm.includes("--disable-dev-shm-usage"));

    const autoNoHw = buildChromiumArgs({
      gpuMode: "auto",
      angleBackend: "vulkan",
      hardwareAvailable: false,
      useDevShm: true,
    });
    assert.ok(!autoNoHw.includes("--use-gl=angle"));
    assert.ok(!autoNoHw.some((arg) => arg.startsWith("--use-angle=")));

    const autoWithHw = buildChromiumArgs({
      gpuMode: "auto",
      angleBackend: "vulkan",
      hardwareAvailable: true,
      useDevShm: true,
    });
    assert.ok(autoWithHw.includes("--use-gl=angle"));
    assert.ok(autoWithHw.includes("--use-angle=vulkan"));
    assert.ok(autoWithHw.includes("--enable-zero-copy"));
    assert.ok(!autoWithHw.includes("--disable-software-rasterizer"));

    const sw = buildChromiumArgs({
      gpuMode: "software",
      useDevShm: true,
      extraArgs: ["--mute-audio"],
    });
    assert.ok(!sw.includes("--enable-gpu-rasterization"));
    assert.ok(sw.includes("--mute-audio"));
    assert.ok(sw.includes("--no-sandbox"));
    assert.ok(!sw.includes("--disable-setuid-sandbox"));
    assert.ok(!sw.some((arg) => arg.startsWith("--window-size=")));

    const sized = buildChromiumArgs({
      gpuMode: "hardware",
      useDevShm: true,
      windowSize: { width: 1920, height: 1080 },
    });
    assert.ok(sized.includes("--window-size=1920,1080"));
  });

  it("applies bounded viewport variance", () => {
    const rng = seededRng(7);
    for (let i = 0; i < 20; i += 1) {
      const vp = computeViewport(
        { width: 1920, height: 1080 },
        { width: 12, height: 8 },
        rng,
      );
      assert.ok(vp.width >= 1908 && vp.width <= 1932);
      assert.ok(vp.height >= 1072 && vp.height <= 1088);
    }
  });

  it("removes stale Chromium singleton locks while keeping profile data", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-locks-"));
    try {
      await writeFile(path.join(tmpDir, "SingletonLock"), "stale", "utf8");
      await writeFile(path.join(tmpDir, "SingletonCookie"), "stale", "utf8");
      await writeFile(path.join(tmpDir, "SingletonSocket"), "stale", "utf8");
      await writeFile(path.join(tmpDir, "Local State"), "keep", "utf8");

      await cleanStaleChromiumLocks(tmpDir);
      const remaining = (await readdir(tmpDir)).sort();
      assert.deepEqual(remaining, ["Local State"]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("diagnostics helpers", () => {
  it("cleans scripts, styles, and large SVGs while keeping useful markup", () => {
    const bigSvgPath = "M0 0 ".repeat(150);
    const input = `
      <html>
        <head>
          <style>.hidden { display: none; }</style>
          <script>window.__secret = "abc";</script>
        </head>
        <body>
          <main id="app" data-testid="store">
            <svg width="16" height="16"><circle cx="8" cy="8" r="6"/></svg>
            <svg width="200" height="200"><path d="${bigSvgPath}"/></svg>
            <button role="button" aria-label="Sign in">Sign in</button>
          </main>
        </body>
      </html>
    `;

    const cleaned = cleanDomHtml(input);
    assert.ok(!cleaned.includes("<script"));
    assert.ok(!cleaned.includes("<style"));
    assert.ok(cleaned.includes("<!-- svg omitted -->"));
    assert.ok(cleaned.includes('<circle cx="8" cy="8" r="6"/>'));
    assert.ok(cleaned.includes('data-testid="store"'));
    assert.ok(cleaned.includes('aria-label="Sign in"'));
  });

  it("prunes oldest run-* directories and keeps maxRuns", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "store-relay-prune-"));
    try {
      const dirs = [
        "run-20261201-000000-0001",
        "run-20261202-000000-0002",
        "run-20261203-000000-0003",
        "run-20261204-000000-0004",
        "unrelated-dir",
      ];
      for (const d of dirs) {
        await mkdir(path.join(tmpDir, d), { recursive: true });
      }

      const removed = await pruneOldRuns(tmpDir, 2);
      assert.equal(removed.length, 2);
      assert.ok(removed[0].endsWith("run-20261201-000000-0001"));
      assert.ok(removed[1].endsWith("run-20261202-000000-0002"));

      const remaining = (await readdir(tmpDir)).sort();
      assert.deepEqual(remaining, [
        "run-20261203-000000-0003",
        "run-20261204-000000-0004",
        "unrelated-dir",
      ]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("humanizer math", () => {
  it("keeps target points strictly inside normal and tiny bounding boxes", () => {
    const rng = seededRng(123);
    const normal = { x: 100, y: 200, width: 120, height: 40 };
    const tiny = { x: 50, y: 50, width: 4, height: 4 };

    for (let i = 0; i < 50; i += 1) {
      const p1 = computeSafeTargetPoint(normal, 5, rng);
      assert.ok(p1.x >= normal.x + 5 && p1.x <= normal.x + normal.width - 5);
      assert.ok(p1.y >= normal.y + 5 && p1.y <= normal.y + normal.height - 5);

      const p2 = computeSafeTargetPoint(tiny, 5, rng);
      assert.ok(p2.x >= tiny.x && p2.x <= tiny.x + tiny.width);
      assert.ok(p2.y >= tiny.y && p2.y <= tiny.y + tiny.height);
    }
  });

  it("generates Bézier trajectories starting at start and ending at exact target", () => {
    const start = { x: 10, y: 20 };
    const end = { x: 400, y: 260 };

    const plain = generateBezierPoints(start, end, {
      steps: 16,
      overshoot: false,
      rng: seededRng(1),
    });
    assert.deepEqual(plain[0], start);
    assert.deepEqual(plain[plain.length - 1], end);
    assert.equal(plain.length, 17);

    const withOvershoot = generateBezierPoints(start, end, {
      steps: 16,
      overshoot: true,
      overshootPx: 10,
      rng: seededRng(2),
    });
    assert.deepEqual(withOvershoot[0], start);
    assert.deepEqual(withOvershoot[withOvershoot.length - 1], end);
    assert.ok(withOvershoot.length > plain.length);

    // Minimum-jerk pacing clusters samples near start/end and moves faster mid-trajectory.
    const stepDists: number[] = [];
    for (let i = 1; i < plain.length; i += 1) {
      stepDists.push(
        Math.hypot(plain[i].x - plain[i - 1].x, plain[i].y - plain[i - 1].y),
      );
    }
    const avg = (arr: number[]) =>
      arr.reduce((sum, v) => sum + v, 0) / Math.max(1, arr.length);
    const startAvg = avg(stepDists.slice(0, 3));
    const midAvg = avg(stepDists.slice(6, 10));
    const endAvg = avg(stepDists.slice(-3));
    assert.ok(startAvg < midAvg, `Expected startAvg (${startAvg}) < midAvg (${midAvg})`);
    assert.ok(endAvg < midAvg, `Expected endAvg (${endAvg}) < midAvg (${midAvg})`);
  });

  it("computes minimum-jerk curve and Fitts-scaled pointer steps", () => {
    assert.equal(minimumJerk(-1), 0);
    assert.equal(minimumJerk(0), 0);
    assert.equal(minimumJerk(0.5), 0.5);
    assert.equal(minimumJerk(1), 1);
    assert.equal(minimumJerk(2), 1);

    let prev = -1;
    for (let i = 0; i <= 20; i += 1) {
      const val = minimumJerk(i / 20);
      assert.ok(val >= prev);
      prev = val;
    }

    const deltaStart = minimumJerk(0.1) - minimumJerk(0);
    const deltaMid = minimumJerk(0.55) - minimumJerk(0.45);
    const deltaEnd = minimumJerk(1) - minimumJerk(0.9);
    assert.ok(deltaStart < deltaMid);
    assert.ok(deltaEnd < deltaMid);

    const shortSteps = computeFittsSteps(40, 40, () => 0.5);
    const longSteps = computeFittsSteps(1200, 40, () => 0.5);
    assert.ok(shortSteps >= 10 && shortSteps <= 48);
    assert.ok(longSteps >= 10 && longSteps <= 48);
    assert.ok(shortSteps < longSteps);
  });
});

describe("sannysoft evaluation", () => {
  it("passes with hidden webdriver and hardware GPU renderer", () => {
    const report = evaluateSannysoftResults(
      {
        "WebDriver (New)": { result: "missing (passed)", failed: false },
        "WebGL Vendor": { result: "Google Inc. (Intel)", failed: false },
        "WebGL Renderer": {
          result: "ANGLE (Intel, Mesa Intel(R) UHD Graphics 630, OpenGL 4.6)",
          failed: false,
        },
      },
      "https://bot.sannysoft.com/",
    );
    assert.equal(report.webdriverPassed, true);
    assert.equal(report.webglAvailable, true);
    assert.equal(report.gpuHardwareAccelerated, true);
    assert.equal(report.passed, true);
  });

  it("fails on missing WebGL context, SwiftShader/llvmpipe, or exposed webdriver", () => {
    const noWebglReport = evaluateSannysoftResults(
      {
        "WebDriver (New)": { result: "missing (passed)", failed: false },
        "WebGL Vendor": { result: "Canvas has no webgl context", failed: false },
        "WebGL Renderer": {
          result: "Canvas has no webgl context",
          failed: false,
        },
      },
      "https://bot.sannysoft.com/",
    );
    assert.equal(noWebglReport.webdriverPassed, true);
    assert.equal(noWebglReport.webglAvailable, false);
    assert.equal(noWebglReport.gpuHardwareAccelerated, false);
    assert.equal(noWebglReport.passed, false);

    const missingVendorReport = evaluateSannysoftResults(
      {
        "WebDriver (New)": { result: "missing (passed)", failed: false },
        "WebGL Renderer": { result: "AMD Radeon Graphics", failed: false },
      },
      "https://bot.sannysoft.com/",
    );
    assert.equal(missingVendorReport.webglAvailable, false);
    assert.equal(missingVendorReport.gpuHardwareAccelerated, false);
    assert.equal(missingVendorReport.passed, false);

    const swReport = evaluateSannysoftResults(
      {
        WebDriver: { result: "missing (passed)", failed: false },
        "WebGL Vendor": { result: "Google Inc.", failed: false },
        "WebGL Renderer": { result: "Google SwiftShader", failed: false },
      },
      "https://bot.sannysoft.com/",
    );
    assert.equal(swReport.gpuHardwareAccelerated, false);
    assert.equal(swReport.passed, false);

    const wdReport = evaluateSannysoftResults(
      {
        "WebDriver (New)": { result: "present (failed)", failed: true },
        "WebGL Vendor": { result: "Google Inc. (Intel)", failed: false },
        "WebGL Renderer": { result: "Intel UHD Graphics 770", failed: false },
      },
      "https://bot.sannysoft.com/",
    );
    assert.equal(wdReport.webdriverPassed, false);
    assert.equal(wdReport.passed, false);
  });
});

describe("architecture boundaries", () => {
  it("ensures @rdartus/patchright-kit never imports store-relay app code", async () => {
    const coreDir = path.resolve(
      process.cwd(),
      "packages/patchright-kit/src",
    );
    async function walk(dir: string): Promise<string[]> {
      const entries = await readdir(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...(await walk(full)));
        } else if (entry.name.endsWith(".ts")) {
          files.push(full);
        }
      }
      return files;
    }

    const coreFiles = await walk(coreDir);
    assert.ok(coreFiles.length >= 8);
    for (const file of coreFiles) {
      const content = await readFile(file, "utf8");
      assert.ok(
        !/from\s+["'][^"']*\/store(\/|["'])/.test(content) &&
          !/from\s+["']store-relay/.test(content),
        `Architecture boundary violation in ${file}: @rdartus/patchright-kit must not import store-relay code`,
      );
    }
  });
});

describe("patchright-kit 1.3.0 shared primitives", () => {
  it("writes files and JSON atomically with mode and without colliding tmp files", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "kit-atomic-"));
    try {
      const target = path.join(tmpDir, "nested", "data.txt");
      await writeFileAtomic(target, "hello atomic", { mode: 0o600 });
      assert.equal(await readFile(target, "utf8"), "hello atomic");
      const mode = (await stat(target)).mode & 0o777;
      assert.equal(mode, 0o600);

      const jsonTarget = path.join(tmpDir, "nested", "state.json");
      await Promise.all(
        Array.from({ length: 12 }, (_, idx) =>
          writeJsonAtomic(jsonTarget, { idx, ok: true }, { mode: 0o600 }),
        ),
      );
      const parsed = JSON.parse(await readFile(jsonTarget, "utf8")) as {
        idx: number;
        ok: boolean;
      };
      assert.equal(parsed.ok, true);
      const files = await readdir(path.join(tmpDir, "nested"));
      assert.deepEqual(files.sort(), ["data.txt", "state.json"]);

      // Error path cleans up temp file
      const dirAsFile = path.join(tmpDir, "existing-dir");
      await mkdir(dirAsFile);
      await assert.rejects(() => writeFileAtomic(dirAsFile, "should fail"));
      const rootEntries = await readdir(tmpDir);
      assert.deepEqual(
        rootEntries.filter((f) => f.endsWith(".tmp")),
        [],
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("retries with deterministic exponential backoff and honors shouldRetry", async () => {
    const delays: number[] = [];
    const onRetryCalls: Array<{ attempt: number; delayMs: number }> = [];
    let calls = 0;

    const result = await retryWithBackoff(
      async (attempt) => {
        calls += 1;
        if (attempt < 3) {
          throw new Error(`transient-${attempt}`);
        }
        return "ok";
      },
      {
        maxAttempts: 4,
        baseDelayMs: 100,
        maxDelayMs: 500,
        jitterRatio: 0.25,
        rng: () => 0.5, // zero jitter delta
        sleepFn: async (ms) => {
          delays.push(ms);
        },
        onRetry: (_err, attempt, delayMs) => {
          onRetryCalls.push({ attempt, delayMs });
        },
      },
    );

    assert.equal(result, "ok");
    assert.equal(calls, 3);
    assert.deepEqual(delays, [100, 200]);
    assert.deepEqual(onRetryCalls, [
      { attempt: 1, delayMs: 100 },
      { attempt: 2, delayMs: 200 },
    ]);

    let fatalCalls = 0;
    await assert.rejects(
      () =>
        retryWithBackoff(
          async () => {
            fatalCalls += 1;
            throw new Error("fatal");
          },
          {
            maxAttempts: 5,
            shouldRetry: () => false,
            sleepFn: async () => undefined,
          },
        ),
      /fatal/,
    );
    assert.equal(fatalCalls, 1);

    await assert.rejects(() =>
      retryWithBackoff(async () => "x", { maxAttempts: 0 }),
    );
  });

  it("parses CLI flags and checks direct execution cleanly", () => {
    const argv = ["node", "/tmp/script.js", "--engine=pandoc", "--slug", "demo", "--force"];
    assert.equal(readCliFlag(argv.slice(2), "--engine"), "pandoc");
    assert.equal(readCliFlag(argv.slice(2), "--slug"), "demo");
    assert.equal(readCliFlag(argv.slice(2), "--missing"), undefined);
    assert.equal(hasCliFlag(argv.slice(2), "--force"), true);
    assert.equal(hasCliFlag(argv.slice(2), "--dry-run"), false);

    assert.equal(isDirectExecution(pathToFileURL("/tmp/script.js").href, argv), true);
    assert.equal(isDirectExecution(pathToFileURL("/tmp/other.js").href, argv), false);
    assert.equal(isDirectExecution(pathToFileURL("/tmp/script.js").href, ["node"]), false);
  });

  it("resolves site URLs safely with or without trailing slash", () => {
    assert.equal(
      resolveSiteUrl("https://example.com", "manage/subscriptions/daily-rewards"),
      "https://example.com/manage/subscriptions/daily-rewards",
    );
    assert.equal(
      resolveSiteUrl("https://example.com/", "manage/subscriptions/daily-rewards"),
      "https://example.com/manage/subscriptions/daily-rewards",
    );
    assert.equal(
      resolveSiteUrl("https://example.com/sub/", "/root/path"),
      "https://example.com/root/path",
    );
    assert.equal(
      resolveSiteUrl("https://example.com/", "https://other.example.org/x"),
      "https://other.example.org/x",
    );
  });

  it("builds runtime log data, human intervention config, and applies startup jitter", async () => {
    const runtime = loadCoreRuntimeConfig({
      LOG_LEVEL: "debug",
      REMOTE_UI_ENABLED: "true",
      REMOTE_UI_PORT: "6081",
      HUMAN_INTERVENTION_TIMEOUT: "2m",
    });
    const logger = new StructuredLogger({
      runId: "run-20261230-000000-0001",
      artifactsDir: os.tmpdir(),
      writeToFile: false,
      stdout: () => undefined,
    });
    const diagnostics = new DiagnosticsCollector(os.tmpdir(), logger.runId, logger);
    const data = buildRuntimeLogData(
      runtime,
      { backend: "vulkan", source: "auto-amd", drmNode: "renderD128", vendorId: "0x1002" },
      diagnostics,
      { version: "1.3.0" },
    );
    assert.equal(data.angle_backend, "vulkan");
    assert.equal(data.gpu_vendor_id, "0x1002");
    assert.equal(data.remote_ui_enabled, true);
    assert.equal(data.version, "1.3.0");

    const hi = buildHumanInterventionConfig(runtime);
    assert.equal(hi.enabled, true);
    assert.equal(hi.timeoutMs, 120_000);

    const slept: number[] = [];
    const applied = await applyStartupJitter(1_000, logger, {
      rngInt: () => 420,
      sleepFn: async (ms) => {
        slept.push(ms);
      },
    });
    assert.equal(applied, 420);
    assert.deepEqual(slept, [420]);
    assert.equal(await applyStartupJitter(0, logger), 0);
  });

  it("computes deterministic order-independent cookie fingerprints", () => {
    const a = computeCookiesFingerprint([
      { name: "b", value: "2", domain: "example.com", path: "/", expires: 100 },
      { name: "a", value: "1", domain: "example.com", path: "/", expires: 200 },
    ]);
    const b = computeCookiesFingerprint([
      { name: "a", value: "1", domain: "example.com", path: "/", expires: 200 },
      { name: "b", value: "2", domain: "example.com", path: "/", expires: 100 },
    ]);
    const c = computeCookiesFingerprint([
      { name: "a", value: "changed", domain: "example.com", path: "/", expires: 200 },
      { name: "b", value: "2", domain: "example.com", path: "/", expires: 100 },
    ]);
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.equal(a.length, 64);
  });
});

describe("patchright-kit 1.4.0 Cloudflare detection & reading pacing", () => {
  it("recognizes Cloudflare interstitial titles and avoids false positives", () => {
    assert.equal(isCloudflareInterstitialTitle("Just a moment..."), true);
    assert.equal(isCloudflareInterstitialTitle("Attention Required! | Cloudflare"), true);
    assert.equal(isCloudflareInterstitialTitle("Checking your browser before accessing"), true);
    assert.equal(isCloudflareInterstitialTitle("Verify you are human"), true);
    assert.equal(isCloudflareInterstitialTitle("Shadow Slave - Chapter 1"), false);
    assert.equal(isCloudflareInterstitialTitle(""), false);
  });

  it("includes Cloudflare Turnstile/challenge and hCaptcha overlay DOM selectors by default", () => {
    const cssList = DEFAULT_HUMAN_CHALLENGE_SELECTORS.map((s) =>
      "css" in s ? s.css : "",
    );
    assert.ok(cssList.includes("#challenge-form"));
    assert.ok(cssList.includes("#challenge-stage"));
    assert.ok(cssList.includes(".cf-turnstile"));
    assert.ok(cssList.includes("input[name='cf-turnstile-response']"));
    assert.ok(cssList.includes(".h_captcha_challenge"));
  });

  it("no-ops simulateReading when Humanizer is disabled", async () => {
    const humanizer = new Humanizer({ enabled: false });
    await humanizer.simulateReading({} as never);
  });
});

describe("patchright-kit 1.5.0 fingerprint hardening & VNC sandbox", () => {
  it("builds natural Accept-Language defaults and parses BROWSER_ACCEPT_LANGUAGES", () => {
    assert.deepEqual(buildDefaultAcceptLanguages("fr-FR"), [
      "fr-FR",
      "fr",
      "en-US",
      "en",
    ]);
    assert.deepEqual(buildDefaultAcceptLanguages("en-US"), ["en-US", "en"]);
    assert.deepEqual(buildDefaultAcceptLanguages("en"), ["en-US", "en"]);
    assert.deepEqual(buildDefaultAcceptLanguages("de-DE"), [
      "de-DE",
      "de",
      "en-US",
      "en",
    ]);

    assert.equal(parseAcceptLanguagesEnv(undefined), undefined);
    assert.equal(parseAcceptLanguagesEnv("  "), undefined);
    assert.deepEqual(
      parseAcceptLanguagesEnv("fr-FR, fr;q=0.9, EN-US;q=0.8, fr"),
      ["fr-FR", "fr", "EN-US"],
    );

    const cfg = loadCoreRuntimeConfig({
      BROWSER_LOCALE: "de-DE",
      BROWSER_ACCEPT_LANGUAGES: "de-DE,de,en-US,en",
      BROWSER_TIMEZONE: "Europe/Berlin",
    });
    assert.equal(cfg.locale, "de-DE");
    assert.deepEqual(cfg.acceptLanguages, ["de-DE", "de", "en-US", "en"]);
    assert.equal(cfg.timezoneId, "Europe/Berlin");
  });

  it("ignores Patchright's --disable-dev-shm-usage when useDevShm is true", () => {
    assert.deepEqual(buildIgnoreDefaultArgs(true), ["--disable-dev-shm-usage"]);
    assert.deepEqual(buildIgnoreDefaultArgs(false), []);
  });

  it("emits --lang, --window-position=0,0, merged --enable-features, and guards --disable-software-rasterizer", () => {
    const hwNoGpu = buildChromiumArgs({
      gpuMode: "hardware",
      hardwareAvailable: false,
      useDevShm: true,
      windowSize: { width: 1920, height: 1080 },
      locale: "fr-FR",
    });
    assert.ok(hwNoGpu.includes("--lang=fr-FR"));
    assert.ok(hwNoGpu.includes("--window-position=0,0"));
    assert.ok(
      hwNoGpu.some(
        (a) =>
          a.startsWith("--enable-features=") &&
          a.includes("CDPScreenshotNewSurface") &&
          a.includes("VaapiVideoDecoder"),
      ),
    );
    assert.ok(!hwNoGpu.includes("--disable-software-rasterizer"));

    const customPos = buildChromiumArgs({
      gpuMode: "software",
      useDevShm: true,
      windowSize: { width: 1280, height: 720 },
      locale: "en-US",
      extraArgs: ["--window-position=40,40", "--lang=de-DE"],
    });
    assert.equal(
      customPos.filter((a) => a.startsWith("--window-position=")).length,
      1,
    );
    assert.equal(customPos.filter((a) => a.startsWith("--lang=")).length, 1);
  });

  it("seeds Default/Preferences intl.accept_languages without clobbering existing keys", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "kit-prefs-"));
    try {
      await seedProfileLanguagePreferences(tmpDir, ["fr-FR", "fr", "en-US", "en"]);
      const prefsPath = path.join(tmpDir, "Default", "Preferences");
      const created = JSON.parse(await readFile(prefsPath, "utf8")) as {
        intl: { accept_languages: string };
      };
      assert.equal(created.intl.accept_languages, "fr-FR,fr,en-US,en");

      await writeFile(
        prefsPath,
        JSON.stringify({ profile: { name: "Main" }, intl: { selected_languages: "en" } }),
        "utf8",
      );
      await seedProfileLanguagePreferences(tmpDir, ["de-DE", "de"]);
      const merged = JSON.parse(await readFile(prefsPath, "utf8")) as {
        profile: { name: string };
        intl: { selected_languages: string; accept_languages: string };
      };
      assert.equal(merged.profile.name, "Main");
      assert.equal(merged.intl.selected_languages, "en");
      assert.equal(merged.intl.accept_languages, "de-DE,de");

      // Malformed JSON is left untouched safely
      await writeFile(prefsPath, "{broken-json", "utf8");
      await seedProfileLanguagePreferences(tmpDir, ["fr-FR"]);
      assert.equal(await readFile(prefsPath, "utf8"), "{broken-json");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("evaluates and formats fingerprint anomalies accurately", () => {
    const baseSnapshot: BrowserFingerprintSnapshot = {
      collectedAt: "2026-12-31T12:00:00.000Z",
      url: "https://example.com/",
      userAgent:
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
      platform: "Linux x86_64",
      vendor: "Google Inc.",
      webdriver: false,
      webdriverInNavigator: true,
      language: "fr-FR",
      languages: ["fr-FR", "fr", "en-US", "en"],
      intlLocale: "fr-FR",
      timeZone: "Europe/Paris",
      timezoneOffsetMin: -60,
      screen: {
        width: 1920,
        height: 1080,
        availWidth: 1920,
        availHeight: 1040,
        colorDepth: 24,
        pixelDepth: 24,
      },
      window: {
        innerWidth: 1920,
        innerHeight: 950,
        outerWidth: 1920,
        outerHeight: 1040,
        screenX: 0,
        screenY: 0,
        devicePixelRatio: 1,
      },
      hardwareConcurrency: 8,
      deviceMemory: 8,
      maxTouchPoints: 0,
      pluginsCount: 5,
      pluginNames: ["PDF Viewer"],
      pdfViewerEnabled: true,
      webgl: {
        contextType: "webgl2",
        vendor: "WebKit",
        renderer: "WebKit WebGL",
        unmaskedVendor: "Google Inc. (AMD)",
        unmaskedRenderer: "ANGLE (AMD, Radeon 780M, OpenGL 4.6)",
        extensionCount: 30,
      },
      canvasHash: 12345,
      mediaDevices: { audiooutput: 1, audioinput: 0, videoinput: 0 },
      notificationPermission: "default",
      permissionsNotificationsState: "prompt",
      chromeObject: { present: true, keys: ["app", "csi", "loadTimes"] },
      fontsDetected: { "Noto Color Emoji": true },
      observedHeaders: {
        "accept-language": "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7",
      },
    };

    const goodAnomalies = evaluateFingerprintAnomalies(baseSnapshot);
    assert.equal(computeFingerprintScore(goodAnomalies), "good");
    assert.ok(
      formatFingerprintReport({
        snapshot: baseSnapshot,
        anomalies: goodAnomalies,
        score: "good",
      }).includes("Fingerprint Audit [GOOD]"),
    );

    const badSnapshot: BrowserFingerprintSnapshot = {
      ...baseSnapshot,
      webdriver: true,
      languages: ["fr-FR"],
      window: { ...baseSnapshot.window, outerHeight: 1213 },
      webgl: {
        ...baseSnapshot.webgl,
        unmaskedRenderer: "ANGLE (Mesa, llvmpipe, OpenGL ES 3.2)",
      },
      observedHeaders: { "accept-language": "fr-FR" },
    };
    const badCodes = evaluateFingerprintAnomalies(badSnapshot).map((a) => a.code);
    assert.ok(badCodes.includes("WEBDRIVER_EXPOSED"));
    assert.ok(badCodes.includes("LANGUAGES_SINGLE_ENTRY"));
    assert.ok(badCodes.includes("ACCEPT_LANGUAGE_BARE"));
    assert.ok(badCodes.includes("WINDOW_EXCEEDS_SCREEN"));
    assert.ok(badCodes.includes("WEBGL_SOFTWARE_RENDERER"));
    assert.equal(computeFingerprintScore(evaluateFingerprintAnomalies(badSnapshot)), "fail");
  });

  it("parses sandbox options, sanitizes network headers, and renders redacted repro scripts", () => {
    const defaults = parseSandboxOptions([], {});
    assert.equal(defaults.isolated, false);
    assert.equal(defaults.loadCookies, true);
    assert.equal(defaults.recordActions, true);
    assert.equal(defaults.trace, true);
    assert.equal(defaults.timeoutMs, 30 * 60_000);

    const pureOpts = parseSandboxOptions(
      ["--pure", "--isolated", "--fingerprint", "--url=https://example.com/login", "--timeout=0s"],
      {},
    );
    assert.equal(pureOpts.pure, true);
    assert.equal(pureOpts.isolated, true);
    assert.equal(pureOpts.loadCookies, false);
    assert.equal(pureOpts.recordActions, false);
    assert.equal(pureOpts.trace, false);
    assert.equal(pureOpts.fingerprint, true);
    assert.equal(pureOpts.timeoutMs, 0);
    assert.equal(pureOpts.url, "https://example.com/login");

    assert.throws(() => parseSandboxOptions(["--url=ftp://invalid.example"], {}));

    const cleanHeaders = sanitizeNetworkHeaders({
      Authorization: "Bearer topsecret",
      Cookie: "session=abc123",
      "Set-Cookie": "cf_clearance=xyz; Path=/\nsession_id=secret; HttpOnly",
      "Accept-Language": "fr-FR,fr;q=0.9",
    });
    assert.equal(cleanHeaders.authorization, "[REDACTED]");
    assert.equal(cleanHeaders.cookie, "[REDACTED]");
    assert.equal(cleanHeaders["set-cookie"], "[cookie-names: cf_clearance, session_id]");
    assert.equal(cleanHeaders["accept-language"], "fr-FR,fr;q=0.9");

    const gotoLine = formatPatchrightActionLine({
      timestamp: "2026-12-31T00:00:00.000Z",
      tabId: 1,
      type: "goto",
      url: "https://example.com/login",
    });
    assert.ok(gotoLine.includes("page.goto('https://example.com/login'"));

    const clickLine = formatPatchrightActionLine({
      timestamp: "2026-12-31T00:00:00.000Z",
      tabId: 1,
      type: "click",
      url: "https://example.com/login",
      candidates: [
        { kind: "testId", value: "login-btn" },
        { kind: "role", role: "button", value: "Sign in" },
      ],
    });
    assert.ok(clickLine.includes("page.getByTestId('login-btn').click();"));
    assert.ok(clickLine.includes("// alt: page.getByRole('button', { name: 'Sign in' })"));

    const script = renderReproScript(
      [
        {
          timestamp: "2026-12-31T00:00:00.000Z",
          tabId: 1,
          type: "change",
          url: "https://example.com/login",
          tag: "input",
          inputType: "email",
          value: "user@example.com",
          candidates: [{ kind: "label", value: "Email" }],
        },
        {
          timestamp: "2026-12-31T00:00:00.000Z",
          tabId: 1,
          type: "change",
          url: "https://example.com/login",
          tag: "input",
          inputType: "password",
          redacted: true,
          valueLength: 12,
          candidates: [{ kind: "id", value: "pwd" }],
        },
      ],
      {
        runId: "run-20261231-000000-0001",
        startUrl: "https://example.com/login",
        recordedAt: "2026-12-31T00:00:00.000Z",
      },
    );
    assert.ok(script.includes("page.getByLabel('Email').fill('user@example.com');"));
    assert.ok(script.includes("process.env.SECRET_VALUE"));
    assert.ok(script.includes("length=12"));
  });
});
