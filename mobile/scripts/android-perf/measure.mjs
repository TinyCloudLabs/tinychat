#!/usr/bin/env node
/**
 * Android emulator (KVM) launch performance probe.
 * Measures cold and warm launches via `adb`, reads WebView `exo:*` marks and
 * non-app-origin resource counts over CDP, detects renderer crashes in logcat,
 * and writes `<out>/perf.json` compatible with `mobile/scripts/check-perf-budgets.ts`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export function median(values) {
  const valid = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (!valid.length) return null;
  const sorted = [...valid].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function percentile(values, p) {
  const valid = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (!valid.length) return null;
  const sorted = [...valid].sort((a, b) => a - b);
  const k = (sorted.length - 1) * p;
  const lo = Math.floor(k);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (k - lo);
}

export function parseAmStartTime(stdout) {
  const totalMatch = /^\s*TotalTime:\s*(\d+)/m.exec(stdout);
  const waitMatch = /^\s*WaitTime:\s*(\d+)/m.exec(stdout);
  return {
    totalTimeMs: totalMatch ? Number.parseInt(totalMatch[1], 10) : null,
    waitTimeMs: waitMatch ? Number.parseInt(waitMatch[1], 10) : null,
  };
}

export function parseLogcatMetrics(logText) {
  const lines = String(logText || "").split(/\r?\n/);
  let displayedMs = null;
  let fullyDrawnMs = null;
  let crashCount = 0;

  for (const line of lines) {
    if (/\bcrash detected\b|FATAL EXCEPTION|CrRendererMain|SIGTRAP/i.test(line)) {
      crashCount += 1;
    }
    const dispMatch = /ActivityTaskManager:\s+Displayed\s+\S+:\s+\+(?:(\d+)s)?(\d+)ms/.exec(line);
    if (dispMatch) {
      displayedMs = (dispMatch[1] ? Number.parseInt(dispMatch[1], 10) * 1000 : 0) + Number.parseInt(dispMatch[2], 10);
    }
    const drawnMatch = /ActivityTaskManager:\s+Fully drawn\s+\S+:\s+\+(?:(\d+)s)?(\d+)ms/.exec(line);
    if (drawnMatch) {
      fullyDrawnMs = (drawnMatch[1] ? Number.parseInt(drawnMatch[1], 10) * 1000 : 0) + Number.parseInt(drawnMatch[2], 10);
    }
  }
  return { displayedMs, fullyDrawnMs, crashCount };
}

export function buildPerfSummary({ device, coldRuns, warmRuns, crashes }) {
  const coldDisplayMs = median(coldRuns.map((r) => r.totalTimeMs ?? r.displayedMs));
  const warmDisplayMs = median(warmRuns.map((r) => r.totalTimeMs ?? r.displayedMs));
  const coldToFeedMs = median(coldRuns.map((r) => r.feedFirstPaintMs ?? r.fullyDrawnMs));
  const networkCounts = coldRuns.map((r) => r.networkBeforeFeed).filter((v) => typeof v === "number");
  const networkBeforeFeed = networkCounts.length ? Math.max(...networkCounts) : null;

  return {
    platform: "android",
    generatedAt: new Date().toISOString(),
    device,
    coldRuns,
    warmRuns,
    metrics: {
      "android.coldToFeedMs": coldToFeedMs,
      "android.coldDisplayMs": coldDisplayMs,
      "android.warmDisplayMs": warmDisplayMs,
      "android.networkBeforeFeed": networkBeforeFeed,
      "android.rendererCrashes": crashes,
    },
  };
}

function adb(args, { allowFailure = false } = {}) {
  const res = spawnSync("adb", args, { encoding: "utf8" });
  if (!allowFailure && res.status !== 0) {
    throw new Error(`adb ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout || "";
}

async function readWebViewMarksViaCdp(pkg) {
  const pidRaw = adb(["shell", "pidof", "-s", pkg], { allowFailure: true }).trim();
  const pid = /^\d+$/.test(pidRaw) ? pidRaw : null;
  if (!pid) return null;

  const portOut = adb(["forward", "tcp:0", `localabstract:webview_devtools_remote_${pid}`], { allowFailure: true }).trim();
  const port = Number.parseInt(portOut, 10);
  if (!Number.isFinite(port)) return null;

  try {
    const res = await fetch(`http://127.0.0.1:${port}/json`);
    if (!res.ok) return null;
    const targets = await res.json();
    const pageTarget = targets.find((t) => t.webSocketDebuggerUrl && String(t.url || "").startsWith("http"));
    if (!pageTarget) return null;

    const expr = `(() => {
      const marks = performance.getEntriesByType("mark").filter((e) => e.name.startsWith("exo:")).map((e) => ({ name: e.name, startTime: Math.round(e.startTime) }));
      const fp = marks.find((m) => m.name === "exo:feed-first-paint");
      const resources = performance.getEntriesByType("resource").filter((e) => !e.name.startsWith(location.origin) && !e.name.startsWith("data:") && !e.name.startsWith("blob:"));
      return {
        marks,
        networkBeforeFeed: fp ? resources.filter((e) => e.startTime <= fp.startTime).length : resources.length,
      };
    })()`;

    return await new Promise((resolve) => {
      const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
      const timer = setTimeout(() => {
        ws.close();
        resolve(null);
      }, 4000);
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: expr, returnByValue: true } }));
      });
      ws.addEventListener("message", (event) => {
        try {
          const msg = JSON.parse(String(event.data));
          if (msg.id === 1) {
            clearTimeout(timer);
            ws.close();
            resolve(msg.result?.result?.value ?? null);
          }
        } catch {
          clearTimeout(timer);
          ws.close();
          resolve(null);
        }
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        resolve(null);
      });
    });
  } catch {
    return null;
  } finally {
    adb(["forward", "--remove", `tcp:${port}`], { allowFailure: true });
  }
}

async function runLaunch({ pkg, activity, cold, settleMs }) {
  if (cold) adb(["shell", "am", "force-stop", pkg], { allowFailure: true });
  adb(["logcat", "-c"], { allowFailure: true });
  const startOut = adb(["shell", "am", "start", "-W", ...(cold ? ["-S"] : []), "-n", `${pkg}/${activity}`]);
  const am = parseAmStartTime(startOut);
  await new Promise((resolve) => setTimeout(resolve, settleMs));
  const cdp = await readWebViewMarksViaCdp(pkg);
  const logOut = adb(["logcat", "-d", "-v", "brief"], { allowFailure: true });
  const parsedLog = parseLogcatMetrics(logOut);
  const feedMark = cdp?.marks?.find((m) => m.name === "exo:feed-first-paint")?.startTime ?? null;
  return {
    ...am,
    displayedMs: parsedLog.displayedMs,
    fullyDrawnMs: parsedLog.fullyDrawnMs,
    feedFirstPaintMs: feedMark,
    networkBeforeFeed: cdp?.networkBeforeFeed ?? null,
    marks: cdp?.marks ?? [],
    crashCount: parsedLog.crashCount,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      apk: { type: "string" },
      out: { type: "string", default: path.join(process.env.RUNNER_TEMP || "/tmp", "android-perf") },
      cold: { type: "string", default: "5" },
      warm: { type: "string", default: "5" },
      bench: { type: "boolean", default: false },
      package: { type: "string", default: "xyz.tinycloud.home" },
      activity: { type: "string", default: "xyz.tinycloud.exo.MainActivity" },
    },
  });

  if (!values.apk) {
    console.error("Usage: measure.mjs --apk <path> --out <dir> [--cold 5] [--warm 5] [--bench]");
    process.exit(2);
  }

  const outDir = path.resolve(values.out);
  mkdirSync(outDir, { recursive: true });
  const coldCount = Math.max(1, Number.parseInt(values.cold, 10) || 5);
  const warmCount = Math.max(1, Number.parseInt(values.warm, 10) || 5);
  const pkg = values.package;
  const activity = values.activity;

  execFileSync("adb", ["wait-for-device"], { stdio: "inherit" });
  execFileSync("adb", ["install", "-r", "-t", path.resolve(values.apk)], { stdio: "inherit" });
  adb(["shell", "pm", "grant", pkg, "android.permission.RECORD_AUDIO"], { allowFailure: true });

  const sdk = adb(["shell", "getprop", "ro.build.version.sdk"], { allowFailure: true }).trim();
  const webviewRaw = adb(["shell", "dumpsys", "webviewupdate"], { allowFailure: true });
  const webviewMatch = /Current WebView package[^\n]*\(([^)]+)\)/i.exec(webviewRaw);
  const device = {
    sdk: sdk || null,
    webview: webviewMatch ? webviewMatch[1] : null,
    abi: adb(["shell", "getprop", "ro.product.cpu.abi"], { allowFailure: true }).trim() || null,
    benchRequested: Boolean(values.bench),
  };

  // Discarded warmup launch.
  await runLaunch({ pkg, activity, cold: true, settleMs: 3000 });

  const coldRuns = [];
  for (let i = 0; i < coldCount; i += 1) {
    coldRuns.push(await runLaunch({ pkg, activity, cold: true, settleMs: 3500 }));
  }

  const warmRuns = [];
  for (let i = 0; i < warmCount; i += 1) {
    adb(["shell", "input", "keyevent", "KEYCODE_HOME"], { allowFailure: true });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    warmRuns.push(await runLaunch({ pkg, activity, cold: false, settleMs: 2500 }));
  }

  const crashes = [...coldRuns, ...warmRuns].reduce((sum, run) => sum + (run.crashCount || 0), 0);
  const summary = buildPerfSummary({ device, coldRuns, warmRuns, crashes });
  writeFileSync(path.join(outDir, "perf.json"), `${JSON.stringify(summary, null, 2)}\n`);

  if (crashes > 0) {
    console.error(`::error::Detected ${crashes} Android WebView renderer crash line(s) in logcat`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
