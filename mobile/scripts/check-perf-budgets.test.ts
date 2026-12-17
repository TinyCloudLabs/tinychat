import { expect, test } from "bun:test";
import { evaluatePerfBudgets, type BudgetsConfig } from "./check-perf-budgets";

const budgets: BudgetsConfig = {
  schemaVersion: 1,
  regression: { warnMultiplier: 1.2, failMultiplier: 1.35, minDeltaMs: 150 },
  metrics: {
    "android.rendererCrashes": { max: 0, unit: "count", hard: true },
    "android.coldToFeedMs": { max: 2500, unit: "ms", reportOnly: true },
    "ios.coldToFeedMs": { max: 2000, unit: "ms" },
  },
};

test("hard gates fail even when reportOnly is enabled", () => {
  const result = evaluatePerfBudgets(
    "android",
    { metrics: { "android.rendererCrashes": 1, "android.coldToFeedMs": 3200 } },
    budgets,
    { reportOnly: true },
  );
  expect(result.failed).toBe(true);
  expect(result.rows.find((row) => row.metric === "android.rendererCrashes")?.status).toBe("FAIL");
  expect(result.rows.find((row) => row.metric === "android.coldToFeedMs")?.status).toBe("REPORT_ONLY");
});

test("missing hard metric fails closed", () => {
  const result = evaluatePerfBudgets("android", { metrics: {} }, budgets, { reportOnly: true });
  expect(result.failed).toBe(true);
  expect(result.rows.find((row) => row.metric === "android.rendererCrashes")?.status).toBe("FAIL");
  expect(result.rows.find((row) => row.metric === "android.coldToFeedMs")?.status).toBe("SKIP");
});

test("regression check warns above 1.2x and fails above 1.35x with >150ms delta when gated", () => {
  const warn = evaluatePerfBudgets(
    "ios",
    { metrics: { "ios.coldToFeedMs": 1250 } },
    budgets,
    { baseline: { metrics: { "ios.coldToFeedMs": 1000 } } },
  );
  expect(warn.failed).toBe(false);
  expect(warn.rows[0]?.status).toBe("WARN");

  const fail = evaluatePerfBudgets(
    "ios",
    { metrics: { "ios.coldToFeedMs": 1500 } },
    budgets,
    { baseline: { metrics: { "ios.coldToFeedMs": 1000 } } },
  );
  expect(fail.failed).toBe(true);
  expect(fail.rows[0]?.status).toBe("FAIL");
});
