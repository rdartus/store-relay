import type { ConsoleMessage, Page, Request } from "patchright";
import type { StructuredLogger } from "./logger.js";

/**
 * Attaches structured listeners for browser diagnostics (console, page errors,
 * crashes, failed requests, disconnection). Returns a detach() cleanup function.
 */
export function attachPageEvents(
  page: Page,
  logger: StructuredLogger,
): () => void {
  const onConsole = (message: ConsoleMessage): void => {
    const type = message.type();
    const text = message.text();
    if (type === "error") {
      logger.warn("BROWSER_CONSOLE", text, {
        url: page.url(),
        data: { console_type: type },
      });
    } else {
      logger.debug("BROWSER_CONSOLE", text, {
        url: page.url(),
        data: { console_type: type },
      });
    }
  };

  const onPageError = (error: Error): void => {
    logger.error("BROWSER_PAGEERROR", error.message, {
      url: page.url(),
      error_type: error.name,
    });
  };

  const onCrash = (): void => {
    logger.error("BROWSER_CRASH", "Chromium page crashed", {
      url: page.url(),
    });
  };

  const onClose = (): void => {
    logger.debug("BROWSER_PAGE_CLOSE", "Chromium page closed");
  };

  const onRequestFailed = (request: Request): void => {
    const failure = request.failure()?.errorText ?? "unknown error";
    logger.warn(
      "BROWSER_REQUEST_FAILED",
      `${request.method()} ${request.url()} -> ${failure}`,
      {
        url: request.url(),
        data: { method: request.method(), failure },
      },
    );
  };

  const browser = page.context().browser();
  const onDisconnected = (): void => {
    logger.error("BROWSER_DISCONNECTED", "Chromium browser disconnected");
  };

  page.on("console", onConsole);
  page.on("pageerror", onPageError);
  page.on("crash", onCrash);
  page.on("close", onClose);
  page.on("requestfailed", onRequestFailed);
  browser?.on("disconnected", onDisconnected);

  return () => {
    page.off("console", onConsole);
    page.off("pageerror", onPageError);
    page.off("crash", onCrash);
    page.off("close", onClose);
    page.off("requestfailed", onRequestFailed);
    browser?.off("disconnected", onDisconnected);
  };
}
