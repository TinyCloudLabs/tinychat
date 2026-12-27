#!/usr/bin/env node
// Interleaved same-machine browser comparison, over feed-fixture-server.ts.
// FEED_EVIDENCE=/var/tmp/... node test/perf/feed-benchmark.mjs before=http://127.0.0.1:PORT after=http://127.0.0.1:PORT
// In parts: FEED_ENGINES=chromium,webkit FEED_CPUS=1,4 FEED_COUNTS=60,360 FEED_RUNS=10. Each sample records the machine's load.
import { chromium, webkit } from "playwright";
import { mkdirSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";

const targets = process.argv.slice(2).map((value) => {
  const equal = value.indexOf("=");
  return { label: value.slice(0, equal), url: value.slice(equal + 1).replace(/\/$/, "") };
});
const out = process.env.FEED_EVIDENCE;
if (!out || !targets.length) throw new Error("Supply FEED_EVIDENCE and label=url targets");
mkdirSync(out, { recursive: true });
const runs = Number(process.env.FEED_RUNS ?? 10);
const only = (name, all) => process.env[name]?.split(",") ?? all;
const cpus = only("FEED_CPUS", [1, 4]).map(Number), counts = only("FEED_COUNTS", [60, 360]).map(Number);
const samples = [], failures = [];
const output = path.join(out, `browser-${targets.map((target) => target.label).join("-")}.json`);
for (const [engine, type] of [["chromium", chromium], ["webkit", webkit]]) {
  if (!only("FEED_ENGINES", ["chromium", "webkit"]).includes(engine)) continue;
  let browser;
  try { browser = await type.launch({ headless: true }); }
  catch (error) { writeFileSync(path.join(out, `${engine}-unavailable.txt`), String(error)); continue; }
  try {
    for (const cpu of engine === "chromium" ? cpus : [1]) for (const count of counts) for (let run = 0; run < runs; run++) {
      for (const target of run % 2 ? [...targets].reverse() : targets) {
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        await context.route("**/*", (route) => new URL(route.request().url()).origin === target.url ? route.continue() : route.abort());
        try {
          const page = await context.newPage();
          page.setDefaultTimeout(120_000);
          const errors = [];
          page.on("pageerror", (error) => errors.push(error.message));
          if (engine === "chromium") {
            const cdp = await context.newCDPSession(page);
            await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
          }
          const fixture = `${engine}-${cpu}-${count}-${run}-${Date.now()}`;
          for (const visit of ["first", "repeat"]) {
            const loadStart = loadavg()[0];
            const startedAt = new Date().toISOString();
            await page.goto(`${target.url}/perf-feed.html?store&fixture=${fixture}&mode=sweep&cards=${count}&mix=mixed&syncs=0&view=expanded&network=none`, { waitUntil: "domcontentloaded" });
            await page.waitForFunction(() => window.__exoPerf?.done);
            // The first tap, made while the older cards may still be loading: how long until its panel is on screen.
            const filterMs = await page.evaluate(async () => {
              const button = [...document.querySelectorAll("button")].find((node) => node.textContent.trim() === "Filter");
              const start = performance.now();
              button.click();
              while (!document.querySelector("#home-feed-filters")) await new Promise(requestAnimationFrame);
              const shown = performance.now() - start;
              button.click();
              return shown;
            });
            // Every card is in once the heading counts them all; then let the last render finish.
            await page.waitForFunction((needs) => document.querySelector('[data-stream="needs"] h2')?.textContent.includes(String(needs)), Math.round(count * 0.9));
            await page.waitForTimeout(1500);
            const data = await page.evaluate(() => {
              const p = window.__exoPerf, start = p.marks.mountStart;
              const tasks = p.longTasks.filter((task) => task.start + task.duration > start);
              return {
                firstCardMs: p.marks.firstCards - start,
                firstPaintMs: p.exoMarks.find((mark) => mark.name === "exo:feed-first-paint").startTime - start,
                from: p.exoMarks.find((mark) => mark.name === "exo:feed-first-paint").detail?.from,
                cacheMs: window.__feedFixture.timings.find((item) => item.kind === "cache-unseal")?.duration,
                loadMs: window.__feedFixture.timings.find((item) => item.kind === "store-load")?.duration,
                maxTaskMs: Math.max(0, ...tasks.map((task) => task.duration)),
                blockedMs: tasks.reduce((sum, task) => sum + Math.max(0, task.duration - 50), 0),
                dom: document.getElementsByTagName("*").length,
                heapMB: Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1e6),
                mounted: document.querySelectorAll("li[data-card-key]").length,
              };
            });
            data.filterMs = filterMs;
            if (run === 0 && cpu === 1) {
              for (const [size, viewport] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 390, height: 844 }]]) for (const theme of ["light", "dark"]) {
                await page.setViewportSize(viewport);
                await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark");
                await page.waitForTimeout(300);
                await page.screenshot({ path: path.join(out, `${target.label}-${engine}-${count}-${visit}-${size}-${theme}.png`) });
              }
              await page.evaluate(() => document.documentElement.classList.remove("dark"));
              await page.setViewportSize({ width: 1280, height: 900 });
              await page.waitForTimeout(500);
            }
            if (visit === "repeat") {
              // Answer the first card: until it has left the list. Then read on, 30 px every frame.
              data.answerMs = await page.evaluate(async () => {
                const option = [...document.querySelectorAll("li[data-card-key] button, li[data-card-key] [role=radio]")].find((node) => /Approve the reversible option|Careful option/.test(node.textContent));
                const row = option.closest("li[data-card-key]");
                const start = performance.now();
                option.click();
                while (row.isConnected && !row.hidden) { if (performance.now() - start > 60_000) return null; await new Promise(requestAnimationFrame); }
                return performance.now() - start;
              });
              Object.assign(data, await page.evaluate(async () => {
                const root = [...document.querySelectorAll("main")].find((node) => node.querySelector("li[data-card-key]"));
                const frames = [];
                await new Promise((resolve) => setTimeout(resolve, 3000));
                let last = await new Promise(requestAnimationFrame);
                for (let step = 0; step < 400; step += 1) {
                  root.scrollTop += 30;
                  const now = await new Promise(requestAnimationFrame);
                  frames.push(now - last); last = now;
                }
                frames.sort((a, b) => a - b);
                return { scrollP95Ms: frames[Math.floor(frames.length * 0.95)], scrollMaxMs: frames.at(-1), scrollSlowFrames: frames.filter((frame) => frame > 50).length };
              }));
            }
            samples.push({ label: target.label, engine, cpu, count, run, visit, startedAt, loadStart, load: loadavg()[0], ...data, ...(errors.length ? { errors: [...errors] } : {}) });
            console.log(JSON.stringify(samples.at(-1)));
          }
        } catch (error) {
          failures.push({ label: target.label, engine, cpu, count, run, load: Math.round(loadavg()[0]), error: String(error).split("\n")[0] });
          console.log(JSON.stringify(failures.at(-1)));
        } finally {
          await context.close();
          writeFileSync(output, JSON.stringify({ samples, failures }, null, 2));
        }
      }
    }
  } finally { await browser.close(); }
}

const median = (values) => { const sorted = values.filter((value) => typeof value === "number").sort((a, b) => a - b); return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null; };
const fields = ["firstCardMs", "firstPaintMs", "cacheMs", "loadMs", "filterMs", "maxTaskMs", "blockedMs", "dom", "heapMB", "mounted", "answerMs", "scrollP95Ms", "scrollMaxMs", "scrollSlowFrames"];
const groups = Map.groupBy(samples, (row) => [row.engine, `${row.cpu}x`, row.count, row.visit, row.label].join(" "));
const table = [`| run (median) | n | ${fields.join(" | ")} |`, `|---|---|${fields.map(() => "---:").join("|")}|`,
  ...[...groups].sort(([a], [b]) => a.localeCompare(b)).map(([key, rows]) => `| ${key} | ${rows.length} | ${fields.map((field) => { const value = median(rows.map((row) => row[field])); return value === null ? "-" : Math.round(value); }).join(" | ")} |`),
  `failed: ${failures.length}`].join("\n");
writeFileSync(path.join(out, `summary-${targets.map((target) => target.label).join("-")}.md`), `${table}\n`);
console.log(table);
