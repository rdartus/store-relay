import type { Page } from "patchright";
import { writeJsonAtomic } from "../fs.js";
import type { StructuredLogger } from "./logger.js";
import {
  INVALID_WEBGL_PATTERNS,
  SOFTWARE_RENDERER_PATTERNS,
} from "./sannysoft.js";

export interface FingerprintAnomaly {
  code: string;
  severity: "error" | "warn" | "info";
  message: string;
  actual?: unknown;
  expected?: string;
}

export interface BrowserFingerprintSnapshot {
  collectedAt: string;
  url: string;
  userAgent: string;
  platform: string;
  vendor: string;
  webdriver: boolean | undefined;
  webdriverInNavigator: boolean;
  userAgentData?: {
    brands: Array<{ brand: string; version: string }>;
    mobile: boolean;
    platform: string;
    highEntropy?: Record<string, unknown>;
  };
  language: string;
  languages: string[];
  intlLocale: string;
  timeZone: string;
  timezoneOffsetMin: number;
  screen: {
    width: number;
    height: number;
    availWidth: number;
    availHeight: number;
    colorDepth: number;
    pixelDepth: number;
  };
  window: {
    innerWidth: number;
    innerHeight: number;
    outerWidth: number;
    outerHeight: number;
    screenX: number;
    screenY: number;
    devicePixelRatio: number;
  };
  hardwareConcurrency: number;
  deviceMemory: number | null;
  maxTouchPoints: number;
  pluginsCount: number;
  pluginNames: string[];
  pdfViewerEnabled: boolean | null;
  webgl: {
    contextType: string;
    vendor: string;
    renderer: string;
    unmaskedVendor: string;
    unmaskedRenderer: string;
    extensionCount: number;
  };
  canvasHash: number | null;
  mediaDevices: {
    audiooutput: number;
    audioinput: number;
    videoinput: number;
    error?: string;
  };
  notificationPermission: string;
  permissionsNotificationsState: string;
  chromeObject: {
    present: boolean;
    keys: string[];
  };
  fontsDetected: Record<string, boolean>;
  observedHeaders?: Record<string, string>;
}

export interface FingerprintAuditReport {
  snapshot: BrowserFingerprintSnapshot;
  anomalies: FingerprintAnomaly[];
  score: "good" | "warn" | "fail";
}

export interface CollectFingerprintOptions {
  observedHeaders?: Record<string, string>;
  logger?: StructuredLogger;
  outputPath?: string;
}

const OBSERVED_HEADER_KEYS = [
  "accept-language",
  "user-agent",
  "sec-ch-ua",
  "sec-ch-ua-platform",
  "sec-ch-ua-mobile",
  "sec-fetch-site",
  "sec-fetch-mode",
] as const;

export function pickObservedFingerprintHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (
      (OBSERVED_HEADER_KEYS as readonly string[]).includes(lower) &&
      typeof value === "string" &&
      value.length > 0
    ) {
      out[lower] = value;
    }
  }
  return out;
}

function getPrimaryLanguageSubtag(tag: string): string {
  return tag.trim().split(/[-_]/)[0].toLowerCase();
}

function matchesPattern(value: string, patterns: readonly string[]): boolean {
  const lower = value.trim().toLowerCase();
  if (!lower) {
    return false;
  }
  return patterns.some((pattern) => lower.includes(pattern));
}

/**
 * Pure anomaly evaluator comparing a collected browser fingerprint snapshot
 * against expectations for a regular desktop Chrome session.
 */
export function evaluateFingerprintAnomalies(
  snapshot: BrowserFingerprintSnapshot,
): FingerprintAnomaly[] {
  const anomalies: FingerprintAnomaly[] = [];

  if (snapshot.webdriver === true) {
    anomalies.push({
      code: "WEBDRIVER_EXPOSED",
      severity: "error",
      message: "navigator.webdriver is true",
      actual: snapshot.webdriver,
      expected: "false or undefined",
    });
  }

  const uaHasHeadless = /headlesschrome/i.test(snapshot.userAgent);
  const brandHasHeadless = Boolean(
    snapshot.userAgentData?.brands?.some((b) =>
      /headlesschrome/i.test(b.brand),
    ),
  );
  if (uaHasHeadless || brandHasHeadless) {
    anomalies.push({
      code: "HEADLESS_UA",
      severity: "error",
      message: "HeadlessChrome marker exposed in User-Agent or Client Hints",
      actual: uaHasHeadless
        ? snapshot.userAgent
        : snapshot.userAgentData?.brands,
      expected: "Standard Google Chrome brand/User-Agent without HeadlessChrome",
    });
  }

  const effectiveVendor =
    snapshot.webgl.unmaskedVendor || snapshot.webgl.vendor;
  const effectiveRenderer =
    snapshot.webgl.unmaskedRenderer || snapshot.webgl.renderer;

  if (
    snapshot.webgl.contextType === "none" ||
    !effectiveVendor.trim() ||
    !effectiveRenderer.trim() ||
    matchesPattern(effectiveVendor, INVALID_WEBGL_PATTERNS) ||
    matchesPattern(effectiveRenderer, INVALID_WEBGL_PATTERNS)
  ) {
    anomalies.push({
      code: "WEBGL_UNAVAILABLE",
      severity: "error",
      message: "WebGL context or renderer info is unavailable",
      actual: {
        contextType: snapshot.webgl.contextType,
        vendor: effectiveVendor,
        renderer: effectiveRenderer,
      },
      expected: "Valid webgl2/webgl context with hardware GPU vendor & renderer",
    });
  } else if (
    matchesPattern(effectiveVendor, SOFTWARE_RENDERER_PATTERNS) ||
    matchesPattern(effectiveRenderer, SOFTWARE_RENDERER_PATTERNS)
  ) {
    anomalies.push({
      code: "WEBGL_SOFTWARE_RENDERER",
      severity: "warn",
      message: "WebGL is using a software renderer instead of hardware GPU",
      actual: effectiveRenderer,
      expected: "Hardware GPU renderer (AMD/Intel/NVIDIA)",
    });
  }

  if (snapshot.languages.length < 2) {
    anomalies.push({
      code: "LANGUAGES_SINGLE_ENTRY",
      severity: "warn",
      message:
        "navigator.languages has fewer than 2 entries (typical of CDP locale override leak)",
      actual: snapshot.languages,
      expected: 'Fallback list such as ["fr-FR", "fr", "en-US", "en"]',
    });
  }

  const acceptLanguage = snapshot.observedHeaders?.["accept-language"];
  if (
    acceptLanguage &&
    (!acceptLanguage.includes(",") || !/;\s*q=/i.test(acceptLanguage))
  ) {
    anomalies.push({
      code: "ACCEPT_LANGUAGE_BARE",
      severity: "warn",
      message:
        "HTTP Accept-Language header lacks fallback entries or q= weights",
      actual: acceptLanguage,
      expected: "Weighted list such as fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7",
    });
  }

  const intlPrimary = getPrimaryLanguageSubtag(snapshot.intlLocale || "");
  const navPrimary = getPrimaryLanguageSubtag(snapshot.language || "");
  if (intlPrimary && navPrimary && intlPrimary !== navPrimary) {
    anomalies.push({
      code: "LOCALE_MISMATCH",
      severity: "warn",
      message:
        "Intl.DateTimeFormat locale primary language does not match navigator.language",
      actual: {
        intlLocale: snapshot.intlLocale,
        navigatorLanguage: snapshot.language,
      },
      expected: `Matching primary subtag (${navPrimary})`,
    });
  }

  if (
    snapshot.window.innerWidth === 0 ||
    snapshot.window.innerHeight === 0 ||
    snapshot.window.outerWidth === 0 ||
    snapshot.window.outerHeight === 0
  ) {
    anomalies.push({
      code: "WINDOW_ZERO_DIMENSIONS",
      severity: "error",
      message: "Window reported zero inner or outer dimensions",
      actual: {
        innerWidth: snapshot.window.innerWidth,
        innerHeight: snapshot.window.innerHeight,
        outerWidth: snapshot.window.outerWidth,
        outerHeight: snapshot.window.outerHeight,
      },
      expected: "Positive window dimensions",
    });
  } else if (
    snapshot.window.outerWidth > snapshot.screen.width ||
    snapshot.window.outerHeight > snapshot.screen.height
  ) {
    anomalies.push({
      code: "WINDOW_EXCEEDS_SCREEN",
      severity: "warn",
      message:
        "Window outer dimensions exceed screen dimensions (common when Xvfb lacks a window manager)",
      actual: {
        outerWidth: snapshot.window.outerWidth,
        outerHeight: snapshot.window.outerHeight,
        screenWidth: snapshot.screen.width,
        screenHeight: snapshot.screen.height,
      },
      expected: "outerWidth <= screen.width and outerHeight <= screen.height",
    });
  }

  if (
    snapshot.screen.width > 0 &&
    snapshot.screen.availHeight === snapshot.screen.height &&
    snapshot.screen.availWidth === snapshot.screen.width
  ) {
    anomalies.push({
      code: "SCREEN_NO_WORKAREA_INSET",
      severity: "info",
      message:
        "screen.availWidth/availHeight equal full screen dimensions (typical of Xvfb without desktop panel)",
      actual: {
        width: snapshot.screen.width,
        height: snapshot.screen.height,
        availWidth: snapshot.screen.availWidth,
        availHeight: snapshot.screen.availHeight,
      },
    });
  }

  if (
    snapshot.mediaDevices.audiooutput === 0 &&
    snapshot.mediaDevices.audioinput === 0 &&
    snapshot.mediaDevices.videoinput === 0
  ) {
    anomalies.push({
      code: "NO_MEDIA_DEVICES",
      severity: "info",
      message:
        "No multimedia devices reported (typical in containers without audio/video stack)",
      actual: snapshot.mediaDevices,
    });
  }

  if (snapshot.pluginsCount === 0) {
    anomalies.push({
      code: "NO_PLUGINS",
      severity: "warn",
      message: "navigator.plugins is empty",
      actual: snapshot.pluginsCount,
      expected: "Standard Chrome PDF Viewer plugins (>= 1)",
    });
  }

  if (!snapshot.chromeObject.present) {
    anomalies.push({
      code: "CHROME_OBJECT_MISSING",
      severity: "warn",
      message: "window.chrome object is missing",
      actual: snapshot.chromeObject,
      expected: "Present object on Google Chrome",
    });
  }

  if (
    "Noto Color Emoji" in snapshot.fontsDetected &&
    snapshot.fontsDetected["Noto Color Emoji"] === false
  ) {
    anomalies.push({
      code: "EMOJI_FONT_MISSING",
      severity: "info",
      message:
        "Noto Color Emoji font not detected (can make Canvas/TextMetrics fingerprint stand out)",
      actual: snapshot.fontsDetected,
    });
  }

  return anomalies;
}

export function computeFingerprintScore(
  anomalies: readonly FingerprintAnomaly[],
): "good" | "warn" | "fail" {
  if (anomalies.some((a) => a.severity === "error")) {
    return "fail";
  }
  if (anomalies.some((a) => a.severity === "warn")) {
    return "warn";
  }
  return "good";
}

export function formatFingerprintReport(report: FingerprintAuditReport): string {
  const { snapshot, anomalies, score } = report;
  const lines: string[] = [
    `Fingerprint Audit [${score.toUpperCase()}] — ${snapshot.url}`,
    `  UA          : ${snapshot.userAgent}`,
    `  Platform    : ${snapshot.platform} | webdriver=${String(snapshot.webdriver)}`,
    `  Languages   : nav=${snapshot.language} list=${JSON.stringify(snapshot.languages)} intl=${snapshot.intlLocale}`,
    `  Timezone    : ${snapshot.timeZone} (offset=${snapshot.timezoneOffsetMin}m)`,
    `  Screen/Win  : screen=${snapshot.screen.width}x${snapshot.screen.height} (avail=${snapshot.screen.availWidth}x${snapshot.screen.availHeight}) inner=${snapshot.window.innerWidth}x${snapshot.window.innerHeight} outer=${snapshot.window.outerWidth}x${snapshot.window.outerHeight} pos=${snapshot.window.screenX},${snapshot.window.screenY}`,
    `  WebGL       : ${snapshot.webgl.contextType} | ${snapshot.webgl.unmaskedVendor} | ${snapshot.webgl.unmaskedRenderer}`,
    `  Hardware    : cores=${snapshot.hardwareConcurrency} mem=${snapshot.deviceMemory ?? "n/a"} touch=${snapshot.maxTouchPoints} plugins=${snapshot.pluginsCount} chromeObj=${snapshot.chromeObject.present}`,
    `  Media       : out=${snapshot.mediaDevices.audiooutput} in=${snapshot.mediaDevices.audioinput} cam=${snapshot.mediaDevices.videoinput}`,
    `  Canvas Hash : ${snapshot.canvasHash ?? "n/a"}`,
    `  Fonts       : ${Object.entries(snapshot.fontsDetected)
      .map(([name, ok]) => `${name}=${ok ? "yes" : "no"}`)
      .join(", ")}`,
  ];

  if (snapshot.observedHeaders && Object.keys(snapshot.observedHeaders).length > 0) {
    lines.push("  HTTP Headers:");
    for (const [key, value] of Object.entries(snapshot.observedHeaders)) {
      lines.push(`    ${key}: ${value}`);
    }
  }

  if (anomalies.length === 0) {
    lines.push("  Anomalies   : none");
  } else {
    lines.push(`  Anomalies (${anomalies.length}):`);
    for (const anomaly of anomalies) {
      lines.push(
        `    [${anomaly.severity.toUpperCase()}] ${anomaly.code}: ${anomaly.message}`,
      );
    }
  }

  return lines.join("\n");
}

/**
 * Collects a rich fingerprint snapshot directly from the active page,
 * evaluates anomalies against a regular desktop Chrome baseline, and
 * optionally persists `fingerprint.json` and logs a structured event.
 */
export async function collectBrowserFingerprint(
  page: Page,
  options: CollectFingerprintOptions = {},
): Promise<FingerprintAuditReport> {
  const url = page.url();
  // IMPORTANT: Avoid inner named functions inside page.evaluate() because
  // esbuild/tsx injects `__name(...)` helpers that do not exist in browser context.
  const evaluated = await page.evaluate(async () => {
    const nav = navigator as Navigator & {
      deviceMemory?: number;
      pdfViewerEnabled?: boolean;
      userAgentData?: {
        brands: Array<{ brand: string; version: string }>;
        mobile: boolean;
        platform: string;
        getHighEntropyValues?: (
          hints: string[],
        ) => Promise<Record<string, unknown>>;
      };
    };

    let userAgentData:
      | {
          brands: Array<{ brand: string; version: string }>;
          mobile: boolean;
          platform: string;
          highEntropy?: Record<string, unknown>;
        }
      | undefined;

    if (nav.userAgentData) {
      let highEntropy: Record<string, unknown> | undefined;
      try {
        if (typeof nav.userAgentData.getHighEntropyValues === "function") {
          highEntropy = await nav.userAgentData.getHighEntropyValues([
            "architecture",
            "bitness",
            "fullVersionList",
            "model",
            "platformVersion",
            "wow64",
          ]);
        }
      } catch {
        highEntropy = undefined;
      }
      userAgentData = {
        brands: Array.from(nav.userAgentData.brands || []).map((b) => ({
          brand: b.brand,
          version: b.version,
        })),
        mobile: Boolean(nav.userAgentData.mobile),
        platform: String(nav.userAgentData.platform || ""),
        ...(highEntropy ? { highEntropy } : {}),
      };
    }

    const intlOpts = Intl.DateTimeFormat().resolvedOptions();

    const glCanvas = document.createElement("canvas");
    let contextType = "none";
    let gl: WebGLRenderingContext | WebGL2RenderingContext | null = null;
    try {
      gl = glCanvas.getContext("webgl2");
      if (gl) {
        contextType = "webgl2";
      } else {
        gl = glCanvas.getContext("webgl");
        if (gl) {
          contextType = "webgl";
        }
      }
    } catch {
      gl = null;
    }

    let vendor = "";
    let renderer = "";
    let unmaskedVendor = "";
    let unmaskedRenderer = "";
    let extensionCount = 0;
    if (gl) {
      vendor = String(gl.getParameter(gl.VENDOR) ?? "");
      renderer = String(gl.getParameter(gl.RENDERER) ?? "");
      const extensions = gl.getSupportedExtensions();
      extensionCount = extensions ? extensions.length : 0;
      const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
      if (debugInfo) {
        unmaskedVendor = String(
          gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL) ?? "",
        );
        unmaskedRenderer = String(
          gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) ?? "",
        );
      } else {
        unmaskedVendor = vendor;
        unmaskedRenderer = renderer;
      }
    }

    let canvasHash: number | null = null;
    try {
      const c = document.createElement("canvas");
      c.width = 220;
      c.height = 40;
      const ctx = c.getContext("2d");
      if (ctx) {
        ctx.textBaseline = "top";
        ctx.font = "14px Arial";
        ctx.fillStyle = "#f60";
        ctx.fillRect(100, 1, 62, 20);
        ctx.fillStyle = "#069";
        ctx.fillText("Patchright FP 😀", 2, 12);
        const dataUrl = c.toDataURL();
        let hash = 0;
        for (let i = 0; i < dataUrl.length; i += 1) {
          hash = (hash << 5) - hash + dataUrl.charCodeAt(i);
          hash |= 0;
        }
        canvasHash = hash;
      }
    } catch {
      canvasHash = null;
    }

    let audiooutput = 0;
    let audioinput = 0;
    let videoinput = 0;
    let mediaError: string | undefined;
    try {
      if (nav.mediaDevices && typeof nav.mediaDevices.enumerateDevices === "function") {
        const devices = await nav.mediaDevices.enumerateDevices();
        for (const d of devices) {
          if (d.kind === "audiooutput") audiooutput += 1;
          else if (d.kind === "audioinput") audioinput += 1;
          else if (d.kind === "videoinput") videoinput += 1;
        }
      }
    } catch (err) {
      mediaError = err instanceof Error ? err.message : String(err);
    }

    const notificationPermission =
      typeof Notification !== "undefined" ? String(Notification.permission) : "unavailable";

    let permissionsNotificationsState = "unavailable";
    try {
      if (nav.permissions && typeof nav.permissions.query === "function") {
        const perm = await nav.permissions.query({
          name: "notifications" as PermissionName,
        });
        permissionsNotificationsState = String(perm.state);
      }
    } catch {
      permissionsNotificationsState = "error";
    }

    const win = window as Window & { chrome?: Record<string, unknown> };
    const chromePresent = typeof win.chrome === "object" && win.chrome !== null;
    const chromeKeys = chromePresent ? Object.keys(win.chrome!) : [];

    const fontList = [
      "Noto Color Emoji",
      "Liberation Sans",
      "DejaVu Sans",
      "Liberation Serif",
      "Liberation Mono",
    ];
    const fontsDetected: Record<string, boolean> = {};
    try {
      const fc = document.createElement("canvas");
      const fctx = fc.getContext("2d");
      if (fctx) {
        const probeText = "mmmmmmmmmmlli😀12345";
        const baselines = ["monospace", "sans-serif", "serif"];
        const baseWidths: Record<string, number> = {};
        for (const base of baselines) {
          fctx.font = `72px ${base}`;
          baseWidths[base] = fctx.measureText(probeText).width;
        }
        for (const fontName of fontList) {
          let detected = false;
          for (const base of baselines) {
            fctx.font = `72px "${fontName}", ${base}`;
            if (fctx.measureText(probeText).width !== baseWidths[base]) {
              detected = true;
              break;
            }
          }
          fontsDetected[fontName] = detected;
        }
      }
    } catch {
      // Ignore font probe failures
    }

    return {
      userAgent: nav.userAgent,
      platform: nav.platform,
      vendor: nav.vendor,
      webdriver: nav.webdriver,
      webdriverInNavigator: "webdriver" in nav,
      ...(userAgentData ? { userAgentData } : {}),
      language: nav.language,
      languages: Array.from(nav.languages || []),
      intlLocale: intlOpts.locale,
      timeZone: intlOpts.timeZone,
      timezoneOffsetMin: new Date().getTimezoneOffset(),
      screen: {
        width: screen.width,
        height: screen.height,
        availWidth: screen.availWidth,
        availHeight: screen.availHeight,
        colorDepth: screen.colorDepth,
        pixelDepth: screen.pixelDepth,
      },
      window: {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        outerWidth: window.outerWidth,
        outerHeight: window.outerHeight,
        screenX: window.screenX,
        screenY: window.screenY,
        devicePixelRatio: window.devicePixelRatio,
      },
      hardwareConcurrency: nav.hardwareConcurrency,
      deviceMemory: typeof nav.deviceMemory === "number" ? nav.deviceMemory : null,
      maxTouchPoints: nav.maxTouchPoints,
      pluginsCount: nav.plugins ? nav.plugins.length : 0,
      pluginNames: nav.plugins
        ? Array.from(nav.plugins).map((p) => p.name)
        : [],
      pdfViewerEnabled:
        typeof nav.pdfViewerEnabled === "boolean" ? nav.pdfViewerEnabled : null,
      webgl: {
        contextType,
        vendor,
        renderer,
        unmaskedVendor,
        unmaskedRenderer,
        extensionCount,
      },
      canvasHash,
      mediaDevices: {
        audiooutput,
        audioinput,
        videoinput,
        ...(mediaError ? { error: mediaError } : {}),
      },
      notificationPermission,
      permissionsNotificationsState,
      chromeObject: {
        present: chromePresent,
        keys: chromeKeys,
      },
      fontsDetected,
    };
  });

  const observedHeaders = options.observedHeaders
    ? pickObservedFingerprintHeaders(options.observedHeaders)
    : undefined;

  const snapshot: BrowserFingerprintSnapshot = {
    collectedAt: new Date().toISOString(),
    url,
    ...evaluated,
    ...(observedHeaders && Object.keys(observedHeaders).length > 0
      ? { observedHeaders }
      : {}),
  };

  const anomalies = evaluateFingerprintAnomalies(snapshot);
  const score = computeFingerprintScore(anomalies);
  const report: FingerprintAuditReport = { snapshot, anomalies, score };

  if (options.outputPath) {
    await writeJsonAtomic(options.outputPath, report);
  }

  if (options.logger) {
    options.logger.event({
      step: "FINGERPRINT_AUDIT",
      status: score === "fail" ? "ERROR" : score === "warn" ? "WARN" : "SUCCESS",
      url,
      message: `Fingerprint audit ${score.toUpperCase()} (${anomalies.length} anomaly/note(s))`,
      data: {
        score,
        anomaly_codes: anomalies.map((a) => `${a.severity}:${a.code}`),
        webdriver: snapshot.webdriver,
        language: snapshot.language,
        languages: snapshot.languages,
        intl_locale: snapshot.intlLocale,
        time_zone: snapshot.timeZone,
        webgl_renderer: snapshot.webgl.unmaskedRenderer || snapshot.webgl.renderer,
        accept_language_header: snapshot.observedHeaders?.["accept-language"],
        ...(options.outputPath ? { fingerprint_file: options.outputPath } : {}),
      },
    });
  }

  return report;
}
