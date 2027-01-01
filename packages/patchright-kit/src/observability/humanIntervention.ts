import type { Page } from "patchright";
import { isAnyVisible, type SelectorChain } from "../nav.js";
import type { DiagnosticsCollector } from "./diagnostics.js";
import type { StructuredLogger } from "./logger.js";
import {
  formatDurationHuman,
  formatShortUrl,
  sendNotificationWebhook,
  type NtfyMessageOptions,
} from "./webhook.js";

export const DEFAULT_HUMAN_CHALLENGE_SELECTORS: SelectorChain = [
  { css: "iframe[src*='hcaptcha']" },
  { css: "iframe[title*='hCaptcha' i]" },
  { css: ".h_captcha_challenge" },
  { css: "iframe[src*='recaptcha']" },
  { css: "iframe[title*='reCAPTCHA' i]" },
  { css: "iframe[src*='challenges.cloudflare.com']" },
  { css: "iframe[src*='arkoselabs']" },
  { css: "#challenge-form" },
  { css: "#challenge-running" },
  { css: "#challenge-stage" },
  { css: ".cf-turnstile" },
  { css: "input[name='cf-turnstile-response']" },
];

const CLOUDFLARE_INTERSTITIAL_TITLE_RE =
  /^(just a moment|attention required|one more step|checking your browser|verify you are human)/i;

/**
 * Pure helper detecting common Cloudflare / anti-bot interstitial page titles
 * (useful when Turnstile widgets live inside a closed Shadow DOM).
 */
export function isCloudflareInterstitialTitle(title: string): boolean {
  const normalized = title.trim();
  if (!normalized) {
    return false;
  }
  return CLOUDFLARE_INTERSTITIAL_TITLE_RE.test(normalized);
}

export class HumanInterventionRequiredError extends Error {
  readonly reason: string;
  readonly remoteUiUrl?: string;

  constructor(message: string, reason: string, remoteUiUrl?: string) {
    super(message);
    this.name = "HumanInterventionRequiredError";
    this.reason = reason;
    this.remoteUiUrl = remoteUiUrl;
  }
}

export interface InterventionWebhookPayload {
  event: "HUMAN_INTERVENTION_REQUIRED" | "HUMAN_INTERVENTION_TIMEOUT";
  run_id: string;
  reason: string;
  url: string;
  remote_ui_url?: string;
  timeout_ms: number;
  timestamp: string;
}

export interface WaitForHumanInterventionOptions {
  reason: string;
  logger: StructuredLogger;
  diagnostics?: DiagnosticsCollector;
  remoteUiEnabled: boolean;
  remoteUiUrl?: string;
  notifyWebhookUrl?: string;
  timeoutMs: number;
  challengeSelectors?: SelectorChain;
  resolvedIndicators?: SelectorChain;
  pollIntervalMs?: number;
  stableClearPolls?: number;
}

export interface HumanInterventionResult {
  resolved: boolean;
  waitedMs: number;
}

export async function detectHumanIntervention(
  page: Page,
  selectors: SelectorChain = DEFAULT_HUMAN_CHALLENGE_SELECTORS,
  timeoutMs = 500,
): Promise<{ needed: boolean; selectorText?: string }> {
  const title = await page.title().catch(() => "");
  if (isCloudflareInterstitialTitle(title)) {
    return { needed: true, selectorText: `title:${title}` };
  }
  const check = await isAnyVisible(page, selectors, timeoutMs);
  return { needed: check.visible, selectorText: check.selectorText };
}

function formatInterventionNtfy(
  payload: InterventionWebhookPayload,
): NtfyMessageOptions {
  const shortUrl = formatShortUrl(payload.url);
  if (payload.event === "HUMAN_INTERVENTION_TIMEOUT") {
    const lines = [
      `Le délai d'attente (${formatDurationHuman(payload.timeout_ms)}) a expiré.`,
      `**Raison** : \`${payload.reason}\``,
      `**Page** : ${shortUrl}`,
      `**Run** : \`${payload.run_id}\``,
    ];
    return {
      title: "Timeout intervention humaine",
      priority: "urgent",
      tags: ["rotating_light", "hourglass"],
      ...(payload.remote_ui_url
        ? {
            click: payload.remote_ui_url,
            actions: [{ label: "Ouvrir noVNC", url: payload.remote_ui_url }],
          }
        : {}),
      message: lines.join("\n"),
    };
  }

  const lines = [
    `**Raison** : \`${payload.reason}\``,
    `**Page** : ${shortUrl}`,
  ];
  if (payload.timeout_ms > 0) {
    lines.push(`**Délai** : ${formatDurationHuman(payload.timeout_ms)}`);
  }
  lines.push(`**Run** : \`${payload.run_id}\``);
  return {
    title: "Intervention humaine requise",
    priority: "high",
    tags: ["warning", "robot"],
    ...(payload.remote_ui_url
      ? {
          click: payload.remote_ui_url,
          actions: [
            { label: "Ouvrir noVNC", url: payload.remote_ui_url, clear: true },
          ],
        }
      : {}),
    message: lines.join("\n"),
  };
}

export async function sendInterventionWebhook(
  webhookUrl: string,
  payload: InterventionWebhookPayload,
  logger: StructuredLogger,
): Promise<void> {
  try {
    const response = await sendNotificationWebhook(webhookUrl, {
      ntfy: formatInterventionNtfy(payload),
      jsonPayload: payload,
      timeoutMs: 5_000,
    });

    if (!response.ok) {
      logger.warn(
        "INTERVENTION_WEBHOOK",
        `Webhook returned HTTP ${response.status}`,
        { data: { status: response.status } },
      );
    }
  } catch (error) {
    logger.warn("INTERVENTION_WEBHOOK", "Failed to send intervention webhook", {
      data: { error: error instanceof Error ? error.message : String(error) },
    });
  }
}

/**
 * Handles manual verification / CAPTCHA screens strictly via human-in-the-loop.
 * - If Remote UI is disabled or timeoutMs <= 0: captures diagnostics and fails fast.
 * - If Remote UI is enabled: exposes status + optional webhook and waits until
 *   the user completes verification directly in the streamed browser UI.
 */
export async function waitForHumanIntervention(
  page: Page,
  options: WaitForHumanInterventionOptions,
): Promise<HumanInterventionResult> {
  const {
    reason,
    logger,
    diagnostics,
    remoteUiEnabled,
    remoteUiUrl,
    notifyWebhookUrl,
    timeoutMs,
    challengeSelectors = DEFAULT_HUMAN_CHALLENGE_SELECTORS,
    resolvedIndicators = [],
    pollIntervalMs = 1_500,
    stableClearPolls = 2,
  } = options;
  const requiredClearPolls = Math.max(1, stableClearPolls);

  if (!remoteUiEnabled || timeoutMs <= 0) {
    const artifacts = diagnostics
      ? await diagnostics.captureBundle(page, "human_intervention_required")
      : undefined;

    if (notifyWebhookUrl) {
      await sendInterventionWebhook(
        notifyWebhookUrl,
        {
          event: "HUMAN_INTERVENTION_REQUIRED",
          run_id: logger.runId,
          reason,
          url: page.url(),
          remote_ui_url: remoteUiUrl,
          timeout_ms: timeoutMs,
          timestamp: new Date().toISOString(),
        },
        logger,
      );
    }

    const msg = `Human intervention required (${reason}); failing fast because Remote UI is disabled`;
    logger.error("HUMAN_INTERVENTION_REQUIRED", msg, {
      url: page.url(),
      error_type: "HumanInterventionRequiredError",
      ...(artifacts ? { artifacts } : {}),
    });

    throw new HumanInterventionRequiredError(msg, reason, remoteUiUrl);
  }

  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;

  logger.warn(
    "HUMAN_INTERVENTION_REQUIRED",
    `Human verification required (${reason}). Open Remote UI to complete it: ${remoteUiUrl ?? "(configured port)"}`,
    {
      url: page.url(),
      data: {
        reason,
        remote_ui_url: remoteUiUrl,
        timeout_ms: timeoutMs,
      },
    },
  );

  if (notifyWebhookUrl) {
    await sendInterventionWebhook(
      notifyWebhookUrl,
      {
        event: "HUMAN_INTERVENTION_REQUIRED",
        run_id: logger.runId,
        reason,
        url: page.url(),
        remote_ui_url: remoteUiUrl,
        timeout_ms: timeoutMs,
        timestamp: new Date().toISOString(),
      },
      logger,
    );
  }

  let clearStreak = 0;

  while (Date.now() < deadline) {
    if (resolvedIndicators.length > 0) {
      const resolvedCheck = await isAnyVisible(page, resolvedIndicators, 300);
      if (resolvedCheck.visible) {
        const waitedMs = Date.now() - startedAt;
        logger.event({
          step: "HUMAN_INTERVENTION_RESOLVED",
          status: "SUCCESS",
          url: page.url(),
          message: `Human intervention resolved (${resolvedCheck.selectorText}) after ${waitedMs}ms`,
          data: { waited_ms: waitedMs },
        });
        return { resolved: true, waitedMs };
      }
    }

    const challengeCheck = await detectHumanIntervention(
      page,
      challengeSelectors,
      300,
    );
    if (!challengeCheck.needed) {
      clearStreak += 1;
      if (clearStreak >= requiredClearPolls) {
        const waitedMs = Date.now() - startedAt;
        logger.event({
          step: "HUMAN_INTERVENTION_RESOLVED",
          status: "SUCCESS",
          url: page.url(),
          message: `Human intervention prompt cleared after ${waitedMs}ms`,
          data: { waited_ms: waitedMs, clear_polls: clearStreak },
        });
        return { resolved: true, waitedMs };
      }
    } else {
      clearStreak = 0;
    }

    const remaining = deadline - Date.now();
    if (remaining > 0) {
      await page.waitForTimeout(Math.min(pollIntervalMs, remaining));
    }
  }

  const artifacts = diagnostics
    ? await diagnostics.captureBundle(page, "human_intervention_timeout")
    : undefined;

  if (notifyWebhookUrl) {
    await sendInterventionWebhook(
      notifyWebhookUrl,
      {
        event: "HUMAN_INTERVENTION_TIMEOUT",
        run_id: logger.runId,
        reason,
        url: page.url(),
        remote_ui_url: remoteUiUrl,
        timeout_ms: timeoutMs,
        timestamp: new Date().toISOString(),
      },
      logger,
    );
  }

  const timeoutMsg = `Timed out waiting ${timeoutMs}ms for human intervention (${reason})`;
  logger.error("HUMAN_INTERVENTION_TIMEOUT", timeoutMsg, {
    url: page.url(),
    error_type: "HumanInterventionRequiredError",
    ...(artifacts ? { artifacts } : {}),
  });

  throw new HumanInterventionRequiredError(timeoutMsg, reason, remoteUiUrl);
}
