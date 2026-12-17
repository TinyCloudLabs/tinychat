#!/usr/bin/env node
// Parameterized RTT measurement runner for the web app against a local node + backend stub.
// Emulates 40 ms / 150 ms RTT and offline runs, collecting exo:* marks and endpoint counts (no URLs/tokens).
// Only a throwaway test private key is allowed in --record (never a real account key); it is injected via initScript, never a URL query string.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

const SURFACES = [
  ["feed", "/chat/feed"],
  ["chat", "/chat"],
  ["recording", "/chat/capture"],
  ["library", "/chat/capture/library"],
  ["apps", "/chat/apps"],
  ["connectors", "/chat/connectors"],
  ["settings", "/chat/settings"],
];

const { values } = parseArgs({
  options: {
    base: { type: "string", default: process.env.WEB_MEASURE_BASE || "http://127.0.0.1:4173" },
    record: { type: "string" },
    latency: { type: "string", default: process.env.LATENCY_MS || "40" },
    out: { type: "string", default: path.join(process.env.RUNNER_TEMP || "/tmp", "web-rtt-results.json") },
  },
});

if (!values.record) {
  console.error("Usage: web-rtt-measure.mjs --record <record.json> [--base http://127.0.0.1:4173] [--latency 40] [--out results.json]");
  process.exit(2);
}

const REC = JSON.parse(readFileSync(path.resolve(values.record), "utf8"));
const BASE = values.base.replace(/\/$/, "");
const LATENCY_MS = Number.parseInt(values.latency, 10) || 40;
const BOOT_TEXT = "Opening TinyCloud One";

const INIT = `(() => {
  const s = window.__m = { bootSeen: null, bootGone: null, lastMut: 0, long: [], fcp: null };
  new PerformanceObserver((l) => { for (const e of l.getEntries()) s.long.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: "longtask", buffered: true });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.name === "first-contentful-paint") s.fcp = Math.round(e.startTime); }).observe({ type: "paint", buffered: true });
  const check = () => {
    const t = performance.now();
    s.lastMut = t;
    const has = document.body && document.body.innerText.includes(${JSON.stringify(BOOT_TEXT)});
    if (has && s.bootSeen === null) s.bootSeen = Math.round(t);
    if (!has && s.bootSeen !== null && s.bootGone === null) s.bootGone = Math.round(t);
  };
  new MutationObserver(check).observe(document, { subtree: true, childList: true, characterData: true });
})();`;

async function guard(context, externalHosts) {
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "127.0.0.1" || url.protocol === "data:" || url.protocol === "blob:") return route.continue();
    externalHosts.add(url.origin);
    if (url.hostname === "registry.tinycloud.xyz") {
      const v2 = url.pathname.includes("/v2/") && url.pathname.toLowerCase().includes(REC.address.toLowerCase());
      return new Promise((r) => setTimeout(r, LATENCY_MS)).then(() =>
        route.fulfill(
          v2
            ? { status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: REC.body }
            : { status: 404, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: '{"error":"location record not found"}' },
        ),
      );
    }
    return route.abort("blockedbyclient");
  });
}

async function openSurface(context, surfacePath, label, offline = false) {
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline,
    latency: LATENCY_MS,
    downloadThroughput: 50e6 / 8,
    uploadThroughput: 20e6 / 8,
  });

  const counts = { total: 0, info: 0, nodeKeys: 0, invoke: 0, backend: 0, beforeFeedPaint: 0 };
  const reqTimes = [];
  const t0 = Date.now();
  page.on("request", (req) => {
    counts.total += 1;
    const u = new URL(req.url());
    if (u.port === "18000" || u.port === "18788") {
      reqTimes.push(Date.now() - t0);
      if (u.pathname === "/info") counts.info += 1;
      else if (u.pathname.includes("node-keys")) counts.nodeKeys += 1;
      else if (u.pathname.includes("/invoke")) counts.invoke += 1;
      if (u.port === "18788") counts.backend += 1;
    }
  });

  await page.addInitScript(INIT);
  await page.goto(BASE + surfacePath, { waitUntil: "domcontentloaded" });

  const deadline = Date.now() + 45_000;
  let metrics;
  for (;;) {
    metrics = await page.evaluate(() => ({
      ...window.__m,
      now: performance.now(),
      sw: !!navigator.serviceWorker?.controller,
      nav: performance.getEntriesByType("navigation")[0]?.toJSON(),
      exoMarks: performance
        .getEntriesByType("mark")
        .filter((e) => e.name.startsWith("exo:"))
        .map((e) => ({ name: e.name, startTime: Math.round(e.startTime) })),
    }));
    const ready = metrics.bootSeen === null ? metrics.now > 3000 : metrics.bootGone !== null;
    if ((ready && metrics.now - metrics.lastMut > 1500) || Date.now() > deadline) break;
    await page.waitForTimeout(250);
  }

  const firstPaintMark = metrics.exoMarks.find((m) => m.name === "exo:feed-first-paint")?.startTime ?? null;
  if (firstPaintMark !== null) {
    counts.beforeFeedPaint = reqTimes.filter((t) => t < firstPaintMark).length;
  }
  await page.close();
  return {
    label,
    path: surfacePath,
    domContentLoaded: Math.round(metrics.nav?.domContentLoadedEventEnd ?? 0),
    fcp: metrics.fcp,
    exoMarks: metrics.exoMarks,
    settled: Math.round(metrics.lastMut),
    swControlled: metrics.sw,
    longTasks: {
      count: metrics.long.length,
      maxMs: Math.max(0, ...metrics.long.map((x) => x[1])),
      totalMs: metrics.long.reduce((a, x) => a + x[1], 0),
    },
    counts,
  };
}

const browser = await chromium.launch({ headless: true });
const externalOrigins = new Set();
try {
  const seedCtx = await browser.newContext({ serviceWorkers: "block" });
  await guard(seedCtx, externalOrigins);
  const seedPage = await seedCtx.newPage();
  await seedPage.addInitScript((pk) => {
    window.__EXO_PERF_SEED_PK__ = pk;
  }, REC.pk);
  await seedPage.goto(`${BASE}/seed.html`);
  await seedPage.waitForFunction(() => /SEEDED|SEED_ERROR/.test(document.body.innerText), null, { timeout: 120_000 });
  const seedText = await seedPage.innerText("#out");
  if (!seedText.startsWith("SEEDED")) throw new Error(`Seed failed: ${seedText.slice(0, 120)}`);
  const state = await seedCtx.storageState();
  await seedCtx.close();

  const results = [];
  for (const [label, surfacePath] of SURFACES) {
    const ctx = await browser.newContext({ storageState: state });
    await guard(ctx, externalOrigins);
    const cold = await openSurface(ctx, surfacePath, `${label}:cold`);
    const warmPrime = await ctx.newPage();
    await warmPrime.goto(BASE + surfacePath);
    await warmPrime.waitForTimeout(4000);
    await warmPrime.evaluate(async () => { await navigator.serviceWorker?.ready; });
    await warmPrime.close();
    const warm = await openSurface(ctx, surfacePath, `${label}:warm`);
    await ctx.setOffline(true);
    const offline = await openSurface(ctx, surfacePath, `${label}:offline`, true);
    await ctx.setOffline(false);
    results.push(cold, warm, offline);
    await ctx.close();
  }

  mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
  writeFileSync(
    path.resolve(values.out),
    `${JSON.stringify({ latencyMs: LATENCY_MS, externalOrigins: [...externalOrigins].sort(), results }, null, 2)}\n`,
  );
} finally {
  await browser.close();
}
