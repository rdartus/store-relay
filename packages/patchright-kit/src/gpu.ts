import { access, constants, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { AngleBackend, ConcreteAngleBackend } from "./config.js";

export const PCI_VENDOR_AMD = "0x1002";
export const PCI_VENDOR_INTEL = "0x8086";

export type AngleBackendSource =
  | "explicit"
  | "auto-amd"
  | "auto-intel"
  | "default";

export interface ResolvedAngleBackend {
  backend: ConcreteAngleBackend;
  source: AngleBackendSource;
  drmNode?: string;
  vendorId?: string;
}

export interface ResolveAngleBackendOptions {
  devDriDir?: string;
  sysDrmDir?: string;
}

const RENDER_NODE_RE = /^renderD(\d+)$/;

async function listAccessibleRenderNodes(devDriDir: string): Promise<string[]> {
  try {
    const entries = await readdir(devDriDir);
    const candidates = entries
      .filter((entry) => RENDER_NODE_RE.test(entry))
      .sort((a, b) => Number(a.slice(7)) - Number(b.slice(7)));

    const accessible: string[] = [];
    for (const entry of candidates) {
      try {
        await access(path.join(devDriDir, entry), constants.R_OK | constants.W_OK);
        accessible.push(entry);
      } catch {
        // Ignore unexposed or inaccessible render nodes
      }
    }
    return accessible;
  } catch {
    return [];
  }
}

export async function hasAccessibleRenderNode(
  devDriDir = "/dev/dri",
): Promise<boolean> {
  return (await listAccessibleRenderNodes(devDriDir)).length > 0;
}

async function readVendorId(
  sysDrmDir: string,
  drmNode: string,
): Promise<string | undefined> {
  try {
    const raw = await readFile(
      path.join(sysDrmDir, drmNode, "device", "vendor"),
      "utf8",
    );
    const normalized = raw.trim().toLowerCase();
    return normalized || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves the effective ANGLE backend.
 *
 * When set to `"auto"`, inspects only accessible DRM render nodes exposed
 * under `/dev/dri` (no fallback to `/sys/class/drm`, avoiding false host GPU
 * detection inside containers without device mounts) and maps:
 * - AMD (`0x1002`) -> `"vulkan"` (RADV avoids kcmp/EPERM under Talos RuntimeDefault)
 * - Intel (`0x8086`) -> `"gl-egl"` (Mesa iris)
 * - Unknown / unavailable -> `"gl-egl"` without throwing
 */
export async function resolveAngleBackend(
  configured: AngleBackend = "auto",
  options: ResolveAngleBackendOptions = {},
): Promise<ResolvedAngleBackend> {
  if (configured !== "auto") {
    return { backend: configured, source: "explicit" };
  }

  const devDriDir = options.devDriDir ?? "/dev/dri";
  const sysDrmDir = options.sysDrmDir ?? "/sys/class/drm";

  const candidates = await listAccessibleRenderNodes(devDriDir);

  let firstDetected: { drmNode: string; vendorId: string } | undefined;

  for (const drmNode of candidates) {
    const vendorId = await readVendorId(sysDrmDir, drmNode);
    if (!vendorId) {
      continue;
    }

    if (vendorId === PCI_VENDOR_AMD) {
      return {
        backend: "vulkan",
        source: "auto-amd",
        drmNode,
        vendorId,
      };
    }

    if (vendorId === PCI_VENDOR_INTEL) {
      return {
        backend: "gl-egl",
        source: "auto-intel",
        drmNode,
        vendorId,
      };
    }

    if (!firstDetected) {
      firstDetected = { drmNode, vendorId };
    }
  }

  return {
    backend: "gl-egl",
    source: "default",
    ...(firstDetected ?? {}),
  };
}
