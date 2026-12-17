#!/usr/bin/env bun
/**
 * Unified mobile performance budget & regression gate checker.
 * Usage: bun mobile/scripts/check-perf-budgets.ts <ios|android> <perf.json> <budgets.json> [--baseline <baseline.json>] [--report-only]
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

export type Platform = "ios" | "android";

export interface BudgetSpec {
  max: number;
  unit: string;
  hard?: boolean;
  reportOnly?: boolean;
  description?: string;
}

export interface BudgetsConfig {
  schemaVersion: number;
  regression?: {
    warnMultiplier?: number;
    failMultiplier?: number;
    minDeltaMs?: number;
  };
  metrics: Record<string, BudgetSpec>;
}

export interface PerfOutput {
  metrics?: Record<string, number | null | undefined>;
  [key: string]: unknown;
}

export interface CheckRow {
  metric: string;
  value: number | null;
  max: number;
  baseline: number | null;
  unit: string;
  hard: boolean;
  status: "PASS" | "WARN" | "REPORT_ONLY" | "FAIL" | "SKIP";
  note: string;
}

export interface EvaluationResult {
  platform: Platform;
  rows: CheckRow[];
  failed: boolean;
  markdown: string;
}

function readMetric(data: PerfOutput | undefined, key: string): number | null {
  if (!data) return null;
  const fromMap = data.metrics?.[key];
  if (typeof fromMap === "number" && Number.isFinite(fromMap)) return fromMap;
  const shortKey = key.includes(".") ? key.slice(key.indexOf(".") + 1) : key;
  const direct = data[shortKey];
  if (typeof direct === "number" && Number.isFinite(direct)) return direct;
  return null;
}

export function evaluatePerfBudgets(
  platform: Platform,
  perf: PerfOutput,
  budgets: BudgetsConfig,
  options: { baseline?: PerfOutput; reportOnly?: boolean } = {},
): EvaluationResult {
  const warnMult = budgets.regression?.warnMultiplier ?? 1.2;
  const failMult = budgets.regression?.failMultiplier ?? 1.35;
  const minDelta = budgets.regression?.minDeltaMs ?? 150;
  const rows: CheckRow[] = [];
  let failed = false;

  for (const [metric, spec] of Object.entries(budgets.metrics)) {
    if (!metric.startsWith(`${platform}.`)) continue;
    const value = readMetric(perf, metric);
    const baseline = readMetric(options.baseline, metric);
    const isHard = Boolean(spec.hard);
    const isReportOnly = !isHard && (Boolean(options.reportOnly) || Boolean(spec.reportOnly));

    if (value === null) {
      const status = isHard ? "FAIL" : "SKIP";
      if (status === "FAIL") failed = true;
      rows.push({
        metric,
        value: null,
        max: spec.max,
        baseline,
        unit: spec.unit,
        hard: isHard,
        status,
        note: isHard ? "missing required hard metric" : "not measured in this run",
      });
      continue;
    }

    let status: CheckRow["status"] = "PASS";
    const notes: string[] = [];

    if (value > spec.max) {
      if (isReportOnly) {
        status = "REPORT_ONLY";
        notes.push(`above target (${value} > ${spec.max})`);
      } else {
        status = "FAIL";
        failed = true;
        notes.push(`exceeded budget (${value} > ${spec.max})`);
      }
    }

    if (baseline !== null && baseline > 0 && spec.unit === "ms") {
      const ratio = value / baseline;
      const delta = value - baseline;
      if (ratio > failMult && delta > minDelta) {
        if (isReportOnly) {
          if (status === "PASS") status = "WARN";
          notes.push(`+${Math.round(delta)} ms vs baseline (${ratio.toFixed(2)}x, report-only)`);
        } else {
          status = "FAIL";
          failed = true;
          notes.push(`regression +${Math.round(delta)} ms vs baseline (${ratio.toFixed(2)}x)`);
        }
      } else if (ratio > warnMult) {
        if (status === "PASS") status = "WARN";
        notes.push(`+${Math.round(delta)} ms vs baseline (${ratio.toFixed(2)}x)`);
      }
    }

    rows.push({
      metric,
      value,
      max: spec.max,
      baseline,
      unit: spec.unit,
      hard: isHard,
      status,
      note: notes.join("; ") || "ok",
    });
  }

  const lines = [
    `### Mobile Performance Budgets (${platform})`,
    "",
    "| Metric | Measured | Budget | Baseline | Mode | Status | Notes |",
    "|---|---:|---:|---:|---|---|---|",
    ...rows.map((row) => {
      const measured = row.value === null ? "n/a" : `${row.value} ${row.unit}`;
      const budget = `<= ${row.max} ${row.unit}`;
      const base = row.baseline === null ? "—" : `${row.baseline} ${row.unit}`;
      const mode = row.hard ? "hard" : options.reportOnly || budgets.metrics[row.metric]?.reportOnly ? "report-only" : "gated";
      return `| \`${row.metric}\` | ${measured} | ${budget} | ${base} | ${mode} | ${row.status} | ${row.note} |`;
    }),
    "",
  ];

  return { platform, rows, failed, markdown: lines.join("\n") };
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      baseline: { type: "string" },
      "report-only": { type: "boolean", default: false },
    },
  });
  const [platformRaw, perfPath, budgetsPath] = positionals;
  if ((platformRaw !== "ios" && platformRaw !== "android") || !perfPath || !budgetsPath) {
    console.error(
      "Usage: bun mobile/scripts/check-perf-budgets.ts <ios|android> <perf.json> <budgets.json> [--baseline <baseline.json>] [--report-only]",
    );
    process.exit(2);
  }
  const perf = JSON.parse(readFileSync(path.resolve(perfPath), "utf8")) as PerfOutput;
  const budgets = JSON.parse(readFileSync(path.resolve(budgetsPath), "utf8")) as BudgetsConfig;
  const baseline = values.baseline
    ? (JSON.parse(readFileSync(path.resolve(values.baseline), "utf8")) as PerfOutput)
    : undefined;
  const result = evaluatePerfBudgets(platformRaw, perf, budgets, {
    baseline,
    reportOnly: Boolean(values["report-only"]),
  });
  process.stdout.write(result.markdown);
  if (result.failed) process.exit(1);
}
