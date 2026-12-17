import { Capacitor, registerPlugin } from "@capacitor/core";

export interface PerfMetricsPluginContract {
  reportFullyDrawn(): Promise<{ reported?: boolean } | void>;
}

const PerfMetrics = registerPlugin<PerfMetricsPluginContract>("PerfMetrics");

let reported = false;

/**
 * Signals Android's `Activity.reportFullyDrawn()` once per page load when running
 * inside the Android Capacitor shell. Safe no-op on web, iOS, and desktop.
 */
export function reportAndroidFullyDrawn(): void {
  if (reported) return;
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== "android") return;
  if (!Capacitor.isPluginAvailable("PerfMetrics")) return;
  reported = true;
  void PerfMetrics.reportFullyDrawn().catch(() => {});
}

/** Tests only: reset the one-shot guard. */
export function resetAndroidFullyDrawnForTests(): void {
  reported = false;
}
