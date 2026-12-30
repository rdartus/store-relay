import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { SecretValue, type LogLevel } from "../config.js";

export type LogStatus = "START" | "INFO" | "SUCCESS" | "SKIP" | "WARN" | "ERROR";

export interface ArtifactRefs {
  screenshot?: string;
  dom_snapshot?: string;
  aria_snapshot?: string;
  a11y_tree?: string;
  trace?: string;
}

export interface StructuredLogEvent {
  timestamp: string;
  run_id: string;
  level: LogLevel | "warn" | "error";
  step: string;
  status: LogStatus;
  message: string;
  game_title?: string;
  url?: string;
  selector_attempted?: string;
  error_type?: string;
  artifacts?: ArtifactRefs;
  data?: Record<string, unknown>;
}

export interface LoggerOptions {
  runId: string;
  artifactsDir: string;
  logLevel?: LogLevel;
  writeToFile?: boolean;
  stdout?: (line: string) => void;
}

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  info: 1,
  debug: 2,
  trace: 3,
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function createRunId(now: Date = new Date()): string {
  const datePart = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}`;
  const timePart = `${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}`;
  const suffix = randomBytes(2).toString("hex");
  return `run-${datePart}-${timePart}-${suffix}`;
}

export class StructuredLogger {
  readonly runId: string;
  readonly runDir: string;
  readonly eventsFilePath: string;
  readonly #logLevel: LogLevel;
  readonly #writeToFile: boolean;
  readonly #stdout: (line: string) => void;
  readonly #secrets: string[] = [];
  #dirEnsured = false;

  constructor(options: LoggerOptions) {
    this.runId = options.runId;
    this.runDir = path.join(options.artifactsDir, options.runId);
    this.eventsFilePath = path.join(this.runDir, "events.jsonl");
    this.#logLevel = options.logLevel ?? "info";
    this.#writeToFile = options.writeToFile ?? true;
    this.#stdout = options.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  }

  registerSecret(secret: string | SecretValue | undefined): void {
    const raw = secret instanceof SecretValue ? secret.reveal() : secret;
    if (!raw || raw.length === 0) {
      return;
    }
    if (!this.#secrets.includes(raw)) {
      this.#secrets.push(raw);
      // Replace longer secrets first to avoid leaving partial suffixes exposed.
      this.#secrets.sort((a, b) => b.length - a.length);
    }
  }

  #redactString(value: string): string {
    let result = value;
    for (const secret of this.#secrets) {
      if (secret.length > 0 && result.includes(secret)) {
        result = result.replaceAll(secret, "[REDACTED]");
      }
    }
    return result;
  }

  #sanitize(value: unknown, seen = new WeakSet<object>()): unknown {
    if (value instanceof SecretValue) {
      return "[REDACTED]";
    }
    if (typeof value === "string") {
      return this.#redactString(value);
    }
    if (value instanceof Error) {
      return {
        name: this.#redactString(value.name),
        message: this.#redactString(value.message),
      };
    }
    if (value === null || typeof value !== "object") {
      return value;
    }
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);

    if (Array.isArray(value)) {
      return value.map((item) => this.#sanitize(item, seen));
    }

    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) continue;
      out[key] = this.#sanitize(entry, seen);
    }
    return out;
  }

  #shouldEmit(level: LogLevel | "warn" | "error"): boolean {
    if (level === "warn" || level === "error") {
      return true;
    }
    return LOG_LEVEL_PRIORITY[level] <= LOG_LEVEL_PRIORITY[this.#logLevel];
  }

  event(
    entry: Omit<StructuredLogEvent, "timestamp" | "run_id" | "level"> & {
      level?: LogLevel | "warn" | "error";
    },
  ): void {
    const level: LogLevel | "warn" | "error" =
      entry.level ??
      (entry.status === "ERROR"
        ? "error"
        : entry.status === "WARN"
          ? "warn"
          : "info");

    if (!this.#shouldEmit(level)) {
      return;
    }

    const payload: StructuredLogEvent = {
      timestamp: new Date().toISOString(),
      run_id: this.runId,
      level,
      step: entry.step,
      status: entry.status,
      message: entry.message,
      ...(entry.game_title !== undefined ? { game_title: entry.game_title } : {}),
      ...(entry.url !== undefined ? { url: entry.url } : {}),
      ...(entry.selector_attempted !== undefined
        ? { selector_attempted: entry.selector_attempted }
        : {}),
      ...(entry.error_type !== undefined ? { error_type: entry.error_type } : {}),
      ...(entry.artifacts !== undefined ? { artifacts: entry.artifacts } : {}),
      ...(entry.data !== undefined ? { data: entry.data } : {}),
    };

    const sanitized = this.#sanitize(payload);
    const line = JSON.stringify(sanitized);

    this.#stdout(line);

    if (this.#writeToFile) {
      try {
        if (!this.#dirEnsured) {
          mkdirSync(this.runDir, { recursive: true });
          this.#dirEnsured = true;
        }
        appendFileSync(this.eventsFilePath, `${line}\n`, "utf8");
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[logger] Failed to write events.jsonl: ${msg}\n`);
      }
    }
  }

  info(
    step: string,
    message: string,
    extra: Partial<Omit<StructuredLogEvent, "timestamp" | "run_id" | "level" | "step" | "message">> = {},
  ): void {
    this.event({ level: "info", status: extra.status ?? "INFO", step, message, ...extra });
  }

  debug(
    step: string,
    message: string,
    extra: Partial<Omit<StructuredLogEvent, "timestamp" | "run_id" | "level" | "step" | "message">> = {},
  ): void {
    this.event({ level: "debug", status: extra.status ?? "INFO", step, message, ...extra });
  }

  trace(
    step: string,
    message: string,
    extra: Partial<Omit<StructuredLogEvent, "timestamp" | "run_id" | "level" | "step" | "message">> = {},
  ): void {
    this.event({ level: "trace", status: extra.status ?? "INFO", step, message, ...extra });
  }

  warn(
    step: string,
    message: string,
    extra: Partial<Omit<StructuredLogEvent, "timestamp" | "run_id" | "level" | "step" | "message">> = {},
  ): void {
    this.event({ level: "warn", status: extra.status ?? "WARN", step, message, ...extra });
  }

  error(
    step: string,
    message: string,
    extra: Partial<Omit<StructuredLogEvent, "timestamp" | "run_id" | "level" | "step" | "message">> = {},
  ): void {
    this.event({ level: "error", status: extra.status ?? "ERROR", step, message, ...extra });
  }
}
