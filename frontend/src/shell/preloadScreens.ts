import { afterFirstPaint } from "../lib/afterFirstPaint";
import { afterFeedFirst } from "../lib/localFirst/requestLanes";

export interface PreloadableScreen {
  preload: () => Promise<unknown>;
}

export interface PreloadScreensOptions {
  isSaveData?: () => boolean;
  waitForFeedFirst?: () => Promise<void>;
  waitForFirstPaint?: (onPaint: () => void) => () => void;
  scheduleIdle?: (onIdle: () => void) => () => void;
}

export function isSaveDataEnabled(
  nav: unknown = typeof navigator !== "undefined" ? navigator : undefined,
): boolean {
  return (nav as { connection?: { saveData?: unknown } } | undefined)?.connection?.saveData === true;
}

function defaultScheduleIdle(onIdle: () => void): () => void {
  if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
    const handle = window.requestIdleCallback(onIdle, { timeout: 1_500 });
    return () => window.cancelIdleCallback?.(handle);
  }
  if (typeof globalThis.requestIdleCallback === "function") {
    const handle = globalThis.requestIdleCallback(onIdle, { timeout: 1_500 });
    return () => globalThis.cancelIdleCallback?.(handle);
  }
  const timer = setTimeout(onIdle, 150);
  return () => clearTimeout(timer);
}

/**
 * Preload secondary tab chunks only after BOTH Feed's first load (`afterFeedFirst`)
 * and initial paint (`afterFirstPaint`), deferred onto an idle callback (or 150ms fallback).
 * Skips preloading when Data Saver (`navigator.connection.saveData`) is enabled.
 */
export function scheduleLazyScreenPreload(
  screens: readonly PreloadableScreen[],
  options: PreloadScreensOptions = {},
): () => void {
  const saveData = (options.isSaveData ?? isSaveDataEnabled)();
  if (saveData || screens.length === 0) return () => {};

  const waitForFeedFirst = options.waitForFeedFirst ?? (() => afterFeedFirst(async () => {}));
  const waitForFirstPaint = options.waitForFirstPaint ?? ((cb) => afterFirstPaint(cb));
  const scheduleIdle = options.scheduleIdle ?? defaultScheduleIdle;

  let cancelled = false;
  let cancelPaint: (() => void) | undefined;
  let cancelIdle: (() => void) | undefined;

  const paintDone = new Promise<void>((resolve) => {
    cancelPaint = waitForFirstPaint(() => resolve());
  });
  const feedDone = waitForFeedFirst().catch(() => {});

  void Promise.all([feedDone, paintDone]).then(() => {
    if (cancelled) return;
    cancelIdle = scheduleIdle(() => {
      if (cancelled) return;
      for (const screen of screens) screen.preload().catch(() => {});
    });
  });

  return () => {
    cancelled = true;
    cancelPaint?.();
    cancelIdle?.();
  };
}
