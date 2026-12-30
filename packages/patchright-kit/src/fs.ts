import { randomBytes } from "node:crypto";
import { chmod, chown, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export interface WriteFileAtomicOptions {
  encoding?: BufferEncoding;
  mode?: number;
  ownerUid?: number;
  ownerGid?: number;
}

/**
 * Writes a file atomically via a unique sibling temporary file and rename(),
 * optionally enforcing POSIX permissions and ownership.
 */
export async function writeFileAtomic(
  filePath: string,
  data: string | Uint8Array,
  options: WriteFileAtomicOptions = {},
): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });

  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    if (typeof data === "string") {
      await writeFile(tmpPath, data, {
        encoding: options.encoding ?? "utf8",
        ...(options.mode !== undefined ? { mode: options.mode } : {}),
      });
    } else {
      await writeFile(tmpPath, data, {
        ...(options.mode !== undefined ? { mode: options.mode } : {}),
      });
    }

    if (options.mode !== undefined) {
      await chmod(tmpPath, options.mode).catch(() => undefined);
    }
    if (options.ownerUid !== undefined && options.ownerGid !== undefined) {
      await chown(tmpPath, options.ownerUid, options.ownerGid).catch(
        () => undefined,
      );
    }

    await rename(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Serializes a value as pretty JSON (with trailing newline) and writes it atomically.
 */
export async function writeJsonAtomic(
  filePath: string,
  value: unknown,
  options: WriteFileAtomicOptions & { spaces?: number } = {},
): Promise<void> {
  const { spaces = 2, ...writeOptions } = options;
  const serialized = `${JSON.stringify(value, null, spaces)}\n`;
  await writeFileAtomic(filePath, serialized, {
    ...writeOptions,
    encoding: writeOptions.encoding ?? "utf8",
  });
}
