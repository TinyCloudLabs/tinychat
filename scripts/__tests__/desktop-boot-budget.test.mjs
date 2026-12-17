import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  evaluateDesktopBudgets,
  parseProbeJsonl,
  parseReleaseVersionLineSeconds,
  summarizeMode,
} from "../release/desktop-boot-budget.mjs";

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => readFileSync(path.join(repo, rel), "utf8");
const withoutComments = (text) => text.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");

const BASH4_ONLY = [
  [/\bmapfile\b/, "mapfile"],
  [/\breadarray\b/, "readarray"],
  [/\b(?:declare|local|typeset)\s+-[a-zA-Z]*A/, "associative array"],
  [/\$\{[A-Za-z_][A-Za-z0-9_]*(?:,,?|\^\^?)\}/, "case-changing expansion"],
  [/&>>/, "&>>"],
  [/\|&/, "|&"],
  [/\bwait\s+-n\b/, "wait -n"],
  [/\bcoproc\b/, "coproc"],
  [/\$\{[A-Za-z_][A-Za-z0-9_]*\[-\d+\]\}/, "negative array index"],
];

test("desktop-boot-probe.sh and ios-perf-probe.sh avoid bash 4+ constructs", () => {
  for (const rel of ["scripts/release/desktop-boot-probe.sh", "mobile/scripts/ios-perf-probe.sh"]) {
    const body = withoutComments(read(rel));
    for (const [pattern, label] of BASH4_ONLY) {
      assert.doesNotMatch(body, pattern, `${rel} must remain bash 3.2 compatible (found ${label})`);
    }
  }
});

test("desktop-launch-check.sh records launch_to_version_line_s on verdict=ok", () => {
  const launchCheck = read("scripts/release/desktop-launch-check.sh");
  assert.match(launchCheck, /launch_to_version_line_s=\$\(\(SECONDS - start\)\)/);
  assert.equal(parseReleaseVersionLineSeconds("ok: on-screen\nlaunch_to_version_line_s=12\n"), 12);
});

test("desktop-boot-probe.sh runs cold, warm, and blackhole modes with isolated CHAR_VAULT_BASE", () => {
  const work = mkdtempSync(path.join(tmpdir(), "desktop-probe-test-"));
  try {
    const fakeBin = path.join(work, "fake-exo");
    const envLog = path.join(work, "envs.jsonl");
    const probeScript = path.join(repo, "scripts/release/desktop-boot-probe.sh");
    writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({
  vault: process.env.CHAR_VAULT_BASE || "",
  home: process.env.HOME || "",
  httpProxy: process.env.HTTP_PROXY || "",
  probe: process.env.EXO_PERF_PROBE || "",
}) + "\\n");
const now = Date.now();
const origin = now - 80;
const report = {
  run_wall: origin - 40,
  built_wall: origin - 30,
  window_wall: origin - 10,
  first_answer: { wall: origin + 20, timeOrigin: origin, textLen: 0, marks: {} },
  first_content: { wall: origin + 120, timeOrigin: origin, textLen: 20, marks: { "exo:boot": { startTime: 5 } } },
  target: {
    wall: origin + 240,
    timeOrigin: origin,
    textLen: 42,
    nonAppResources: process.env.HTTP_PROXY ? 0 : 1,
    nonAppResourcesBeforeFeed: 0,
    marks: {
      "exo:boot": { startTime: 5 },
      "exo:session-settled": { startTime: 90, detail: { state: "signed_out" } },
      "exo:feed-first-paint": { startTime: 220, detail: { from: "device-copy" } }
    }
  },
  wait_text: null,
  wait_mark: "exo:feed-first-paint",
  last: {
    wall: origin + 240,
    timeOrigin: origin,
    dcl: 60,
    load: 150,
    fcp: 110,
    nonAppResources: process.env.HTTP_PROXY ? 0 : 1,
    nonAppResourcesBeforeFeed: 0,
    marks: {
      "exo:boot": { startTime: 5 },
      "exo:session-settled": { startTime: 90, detail: { state: "signed_out" } },
      "exo:feed-first-paint": { startTime: 220, detail: { from: "device-copy" } }
    }
  }
};
console.log("[EXO_PERF_PROBE] " + JSON.stringify(report));
`,
    );
    chmodSync(fakeBin, 0o755);

    const coldOut = path.join(work, "cold.jsonl");
    const warmOut = path.join(work, "warm.jsonl");
    const bhOut = path.join(work, "blackhole.jsonl");

    for (const [mode, outPath, runs] of [
      ["cold", coldOut, "2"],
      ["warm", warmOut, "2"],
      ["blackhole", bhOut, "1"],
    ]) {
      const res = spawnSync(
        "bash",
        [probeScript, "--mode", mode, "--runs", runs, "--out", outPath, "--wait-mark", "exo:feed-first-paint", fakeBin],
        { encoding: "utf8" },
      );
      assert.equal(res.status, 0, `${mode} stderr: ${res.stderr}`);
    }

    const invocations = readFileSync(envLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    // 2 cold + (1 warmup + 2 warm) + 1 blackhole = 6 runs
    assert.equal(invocations.length, 6);
    assert.notEqual(invocations[0].vault, invocations[1].vault, "cold runs isolate CHAR_VAULT_BASE");
    assert.equal(invocations[2].vault, invocations[3].vault, "warm runs reuse primed CHAR_VAULT_BASE");
    assert.equal(invocations[3].vault, invocations[4].vault, "warm runs reuse primed CHAR_VAULT_BASE");
    assert.equal(invocations[5].httpProxy, "http://127.0.0.1:9", "blackhole sets proxy blackhole");

    const coldSummary = summarizeMode(parseProbeJsonl(readFileSync(coldOut, "utf8")));
    const warmSummary = summarizeMode(parseProbeJsonl(readFileSync(warmOut, "utf8")));
    const bhSummary = summarizeMode(parseProbeJsonl(readFileSync(bhOut, "utf8")));
    const budgets = JSON.parse(read("scripts/release/desktop-boot-budgets.json"));

    const evalResult = evaluateDesktopBudgets({
      modes: { cold: coldSummary, warm: warmSummary, blackhole: bhSummary },
      releaseVersionLineS: 9,
      replicaOpenList717Ms: 14,
      budgets,
      reportOnly: true,
    });
    assert.equal(evalResult.failed, false);
    assert.equal(evalResult.metrics["mac.networkBeforeFeed"], 0);
    assert.equal(evalResult.metrics["mac.releaseVersionLineS"], 9);
    assert.equal(evalResult.metrics["mac.replicaOpenList717Ms"], 14);
    assert.ok(coldSummary.exoMarks["exo:feed-first-paint"].fromSpawn.p90 > 0);
    assert.match(evalResult.markdown, /### Desktop Boot Performance/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("evaluateDesktopBudgets enforces hard metrics and regression multiplier", () => {
  const budgets = JSON.parse(read("scripts/release/desktop-boot-budgets.json"));
  const strictBudgets = {
    ...budgets,
    metrics: {
      "mac.signedOutFcpMs": { max: 1000, unit: "ms", hard: true },
      "mac.networkBeforeFeed": { max: 0, unit: "count", hard: true },
    },
  };
  const modes = {
    cold: {
      runs: 2,
      milestones: { fcpMs: { min: 1300, median: 1400, p90: 1450, max: 1450 } },
      exoMarks: {},
    },
    blackhole: {
      runs: 1,
      milestones: { nonAppResourcesBeforeFeed: { min: 1, median: 1, p90: 1, max: 1 } },
      exoMarks: {},
    },
  };
  const res = evaluateDesktopBudgets({
    modes,
    budgets: strictBudgets,
    baseline: { metrics: { "mac.signedOutFcpMs": 800 } },
    reportOnly: false,
  });
  assert.equal(res.failed, true);
  assert.equal(res.rows.find((r) => r.metric === "mac.signedOutFcpMs")?.status, "FAIL");
  assert.equal(res.rows.find((r) => r.metric === "mac.networkBeforeFeed")?.status, "FAIL");
});

test("desktop-boot-probe.sh reports exit code and stderr line count on failure without printing raw stderr", () => {
  const work = mkdtempSync(path.join(tmpdir(), "desktop-probe-fail-"));
  try {
    const fakeBin = path.join(work, "failing-exo");
    const outPath = path.join(work, "out.jsonl");
    const probeScript = path.join(repo, "scripts/release/desktop-boot-probe.sh");
    writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
console.error("SENSITIVE_STDERR_MARKER_1");
console.error("SENSITIVE_STDERR_MARKER_2");
console.error("SENSITIVE_STDERR_MARKER_3");
process.exit(7);
`,
    );
    chmodSync(fakeBin, 0o755);

    const res = spawnSync(
      "bash",
      [probeScript, "--mode", "cold", "--runs", "1", "--out", outPath, fakeBin],
      { encoding: "utf8" },
    );
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /exited with 7 without emitting \[EXO_PERF_PROBE\] \(stderr lines: 3\)/);
    assert.doesNotMatch(res.stderr, /SENSITIVE_STDERR_MARKER/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
