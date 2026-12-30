import { setTimeout as sleep } from "node:timers/promises";
import type { Locator, Page } from "patchright";
import {
  Humanizer,
  SelectorNotFoundError,
  findFirstVisible,
  isAnyVisible,
  waitForDomStable,
  type ArtifactRefs,
  type DiagnosticsCollector,
  type SelectorChain,
  type StructuredLogger,
} from "@rdartus/patchright-kit";
import type { Birthdate } from "./config.js";
import type { AgeGateSelectors } from "./selectors.js";

export type AgeGateStatus = "NOT_PRESENT" | "BYPASSED" | "FAILED";

export interface AgeGateResult {
  detected: boolean;
  bypassed: boolean;
  status: AgeGateStatus;
  reason: string;
  artifacts?: ArtifactRefs;
}

export interface HandleAgeGateOptions {
  birthdate: Birthdate;
  selectors: AgeGateSelectors;
  logger: StructuredLogger;
  diagnostics?: DiagnosticsCollector;
  humanizer?: Humanizer;
  gameTitle?: string;
  detectTimeoutMs?: number;
}

const MONTH_NAME_PATTERNS: Record<number, string> = {
  1: "janvier|janv\\.?|january|jan\\.?",
  2: "f[eé]vrier|f[eé]vr?\\.?|february|feb\\.?",
  3: "mars|march|mar\\.?",
  4: "avril|avr\\.?|april|apr\\.?",
  5: "mai|may",
  6: "juin|june|jun\\.?",
  7: "juillet|juil\\.?|july|jul\\.?",
  8: "ao[uû]t|august|aug\\.?",
  9: "septembre|sept?\\.?|september",
  10: "octobre|oct\\.?|october",
  11: "novembre|nov\\.?|november",
  12: "d[eé]cembre|d[eé]c\\.?|december|dec\\.?",
};

const OPTION_SELECTOR =
  "[role='listbox'] [role='option'], [data-floating-ui-portal] [role='option']";

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48) || "game"
  );
}

export function buildDayMatchRegex(day: number): RegExp {
  return new RegExp(`^0?${day}$`);
}

export function buildMonthMatchRegex(month: number): RegExp {
  const names = MONTH_NAME_PATTERNS[month];
  if (!names) {
    throw new Error(`Invalid month number: ${month}`);
  }
  return new RegExp(`^(?:0?${month}|${names})$`, "i");
}

export function buildYearMatchRegex(year: number): RegExp {
  return new RegExp(`^${year}$`);
}

async function waitForListboxOptions(
  page: Page,
  timeoutMs = 2_500,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const count = await page
      .locator(OPTION_SELECTOR)
      .count()
      .catch(() => 0);
    if (count > 0) {
      return true;
    }
    await sleep(100);
  }
  return false;
}

async function waitForListboxClosed(
  page: Page,
  combobox: Locator,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const expanded = await combobox
      .getAttribute("aria-expanded")
      .catch(() => null);
    const openCount = await page
      .locator(OPTION_SELECTOR)
      .count()
      .catch(() => 0);
    if (expanded === "false" || openCount === 0) {
      return;
    }
    await sleep(80);
  }
}

async function fillComboboxField(
  page: Page,
  combobox: Locator,
  matcher: RegExp,
  fieldLabel: string,
  humanizer: Humanizer,
): Promise<void> {
  await humanizer.click(page, combobox);
  let opened = await waitForListboxOptions(page, 1_500);

  if (!opened) {
    await combobox.click().catch(() => undefined);
    opened = await waitForListboxOptions(page, 1_500);
  }
  if (!opened) {
    await combobox.focus().catch(() => undefined);
    await page.keyboard.press("ArrowDown").catch(() => undefined);
    opened = await waitForListboxOptions(page, 2_000);
  }
  if (!opened) {
    throw new Error(`Combobox listbox did not open for ${fieldLabel}`);
  }

  const options = page.locator(OPTION_SELECTOR);
  const texts = await options.evaluateAll((els) =>
    els.map((el) =>
      ((el as HTMLElement).innerText ?? el.textContent ?? "").trim(),
    ),
  );

  const matchIndex = texts.findIndex((text) => matcher.test(text));
  if (matchIndex === -1) {
    throw new Error(
      `No matching option for ${fieldLabel} (${matcher.source}) among ${texts.length} option(s)`,
    );
  }

  const targetOption = options.nth(matchIndex);
  await targetOption.scrollIntoViewIfNeeded();
  await humanizer.delay(80, 180);

  await humanizer.click(page, targetOption);
  await waitForListboxClosed(page, combobox, 1_000);

  const stillExpanded = await combobox
    .getAttribute("aria-expanded")
    .catch(() => null);
  if (stillExpanded === "true") {
    await targetOption.click().catch(() => undefined);
    await waitForListboxClosed(page, combobox, 1_500);
  }
}

async function fillSelectField(
  select: Locator,
  matcher: RegExp,
  fieldLabel: string,
): Promise<void> {
  const options = await select.evaluate((el) => {
    const htmlSelect = el as HTMLSelectElement;
    return Array.from(htmlSelect.options).map((opt) => ({
      value: opt.value,
      label: (opt.textContent ?? "").trim(),
    }));
  });

  const match = options.find(
    (opt) => matcher.test(opt.label) || matcher.test(opt.value.trim()),
  );
  if (!match) {
    throw new Error(
      `No matching <option> for ${fieldLabel} (${matcher.source}) among ${options.length} option(s)`,
    );
  }

  await select.selectOption(match.value);
}

async function fillDateField(
  page: Page,
  chain: SelectorChain,
  matcher: RegExp,
  paddedValue: string,
  fieldLabel: string,
  humanizer: Humanizer,
): Promise<boolean> {
  let matched: { locator: Locator };
  try {
    matched = await findFirstVisible(page, chain, { timeoutMs: 1_500 });
  } catch (error) {
    if (error instanceof SelectorNotFoundError) {
      return false;
    }
    throw error;
  }

  const meta = await matched.locator.evaluate((el) => ({
    tag: el.tagName.toLowerCase(),
    role: el.getAttribute("role")?.toLowerCase() ?? "",
  }));

  if (meta.role === "combobox") {
    await fillComboboxField(page, matched.locator, matcher, fieldLabel, humanizer);
  } else if (meta.tag === "select") {
    await fillSelectField(matched.locator, matcher, fieldLabel);
  } else {
    await humanizer.type(page, matched.locator, paddedValue);
  }

  return true;
}

async function waitUntilEnabledAndClick(
  page: Page,
  chain: SelectorChain,
  humanizer: Humanizer,
  timeoutMs = 5_000,
): Promise<void> {
  const matched = await findFirstVisible(page, chain, { timeoutMs: 3_000 });
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const disabled = await matched.locator.isDisabled().catch(() => false);
    if (!disabled) {
      await humanizer.click(page, matched.locator);
      return;
    }
    await sleep(150);
  }

  throw new Error(
    `Age gate continue button remained disabled for ${timeoutMs}ms (${matched.selectorText})`,
  );
}

async function waitForGateHidden(
  page: Page,
  gateIndicators: SelectorChain,
  timeoutMs = 10_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const check = await isAnyVisible(page, gateIndicators, 250);
    if (!check.visible) {
      return true;
    }
    await sleep(250);
  }
  return false;
}

/**
 * Detects and bypasses mature-content / age-gate overlays (> 18 years)
 * supporting React Aria + Floating UI comboboxes, native <select>, <input>,
 * single <input type="date">, and button-only confirmation gates.
 */
export async function handleAgeGateIfPresent(
  page: Page,
  options: HandleAgeGateOptions,
): Promise<AgeGateResult> {
  const {
    birthdate,
    selectors,
    logger,
    diagnostics,
    gameTitle,
    detectTimeoutMs = 1_500,
  } = options;
  const humanizer = options.humanizer ?? new Humanizer({ enabled: false });

  const detection = await isAnyVisible(
    page,
    selectors.gateIndicators,
    detectTimeoutMs,
  );
  if (!detection.visible) {
    return {
      detected: false,
      bypassed: false,
      status: "NOT_PRESENT",
      reason: "no_age_gate",
    };
  }

  logger.event({
    step: "AGE_GATE_DETECTED",
    status: "START",
    game_title: gameTitle,
    url: page.url(),
    selector_attempted: detection.selectorText,
    message: `Age gate detected (${detection.selectorText}); entering configured adult birthdate`,
    data: { birthdate_year: birthdate.year },
  });

  try {
    // Path A: single <input type="date">
    let usedSingleDate = false;
    try {
      const singleDate = await findFirstVisible(
        page,
        selectors.singleDateInput,
        { timeoutMs: 400 },
      );
      await singleDate.locator.fill(birthdate.raw);
      usedSingleDate = true;
    } catch (error) {
      if (!(error instanceof SelectorNotFoundError)) {
        throw error;
      }
    }

    // Path B: separate Day / Month / Year fields (combobox, select, or input)
    if (!usedSingleDate) {
      const dayPadded = String(birthdate.day).padStart(2, "0");
      const monthPadded = String(birthdate.month).padStart(2, "0");
      const yearStr = String(birthdate.year);

      const filledDay = await fillDateField(
        page,
        selectors.dayField,
        buildDayMatchRegex(birthdate.day),
        dayPadded,
        "day",
        humanizer,
      );
      if (filledDay) {
        await humanizer.delay(150, 350);
      }

      const filledMonth = await fillDateField(
        page,
        selectors.monthField,
        buildMonthMatchRegex(birthdate.month),
        monthPadded,
        "month",
        humanizer,
      );
      if (filledMonth) {
        await humanizer.delay(150, 350);
      }

      const filledYear = await fillDateField(
        page,
        selectors.yearField,
        buildYearMatchRegex(birthdate.year),
        yearStr,
        "year",
        humanizer,
      );
      if (filledYear) {
        await humanizer.delay(150, 350);
      }

      // Path C (no date fields visible): proceed directly to Continue button.
      if (!filledDay && !filledMonth && !filledYear) {
        logger.debug(
          "AGE_GATE_DETECTED",
          "No date fields found; treating as button-only mature content gate",
          { game_title: gameTitle, url: page.url() },
        );
      }
    }

    await waitUntilEnabledAndClick(
      page,
      selectors.continueButton,
      humanizer,
      5_000,
    );

    const hidden = await waitForGateHidden(
      page,
      selectors.gateIndicators,
      10_000,
    );
    await waitForDomStable(page, { logger, settleDelay: 800 });

    if (!hidden) {
      const artifacts = diagnostics
        ? await diagnostics.captureBundle(
            page,
            `age_gate_err_${slugify(gameTitle ?? "game")}`,
          )
        : undefined;
      logger.error("AGE_GATE_FAILED", "Age gate remained visible after submit", {
        game_title: gameTitle,
        url: page.url(),
        error_type: "AgeGateError",
        ...(artifacts ? { artifacts } : {}),
      });
      return {
        detected: true,
        bypassed: false,
        status: "FAILED",
        reason: "gate_remained_visible",
        artifacts,
      };
    }

    logger.event({
      step: "AGE_GATE_PASSED",
      status: "SUCCESS",
      game_title: gameTitle,
      url: page.url(),
      message: "Age gate bypassed successfully",
    });

    return {
      detected: true,
      bypassed: true,
      status: "BYPASSED",
      reason: "age_gate_bypassed",
    };
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    const artifacts = diagnostics
      ? await diagnostics.captureBundle(
          page,
          `age_gate_err_${slugify(gameTitle ?? "game")}`,
        )
      : undefined;
    logger.error("AGE_GATE_FAILED", `Failed to bypass age gate: ${err.message}`, {
      game_title: gameTitle,
      url: page.url(),
      error_type: err.name,
      ...(artifacts ? { artifacts } : {}),
    });
    return {
      detected: true,
      bypassed: false,
      status: "FAILED",
      reason: err.message,
      artifacts,
    };
  }
}
