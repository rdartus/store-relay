import type { Page } from "patchright";
import type { DiagnosticsCollector } from "./diagnostics.js";
import type { StructuredLogger } from "./logger.js";

export const SOFTWARE_RENDERER_PATTERNS = [
  "swiftshader",
  "llvmpipe",
  "softpipe",
  "software rasterizer",
] as const;

export const INVALID_WEBGL_PATTERNS = [
  "no webgl",
  "not found",
  "not supported",
  "not available",
  "disabled",
  "unavailable",
  "unknown",
  "error",
] as const;

export interface SannysoftEntry {
  result: string;
  failed: boolean;
}

export interface DirectWebglInfo {
  contextType: string;
  vendor: string;
  renderer: string;
}

export interface SannysoftReport {
  url: string;
  webdriverStatus: string;
  webdriverPassed: boolean;
  webglVendor: string;
  webglRenderer: string;
  webglAvailable: boolean;
  gpuHardwareAccelerated: boolean;
  directWebgl?: DirectWebglInfo;
  passed: boolean;
  rawResults: Record<string, SannysoftEntry>;
}

export interface RunSannysoftOptions {
  diagnostics?: DiagnosticsCollector;
  captureOnWarn?: boolean;
  alwaysCapture?: boolean;
}

function isInvalidWebglValue(value: string): boolean {
  const lower = value.trim().toLowerCase();
  if (!lower) {
    return true;
  }
  return INVALID_WEBGL_PATTERNS.some((pattern) => lower.includes(pattern));
}

function isSoftwareWebglValue(value: string): boolean {
  const lower = value.trim().toLowerCase();
  return SOFTWARE_RENDERER_PATTERNS.some((pattern) => lower.includes(pattern));
}

/**
 * Pure evaluation helper (extracted from automate-wx:src/furtif.ts)
 * so SannySoft detection rules can be unit-tested cleanly.
 */
export function evaluateSannysoftResults(
  rawResults: Record<string, SannysoftEntry>,
  url: string,
  directWebgl?: DirectWebglInfo,
): SannysoftReport {
  const vendorEntry = rawResults["WebGL Vendor"];
  const rendererEntry = rawResults["WebGL Renderer"];

  const webglVendor = vendorEntry?.result?.trim() || "Not found";
  const webglRenderer = rendererEntry?.result?.trim() || "Not found";

  const webdriverEntry =
    rawResults["WebDriver (New)"] ?? rawResults["WebDriver"];
  const webdriverStatus = webdriverEntry?.result?.trim() || "Not found";
  const webdriverFailed =
    (webdriverEntry?.failed ?? false) ||
    webdriverStatus.toLowerCase().includes("present") ||
    webdriverStatus === "Not found";

  const webglAvailable =
    !(vendorEntry?.failed ?? false) &&
    !(rendererEntry?.failed ?? false) &&
    !isInvalidWebglValue(webglVendor) &&
    !isInvalidWebglValue(webglRenderer);

  const isSoftwareRendering =
    isSoftwareWebglValue(webglRenderer) || isSoftwareWebglValue(webglVendor);

  const webdriverPassed = !webdriverFailed;
  const gpuHardwareAccelerated = webglAvailable && !isSoftwareRendering;

  return {
    url,
    webdriverStatus,
    webdriverPassed,
    webglVendor,
    webglRenderer,
    webglAvailable,
    gpuHardwareAccelerated,
    ...(directWebgl ? { directWebgl } : {}),
    passed: webdriverPassed && gpuHardwareAccelerated,
    rawResults,
  };
}

export async function runSannysoftCheck(
  page: Page,
  logger: StructuredLogger,
  options: RunSannysoftOptions = {},
): Promise<SannysoftReport> {
  const targetUrl = "https://bot.sannysoft.com/";
  logger.info("SANNYSOFT_AUDIT", `Running fingerprint check on ${targetUrl}`, {
    status: "START",
    url: targetUrl,
  });

  await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("table tr", { timeout: 10_000 });
  await page.waitForTimeout(2_000);

  const { rawResults, directWebgl } = await page.evaluate(() => {
    const rows = document.querySelectorAll("table tr");
    const data: Record<string, { result: string; failed: boolean }> = {};

    rows.forEach((row) => {
      const cells = row.querySelectorAll("td");
      if (cells.length >= 2) {
        const name = cells[0].textContent?.trim() || "";
        const result = cells[1].textContent?.trim() || "";
        const failed =
          cells[1].classList.contains("failed") ||
          cells[1].classList.contains("warn");
        if (name) {
          data[name] = { result, failed };
        }
      }
    });

    const canvas = document.createElement("canvas");
    let contextType = "none";
    let gl: WebGLRenderingContext | WebGL2RenderingContext | null = null;
    try {
      gl = canvas.getContext("webgl2");
      if (gl) {
        contextType = "webgl2";
      } else {
        gl = canvas.getContext("webgl");
        if (gl) {
          contextType = "webgl";
        }
      }
    } catch {
      gl = null;
    }

    let vendor = "no-webgl-context";
    let renderer = "no-webgl-context";
    if (gl) {
      const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
      vendor = debugInfo
        ? String(gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL) ?? "unknown")
        : String(gl.getParameter(gl.VENDOR) ?? "unknown");
      renderer = debugInfo
        ? String(
            gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) ?? "unknown",
          )
        : String(gl.getParameter(gl.RENDERER) ?? "unknown");
    }

    return {
      rawResults: data,
      directWebgl: { contextType, vendor, renderer },
    };
  });

  const report = evaluateSannysoftResults(rawResults, page.url(), directWebgl);
  const shouldCapture =
    Boolean(options.diagnostics) &&
    (options.alwaysCapture ||
      (!report.passed && (options.captureOnWarn ?? true)));
  const artifacts = shouldCapture
    ? await options.diagnostics!.captureBundle(page, "sannysoft_audit")
    : undefined;

  logger.event({
    step: "SANNYSOFT_AUDIT",
    status: report.passed ? "SUCCESS" : "WARN",
    url: report.url,
    message: report.passed
      ? `Stealth audit passed (GPU: ${report.webglRenderer})`
      : `Stealth audit warning (webdriverPassed=${report.webdriverPassed}, webglAvailable=${report.webglAvailable}, gpuHardware=${report.gpuHardwareAccelerated}, renderer=${report.webglRenderer})`,
    ...(artifacts ? { artifacts } : {}),
    data: {
      webdriverStatus: report.webdriverStatus,
      webdriverPassed: report.webdriverPassed,
      webglVendor: report.webglVendor,
      webglRenderer: report.webglRenderer,
      webglAvailable: report.webglAvailable,
      gpuHardwareAccelerated: report.gpuHardwareAccelerated,
      directWebgl: report.directWebgl,
      passed: report.passed,
    },
  });

  return report;
}
