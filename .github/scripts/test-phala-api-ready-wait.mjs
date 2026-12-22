// Tests for phala-api-ready-wait.mjs and its use in deploy-backend-phala.yml.
//   node --test .github/scripts/test-phala-api-ready-wait.mjs
// Local HTTP servers on 127.0.0.1 only; no other network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { probeServerInfo, seconds, waitForServerInfo } from "./phala-api-ready-wait.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, "phala-api-ready-wait.mjs");
const WORKFLOW = join(here, "../workflows/deploy-backend-phala.yml");
const SHA = "a".repeat(40);
const OLD_SHA = "b".repeat(40);
const VERSION = "0.4.2";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const build = (revision = SHA, version = VERSION) => json({ backendRevision: revision, backendVersion: version, other: true });
const refused = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });

// A fake clock and a scripted fetch: each step is a Response, an Error to throw, or a function returning either.
function harness(steps, { waitMs = 600_000, intervalMs = 10_000 } = {}) {
  let clock = 0;
  const sleeps = [];
  const lines = [];
  let calls = 0;
  const fetchImpl = async () => {
    const step = steps[Math.min(calls, steps.length - 1)];
    calls++;
    const value = typeof step === "function" ? step() : step;
    if (value instanceof Error) throw value;
    return value.clone();
  };
  const run = () =>
    waitForServerInfo({
      url: "https://api.example.invalid/api/server-info",
      revision: SHA,
      version: VERSION,
      waitMs,
      intervalMs,
      fetchImpl,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      log: (line) => lines.push(line),
    });
  return { run, sleeps, lines, calls: () => calls };
}

test("the deployed build on the first probe: live at once, no waiting", async () => {
  const h = harness([build()]);
  const result = await h.run();
  assert.equal(result.live, true);
  assert.equal(result.attempts, 1);
  assert.deepEqual(h.sleeps, []);
  assert.match(h.lines[0], /^Attempt 1: HTTP 200 backendRevision=a{40} backendVersion=0\.4\.2$/);
});

test("the API comes up after a few polls: live on the probe that first serves the deployed build", async () => {
  const h = harness([refused(), json({ error: "starting" }, 503), new Response("<html>", { status: 200 }), build(OLD_SHA, "0.4.1"), build()]);
  const result = await h.run();
  assert.equal(result.live, true);
  assert.equal(result.attempts, 5);
  assert.deepEqual(h.sleeps, [10_000, 10_000, 10_000, 10_000]);
  assert.match(h.lines[0], /^Attempt 1: no answer \(ECONNREFUSED\) \(600 s left\)$/);
  assert.match(h.lines[1], /^Attempt 2: HTTP 503 /);
  assert.match(h.lines[2], /^Attempt 3: HTTP 200, body is not JSON /);
  assert.match(h.lines[3], /backendRevision=b{40} backendVersion=0\.4\.1/);
  assert.equal(h.calls(), 5);
});

test("the previous build until the deadline: not live, reports what it last saw", async () => {
  const h = harness([build(OLD_SHA, "0.4.1")]);
  const result = await h.run();
  assert.equal(result.live, false);
  assert.equal(result.attempts, 61); // t = 0, 10, ..., 600 s
  assert.equal(result.revision, OLD_SHA);
  assert.equal(result.version, "0.4.1");
  assert.equal(h.sleeps.reduce((a, b) => a + b, 0), 600_000);
});

test("the right revision with another version, or the right version from another revision, is not live", async () => {
  for (const served of [build(SHA, "0.4.1"), build(OLD_SHA, VERSION), json({ backendVersion: VERSION }), json({ backendRevision: SHA })]) {
    const h = harness([served], { waitMs: 30_000 });
    const result = await h.run();
    assert.equal(result.live, false);
    assert.equal(result.attempts, 4);
  }
});

test("an API that never answers: not live at the deadline", async () => {
  const h = harness([refused()]);
  const result = await h.run();
  assert.equal(result.live, false);
  assert.equal(result.attempts, 61);
  assert.match(result.detail, /no answer \(ECONNREFUSED\)/);
  assert.equal(result.revision, "");
});

test("the last sleep stops at the deadline and a zero wait probes exactly once", async () => {
  const h = harness([refused()], { waitMs: 25_000, intervalMs: 10_000 });
  assert.equal((await h.run()).attempts, 4);
  assert.deepEqual(h.sleeps, [10_000, 10_000, 5_000]);
  const once = harness([build()], { waitMs: 0 });
  assert.equal((await once.run()).live, true);
  const missOnce = harness([refused()], { waitMs: 0 });
  const missed = await missOnce.run();
  assert.equal(missed.live, false);
  assert.equal(missed.attempts, 1);
  assert.deepEqual(missOnce.sleeps, []);
});

test("seconds: whole numbers or the default; anything else is refused", () => {
  assert.equal(seconds("X", undefined, 600), 600);
  assert.equal(seconds("X", "", 600), 600);
  assert.equal(seconds("X", "0", 600), 0);
  assert.equal(seconds("X", "120", 600), 120);
  for (const bad of ["-1", "1.5", "10s", " 10", "abc"]) assert.throws(() => seconds("X", bad, 600), /X must be a whole number of seconds/);
});

// A local server answering from a list of handlers, one per request (the last repeats).
async function serve(t, handlers) {
  let count = 0;
  const server = createServer((req, res) => {
    const handler = handlers[Math.min(count, handlers.length - 1)];
    count++;
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { url: `http://127.0.0.1:${server.address().port}/api/server-info`, count: () => count };
}
const answer = (status, body) => (_req, res) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};
const live = answer(200, { backendRevision: SHA, backendVersion: VERSION });

function cli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, API_READY_EXTRA_WAIT_SECONDS: "", API_READY_POLL_SECONDS: "", ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}
const target = (url) => ["--url", url, "--revision", SHA, "--version", VERSION];

test("real HTTP: a server that accepts but never answers is a timed-out miss", async (t) => {
  const { url } = await serve(t, [() => {}]);
  const result = await probeServerInfo(url, { timeoutMs: 200 });
  assert.equal(result.ok, false);
  assert.match(result.detail, /^no answer \(timed out after 200 ms\)$/);
});

test("real HTTP: comes up after two polls", async (t) => {
  const server = await serve(t, [answer(502, "bad gateway"), answer(200, { backendRevision: OLD_SHA, backendVersion: "0.4.1" }), live]);
  const result = await waitForServerInfo({ url: server.url, revision: SHA, version: VERSION, waitMs: 5_000, intervalMs: 20, log: () => {} });
  assert.equal(result.live, true);
  assert.equal(result.attempts, 3);
  assert.equal(server.count(), 3);
});

test("CLI: exits 0 when the deployed build is live on the first probe", async (t) => {
  const { url } = await serve(t, [live]);
  const result = await cli(target(url));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Waiting up to 600 s for .* \(every 10 s\)/);
  assert.match(result.stdout, /The API serves the deployed build \(attempt 1\)\./);
});

test("CLI: exits 0 once the API comes up within the wait", async (t) => {
  const { url } = await serve(t, [answer(503, { error: "starting" }), live]);
  const result = await cli(target(url), { API_READY_EXTRA_WAIT_SECONDS: "30", API_READY_POLL_SECONDS: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Attempt 1: HTTP 503/);
  assert.match(result.stdout, /The API serves the deployed build \(attempt 2\)\./);
});

test("CLI: exits 1 with an error when another build is still served at the deadline", async (t) => {
  const { url } = await serve(t, [answer(200, { backendRevision: SHA, backendVersion: "0.4.1" })]);
  const result = await cli(target(url), { API_READY_EXTRA_WAIT_SECONDS: "1", API_READY_POLL_SECONDS: "1" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^::error title=API not ready::.* did not serve backendRevision=a{40} backendVersion=0\.4\.2 within 1 s after the Phala ready wait\. Last result: HTTP 200 backendRevision=a{40} backendVersion=0\.4\.1$/m);
  assert.doesNotMatch(result.stdout + result.stderr, /\u2014/);
});

test("CLI: exits 1 when nothing answers", async (t) => {
  const { url } = await serve(t, [live]);
  const closed = url.replace(/:\d+\//, ":1/");
  const result = await cli(target(closed), { API_READY_EXTRA_WAIT_SECONDS: "0" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /::error title=API not ready::.*Last result: no answer/);
});

test("CLI: exits 2 on missing or malformed arguments and settings", async () => {
  const url = "https://api.example.invalid/api/server-info";
  for (const [args, env, message] of [
    [["--revision", SHA, "--version", VERSION], {}, /--url/],
    [["--url", url, "--revision", "abc", "--version", VERSION], {}, /--revision/],
    [["--url", url, "--revision", SHA], {}, /--version is required/],
    [target(url), { API_READY_EXTRA_WAIT_SECONDS: "10m" }, /API_READY_EXTRA_WAIT_SECONDS must be a whole number/],
    [target(url), { API_READY_POLL_SECONDS: "0" }, /API_READY_POLL_SECONDS must be at least 1/],
  ]) {
    const result = await cli(args, env);
    assert.equal(result.status, 2, `${args.join(" ")} ${JSON.stringify(env)}`);
    assert.match(result.stderr, message);
  }
});

// The workflow: the extra wait runs only after the Phala ready wait times out, from the trusted checkout, and fails closed.
test("deploy-backend-phala.yml waits for the API only after the Phala ready wait times out", () => {
  const workflow = readFileSync(WORKFLOW, "utf8");
  const sparse = /name: Check out trusted OS guard[\s\S]*?sparse-checkout: \|\n((?: {12}\S.*\n)+)/.exec(workflow)?.[1] ?? "";
  assert.match(sparse, /^ {12}\/\.github\/scripts\/phala-api-ready-wait\.mjs$/m, "the helper must come from the workflow commit");

  const deploy = /- name: Deploy to Phala Cloud\n([\s\S]*?)\n {6}- name: /.exec(workflow)?.[1] ?? "";
  assert.match(deploy, /^ {10}API_READY_EXTRA_WAIT_SECONDS: "600"$/m);
  const run = deploy.slice(deploy.indexOf("run: |"));
  assert.match(run, /set \+e\n {10}phala deploy \\\n[\s\S]*? {12}--wait \\\n[\s\S]*?--image "\$PHALA_OS_IMAGE" 2>&1 \| tee "\$DEPLOY_LOG"\n {10}deploy_rc=\$\{PIPESTATUS\[0\]\}\n {10}set -e\n/);
  assert.match(run, /if \[ "\$deploy_rc" -eq 0 \]; then\n {12}exit 0\n {10}fi/);
  // Any other failure keeps failing the step with phala's own status.
  assert.match(run, /if ! grep -q 'Timeout waiting for CVM to be ready' "\$DEPLOY_LOG"; then\n[^\n]*\n {12}exit "\$deploy_rc"\n {10}fi/);
  // Under the step's `bash -e`, a failed helper ends the step with its status.
  assert.match(run, /node \.os-guard\/\.github\/scripts\/phala-api-ready-wait\.mjs \\\n {12}--url "\$\{PRODUCTION_API_URL%\/\}\/api\/server-info" \\\n {12}--revision "\$DEPLOY_SHA" \\\n {12}--version "\$\(jq -r \.version backend\/package\.json\)"\n/);
  const helper = run.indexOf("node .os-guard/.github/scripts/phala-api-ready-wait.mjs");
  assert.ok(helper > run.indexOf("if ! grep -q 'Timeout waiting for CVM to be ready'"));
  assert.doesNotMatch(run.slice(helper), /\|\| true|exit 0|set \+e/);

  // The job allows the existing work plus the extra wait.
  const minutes = Number(/^ {2}deploy:\n[\s\S]*?^ {4}timeout-minutes: (\d+)$/m.exec(workflow)?.[1]);
  assert.ok(minutes >= 25 + 10, `deploy job timeout ${minutes} min leaves no room for the extra wait`);
});

// The deploy step's own shell, from `phala deploy` to the end of the step, run with a stand-in `phala` and a local API.
function deployScript() {
  const workflow = readFileSync(WORKFLOW, "utf8");
  const deploy = /- name: Deploy to Phala Cloud\n([\s\S]*?)\n {6}- name: /.exec(workflow)[1];
  const start = deploy.indexOf('          echo "Submitting Phala deploy');
  return deploy.slice(start).split("\n").map((line) => line.replace(/^ {10}/, "")).join("\n");
}

async function runDeployStep(t, { phalaOutput, phalaStatus, apiUrl, shell = ["-e"] }) {
  const dir = mkdtempSync(join(tmpdir(), "phala-ready-wait-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, ".os-guard/.github/scripts"), { recursive: true });
  mkdirSync(join(dir, "backend"));
  cpSync(SCRIPT, join(dir, ".os-guard/.github/scripts/phala-api-ready-wait.mjs"));
  writeFileSync(join(dir, "backend/package.json"), JSON.stringify({ name: "@tinychat/backend", version: VERSION }));
  writeFileSync(join(dir, "phala-output"), phalaOutput);
  writeFileSync(join(dir, "bin/phala"), `#!/usr/bin/env bash\necho "$*" > "${dir}/phala-args"\ncat "${dir}/phala-output" >&2\nexit ${phalaStatus}\n`);
  chmodSync(join(dir, "bin/phala"), 0o755);
  writeFileSync(join(dir, "step.sh"), deployScript());
  writeFileSync(join(dir, "summary"), "");
  return new Promise((resolve) => {
    const child = spawn("bash", ["--noprofile", "--norc", ...shell, join(dir, "step.sh")], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${join(dir, "bin")}:${process.env.PATH}`,
        RUNNER_TEMP: dir,
        GITHUB_STEP_SUMMARY: join(dir, "summary"),
        PHALA_CVM_ID: "app_test",
        PHALA_OS_IMAGE: "dstack-test",
        ENV_FILE: join(dir, "env"),
        DEPLOY_SHA: SHA,
        PRODUCTION_API_URL: apiUrl,
        API_READY_EXTRA_WAIT_SECONDS: "2",
        API_READY_POLL_SECONDS: "1",
      },
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (status) => resolve({ status, output, summary: readFileSync(join(dir, "summary"), "utf8"), args: readFileSync(join(dir, "phala-args"), "utf8") }));
  });
}
const READY_TIMEOUT = "CVM update failed.\nMessage: Wait failed: Timeout waiting for CVM to be ready (300s)\n";

for (const shell of [["-e"], ["-eo", "pipefail"]]) {
  const as = `bash ${shell.join(" ")}`;

  test(`deploy step (${as}): phala deploy succeeds, nothing else runs`, async (t) => {
    const server = await serve(t, [live]);
    const result = await runDeployStep(t, { phalaOutput: "CVM updated successfully!\n", phalaStatus: 0, apiUrl: server.url.replace("/api/server-info", ""), shell });
    assert.equal(result.status, 0, result.output);
    assert.match(result.args, /--wait/);
    assert.match(result.output, /CVM updated successfully!/);
    assert.equal(server.count(), 0);
    assert.equal(result.summary, "");
  });

  test(`deploy step (${as}): ready wait times out, the API then serves the build, the step passes`, async (t) => {
    const server = await serve(t, [answer(503, { error: "starting" }), live]);
    const result = await runDeployStep(t, { phalaOutput: READY_TIMEOUT, phalaStatus: 1, apiUrl: server.url.replace("/api/server-info", ""), shell });
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /::notice title=Slow API start-up::/);
    assert.match(result.output, /The API serves the deployed build \(attempt 2\)\./);
    assert.match(result.summary, /Phala ready wait: ended before the CVM reported ready; the API then served the deployed build/);
  });

  test(`deploy step (${as}): ready wait times out and the API keeps another version, the step fails`, async (t) => {
    const server = await serve(t, [answer(200, { backendRevision: SHA, backendVersion: "0.4.1" })]);
    const result = await runDeployStep(t, { phalaOutput: READY_TIMEOUT, phalaStatus: 1, apiUrl: server.url.replace("/api/server-info", ""), shell });
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /::error title=API not ready::/);
    assert.equal(result.summary, "");
  });

  test(`deploy step (${as}): ready wait times out and the API never answers, the step fails`, async (t) => {
    const result = await runDeployStep(t, { phalaOutput: READY_TIMEOUT, phalaStatus: 1, apiUrl: "http://127.0.0.1:1", shell });
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /::error title=API not ready::.*Last result: no answer/);
  });

  test(`deploy step (${as}): any other phala deploy failure fails with its status and polls nothing`, async (t) => {
    const server = await serve(t, [live]);
    const result = await runDeployStep(t, { phalaOutput: "CVM update failed.\nMessage: Compose hash not found on-chain.\n", phalaStatus: 3, apiUrl: server.url.replace("/api/server-info", ""), shell });
    assert.equal(result.status, 3, result.output);
    assert.match(result.output, /::error title=Phala deploy failed::phala deploy exited with status 3/);
    assert.equal(server.count(), 0);
  });
}
