import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  StructuredLogger,
  encodeNtfyHeader,
  formatDurationHuman,
  formatShortUrl,
  isNtfyWebhookUrl,
  sendInterventionWebhook,
} from "@rdartus/patchright-kit";

describe("ntfy webhook helpers", () => {
  it("detects ntfy URLs without matching generic JSON endpoints", () => {
    assert.equal(
      isNtfyWebhookUrl("http://ntfy.observability.svc.cluster.local/store-relay?auth=abc"),
      true,
    );
    assert.equal(isNtfyWebhookUrl("https://notify.dartus.fr/automate-wx"), true);
    assert.equal(isNtfyWebhookUrl("http://127.0.0.1:8080/store-relay?auth=abc"), true);
    assert.equal(isNtfyWebhookUrl("http://127.0.0.1:12345/webhook"), false);
    assert.equal(isNtfyWebhookUrl("https://discord.com/api/webhooks/123/abc"), false);
    assert.equal(isNtfyWebhookUrl("not-a-url"), false);
  });

  it("encodes non-ASCII ntfy headers with RFC 2047 UTF-8 Base64", () => {
    assert.equal(encodeNtfyHeader("Simple ASCII"), "Simple ASCII");
    assert.equal(encodeNtfyHeader("Line1\nLine2"), "Line1 Line2");
    const encoded = encodeNtfyHeader("Sessions à renouveler");
    assert.ok(encoded.startsWith("=?UTF-8?B?"));
    assert.ok(encoded.endsWith("?="));
    const b64 = encoded.slice("=?UTF-8?B?".length, -2);
    assert.equal(Buffer.from(b64, "base64").toString("utf8"), "Sessions à renouveler");
  });

  it("formats durations and shortens long URLs", () => {
    assert.equal(formatDurationHuman(0), "0s");
    assert.equal(formatDurationHuman(45_200), "45.2s");
    assert.equal(formatDurationHuman(724_093), "12m 4s");
    assert.equal(formatDurationHuman(5_400_000), "1h 30m");
    assert.equal(formatDurationHuman(10_800_000), "3h");

    const longCfUrl = "https://lightnovelworld.net/shadow-slave-chapter-1/?__cf_chl_rt_tk=" + "a".repeat(120);
    assert.equal(formatShortUrl(longCfUrl), "https://lightnovelworld.net/shadow-slave-chapter-1/");
    assert.equal(formatShortUrl("https://example.com/short"), "https://example.com/short");
  });

  it("sends native ntfy headers/markdown for ntfy URLs and JSON for generic URLs", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "webhook-test-"));
    const logger = new StructuredLogger({
      runId: "run-test-webhook",
      level: "info",
      artifactsDir: tmpDir,
    });
    let lastHeaders: http.IncomingHttpHeaders = {};
    let lastBody = "";
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += String(chunk);
      });
      req.on("end", () => {
        lastHeaders = req.headers;
        lastBody = body;
        res.writeHead(200);
        res.end("ok");
      });
    });

    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as AddressInfo).port;

      await sendInterventionWebhook(
        `http://127.0.0.1:${port}/webhook`,
        {
          event: "HUMAN_INTERVENTION_REQUIRED",
          run_id: "run-test-webhook",
          reason: "title:Just a moment...",
          url: "https://example.com/page",
          remote_ui_url: "https://vnc.dartus.fr/vnc.html?autoconnect=true",
          timeout_ms: 10_800_000,
          timestamp: "2027-01-01T10:00:00.000Z",
        },
        logger,
      );
      assert.equal(lastHeaders["content-type"], "application/json");
      const parsed = JSON.parse(lastBody) as { event: string };
      assert.equal(parsed.event, "HUMAN_INTERVENTION_REQUIRED");

      await sendInterventionWebhook(
        `http://127.0.0.1:${port}/store-relay?auth=test`,
        {
          event: "HUMAN_INTERVENTION_REQUIRED",
          run_id: "run-test-webhook",
          reason: "title:Just a moment...",
          url: "https://lightnovelworld.net/shadow-slave-chapter-1/?__cf_chl_rt_tk=" + "x".repeat(120),
          remote_ui_url: "https://vnc.dartus.fr/vnc.html?autoconnect=true",
          timeout_ms: 10_800_000,
          timestamp: "2027-01-01T10:00:00.000Z",
        },
        logger,
      );
      assert.ok(String(lastHeaders["content-type"]).startsWith("text/plain"));
      assert.equal(lastHeaders.title, "Intervention humaine requise");
      assert.equal(lastHeaders.priority, "high");
      assert.equal(lastHeaders.tags, "warning,robot");
      assert.equal(lastHeaders.markdown, "yes");
      assert.equal(lastHeaders.click, "https://vnc.dartus.fr/vnc.html?autoconnect=true");
      assert.equal(
        lastHeaders.actions,
        "view, Ouvrir noVNC, https://vnc.dartus.fr/vnc.html?autoconnect=true, clear=true",
      );
      assert.ok(lastBody.includes("**Raison** : `title:Just a moment...`"));
      assert.ok(lastBody.includes("**Délai** : 3h"));
      assert.ok(!lastBody.includes("__cf_chl_rt_tk"));
      assert.ok(!lastBody.startsWith("{"));
    } finally {
      server.closeAllConnections?.();
      server.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
