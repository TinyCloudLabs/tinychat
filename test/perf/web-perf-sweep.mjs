#!/usr/bin/env node
// Runs the web Feed performance sweep (120/240 mixed, Compact/Expanded) plus held/started 0-network checks.
// Usage: node test/perf/web-perf-sweep.mjs --dist frontend/dist-perf --runs 5 --out /tmp/web-perf [--budgets test/perf/web-perf-budgets.json] [--report-only]
import { createReadStream, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const k = (sorted.length - 1) * p;
  const lo = Math.floor(k);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (k - lo);
}

const { values } = parseArgs({
  options: {
    dist: { type: "string", default: "frontend/dist-perf" },
    runs: { type: "string", default: "5" },
    out: { type: "string", default: path.join(process.env.RUNNER_TEMP || "/tmp", "exo-web-perf") },
    budgets: { type: "string", default: "test/perf/web-perf-budgets.json" },
    "report-only": { type: "boolean", default: false },
  },
});

const distDir = path.resolve(values.dist);
const outDir = path.resolve(values.out);
const runs = Math.max(1, Number.parseInt(values.runs, 10) || 5);
const budgetsDoc = JSON.parse(readFileSync(path.resolve(values.budgets), "utf8"));
const reportOnlyFlag = Boolean(values["report-only"]);

mkdirSync(outDir, { recursive: true });

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  const rel = urlPath === "/" ? "perf-feed.html" : urlPath.replace(/^\/+/, "");
  const full = path.resolve(distDir, rel);
  if (full !== distDir && !full.startsWith(`${distDir}${path.sep}`)) {
    res.writeHead(403).end();
    return;
  }
  try {
    if (!statSync(full).isFile()) {
      res.writeHead(404).end();
      return;
    }
  } catch {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "content-type": MIME[path.extname(full)] || "application/octet-stream" });
  createReadStream(full).pipe(res);
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}),
});

async function runOne(query, { holdExternal = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  let externalRequests = 0;
  try {
    await ctx.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === baseUrl || url.protocol === "data:" || url.protocol === "blob:") {
        return route.continue();
      }
      externalRequests += 1;
      if (holdExternal) return new Promise(() => {});
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
        body: '{"ok":true}',
      });
    });

    const page = await ctx.newPage();
    await page.goto(`${baseUrl}/perf-feed.html?${query}`);
    await page.waitForFunction(() => Boolean(window.__exoPerf?.done), null, { timeout: 120_000 });
    const data = await page.evaluate(() => {
      const perf = window.__exoPerf;
      const firstPaint = perf.exoMarks.find((mark) => mark.name === "exo:feed-first-paint") || null;
      const externalBefore = firstPaint
        ? performance
            .getEntriesByType("resource")
            .filter((entry) => !entry.name.startsWith(location.origin) && !entry.name.startsWith("data:") && !entry.name.startsWith("blob:") && entry.startTime < firstPaint.startTime)
            .length
        : -1;
      const longestTaskMs = Math.max(0, ...perf.longTasks.map((t) => t.duration));
      return {
        firstPaintMs: firstPaint ? firstPaint.startTime : null,
        firstPaintFrom: firstPaint?.detail?.from || null,
        firstCardsMs: Math.round(perf.marks.firstCards - perf.marks.mountStart),
        settledMs: Math.round(perf.marks.settled - perf.marks.mountStart),
        sync1Ms: perf.marks.sync1 != null ? Math.round(perf.marks.sync1) : null,
        longestTaskMs,
        longTaskCount: perf.longTasks.length,
        domNodes: perf.domNodes,
        externalBefore,
      };
    });
    return { ...data, externalRequests };
  } finally {
    await ctx.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
    await ctx.close();
  }
}

try {
  const heldRun = await runOne(
    `mode=device-copy&needs=54&updates=6&mix=mixed&network=immediate&remote=${encodeURIComponent("https://api.tinycloud.invalid/hold")}`,
    { holdExternal: true },
  );
  const startedRun = await runOne(
    `mode=device-copy&needs=54&updates=6&mix=mixed&network=deferred&remote=${encodeURIComponent("https://api.tinycloud.invalid/deferred")}`,
  );

  const scenarios = [
    ["mixed120Compact", "mode=sweep&needs=108&updates=12&mix=mixed&syncs=2&view=compact&network=none"],
    ["mixed120Expanded", "mode=sweep&needs=108&updates=12&mix=mixed&syncs=2&view=expanded&network=none"],
    ["mixed240Compact", "mode=sweep&needs=216&updates=24&mix=mixed&syncs=2&view=compact&network=none"],
  ];

  const sweep = {};
  for (const [name, query] of scenarios) {
    const samples = [];
    for (let i = 0; i < runs; i += 1) samples.push(await runOne(query));
    sweep[name] = {
      runs: samples.length,
      medianFirstPaintMs: Math.round((median(samples.map((s) => s.firstPaintMs)) ?? 0) * 100) / 100,
      p90FirstPaintMs: Math.round((percentile(samples.map((s) => s.firstPaintMs), 0.9) ?? 0) * 100) / 100,
      medianLongestTaskMs: Math.round(median(samples.map((s) => s.longestTaskMs)) ?? 0),
      p90LongestTaskMs: Math.round(percentile(samples.map((s) => s.longestTaskMs), 0.9) ?? 0),
      medianSettledMs: Math.round(median(samples.map((s) => s.settledMs)) ?? 0),
      medianSync1Ms: Math.round(median(samples.map((s) => s.sync1Ms).filter((x) => x !== null)) ?? 0),
      domNodes: samples[0]?.domNodes ?? 0,
    };
  }

  const metrics = {
    "web.fixtureHeldFirstPaintMs": heldRun.firstPaintMs,
    "web.fixtureNetworkBeforeFeed": startedRun.externalBefore,
    "web.sweepMixed120LongestTaskMs": sweep.mixed120Compact.medianLongestTaskMs,
    "web.sweepMixed120FirstPaintMs": sweep.mixed120Compact.medianFirstPaintMs,
    "web.sweepMixed120ExpandedLongestTaskMs": sweep.mixed120Expanded.medianLongestTaskMs,
    "web.sweepMixed240LongestTaskMs": sweep.mixed240Compact.medianLongestTaskMs,
  };

  const checks = [];
  let hardFailed = false;
  let softFailed = false;
  for (const [key, value] of Object.entries(metrics)) {
    const spec = budgetsDoc.metrics[key];
    if (!spec) continue;
    const pass = value !== null && value <= spec.max;
    const enforce = Boolean(spec.hard) || (!reportOnlyFlag && !spec.reportOnly);
    if (!pass) {
      if (spec.hard) hardFailed = true;
      else if (enforce) softFailed = true;
    }
    checks.push({ metric: key, value, max: spec.max, unit: spec.unit, hard: Boolean(spec.hard), status: pass ? "PASS" : enforce ? "FAIL" : "REPORT_ONLY" });
  }

  const output = {
    generatedAt: new Date().toISOString(),
    runs,
    heldRun,
    startedRun,
    sweep,
    metrics,
    checks,
  };
  writeFileSync(path.join(outDir, "web-perf.json"), `${JSON.stringify(output, null, 2)}\n`);

  const lines = [
    "### Web Feed Performance Summary",
    "",
    "| Metric | Value | Budget | Mode | Status |",
    "|---|---:|---:|---|---|",
    ...checks.map((c) => `| \`${c.metric}\` | ${c.value} ${c.unit} | <= ${c.max} ${c.unit} | ${c.hard ? "hard" : "report-only"} | ${c.status} |`),
    "",
  ];
  const md = lines.join("\n");
  writeFileSync(path.join(outDir, "summary.md"), md);
  process.stdout.write(md);

  if (hardFailed || softFailed) process.exitCode = 1;
} finally {
  await browser.close();
  server.close();
}
