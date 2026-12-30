import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { inspect } from "node:util";
import {
  SecretValue,
  StructuredLogger,
  buildChromiumArgs,
  cleanDomHtml,
  cleanStaleChromiumLocks,
  computeFittsSteps,
  computeSafeTargetPoint,
  computeViewport,
  evaluateSannysoftResults,
  generateBezierPoints,
  hasAccessibleRenderNode,
  loadCoreRuntimeConfig,
  loadJsonConfig,
  minimumJerk,
  parseAngleBackend,
  parseBooleanEnv,
  parseDurationMs,
  pruneOldRuns,
  resolveAngleBackend,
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
