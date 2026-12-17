import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const probeScript = fileURLToPath(new URL("./ios-perf-probe.sh", import.meta.url));

test("ios-perf-probe.sh collects cold EXO_PERF and warm EXO_PERF_RESUME lines and emits perf.json", () => {
  const work = mkdtempSync(path.join(tmpdir(), "ios-perf-probe-test-"));
  try {
    const binDir = path.join(work, "bin");
    const appDir = path.join(work, "App.app");
    const outDir = path.join(work, "out");
    const deviceFile = path.join(work, "device.txt");
    const summaryFile = path.join(work, "summary.md");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(appDir, { recursive: true });
    writeFileSync(path.join(appDir, "Info.plist"), "{}");
    writeFileSync(deviceFile, "com.apple.CoreSimulator.SimRuntime.iOS-26-0 SIM-UDID-1 iPhone_16\n");

    const fakeXcrun = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] !== "simctl") process.exit(2);
const op = args[1];
if (op === "launch") {
  const target = args[args.length - 1];
  if (args.includes("--console-pty")) {
    const now = Date.now();
    const payload = {
      timeOrigin: now - 50,
      processStartEpochMs: now - 400,
      didFinishLaunchingEpochMs: now - 300,
      exoMarks: [
        { name: "exo:boot", startTime: 10, detail: {} },
        { name: "exo:session-settled", startTime: 120, detail: { state: "unauthenticated" } },
        { name: "exo:feed-first-paint", startTime: 260, detail: { from: "device-copy" } }
      ],
      nonAppResourceCount: 0,
      nonAppBeforeMark: { "exo:feed-first-paint": 0 }
    };
    console.log("EXO_PERF " + JSON.stringify(payload));
    const countFile = "${work}/warm-ping";
    let lastCount = 0;
    const timer = setInterval(() => {
      let cur = 0;
      try { cur = Number(fs.readFileSync(countFile, "utf8")); } catch {}
      if (cur > lastCount) {
        lastCount = cur;
        console.log("EXO_PERF_RESUME " + JSON.stringify({ wallMs: Date.now() + 25, perfNowMs: 500 + cur }));
      }
    }, 50);
    process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });
  } else if (target === "xyz.tinycloud.home") {
    const countFile = "${work}/warm-ping";
    let cur = 0;
    try { cur = Number(fs.readFileSync(countFile, "utf8")); } catch {}
    fs.writeFileSync(countFile, String(cur + 1));
  }
}
`;
    const fakePlistBuddy = `#!/usr/bin/env node
console.log("xyz.tinycloud.home");
`;
    const xcrunPath = path.join(binDir, "xcrun");
    const plistPath = path.join(binDir, "PlistBuddy");
    writeFileSync(xcrunPath, fakeXcrun);
    writeFileSync(plistPath, fakePlistBuddy);
    chmodSync(xcrunPath, 0o755);
    chmodSync(plistPath, 0o755);

    // Override /usr/libexec/PlistBuddy lookup via PATH check or copy? Note ios-perf-probe.sh invokes /usr/libexec/PlistBuddy
    // which fails harmlessly and falls back to xyz.tinycloud.home on Linux; that tests the fallback too.
    const res = spawnSync("bash", [probeScript, appDir, outDir, deviceFile], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        EXO_PERF_RUNS: "2",
        EXO_PERF_SETTLE_SECONDS: "0",
        EXO_PERF_TIMEOUT_SECONDS: "10",
        EXO_PERF_FIXTURE: "feed",
        GITHUB_STEP_SUMMARY: summaryFile,
      },
    });
    assert.equal(res.status, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);

    const perf = JSON.parse(readFileSync(path.join(outDir, "perf.json"), "utf8"));
    assert.equal(perf.platform, "ios");
    assert.equal(perf.coldRuns.length, 2);
    assert.equal(perf.warmRuns.length, 2);
    assert.equal(perf.metrics["ios.networkBeforeFeed"], 0);
    assert.ok(typeof perf.metrics["ios.coldToFeedMs"] === "number" && perf.metrics["ios.coldToFeedMs"] > 0);
    assert.ok(typeof perf.metrics["ios.warmResumeMs"] === "number");
    assert.match(readFileSync(summaryFile, "utf8"), /iOS Simulator Launch Performance/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
