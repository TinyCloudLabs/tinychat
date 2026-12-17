import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPerfSummary, median, parseAmStartTime, parseLogcatMetrics } from "./measure.mjs";

test("parseAmStartTime extracts TotalTime and WaitTime", () => {
  const parsed = parseAmStartTime("Starting: Intent { ... }\nStatus: ok\nLaunchState: COLD\nActivity: xyz.tinycloud.home/xyz.tinycloud.exo.MainActivity\nTotalTime: 842\nWaitTime: 851\nComplete\n");
  assert.deepEqual(parsed, { totalTimeMs: 842, waitTimeMs: 851 });
});

test("parseLogcatMetrics extracts Displayed, Fully drawn, and renderer crash count", () => {
  const log = [
    "12-17 12:00:01.000  1000  1000 I ActivityTaskManager: Displayed xyz.tinycloud.home/xyz.tinycloud.exo.MainActivity: +1s240ms",
    "12-17 12:00:01.400  1000  1000 I ActivityTaskManager: Fully drawn xyz.tinycloud.home/xyz.tinycloud.exo.MainActivity: +1s650ms",
    "12-17 12:00:02.000  2000  2000 E chromium: [ERROR:crash] renderer crash detected in CrRendererMain",
  ].join("\n");
  const parsed = parseLogcatMetrics(log);
  assert.equal(parsed.displayedMs, 1240);
  assert.equal(parsed.fullyDrawnMs, 1650);
  assert.equal(parsed.crashCount, 1);
});

test("buildPerfSummary computes medians and carries renderer crash count", () => {
  const summary = buildPerfSummary({
    device: { sdk: "34" },
    coldRuns: [
      { totalTimeMs: 900, fullyDrawnMs: 1400, networkBeforeFeed: 0 },
      { totalTimeMs: 1100, fullyDrawnMs: 1600, networkBeforeFeed: 0 },
      { totalTimeMs: 1000, fullyDrawnMs: 1500, networkBeforeFeed: 0 },
    ],
    warmRuns: [
      { totalTimeMs: 220 },
      { totalTimeMs: 180 },
      { totalTimeMs: 200 },
    ],
    crashes: 0,
  });
  assert.equal(median([900, 1100, 1000]), 1000);
  assert.equal(summary.metrics["android.coldDisplayMs"], 1000);
  assert.equal(summary.metrics["android.warmDisplayMs"], 200);
  assert.equal(summary.metrics["android.coldToFeedMs"], 1500);
  assert.equal(summary.metrics["android.networkBeforeFeed"], 0);
  assert.equal(summary.metrics["android.rendererCrashes"], 0);
});
