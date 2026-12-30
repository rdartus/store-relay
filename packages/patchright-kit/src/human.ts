import { setTimeout as sleep } from "node:timers/promises";
import type { Locator, Page } from "patchright";

export interface Point {
  x: number;
  y: number;
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BezierOptions {
  steps?: number;
  overshoot?: boolean;
  overshootPx?: number;
  rng?: () => number;
}

export interface HumanizerOptions {
  enabled?: boolean;
  rng?: () => number;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Standard normal sample via Box-Muller transform.
 */
export function gaussianRandom(
  mean = 0,
  stdDev = 1,
  rng: () => number = Math.random,
): number {
  let u1 = rng();
  let u2 = rng();
  // Guard against Math.log(0) -> -Infinity
  if (u1 < 1e-7) u1 = 1e-7;
  if (u2 < 1e-7) u2 = 1e-7;
  const z0 = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  return mean + z0 * stdDev;
}

/**
 * Picks a randomized target point strictly inside a bounding box,
 * gracefully handling small elements where width/height <= 2 * preferredPadding.
 */
export function computeSafeTargetPoint(
  box: BoundingBox,
  preferredPadding = 5,
  rng: () => number = Math.random,
): Point {
  const safePadX =
    box.width > preferredPadding * 2 ? preferredPadding : box.width * 0.2;
  const safePadY =
    box.height > preferredPadding * 2 ? preferredPadding : box.height * 0.2;

  const minX = box.x + safePadX;
  const maxX = box.x + box.width - safePadX;
  const minY = box.y + safePadY;
  const maxY = box.y + box.height - safePadY;

  const x = maxX > minX ? minX + rng() * (maxX - minX) : box.x + box.width / 2;
  const y = maxY > minY ? minY + rng() * (maxY - minY) : box.y + box.height / 2;

  return {
    x: clamp(x, box.x, box.x + box.width),
    y: clamp(y, box.y, box.y + box.height),
  };
}

/**
 * Minimum-jerk easing curve on [0, 1] with zero velocity and acceleration
 * at both endpoints (bell-shaped velocity profile).
 */
export function minimumJerk(u: number): number {
  const c = clamp(u, 0, 1);
  return c * c * c * (10 - 15 * c + 6 * c * c);
}

/**
 * Scales pointer trajectory steps using Fitts's law index of difficulty.
 */
export function computeFittsSteps(
  distancePx: number,
  targetSizePx = 40,
  rng: () => number = Math.random,
): number {
  const id = Math.log2(Math.max(1, distancePx) / Math.max(12, targetSizePx) + 1);
  return Math.round(clamp(8 + 6 * id + (rng() - 0.5) * 4, 10, 48));
}

/**
 * Generates cubic Bézier trajectory points between start and end with
 * minimum-jerk velocity pacing and optional smooth overshoot recovery.
 */
export function generateBezierPoints(
  start: Point,
  end: Point,
  options: BezierOptions = {},
): Point[] {
  const rng = options.rng ?? Math.random;
  const steps = Math.max(2, Math.round(options.steps ?? 20));
  const useOvershoot = options.overshoot ?? false;

  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dist = Math.hypot(dx, dy);

  let intermediateEnd = end;
  let overshootMag = 0;
  if (useOvershoot && dist > 30) {
    overshootMag = options.overshootPx ?? clamp(dist * 0.04, 3, 14);
    const ux = dx / dist;
    const uy = dy / dist;
    intermediateEnd = {
      x: end.x + ux * overshootMag,
      y: end.y + uy * overshootMag,
    };
  }

  const cp1x = start.x + (intermediateEnd.x - start.x) * (0.25 + rng() * 0.25);
  const cp1y = start.y + (intermediateEnd.y - start.y) * (0.1 + rng() * 0.4) + (rng() - 0.5) * 80;
  const cp2x = start.x + (intermediateEnd.x - start.x) * (0.55 + rng() * 0.3);
  const cp2y = start.y + (intermediateEnd.y - start.y) * (0.5 + rng() * 0.4) + (rng() - 0.5) * 80;

  const points: Point[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = minimumJerk(i / steps);
    const inv = 1 - t;
    const x =
      inv ** 3 * start.x +
      3 * inv ** 2 * t * cp1x +
      3 * inv * t ** 2 * cp2x +
      t ** 3 * intermediateEnd.x;
    const y =
      inv ** 3 * start.y +
      3 * inv ** 2 * t * cp1y +
      3 * inv * t ** 2 * cp2y +
      t ** 3 * intermediateEnd.y;
    points.push({ x: Math.round(x), y: Math.round(y) });
  }

  if (useOvershoot && dist > 30) {
    const correctionSteps = 4;
    const perpSign = rng() < 0.5 ? -1 : 1;
    const nx = -dy / dist;
    const ny = dx / dist;
    for (let i = 1; i <= correctionSteps; i += 1) {
      const u = i / correctionSteps;
      const t = minimumJerk(u);
      const arc = Math.sin(Math.PI * u) * overshootMag * 0.15 * perpSign;
      points.push({
        x: Math.round(
          intermediateEnd.x + (end.x - intermediateEnd.x) * t + nx * arc,
        ),
        y: Math.round(
          intermediateEnd.y + (end.y - intermediateEnd.y) * t + ny * arc,
        ),
      });
    }
    points[points.length - 1] = { x: Math.round(end.x), y: Math.round(end.y) };
  } else {
    points[points.length - 1] = { x: Math.round(end.x), y: Math.round(end.y) };
  }

  return points;
}

/**
 * Per-page human interaction simulator (generalized from automate-wx:src/furtif.ts).
 * Mouse coordinates are scoped per Page via WeakMap rather than global state.
 */
export class Humanizer {
  readonly enabled: boolean;
  readonly #rng: () => number;
  readonly #mousePositions = new WeakMap<Page, Point>();

  constructor(options: HumanizerOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.#rng = options.rng ?? Math.random;
  }

  async #getViewportSize(
    page: Page,
  ): Promise<{ width: number; height: number } | null> {
    const direct = page.viewportSize();
    if (direct) {
      return direct;
    }
    return page
      .evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
      }))
      .catch(() => null);
  }

  async #getMousePos(page: Page): Promise<Point> {
    const existing = this.#mousePositions.get(page);
    if (existing) {
      return existing;
    }
    const vp = await this.#getViewportSize(page);
    const initial: Point = vp
      ? { x: Math.round(vp.width / 2), y: Math.round(vp.height / 2) }
      : { x: 500, y: 500 };
    this.#mousePositions.set(page, initial);
    return initial;
  }

  async delay(minMs: number, maxMs: number): Promise<void> {
    if (!this.enabled || maxMs <= 0) {
      return;
    }
    const mean = (minMs + maxMs) / 2;
    const stdDev = Math.max(1, (maxMs - minMs) / 4);
    const ms = Math.round(clamp(gaussianRandom(mean, stdDev, this.#rng), minMs, maxMs));
    if (ms > 0) {
      await sleep(ms);
    }
  }

  async scroll(page: Page, totalDeltaY: number): Promise<void> {
    if (!this.enabled || Math.abs(totalDeltaY) < 1) {
      await page.mouse.wheel(0, totalDeltaY);
      return;
    }

    const direction = totalDeltaY < 0 ? -1 : 1;
    let remaining = Math.abs(totalDeltaY);

    while (remaining > 0) {
      const tick = Math.min(
        remaining,
        Math.round(80 + this.#rng() * 60),
      );
      await page.mouse.wheel(0, direction * tick);
      remaining -= tick;
      if (remaining > 0) {
        await this.delay(35, 110);
      }
    }
  }

  async scrollIntoView(page: Page, locator: Locator): Promise<void> {
    if (!this.enabled) {
      await locator.scrollIntoViewIfNeeded();
      return;
    }

    const box = await locator.boundingBox();
    const vp = await this.#getViewportSize(page);

    if (box && vp && (box.y < 0 || box.y + box.height > vp.height)) {
      const targetOffset = box.y - vp.height * 0.4;
      await this.scroll(page, targetOffset);
    }

    await locator.scrollIntoViewIfNeeded();
    await this.delay(60, 180);
  }

  async click(page: Page, locator: Locator): Promise<void> {
    if (!this.enabled) {
      await locator.click();
      return;
    }

    await this.scrollIntoView(page, locator);

    const box = await locator.boundingBox();
    if (!box) {
      await locator.click();
      return;
    }

    const start = await this.#getMousePos(page);
    const target = computeSafeTargetPoint(box, 5, this.#rng);
    const dist = Math.hypot(target.x - start.x, target.y - start.y);
    const steps = computeFittsSteps(
      dist,
      Math.min(box.width, box.height),
      this.#rng,
    );
    const points = generateBezierPoints(start, target, {
      steps,
      overshoot: this.#rng() < 0.45,
      rng: this.#rng,
    });

    const total = points.length;
    for (let i = 0; i < total; i += 1) {
      const point = points[i];
      await page.mouse.move(point.x, point.y);
      const frac = total > 1 ? i / (total - 1) : 0;
      if (frac < 0.2 || frac > 0.8) {
        await this.delay(6, 16);
      } else {
        await this.delay(3, 8);
      }
    }

    this.#mousePositions.set(page, target);
    await this.delay(50, 150);

    await page.mouse.down();
    await this.delay(25, 65);
    await page.mouse.up();
  }

  async type(
    page: Page,
    locator: Locator,
    text: string,
    options: { clearFirst?: boolean } = {},
  ): Promise<void> {
    if (!this.enabled) {
      await locator.fill(text);
      return;
    }

    const clearFirst = options.clearFirst ?? true;
    await this.click(page, locator);

    if (clearFirst) {
      const existing = await locator.inputValue().catch(() => "");
      if (existing.length > 0) {
        await page.keyboard.press("ControlOrMeta+a");
        await this.delay(30, 80);
        await page.keyboard.press("Backspace");
        await this.delay(40, 110);
      }
    }

    for (const char of text) {
      await page.keyboard.type(char);
      await this.delay(35, 115);
      if (this.#rng() < 0.08) {
        await this.delay(80, 200);
      }
    }

    await this.delay(80, 220);
  }

  /**
   * Performs gentle, progressive reading scrolls with randomized pauses to
   * keep page interaction pacing natural without rushing navigation.
   */
  async simulateReading(
    page: Page,
    options: { minDelayMs?: number; maxDelayMs?: number; scrolls?: number } = {},
  ): Promise<void> {
    if (!this.enabled) {
      return;
    }
    const minDelayMs = Math.max(0, options.minDelayMs ?? 350);
    const maxDelayMs = Math.max(minDelayMs, options.maxDelayMs ?? 900);
    const scrolls = Math.max(1, Math.round(options.scrolls ?? 2));

    for (let i = 0; i < scrolls; i += 1) {
      const distance = Math.round(220 + this.#rng() * 340);
      await this.scroll(page, distance).catch(() => undefined);
      await this.delay(minDelayMs, maxDelayMs);
    }
  }
}
