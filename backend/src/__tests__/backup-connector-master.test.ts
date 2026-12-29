import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";

const REPO_ROOT = join(import.meta.dir, "../../..");
const SCRIPT = join(REPO_ROOT, "scripts/ops/backup-connector-master.sh");
const WORKFLOW = join(REPO_ROOT, ".github/workflows/backup-connector-master.yml");

const OWNER_DID = "did:pkh:eip155:1:0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
const OWNER_DID_LOWER = "did:pkh:eip155:1:0xabcdef0123456789abcdef0123456789abcdef01";
const OWNER_DID_OTHER_CHAIN = "did:pkh:eip155:10:0xabcdef0123456789abcdef0123456789abcdef01";
const WRONG_OWNER_DID = "did:pkh:eip155:1:0x9999999999999999999999999999999999999999";
const APPROVAL_URL = "https://openkey.so/a/req_abc12345#frag-token-xyz";
// Includes special characters to prove stdin preserves exact bytes without escaping or trimming.
const SECRET_VALUE = "cmk-super-secret-value-!@#$%^&*()-_+=\\\"'\\n\tXYZ987654321";
const SECRET_SHA256 = createHash("sha256").update(SECRET_VALUE, "utf8").digest("hex");
const SECRET_PREFIX_8 = SECRET_SHA256.slice(0, 8);
const CHECK_TOKEN = "synthetic-run-token";
const CHECK_SHA = "1".repeat(40);
const ARMOR = /-----BEGIN AGE ENCRYPTED FILE-----\n[\s\S]+?\n-----END AGE ENCRYPTED FILE-----\n/g;
const statuses = (text: string) => text.replace(ARMOR, "");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join("/var/tmp", prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface FakeCliConfig {
  approvalUrl?: string;
  loginMode?: "ok" | "pending_then_ok" | "wide_scope" | "missing_decrypt" | "declined" | "expired" | "refused" | "bad_url" | "hang" | "no_link";
  whoamiMode?: "ok" | "exit_nonzero" | "garbage_json" | "missing_owner";
  whoamiOwnerDid?: string;
  whoamiAuthenticated?: boolean;
  exists?: boolean;
  storedValue?: string;
  putFails?: boolean;
  readFails?: boolean;
  hangPidFile?: string;
}

interface RecordedCall {
  npxPrefix: string[];
  argv: string[];
  stdin: string;
  tcHome: string | undefined;
  hasPrivateKey: boolean;
  hasSecretEnv: boolean;
  hasCheckToken: boolean;
  manifest?: Record<string, unknown>;
}

function createFakeNpx(dir: string, config: FakeCliConfig = {}): { binDir: string; logFile: string; rogueFlagFile: string } {
  const binDir = join(dir, "bin");
  const stateDir = join(dir, "fake-state");
  const logFile = join(dir, "calls.jsonl");
  const rogueFlagFile = join(dir, "rogue-tinycloud-called");
  const configFile = join(dir, "config.json");
  const fakeNpx = join(binDir, "npx");
  const rogueTinycloud = join(binDir, "tinycloud");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  writeFileSync(
    configFile,
    JSON.stringify({
      approvalUrl: config.approvalUrl ?? APPROVAL_URL,
      loginMode: config.loginMode ?? "ok",
      whoamiMode: config.whoamiMode ?? "ok",
      whoamiOwnerDid: config.whoamiOwnerDid ?? OWNER_DID_LOWER,
      whoamiAuthenticated: config.whoamiAuthenticated ?? true,
      exists: config.exists ?? false,
      storedValue: config.storedValue ?? SECRET_VALUE,
      putFails: config.putFails ?? false,
      readFails: config.readFails ?? false,
      hangPidFile: config.hangPidFile ?? null,
      stateDir,
    }),
  );

  // Put a rogue tinycloud binary first on PATH to prove the script never bypasses pinned npx.
  writeFileSync(
    rogueTinycloud,
    `#!/usr/bin/env bash
touch ${JSON.stringify(rogueFlagFile)}
exit 99
`,
    "utf8",
  );
  chmodSync(rogueTinycloud, 0o755);

  writeFileSync(
    fakeNpx,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(configFile)}, "utf8"));
const logFile = ${JSON.stringify(logFile)};
const rawArgv = process.argv.slice(2);
const npxPrefix = rawArgv.slice(0, 4);
const argv = rawArgv.slice(4);
const stdin = fs.readFileSync(0, "utf8");

let manifest;
const mIdx = argv.indexOf("--manifest");
if (mIdx >= 0 && argv[mIdx + 1] && fs.existsSync(argv[mIdx + 1])) {
  manifest = JSON.parse(fs.readFileSync(argv[mIdx + 1], "utf8"));
}

fs.appendFileSync(
  logFile,
  JSON.stringify({
    npxPrefix,
    argv,
    stdin,
    tcHome: process.env.TC_HOME,
    hasPrivateKey: Object.prototype.hasOwnProperty.call(process.env, "TC_PRIVATE_KEY"),
    hasSecretEnv: Object.prototype.hasOwnProperty.call(process.env, "CONNECTOR_CREDENTIAL_MASTER"),
    hasCheckToken: Object.values(process.env).includes(${JSON.stringify(CHECK_TOKEN)}),
    manifest,
  }) + "\\n",
);

// Strip global flags to find the command sequence.
const cmd = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--profile" || a === "-p" || a === "--host" || a === "-H") {
    i++;
    continue;
  }
  if (a.startsWith("--")) continue;
  cmd.push(a);
}

if (cmd[0] === "init") {
  process.stdout.write(JSON.stringify({ profile: "connector-master-backup", authenticated: false }) + "\\n");
  process.exit(0);
}

if (cmd[0] === "auth" && cmd[1] === "login") {
  const counterFile = path.join(cfg.stateDir, "login-attempts");
  const attempt = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8")) + 1 : 1;
  fs.writeFileSync(counterFile, String(attempt));

  if (cfg.loginMode === "bad_url") {
    process.stderr.write("Approve this request in OpenKey (open the complete link):\\nhttps://evil.example/a/123#tok\\n");
    setTimeout(() => process.exit(0), 2000);
    return;
  }

  if (cfg.loginMode !== "no_link") {
    process.stderr.write(\`Approve this request in OpenKey (open the complete link):\\n\${cfg.approvalUrl}\\nThe link is valid until 2099-01-01T00:00:00.000Z.\\n\`);
  }

  if (cfg.loginMode === "hang") {
    // Spawn a grandchild process in the same process group to prove process-group kill reaches descendants.
    const grandchild = spawn("sleep", ["60"], { stdio: "ignore" });
    if (cfg.hangPidFile) {
      fs.writeFileSync(cfg.hangPidFile, JSON.stringify({ cliPid: process.pid, grandchildPid: grandchild.pid }), "utf8");
    }
    setTimeout(() => process.exit(0), 60000);
    return;
  }

  if (cfg.loginMode === "pending_then_ok" && attempt === 1) {
    process.stdout.write(JSON.stringify({ pending: { step: 1, of: 1, approvalUrl: cfg.approvalUrl, expiresAt: "2099-01-01T00:00:00.000Z" } }) + "\\n");
    process.exit(8);
  }
  if (cfg.loginMode === "expired") {
    process.stderr.write(JSON.stringify({ error: { code: "APPROVAL_REQUEST_EXPIRED", message: "expired" } }) + "\\n");
    process.exit(3);
  }
  if (cfg.loginMode === "refused") {
    process.stderr.write(JSON.stringify({ error: { code: "OPENKEY_OWNER_MISMATCH", message: "refused" } }) + "\\n");
    process.exit(5);
  }
  if (cfg.loginMode === "declined") {
    process.stdout.write(JSON.stringify({
      authenticated: true,
      ownerDid: cfg.whoamiOwnerDid,
      permissions: [],
      declined: [{ service: "tinycloud.kv", path: "vault/secrets/CONNECTOR_CREDENTIAL_MASTER", actions: ["tinycloud.kv/put"] }],
    }) + "\\n");
    process.exit(0);
  }

  const owner = argv[argv.indexOf("--owner") + 1];
  const space = \`tinycloud:\${owner.slice(4).toLowerCase()}:secrets\`;
  const permissions = [
    { service: "tinycloud.kv", space, path: "vault/secrets/CONNECTOR_CREDENTIAL_MASTER", actions: ["tinycloud.kv/get"] },
    { service: "tinycloud.kv", space, path: "vault/secrets/CONNECTOR_CREDENTIAL_MASTER", actions: ["tinycloud.kv/put"] },
    { service: "tinycloud.capabilities", space, path: "", actions: ["tinycloud.capabilities/read"] },
  ];
  permissions.push({
    service: "tinycloud.encryption",
    space: "encryption",
    path: \`urn:tinycloud:encryption:\${owner}:default\${cfg.loginMode === "wide_scope" ? "" : "/secrets/connector_credential_master"}\`,
    actions: ["tinycloud.encryption/key.create", ...(cfg.loginMode === "missing_decrypt" ? [] : ["tinycloud.encryption/decrypt"])],
  });
  process.stdout.write(JSON.stringify({
    authenticated: true,
    ownerDid: cfg.whoamiOwnerDid,
    permissions,
    declined: [],
    expiresAt: "2099-01-01T01:00:00.000Z",
  }) + "\\n");
  process.exit(0);
}

if (cmd[0] === "auth" && cmd[1] === "whoami") {
  if (cfg.whoamiMode === "exit_nonzero") {
    process.stderr.write(JSON.stringify({ error: { code: "AUTH_REQUIRED", message: "not signed in" } }) + "\\n");
    process.exit(3);
  }
  if (cfg.whoamiMode === "garbage_json") {
    process.stdout.write("not valid json {{{");
    process.exit(0);
  }
  if (cfg.whoamiMode === "missing_owner") {
    process.stdout.write(JSON.stringify({
      profile: "connector-master-backup",
      ownerDid: null,
      authenticated: true,
    }) + "\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    profile: "connector-master-backup",
    ownerDid: cfg.whoamiOwnerDid,
    authenticated: cfg.whoamiAuthenticated,
  }) + "\\n");
  process.exit(0);
}

if (cmd[0] === "auth" && cmd[1] === "logout") {
  process.stdout.write(JSON.stringify({ profile: "connector-master-backup", authenticated: false }) + "\\n");
  process.exit(0);
}

if (cmd[0] === "secrets" && cmd[1] === "wait") {
  if (cfg.exists) {
    process.stdout.write(JSON.stringify({ status: "ready", names: ["CONNECTOR_CREDENTIAL_MASTER"] }) + "\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    status: "pending",
    present: [],
    pending: ["CONNECTOR_CREDENTIAL_MASTER"],
  }) + "\\n");
  process.exit(8);
}

if (cmd[0] === "secrets" && cmd[1] === "put") {
  if (cfg.putFails) {
    process.stderr.write(JSON.stringify({ error: { code: "STORAGE_ERROR", message: "boom" } }) + "\\n");
    process.exit(1);
  }
  fs.writeFileSync(path.join(cfg.stateDir, "stored-secret"), stdin, "utf8");
  process.stdout.write(JSON.stringify({ name: "CONNECTOR_CREDENTIAL_MASTER", written: true }) + "\\n");
  process.exit(0);
}

if (cmd[0] === "secrets" && cmd[1] === "get") {
  if (cfg.readFails) process.exit(5);
  const storedPath = path.join(cfg.stateDir, "stored-secret");
  const val = fs.existsSync(storedPath) ? fs.readFileSync(storedPath, "utf8") : cfg.storedValue;
  process.stdout.write(val);
  process.exit(0);
}

process.stderr.write(JSON.stringify({ error: { code: "UNKNOWN_CMD", message: cmd.join(" ") } }) + "\\n");
process.exit(2);
`,
    "utf8",
  );
  chmodSync(fakeNpx, 0o755);
  return { binDir, logFile, rogueFlagFile };
}

interface CheckCall {
  argv: string[];
  authorized: boolean;
  hasCheckToken: boolean;
  body: string;
}

function recordCheckCalls(sandbox: string, binDir: string, httpStatus: number): string {
  const path = join(sandbox, "checks.jsonl");
  const curl = join(binDir, "curl");
  writeFileSync(curl, `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const data = argv[argv.indexOf("--data-binary") + 1];
const body = fs.readFileSync(data.slice(1), "utf8");
const { output } = JSON.parse(body);
const invalidOutput = ["title", "summary", "text"].some((key) =>
  typeof output?.[key] !== "string" || !output[key].trim());
const status = invalidOutput ? 422 : ${httpStatus};
fs.appendFileSync(${JSON.stringify(path)}, JSON.stringify({
  argv,
  authorized: argv[argv.indexOf("--header") + 1] === "@-" &&
    fs.readFileSync(0, "utf8") === ${JSON.stringify(`Authorization: Bearer ${CHECK_TOKEN}\n`)},
  hasCheckToken: Object.values(process.env).includes(${JSON.stringify(CHECK_TOKEN)}),
  body,
}) + "\\n");
process.stdout.write(String(status));
if (status >= 400) {
  process.stderr.write("synthetic API failure body\\n");
  process.exitCode = 22;
}
`, { mode: 0o755 });
  return path;
}

function readCalls(logFile: string): RecordedCall[] {
  try {
    return readFileSync(logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RecordedCall);
  } catch {
    return [];
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen >= 0) {
      const state = stat.slice(closeParen + 2).trimStart()[0];
      if (state === "Z") return false;
    }
  } catch {
    return false;
  }
  return true;
}

async function waitUntilDead(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await Bun.sleep(25);
  }
  return !isPidAlive(pid);
}

function makeRecipient(dir: string): { identity: string; recipient: string } {
  const identity = join(dir, "recipient.key");
  const keygen = Bun.spawnSync(["age-keygen", "-o", identity]);
  if (keygen.exitCode !== 0) throw new Error("could not create fixture recipient");
  const publicKey = Bun.spawnSync(["age-keygen", "-y", identity]);
  if (publicKey.exitCode !== 0) throw new Error("could not read fixture public key");
  return { identity, recipient: publicKey.stdout.toString().trim() };
}

async function runScript(
  envOverrides: Record<string, string | undefined>,
  fakeConfig?: FakeCliConfig,
  checkStatus = 201,
): Promise<{
  stdout: string;
  stderr: string;
  code: number;
  calls: RecordedCall[];
  tmpRoot: string;
  rogueCalled: boolean;
  identity: string;
  checkCalls: CheckCall[];
}> {
  const sandbox = makeTempDir("tc3895-test-");
  const tmpRoot = join(sandbox, "tmp");
  mkdirSync(tmpRoot, { recursive: true });
  const { binDir, logFile, rogueFlagFile } = createFakeNpx(sandbox, fakeConfig);
  const checkLog = recordCheckCalls(sandbox, binDir, checkStatus);
  const { identity, recipient } = makeRecipient(sandbox);

  const env: Record<string, string> = {
    HOME: sandbox,
    AGE_RECIPIENT: recipient,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    TMPDIR: tmpRoot,
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: CHECK_SHA,
    GITHUB_RUN_ID: "12345",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_TOKEN: CHECK_TOKEN,
    OWNER_DID,
    CONNECTOR_CREDENTIAL_MASTER: SECRET_VALUE,
    TC_BACKUP_APPROVAL_TIMEOUT_SECONDS: "10",
    TC_BACKUP_POLL_SLEEP_SECONDS: "0.05",
  };
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }

  const proc = Bun.spawn(["bash", SCRIPT], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return {
    stdout,
    stderr,
    code,
    calls: readCalls(logFile),
    tmpRoot,
    rogueCalled: existsSync(rogueFlagFile),
    identity,
    checkCalls: existsSync(checkLog)
      ? readFileSync(checkLog, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as CheckCall)
      : [],
  };
}

describe("backup-connector-master.sh", () => {
  test("files exactly one check with the same ciphertext as the log and no plaintext", async () => {
    const result = await runScript({}, { loginMode: "pending_then_ok" });
    expect(result.code).toBe(0);
    expect(result.checkCalls).toHaveLength(1);
    const call = result.checkCalls[0]!;
    expect(call.argv).toContain("https://api.github.com/repos/TinyCloudLabs/tinychat/check-runs");
    expect(call.body).not.toContain(APPROVAL_URL);
    expect(call.body).not.toContain(SECRET_VALUE);
    expect(call.body).not.toContain(CHECK_TOKEN);
    const armor = result.stdout.match(ARMOR);
    expect(armor).toHaveLength(1);
    expect(JSON.parse(call.body)).toEqual({
      name: "Run data",
      head_sha: CHECK_SHA,
      external_id: "12345:1",
      conclusion: "neutral",
      output: { title: "Run data", summary: "Run data", text: armor![0] },
    });
  });

  test("stops before checking or writing the secret if GitHub does not create the check", async () => {
    for (const status of [403, 302]) {
      const result = await runScript({}, {}, status);
      expect(result.code).toBe(1);
      expect(result.checkCalls).toHaveLength(1);
      expect(statuses(result.stdout)).toBe("status=link_delivery_failed\nmatch=no\n");
      expect(result.stderr).toBe("");
      expect(result.calls.some((c) => c.argv.includes("secrets"))).toBe(false);
      expect(result.calls.some((c) => c.argv.includes("logout"))).toBe(true);
    }
    const withoutLink = await runScript({}, { loginMode: "no_link" });
    expect(withoutLink.code).toBe(1);
    expect(withoutLink.stdout).toBe("status=link_delivery_failed\nmatch=no\n");
    expect(withoutLink.checkCalls).toEqual([]);
    expect(withoutLink.calls.some((c) => c.argv.includes("secrets"))).toBe(false);
  });

  test("sends the check token only through curl's header stdin, not through child environments or argv", async () => {
    const result = await runScript({});
    expect(result.code).toBe(0);
    expect(result.calls.length).toBeGreaterThanOrEqual(6);
    expect(result.calls.every((call) => !call.hasCheckToken)).toBe(true);
    expect(result.checkCalls).toHaveLength(1);
    const call = result.checkCalls[0]!;
    expect(call.authorized).toBe(true);
    expect(call.hasCheckToken).toBe(false);
    expect(call.argv.join(" ")).not.toContain(CHECK_TOKEN);
    expect(result.stdout + result.stderr).not.toContain(CHECK_TOKEN);
  });

  test("does not print an approval URL or digest, and never succeeds without readback", async () => {
    const result = await runScript({});
    expect(result.stdout + result.stderr).not.toContain(APPROVAL_URL);
    expect(result.stdout + result.stderr).not.toContain(SECRET_PREFIX_8);
    expect(result.code).toBe(0);
    expect(statuses(result.stdout)).toBe("match=yes\n");
  });

  test("writes exact bytes on stdin through the pinned CLI, then reads them back and cleans up", async () => {
    const result = await runScript({ TC_PRIVATE_KEY: "0xdeadbeef" });

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.rogueCalled).toBe(false);
    expect(statuses(result.stdout)).toBe("match=yes\n");
    const envelopes = result.stdout.match(ARMOR) ?? [];
    expect(envelopes).toHaveLength(1);
    const opened = Bun.spawnSync(["age", "--decrypt", "--identity", result.identity], { stdin: Buffer.from(envelopes[0]!) });
    expect(opened.exitCode).toBe(0);
    expect(opened.stdout.toString()).toBe(`${APPROVAL_URL}\n`);

    // No readable URL, value or digest in either output stream.
    const combined = result.stdout + result.stderr;
    expect(combined).not.toContain(SECRET_VALUE);
    expect(combined).not.toContain(SECRET_PREFIX_8);
    expect(combined).not.toContain(APPROVAL_URL);
    expect(combined).not.toContain(SECRET_SHA256);

    // Temp dir created by the script must be removed by the trap.
    expect(readdirSync(result.tmpRoot)).toEqual([]);

    // Never forwards TC_PRIVATE_KEY or CONNECTOR_CREDENTIAL_MASTER to the pinned CLI.
    expect(result.calls.length).toBeGreaterThanOrEqual(6);
    for (const call of result.calls) {
      expect(call.npxPrefix).toEqual(["-y", "-p", "@tinycloud/cli@1.33.6", "tinycloud"]);
      expect(call.hasPrivateKey).toBe(false);
      expect(call.hasSecretEnv).toBe(false);
      expect(call.argv.join(" ")).not.toContain(SECRET_VALUE);
      expect(call.tcHome).toMatch(/tc-backup-cmk\.[^/]+\/tc-home$/);
    }

    // Exact KV name and exact encryption key; no list or network-wide decrypt.
    const loginCall = result.calls.find((c) => c.argv.includes("login"));
    expect(loginCall).toBeDefined();
    expect(loginCall!.argv).toContain("--no-popup");
    expect(loginCall!.argv).toContain("--expiry");
    expect(loginCall!.argv[loginCall!.argv.indexOf("--expiry") + 1]).toBe("1h");
    expect(loginCall!.argv).toContain("--owner");
    expect(loginCall!.argv[loginCall!.argv.indexOf("--owner") + 1]).toBe(OWNER_DID);
    expect(loginCall!.argv).not.toContain("--paste");
    expect(loginCall!.argv).toContain("--no-renew");
    expect(loginCall!.manifest).toEqual({
      manifest_version: 1,
      app_id: "xyz.tinycloud.tinychat-connector-master-backup",
      name: "One-off backup of CONNECTOR_CREDENTIAL_MASTER",
      space: "secrets",
      permissions: [
        {
          service: "tinycloud.kv",
          path: "vault/secrets/CONNECTOR_CREDENTIAL_MASTER",
          actions: ["get", "put"],
          skipPrefix: true,
        },
        {
          service: "tinycloud.capabilities",
          path: "",
          actions: ["read"],
          skipPrefix: true,
        },
        {
          service: "tinycloud.encryption",
          space: "encryption",
          path: `urn:tinycloud:encryption:${OWNER_DID}:default/secrets/connector_credential_master`,
          actions: ["key.create", "decrypt"],
          skipPrefix: true,
        },
      ],
    });

    // Check secrets put receives exact bytes on stdin only and never in argv.
    const putCall = result.calls.find((c) => c.argv.includes("put"));
    expect(putCall).toBeDefined();
    expect(putCall!.argv).toContain("--stdin");
    expect(putCall!.argv).toContain("CONNECTOR_CREDENTIAL_MASTER");
    expect(putCall!.stdin).toBe(SECRET_VALUE);
    const putIndex = result.calls.indexOf(putCall!);
    expect(result.calls[putIndex - 1]!.argv).toContain("wait");
    expect(result.calls[putIndex + 1]!.argv).toContain("--raw");

    // Must finish with auth logout.
    const lastCall = result.calls[result.calls.length - 1]!;
    expect(lastCall.argv).toContain("auth");
    expect(lastCall.argv).toContain("logout");
  });

  test("preserves multiline bytes and emits no value, including in workflow commands", async () => {
    const value = "first-secret-line\n\nsecond-secret-line\nthird-secret-line\n";
    const result = await runScript({ GITHUB_ACTIONS: "true", CONNECTOR_CREDENTIAL_MASTER: value });
    expect(result.code).toBe(0);
    expect(statuses(result.stdout)).toBe("match=yes\n");
    for (const line of value.split("\n").filter(Boolean)) {
      expect(result.stdout + result.stderr).not.toContain(line);
    }
    expect(result.calls.find((c) => c.argv.includes("put"))?.stdin).toBe(value);
    expect(readdirSync(result.tmpRoot)).toEqual([]);
  });

  test("resumes when auth login exits 8 while pending without duplicating the approval link", async () => {
    const result = await runScript({}, { loginMode: "pending_then_ok" });
    expect(result.code).toBe(0);
    expect(statuses(result.stdout)).toBe("match=yes\n");
    expect(result.stdout.match(ARMOR)).toHaveLength(1);
    const loginCalls = result.calls.filter((c) => c.argv.includes("login"));
    expect(loginCalls.length).toBe(2);
    expect(readdirSync(result.tmpRoot)).toEqual([]);
  });

  test("rejects broader or insufficient authority before writing", async () => {
    for (const loginMode of ["wide_scope", "missing_decrypt"] as const) {
      const result = await runScript({}, { loginMode });
      expect(result.code).toBe(1);
      expect(statuses(result.stdout)).toBe("status=permission_scope_refused\nmatch=no\n");
      expect(result.calls.some((c) => c.argv.includes("put"))).toBe(false);
    }
  });

  test("an unreadable copy cannot report a match, even after a successful write", async () => {
    const result = await runScript({}, { readFails: true });
    expect(result.code).toBe(1);
    expect(statuses(result.stdout)).toBe("match=no\n");
    expect(result.calls.some((c) => c.argv.includes("put"))).toBe(true);
    expect(result.calls.some((c) => c.argv.includes("--raw"))).toBe(true);
  });

  test("rejects a missing or invalid recipient before requesting approval", async () => {
    for (const recipient of ["", "not-an-age-key", `age1${"a".repeat(58)}`]) {
      const result = await runScript({ AGE_RECIPIENT: recipient });
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("status=recipient_invalid\nmatch=no\n");
      expect(result.calls).toEqual([]);
    }
  });

  test("refuses a non-main ref before invoking tinycloud", async () => {
    for (const ref of ["refs/heads/feat/other", "refs/pull/123/merge", ""]) {
      const result = await runScript({ GITHUB_REF: ref });
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("ref=refused\nmatch=no\n");
      expect(result.stderr).toBe("");
      expect(result.calls).toEqual([]);
      expect(readdirSync(result.tmpRoot)).toEqual([]);
    }
  });

  test("refuses empty or malformed OWNER_DID and missing secret before invoking tinycloud", async () => {
    for (const badOwner of ["", "did:key:z123", "0xabcdef0123456789abcdef0123456789abcdef01", "did:pkh:eip155:1:0x1234"]) {
      const result = await runScript({ OWNER_DID: badOwner });
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("owner_did=invalid\nmatch=no\n");
      expect(result.calls).toEqual([]);
    }

    const missingSecret = await runScript({ CONNECTOR_CREDENTIAL_MASTER: "" });
    expect(missingSecret.code).toBe(1);
    expect(missingSecret.stdout).toBe("secret=CONNECTOR_CREDENTIAL_MASTER value=missing\nmatch=no\n");
    expect(missingSecret.calls).toEqual([]);
  });

  test("refuses wrong owner, same address on a different chain id, missing ownerDid, garbage JSON and non-zero whoami", async () => {
    const wrongOwner = await runScript({}, { whoamiOwnerDid: WRONG_OWNER_DID });
    expect(wrongOwner.code).toBe(1);
    expect(statuses(wrongOwner.stdout)).toBe("status=owner_mismatch\nmatch=no\n");
    expect(wrongOwner.stdout + wrongOwner.stderr).not.toContain(SECRET_VALUE);
    expect(wrongOwner.stdout + wrongOwner.stderr).not.toContain(WRONG_OWNER_DID);
    expect(wrongOwner.calls.some((c) => c.argv.includes("put"))).toBe(false);
    expect(wrongOwner.calls.some((c) => c.argv.includes("logout"))).toBe(true);
    expect(readdirSync(wrongOwner.tmpRoot)).toEqual([]);

    const wrongChain = await runScript({}, { whoamiOwnerDid: OWNER_DID_OTHER_CHAIN });
    expect(wrongChain.code).toBe(1);
    expect(statuses(wrongChain.stdout)).toBe("status=owner_mismatch\nmatch=no\n");
    expect(wrongChain.calls.some((c) => c.argv.includes("put"))).toBe(false);
    expect(wrongChain.calls.some((c) => c.argv.includes("logout"))).toBe(true);
    expect(readdirSync(wrongChain.tmpRoot)).toEqual([]);

    const missingOwner = await runScript({}, { whoamiMode: "missing_owner" });
    expect(missingOwner.code).toBe(1);
    expect(statuses(missingOwner.stdout)).toBe("status=owner_mismatch\nmatch=no\n");
    expect(missingOwner.calls.some((c) => c.argv.includes("put"))).toBe(false);
    expect(missingOwner.calls.some((c) => c.argv.includes("logout"))).toBe(true);
    expect(readdirSync(missingOwner.tmpRoot)).toEqual([]);

    const garbage = await runScript({}, { whoamiMode: "garbage_json" });
    expect(garbage.code).toBe(1);
    expect(statuses(garbage.stdout)).toBe("status=owner_mismatch\nmatch=no\n");
    expect(garbage.calls.some((c) => c.argv.includes("put"))).toBe(false);
    expect(garbage.calls.some((c) => c.argv.includes("logout"))).toBe(true);
    expect(readdirSync(garbage.tmpRoot)).toEqual([]);

    const nonZero = await runScript({}, { whoamiMode: "exit_nonzero" });
    expect(nonZero.code).toBe(1);
    expect(statuses(nonZero.stdout)).toBe("status=owner_check_failed\nmatch=no\n");
    expect(nonZero.calls.some((c) => c.argv.includes("put"))).toBe(false);
    expect(nonZero.calls.some((c) => c.argv.includes("logout"))).toBe(true);
    expect(readdirSync(nonZero.tmpRoot)).toEqual([]);
  });

  test("refuses to overwrite an existing secret (add-only) and never calls secrets put", async () => {
    const result = await runScript({}, { exists: true, storedValue: "different-fixture" });
    expect(result.code).toBe(1);
    expect(statuses(result.stdout)).toBe("status=already_present\nmatch=no\n");
    expect(result.stderr).toBe("");
    expect(result.stdout + result.stderr).not.toContain(SECRET_VALUE);
    expect(result.stdout + result.stderr).not.toContain(SECRET_PREFIX_8);
    expect(result.calls.some((c) => c.argv.includes("put"))).toBe(false);
    expect(result.calls.some((c) => c.argv.includes("logout"))).toBe(true);
    expect(readdirSync(result.tmpRoot)).toEqual([]);
  });

  test("exits 0 when existing secret is already present and matches under decrypt-enabled read-back", async () => {
    const result = await runScript({}, { exists: true, storedValue: SECRET_VALUE });
    expect(result.code).toBe(0);
    expect(statuses(result.stdout)).toBe("status=already_present\nmatch=yes\n");
    expect(result.calls.some((c) => c.argv.includes("put"))).toBe(false);
    expect(readdirSync(result.tmpRoot)).toEqual([]);
  });

  test("refuses non-OpenKey approval links, runs auth logout unconditionally and removes temp dir on failure", async () => {
    const result = await runScript({}, { loginMode: "bad_url" });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("status=approval_link_refused\nmatch=no\n");
    expect(result.stdout).not.toContain("evil.example");
    expect(result.calls.some((c) => c.argv.includes("put"))).toBe(false);
    expect(result.calls.some((c) => c.argv.includes("logout"))).toBe(true);
    expect(readdirSync(result.tmpRoot)).toEqual([]);
  });

  test("refuses when any requested permission is declined and never calls secrets put", async () => {
    const result = await runScript({}, { loginMode: "declined" });
    expect(result.code).toBe(1);
    expect(statuses(result.stdout)).toBe("status=permission_declined\nmatch=no\n");
    expect(result.calls.some((c) => c.argv.includes("put"))).toBe(false);
    expect(result.calls.some((c) => c.argv.includes("logout"))).toBe(true);
    expect(readdirSync(result.tmpRoot)).toEqual([]);
  });

  test("kills the login CLI child process group on timeout, runs auth logout and removes temp dir", async () => {
    const pidDir = makeTempDir("tc3895-pids-");
    const hangPidFile = join(pidDir, "pids.json");
    const result = await runScript(
      { TC_BACKUP_APPROVAL_TIMEOUT_SECONDS: "2", TC_BACKUP_POLL_SLEEP_SECONDS: "0.05" },
      { loginMode: "hang", hangPidFile },
    );
    expect(result.code).toBe(1);
    expect(statuses(result.stdout)).toBe("status=approval_timeout\nmatch=no\n");
    expect(result.stderr).toBe("");
    expect(result.calls.some((c) => c.argv.includes("put"))).toBe(false);
    expect(result.calls.some((c) => c.argv.includes("logout"))).toBe(true);
    expect(readdirSync(result.tmpRoot)).toEqual([]);

    expect(existsSync(hangPidFile)).toBe(true);
    const { cliPid, grandchildPid } = JSON.parse(readFileSync(hangPidFile, "utf8")) as {
      cliPid: number;
      grandchildPid: number;
    };
    expect(await waitUntilDead(cliPid)).toBe(true);
    expect(await waitUntilDead(grandchildPid)).toBe(true);
  });

  test("fails closed with status=setsid_missing when setsid is unavailable", async () => {
    const sandbox = makeTempDir("tc3895-nosetsid-");
    const restrictedBin = join(sandbox, "no-setsid-bin");
    const tmpRoot = join(sandbox, "tmp");
    mkdirSync(restrictedBin, { recursive: true });
    mkdirSync(tmpRoot, { recursive: true });
    const { binDir, logFile } = createFakeNpx(sandbox);
    const { recipient } = makeRecipient(sandbox);

    for (const tool of ["age", "bash", "node", "sha256sum", "awk", "mktemp", "chmod", "mkdir", "rm", "date", "sleep", "tr", "timeout", "env"]) {
      const resolved = Bun.which(tool);
      if (resolved) symlinkSync(resolved, join(restrictedBin, tool));
    }

    const proc = Bun.spawn(["bash", SCRIPT], {
      env: {
        PATH: `${binDir}:${restrictedBin}`,
        HOME: sandbox,
        AGE_RECIPIENT: recipient,
        TMPDIR: tmpRoot,
        GITHUB_REF: "refs/heads/main",
        OWNER_DID,
        CONNECTOR_CREDENTIAL_MASTER: SECRET_VALUE,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const calls = readCalls(logFile);
    expect(code).toBe(1);
    expect(stdout).toBe("status=setsid_missing\nmatch=no\n");
    expect(stderr).toBe("");
    expect(calls.some((c) => c.argv.includes("put"))).toBe(false);
    expect(calls.some((c) => c.argv.includes("logout"))).toBe(true);
    expect(readdirSync(tmpRoot)).toEqual([]);
  });

  test("logs fixed error, logs out and removes temp dir when secrets put fails", async () => {
    const result = await runScript({}, { putFails: true });
    expect(result.code).toBe(1);
    expect(statuses(result.stdout)).toBe("status=write_failed\nmatch=no\n");
    expect(result.stderr).toBe("");
    expect(result.stdout + result.stderr).not.toContain(SECRET_VALUE);
    expect(result.calls.some((c) => c.argv.includes("logout"))).toBe(true);
    expect(readdirSync(result.tmpRoot)).toEqual([]);
  });
});

function stripShellComments(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

describe("backup-connector-master.yml workflow structure", () => {
  test("enforces dispatch-only, main-only before checkout, production-api, read permissions, pinned SHAs, sparse-checkout and no artifacts or set -x", () => {
    const raw = readFileSync(WORKFLOW, "utf8");
    const doc = yaml.load(raw) as Record<string, any>;

    // workflow_dispatch only.
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
    expect(doc.on.workflow_dispatch.inputs.age_recipient).toMatchObject({ type: "string", required: true });

    // Minimal permissions and concurrency group.
    expect(doc.permissions).toEqual({ contents: "read" });
    expect(typeof doc.concurrency?.group).toBe("string");
    expect(doc.concurrency.group.length).toBeGreaterThan(0);

    // Single job guarded by main ref, production-api environment, bounded timeout.
    const jobNames = Object.keys(doc.jobs);
    expect(jobNames).toEqual(["backup"]);
    const job = doc.jobs.backup;
    expect(job.if).toBe("github.ref == 'refs/heads/main'");
    expect(job.environment).toEqual({ name: "production-api" });
    expect(job["timeout-minutes"]).toBe(210);
    expect(job.permissions).toEqual({ contents: "read", checks: "write" });

    // Main-ref guard step runs BEFORE checkout.
    const steps = job.steps as Array<Record<string, any>>;
    const guardIndex = steps.findIndex(
      (s) => typeof s.run === "string" && s.run.includes("refs/heads/main") && s.run.includes("exit 1"),
    );
    const checkoutIndex = steps.findIndex(
      (s) => typeof s.uses === "string" && s.uses.startsWith("actions/checkout@"),
    );
    expect(guardIndex).toBe(0);
    expect(checkoutIndex).toBeGreaterThan(guardIndex);

    // Checkout uses sparse-checkout for scripts/ops only and disables credential persistence.
    const checkoutStep = steps[checkoutIndex]!;
    expect(checkoutStep.with).toEqual({
      "persist-credentials": false,
      "sparse-checkout": "scripts/ops",
    });

    // Every action is pinned to a full 40-hex commit SHA.
    const actionSteps = steps.filter((s) => typeof s.uses === "string");
    expect(actionSteps.length).toBeGreaterThanOrEqual(2);
    for (const step of actionSteps) {
      expect(step.uses).toMatch(/^[^@]+@[0-9a-f]{40}$/);
    }

    // Secret appears only in the env of the one backup step.
    const stepsReferencingSecret = steps.filter((s) =>
      JSON.stringify(s).includes("CONNECTOR_CREDENTIAL_MASTER"),
    );
    expect(stepsReferencingSecret.length).toBe(1);
    expect(stepsReferencingSecret[0]!.env?.CONNECTOR_CREDENTIAL_MASTER).toBe(
      "${{ secrets.CONNECTOR_CREDENTIAL_MASTER }}",
    );
    expect(stepsReferencingSecret[0]!.env?.OWNER_DID).toBe("${{ vars.TC_BACKUP_OWNER_DID }}");
    expect(stepsReferencingSecret[0]!.env?.AGE_RECIPIENT).toBe("${{ inputs.age_recipient }}");
    expect(steps.filter((s) => s.env?.GITHUB_TOKEN)).toEqual(stepsReferencingSecret);
    expect(stepsReferencingSecret[0]!.env?.GITHUB_TOKEN).toBe("${{ github.token }}");

    // No artifact uploads and no shell tracing (ignoring comments).
    expect(raw).not.toMatch(/upload-artifact/i);
    for (const step of steps) {
      if (typeof step.run === "string") {
        expect(stripShellComments(step.run)).not.toMatch(/\bset\s+-[a-zA-Z]*x\b/);
      }
    }
    const scriptBody = stripShellComments(readFileSync(SCRIPT, "utf8"));
    expect(scriptBody).not.toMatch(/\bset\s+-[a-zA-Z]*x\b/);
    expect(scriptBody).not.toContain("<<<");
  });
});
