export type WebhookFormat = "auto" | "ntfy" | "json";

export type NtfyPriority = "min" | "low" | "default" | "high" | "urgent";

export interface NtfyViewAction {
  label: string;
  url: string;
  clear?: boolean;
}

export interface NtfyMessageOptions {
  title: string;
  message: string;
  priority?: NtfyPriority;
  tags?: string[];
  click?: string;
  actions?: NtfyViewAction[];
  markdown?: boolean;
}

export interface SendNotificationWebhookOptions {
  ntfy: NtfyMessageOptions;
  jsonPayload: unknown;
  timeoutMs?: number;
  format?: WebhookFormat;
}

const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;

export function isNtfyWebhookUrl(webhookUrl: string): boolean {
  try {
    const url = new URL(webhookUrl);
    if (/(^|\.)(ntfy|notify)(\.|$)/i.test(url.hostname)) {
      return true;
    }
    const topic = url.pathname.replace(/^\/+|\/+$/g, "");
    return url.searchParams.has("auth") && topic.length > 0;
  } catch {
    return false;
  }
}

export function resolveWebhookFormat(
  webhookUrl: string,
  override?: WebhookFormat,
): "ntfy" | "json" {
  const raw =
    override ??
    (process.env.NOTIFY_WEBHOOK_FORMAT?.trim().toLowerCase() as
      | WebhookFormat
      | undefined) ??
    "auto";
  if (raw === "ntfy") return "ntfy";
  if (raw === "json") return "json";
  return isNtfyWebhookUrl(webhookUrl) ? "ntfy" : "json";
}

export function encodeNtfyHeader(value: string): string {
  const clean = value.replace(/[\r\n]+/g, " ").trim();
  if (/^[\x20-\x7E]*$/.test(clean)) {
    return clean;
  }
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

export function formatDurationHuman(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "0s";
  }
  if (ms < 60_000) {
    const sec = ms / 1_000;
    return Number.isInteger(sec) ? `${sec}s` : `${sec.toFixed(1)}s`;
  }
  const totalSec = Math.round(ms / 1_000);
  const hours = Math.floor(totalSec / 3_600);
  const minutes = Math.floor((totalSec % 3_600) / 60);
  const seconds = totalSec % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 && hours === 0) parts.push(`${seconds}s`);
  return parts.join(" ") || "0s";
}

export function formatShortUrl(rawUrl: string, maxLen = 100): string {
  if (!rawUrl) return rawUrl;
  let candidate = rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (rawUrl.length > maxLen) {
      candidate = `${parsed.origin}${parsed.pathname}`;
    }
  } catch {
    // Keep rawUrl as candidate
  }
  if (candidate.length > maxLen) {
    return `${candidate.slice(0, Math.max(1, maxLen - 1))}…`;
  }
  return candidate;
}

function isHttpUrl(rawUrl: string | undefined): rawUrl is string {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function sanitizeActionLabel(label: string): string {
  const cleaned = label
    .replace(/[,;\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Ensure pure ASCII for HTTP header safety in undici/Node fetch
  return cleaned
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7E]/g, "")
    .trim();
}

export async function sendNotificationWebhook(
  webhookUrl: string,
  options: SendNotificationWebhookOptions,
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
  const format = resolveWebhookFormat(webhookUrl, options.format);

  if (format === "ntfy") {
    const headers: Record<string, string> = {
      "Content-Type": "text/plain; charset=utf-8",
      Title: encodeNtfyHeader(options.ntfy.title),
    };
    if (options.ntfy.priority) {
      headers.Priority = options.ntfy.priority;
    }
    if (options.ntfy.tags && options.ntfy.tags.length > 0) {
      headers.Tags = options.ntfy.tags.join(",");
    }
    if (options.ntfy.markdown !== false) {
      headers.Markdown = "yes";
    }
    if (isHttpUrl(options.ntfy.click)) {
      headers.Click = options.ntfy.click;
    }
    if (options.ntfy.actions && options.ntfy.actions.length > 0) {
      const formattedActions = options.ntfy.actions
        .filter((action) => isHttpUrl(action.url))
        .map((action) => {
          const label = sanitizeActionLabel(action.label) || "Open";
          const clearSuffix = action.clear ? ", clear=true" : "";
          return `view, ${label}, ${action.url}${clearSuffix}`;
        });
      if (formattedActions.length > 0) {
        headers.Actions = formattedActions.join("; ");
      }
    }
    return fetch(webhookUrl, {
      method: "POST",
      headers,
      body: options.ntfy.message,
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  return fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(options.jsonPayload),
    signal: AbortSignal.timeout(timeoutMs),
  });
}
