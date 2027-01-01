import {
  isDirectExecution,
  parseSandboxOptions,
  readCliFlag,
  runVncSandbox,
} from "@rdartus/patchright-kit";
import { loadStoreRelayConfig } from "./store/config.js";
import { parseStoreId } from "./store/stores.js";

function printHelp(): void {
  process.stdout.write(`Usage: vnc-sandbox [options]

Interactive headful + noVNC sandbox for testing browser behavior and recording
reproducible Patchright traces (works for store-relay AND external URLs like Wuxiaworld).

Options:
  --url <url>            Initial URL to open (overrides --target)
  --target <store>       Resolve initial URL from store-relay config: odysseus | planet | goat
  --timeout <dur>        Session timeout (e.g. 30m, 2h, 0s for unlimited; default: 30m)
  --isolated             Use an ephemeral temporary profile (disables cookie loading by default)
  --load-cookies         Load session cookies into the sandbox (default: !isolated)
  --no-load-cookies      Skip loading session cookies
  --save-cookies         Persist cookies back to SESSION_COOKIES_FILE on exit
  --fingerprint          Run full fingerprint audit at startup & save fingerprint.json
  --sannysoft            Run bot.sannysoft.com audit at startup
  --pure                 Zero DOM injection mode (disables action recorder & trace unless --trace)
  --record-actions       Record clicks/fills/keys to repro.patchright.ts (default: !pure)
  --no-record-actions    Disable DOM action recorder
  --trace                Save Playwright trace.zip on exit (default: !pure)
  --no-trace             Disable Playwright tracing
  --log-all-network      Record all resource types in network.jsonl (default: doc/xhr/fetch/ws/errors)
  --snapshot-on-nav      Capture PNG + DOM + ARIA snapshot on every main-frame navigation
  --locale <loc>         Override browser locale (e.g. fr-FR, en-US)
  --timezone <tz>        Override timezone (e.g. Europe/Paris)
  --help, -h             Show this help message

Interactive TTY commands (or send SIGUSR1 to capture a snapshot in Docker/Kubernetes):
  s | snapshot           Capture PNG + DOM + ARIA + CDP A11y bundle
  f | fingerprint        Run fingerprint audit & print report
  c | cookies            Save cookies to SESSION_COOKIES_FILE
  g <url>                Navigate active tab to URL
  r | repro              Flush repro.patchright.ts now
  q | quit               Close browser and exit cleanly
`);
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const sandbox = parseSandboxOptions(argv, process.env);
  if (sandbox.help) {
    printHelp();
    return;
  }

  const config = await loadStoreRelayConfig(process.env, {
    requireCredentials: false,
    requireTargetStoreUrl: false,
  });

  if (!sandbox.url) {
    const rawTarget =
      readCliFlag(argv, "--target") || process.env.SANDBOX_TARGET?.trim();
    if (rawTarget) {
      const storeId = parseStoreId(rawTarget);
      const storeUrl = config.stores[storeId].url;
      if (!storeUrl) {
        throw new Error(
          `No URL configured for target "${storeId}". Pass --url=<https://...> or configure store URL.`,
        );
      }
      sandbox.url = storeUrl;
    }
  }

  const result = await runVncSandbox({
    runtime: config,
    sandbox,
    appName: "store-relay",
    secrets: [
      config.login,
      config.password,
      config.totpSecret,
      config.stores.odysseus.login,
      config.stores.odysseus.password,
      config.stores.odysseus.totpSecret,
      config.stores.planet.login,
      config.stores.planet.password,
      config.stores.planet.totpSecret,
      config.stores.goat.login,
      config.stores.goat.password,
      config.stores.goat.totpSecret,
      process.env.USER_WX,
      process.env.PASSWORD_WX,
    ],
  });

  process.stdout.write(
    `\nSandbox artifacts saved to ${result.runDir}\n` +
      `  events      : ${result.eventsFile}\n` +
      `  network     : ${result.networkFile} (${result.networkEntries} entries)\n` +
      (result.reproFile
        ? `  repro       : ${result.reproFile} (${result.actionsRecorded} actions)\n`
        : "") +
      (result.fingerprintFile ? `  fingerprint : ${result.fingerprintFile}\n` : "") +
      (result.traceFile ? `  trace       : ${result.traceFile}\n` : ""),
  );
}

if (isDirectExecution(import.meta.url)) {
  main().catch((error) => {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  });
}
