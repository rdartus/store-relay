import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Reads a CLI flag value supporting both `--flag=value` and `--flag value`.
 */
export function readCliFlag(
  argv: readonly string[],
  flag: string,
): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1).trim();
    }
    if (arg === flag && i + 1 < argv.length) {
      return argv[i + 1].trim();
    }
  }
  return undefined;
}

/**
 * Returns true if any of the given boolean CLI flags is present in argv.
 */
export function hasCliFlag(
  argv: readonly string[],
  ...flags: string[]
): boolean {
  return argv.some((arg) => flags.includes(arg));
}

/**
 * Returns true when the current ES module is executed directly via Node/tsx.
 */
export function isDirectExecution(
  metaUrl: string,
  argv: readonly string[] = process.argv,
): boolean {
  const entry = argv[1];
  if (!entry) {
    return false;
  }
  return metaUrl === pathToFileURL(path.resolve(entry)).href;
}
