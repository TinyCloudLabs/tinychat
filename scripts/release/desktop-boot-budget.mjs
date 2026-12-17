#!/usr/bin/env node
/**
 * Desktop boot performance summarizer & budget evaluator (0.8 / B1-B8).
 * Usage:
 *   node scripts/release/desktop-boot-budget.mjs --budgets scripts/release/desktop-boot-budgets.json \
 *     [--cold cold.jsonl] [--warm warm.jsonl] [--blackhole blackhole.jsonl] \
 *     [--release-check-log launch.log] [--replica-ms 12.4] [--baseline baseline.json] \
 *     [--report-only] [--out summary.json] [--summary-md summary.md]
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const EXO_MARK_NAMES = [
  "exo:boot",
  "exo:engine-ready",
  "exo:session-settled",
  "exo:shell-paint",
  "exo:feed-first-paint",
  "exo:feed-fresh-paint",
];

function percentile(values, p) {
  const valid = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const idx = (valid.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.min(lo + 1, valid.length - 1);
  const out = valid[lo] + (valid[hi] - valid[lo]) * (idx - lo);
  return Math.round(out * 100) / 100;
}

function summarizeSeries(values) {
  const valid = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  return {
    count: valid.length,
    min: Math.round(valid[0] * 100) / 100,
    median: percentile(valid, 0.5),
    p90: percentile(valid, 0.9),
    max: Math.round(valid[valid.length - 1] * 100) / 100,
  };
}

export function parseProbeJsonl(text) {
  const rows = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let spawnWallMs = null;
    let probe = null;
    if (line.startsWith("{")) {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed.probe === "object") {
        spawnWallMs = typeof parsed.spawnWallMs === "number" ? parsed.spawnWallMs : null;
        probe = parsed.probe;
      } else {
        probe = parsed;
      }
    } else {
      const space = line.indexOf(" ");
      if (space > 0) {
        const prefixNum = Number(line.slice(0, space));
        const parsed = JSON.parse(line.slice(space + 1));
        if (Number.isFinite(prefixNum)) spawnWallMs = prefixNum;
        probe = parsed;
      }
    }
    if (!probe || typeof probe !== "object" || probe.error) continue;
    const fc = probe.first_content ?? null;
    const tg = probe.target ?? null;
    const last = probe.last ?? null;
    const baseWall = spawnWallMs ?? (typeof probe.run_wall === "number" ? probe.run_wall : null);
    const timeOrigin = typeof fc?.timeOrigin === "number"
      ? fc.timeOrigin
      : (typeof last?.timeOrigin === "number" ? last.timeOrigin : null);
    const marks = (tg?.marks && typeof tg.marks === "object")
      ? tg.marks
      : (last?.marks && typeof last.marks === "object" ? last.marks : {});

    const row = {
      spawnWallMs: baseWall,
      runWallMs: baseWall !== null && typeof probe.run_wall === "number" ? probe.run_wall - baseWall : null,
      builtWallMs: baseWall !== null && typeof probe.built_wall === "number" ? probe.built_wall - baseWall : null,
      windowWallMs: baseWall !== null && typeof probe.window_wall === "number" ? probe.window_wall - baseWall : null,
      navStartMs: baseWall !== null && timeOrigin !== null ? timeOrigin - baseWall : null,
      dclMs: baseWall !== null && timeOrigin !== null && typeof last?.dcl === "number"
        ? (timeOrigin + last.dcl) - baseWall
        : null,
      fcpMs: baseWall !== null && typeof last?.timeOrigin === "number" && typeof last?.fcp === "number"
        ? (last.timeOrigin + last.fcp) - baseWall
        : null,
      navToFirstTextMs: typeof fc?.wall === "number" && typeof fc?.timeOrigin === "number"
        ? fc.wall - fc.timeOrigin
        : null,
      spawnToFirstContentMs: baseWall !== null && typeof fc?.wall === "number" ? fc.wall - baseWall : null,
      spawnToTargetMs: baseWall !== null && typeof tg?.wall === "number" ? tg.wall - baseWall : null,
      nonAppResources: typeof last?.nonAppResources === "number" ? last.nonAppResources : null,
      nonAppResourcesBeforeFeed: typeof last?.nonAppResourcesBeforeFeed === "number"
        ? last.nonAppResourcesBeforeFeed
        : null,
      exoMarks: {},
    };

    for (const markName of EXO_MARK_NAMES) {
      const entry = marks?.[markName];
      if (entry && typeof entry.startTime === "number") {
        row.exoMarks[markName] = {
          startTimeMs: entry.startTime,
          fromSpawnMs: baseWall !== null && timeOrigin !== null
            ? (timeOrigin + entry.startTime) - baseWall
            : null,
          ...(entry.detail ? { detail: entry.detail } : {}),
        };
      }
    }
    rows.push(row);
  }
  return rows;
}

export function summarizeMode(rows) {
  const fields = [
    "runWallMs",
    "builtWallMs",
    "windowWallMs",
    "navStartMs",
    "dclMs",
    "fcpMs",
    "navToFirstTextMs",
    "spawnToFirstContentMs",
    "spawnToTargetMs",
    "nonAppResources",
    "nonAppResourcesBeforeFeed",
  ];
  const summary = { runs: rows.length, milestones: {}, exoMarks: {} };
  for (const field of fields) {
    const stats = summarizeSeries(rows.map((r) => r[field]));
    if (stats) summary.milestones[field] = stats;
  }
  for (const markName of EXO_MARK_NAMES) {
    const fromNav = summarizeSeries(rows.map((r) => r.exoMarks[markName]?.startTimeMs));
    const fromSpawn = summarizeSeries(rows.map((r) => r.exoMarks[markName]?.fromSpawnMs));
    if (fromNav || fromSpawn) {
      summary.exoMarks[markName] = {
        ...(fromNav ? { fromNav } : {}),
        ...(fromSpawn ? { fromSpawn } : {}),
      };
    }
  }
  return summary;
}

export function parseReleaseVersionLineSeconds(logText) {
  if (!logText) return null;
  const match = /launch_to_version_line_s=(\d+(?:\.\d+)?)/.exec(logText);
  return match ? Number(match[1]) : null;
}

function readMetricFromSummary(summary, key) {
  if (!summary || typeof summary !== "object") return null;
  const direct = summary.metrics?.[key];
  if (typeof direct === "number" && Number.isFinite(direct)) return direct;
  return null;
}

export function evaluateDesktopBudgets({
  modes = {},
  releaseVersionLineS = null,
  replicaOpenList717Ms = null,
  budgets,
  baseline,
  reportOnly = false,
}) {
  const cold = modes.cold ?? null;
  const warm = modes.warm ?? null;
  const blackhole = modes.blackhole ?? null;

  const coldFeedFromSpawnP90 = cold?.exoMarks?.["exo:feed-first-paint"]?.fromSpawn?.p90 ?? null;
  const blackholeFeedFromSpawnP90 = blackhole?.exoMarks?.["exo:feed-first-paint"]?.fromSpawn?.p90 ?? null;

  const measured = {
    "mac.signedOutFcpMs": cold?.milestones?.fcpMs?.p90 ?? cold?.milestones?.spawnToFirstContentMs?.p90 ?? null,
    "mac.navToFirstTextMs": cold?.milestones?.navToFirstTextMs?.median ?? null,
    "mac.coldToTargetMs": cold?.milestones?.spawnToTargetMs?.p90 ?? coldFeedFromSpawnP90 ?? cold?.milestones?.spawnToFirstContentMs?.p90 ?? null,
    "mac.warmToTargetMs": warm?.milestones?.spawnToTargetMs?.p90 ?? warm?.exoMarks?.["exo:feed-first-paint"]?.fromSpawn?.p90 ?? warm?.milestones?.spawnToFirstContentMs?.p90 ?? null,
    "mac.blackholeToFeedMs": blackholeFeedFromSpawnP90 ?? blackhole?.milestones?.spawnToTargetMs?.p90 ?? blackhole?.milestones?.spawnToFirstContentMs?.p90 ?? null,
    "mac.networkBeforeFeed": blackhole?.milestones?.nonAppResourcesBeforeFeed?.max
      ?? cold?.milestones?.nonAppResourcesBeforeFeed?.max
      ?? null,
    "mac.releaseVersionLineS": releaseVersionLineS,
    "mac.replicaOpenList717Ms": replicaOpenList717Ms,
  };

  const warnMult = budgets.regression?.warnMultiplier ?? 1.2;
  const failMult = budgets.regression?.failMultiplier ?? 1.35;
  const minDelta = budgets.regression?.minDeltaMs ?? 150;

  const rows = [];
  let failed = false;

  for (const [metric, spec] of Object.entries(budgets.metrics ?? {})) {
    if (!metric.startsWith("mac.")) continue;
    const value = measured[metric] ?? null;
    const base = readMetricFromSummary(baseline, metric);
    const isHard = Boolean(spec.hard);
    const isReportOnly = !isHard && (Boolean(reportOnly) || Boolean(spec.reportOnly));

    if (value === null) {
      const status = isHard ? "FAIL" : "SKIP";
      if (status === "FAIL") failed = true;
      rows.push({
        metric,
        value: null,
        max: spec.max,
        baseline: base,
        unit: spec.unit,
        hard: isHard,
        status,
        note: isHard ? "missing required hard metric" : "not measured in this run",
      });
      continue;
    }

    let status = "PASS";
    const notes = [];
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

    if (base !== null && base > 0 && spec.unit === "ms") {
      const ratio = value / base;
      const delta = value - base;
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
      baseline: base,
      unit: spec.unit,
      hard: isHard,
      status,
      note: notes.join("; ") || "ok",
    });
  }

  const mdLines = ["### Desktop Boot Performance", ""];
  for (const [modeName, modeSummary] of Object.entries(modes)) {
    if (!modeSummary) continue;
    mdLines.push(`#### ${modeName} (n=${modeSummary.runs})`, "");
    mdLines.push("| Milestone | Median | p90 | Min | Max |", "|---|---:|---:|---:|---:|");
    for (const [key, stats] of Object.entries(modeSummary.milestones)) {
      mdLines.push(`| \`${key}\` | ${stats.median} | ${stats.p90} | ${stats.min} | ${stats.max} |`);
    }
    for (const [markName, markStats] of Object.entries(modeSummary.exoMarks)) {
      const s = markStats.fromSpawn ?? markStats.fromNav;
      if (!s) continue;
      mdLines.push(`| \`${markName}\` | ${s.median} | ${s.p90} | ${s.min} | ${s.max} |`);
    }
    mdLines.push("");
  }

  mdLines.push("| Metric | Measured | Budget | Baseline | Mode | Status | Notes |", "|---|---:|---:|---:|---|---|---|");
  for (const row of rows) {
    const valStr = row.value === null ? "n/a" : `${row.value} ${row.unit}`;
    const budgetStr = `<= ${row.max} ${row.unit}`;
    const baseStr = row.baseline === null ? "—" : `${row.baseline} ${row.unit}`;
    const modeStr = row.hard ? "hard" : (reportOnly || budgets.metrics[row.metric]?.reportOnly ? "report-only" : "gated");
    mdLines.push(`| \`${row.metric}\` | ${valStr} | ${budgetStr} | ${baseStr} | ${modeStr} | ${row.status} | ${row.note} |`);
  }
  mdLines.push("");

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    modes,
    metrics: measured,
    rows,
    failed,
    markdown: mdLines.join("\n"),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({
    options: {
      budgets: { type: "string" },
      cold: { type: "string" },
      warm: { type: "string" },
      blackhole: { type: "string" },
      "release-check-log": { type: "string" },
      "replica-ms": { type: "string" },
      baseline: { type: "string" },
      "report-only": { type: "boolean", default: false },
      out: { type: "string" },
      "summary-md": { type: "string" },
    },
  });

  if (!values.budgets) {
    console.error("Usage: desktop-boot-budget.mjs --budgets <path> [--cold <jsonl>] [--warm <jsonl>] [--blackhole <jsonl>] [--release-check-log <path>] [--replica-ms <n>] [--baseline <json>] [--report-only] [--out <json>] [--summary-md <md>]");
    process.exit(2);
  }

  const budgets = JSON.parse(readFileSync(path.resolve(values.budgets), "utf8"));
  const baseline = values.baseline ? JSON.parse(readFileSync(path.resolve(values.baseline), "utf8")) : undefined;
  const modes = {};
  for (const [name, p] of [["cold", values.cold], ["warm", values.warm], ["blackhole", values.blackhole]]) {
    if (!p) continue;
    modes[name] = summarizeMode(parseProbeJsonl(readFileSync(path.resolve(p), "utf8")));
  }
  const releaseVersionLineS = values["release-check-log"]
    ? parseReleaseVersionLineSeconds(readFileSync(path.resolve(values["release-check-log"]), "utf8"))
    : null;
  const replicaOpenList717Ms = values["replica-ms"] !== undefined ? Number(values["replica-ms"]) : null;

  const result = evaluateDesktopBudgets({
    modes,
    releaseVersionLineS,
    replicaOpenList717Ms: Number.isFinite(replicaOpenList717Ms) ? replicaOpenList717Ms : null,
    budgets,
    baseline,
    reportOnly: Boolean(values["report-only"]),
  });

  if (values.out) {
    writeFileSync(path.resolve(values.out), JSON.stringify(result, null, 2) + "\n");
  }
  if (values["summary-md"]) {
    writeFileSync(path.resolve(values["summary-md"]), result.markdown);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, result.markdown + "\n");
  }
  process.stdout.write(result.markdown);
  if (result.failed) process.exit(1);
}
