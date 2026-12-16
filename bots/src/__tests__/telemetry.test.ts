import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotManager, type Sandbox, type SandboxLauncher } from "../bot";
import type { GatewayConfig } from "../config";
import { Gateway } from "../gateway";
import type { BotLayout } from "../layout";
import { createApp, INTERNAL_SYSTEM_OWNER, INTERNAL_TELEMETRY_PATH } from "../server";
import { signedCallHeader } from "../signed-call";
import {
  countAsleepOnDisk,
  readCgroupTelemetry,
  readDiskTelemetry,
  RollingLatency,
  type SupervisorTelemetry,
} from "../telemetry";

const BOT_A = "a".repeat(64);
const BOT_B = "b".repeat(64);
const BOT_C = "c".repeat(64);
const SECRET = "s".repeat(64);

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("RollingLatency", () => {
  test("returns null percentiles when empty and computes p50/p95/max accurately", () => {
    const ring = new RollingLatency(4);
    expect(ring.summary()).toEqual({ count: 0, lastMs: null, p50Ms: null, p95Ms: null, maxMs: null });

    ring.record(Number.NaN);
    ring.record(Number.POSITIVE_INFINITY);
    expect(ring.summary().count).toBe(0);

    ring.record(10);
    ring.record(20);
    ring.record(30);
    ring.record(100);
    expect(ring.summary()).toEqual({ count: 4, lastMs: 100, p50Ms: 20, p95Ms: 100, maxMs: 100 });

    // Wraps around ring capacity while keeping monotonic count.
    ring.record(5);
    expect(ring.summary()).toEqual({ count: 5, lastMs: 5, p50Ms: 20, p95Ms: 100, maxMs: 100 });
  });
});

describe("host telemetry collectors", () => {
  test("readCgroupTelemetry parses parent cgroup files and child sandbox maxima without exposing bot IDs", () => {
    const dir = makeTempDir("bots-cgroup-test-");
    try {
      writeFileSync(join(dir, "memory.current"), "104857600\n");
      writeFileSync(join(dir, "memory.max"), "6442450944\n");
      writeFileSync(join(dir, "memory.swap.max"), "0\n");
      writeFileSync(join(dir, "memory.events"), "low 0\nhigh 1\nmax 2\noom 3\noom_kill 1\n");
      writeFileSync(join(dir, "pids.current"), "42\n");
      writeFileSync(join(dir, "pids.max"), "2048\n");
      writeFileSync(join(dir, "cpu.stat"), "usage_usec 12345\nnr_throttled 7\nthrottled_usec 98765\n");

      mkdirSync(join(dir, BOT_A));
      writeFileSync(join(dir, BOT_A, "memory.current"), "50000000\n");
      writeFileSync(join(dir, BOT_A, "pids.current"), "12\n");

      mkdirSync(join(dir, BOT_B));
      writeFileSync(join(dir, BOT_B, "memory.current"), "80000000\n");
      writeFileSync(join(dir, BOT_B, "pids.current"), "25\n");

      // Non-bot dir should be ignored for sandbox maxima.
      mkdirSync(join(dir, "restore"));
      writeFileSync(join(dir, "restore", "memory.current"), "999999999\n");

      const stats = readCgroupTelemetry(dir);
      expect(stats).toEqual({
        memoryCurrentBytes: 104857600,
        memoryMaxBytes: 6442450944,
        memorySwapMaxBytes: 0,
        memoryOomEvents: 3,
        memoryOomKillEvents: 1,
        pidsCurrent: 42,
        pidsMax: 2048,
        cpuNrThrottled: 7,
        cpuThrottledUsec: 98765,
        maxSandboxMemoryBytes: 80000000,
        maxSandboxPids: 25,
      });
      const json = JSON.stringify(stats);
      expect(json).not.toContain(BOT_A);
      expect(json).not.toContain(BOT_B);

      writeFileSync(join(dir, "memory.max"), "max\n");
      writeFileSync(join(dir, "pids.max"), "max\n");
      const unbounded = readCgroupTelemetry(dir);
      expect(unbounded?.memoryMaxBytes).toBeNull();
      expect(unbounded?.pidsMax).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("readCgroupTelemetry returns null when cgroup directory is absent", () => {
    expect(readCgroupTelemetry("/nonexistent/cgroup/bots-path-for-test")).toBeNull();
  });

  test("readDiskTelemetry returns valid non-negative metrics and null on missing path", () => {
    const dir = makeTempDir("bots-disk-test-");
    try {
      const stats = readDiskTelemetry(dir);
      expect(stats).not.toBeNull();
      expect(stats!.totalBytes).toBeGreaterThan(0);
      expect(stats!.usedBytes).toBeGreaterThanOrEqual(0);
      expect(stats!.freeBytes).toBeGreaterThanOrEqual(0);
      expect(stats!.totalInodes).toBeGreaterThanOrEqual(0);
      expect(stats!.usedInodes).toBeGreaterThanOrEqual(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(readDiskTelemetry("/nonexistent/disk-path-for-test")).toBeNull();
  });

  test("countAsleepOnDisk counts only inactive 64-hex bot directories and ignores owners/ and symlinks", () => {
    const dir = makeTempDir("bots-asleep-test-");
    try {
      mkdirSync(join(dir, BOT_A));
      mkdirSync(join(dir, BOT_B));
      mkdirSync(join(dir, BOT_C));
      mkdirSync(join(dir, "owners"));
      mkdirSync(join(dir, "not-a-bot-id"));
      const linkTarget = join(dir, "owners");
      symlinkSync(linkTarget, join(dir, "d".repeat(64)));

      expect(countAsleepOnDisk(dir, new Set([BOT_A]))).toBe(2);
      expect(countAsleepOnDisk(dir, new Set([BOT_A, BOT_B, BOT_C]))).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Gateway.telemetry", () => {
  const baseCfg: GatewayConfig = {
    egressRoot: "/tmp/egress",
    modelKey: "test-key",
    upstream: "http://127.0.0.1:9",
    models: ["test-model"],
    maxTokens: 100,
    botDailyTokens: 500,
    ownerDailyTokens: 600,
    globalDailyTokens: 1000,
    turnSoftLimit: 20,
    maxBodyBytes: 1024,
    maxResponseBytes: 4096,
    connectTimeoutMs: 500,
    totalTimeoutMs: 1000,
    bodyTimeoutMs: 500,
    budgetFile: "/tmp/budget.json",
  };

  test("tracks denials, upstream errors, turn soft limit trips, and budget totals", async () => {
    let now = 1_700_000_000_000;
    let shouldFailUpstream = false;
    const gateway = new Gateway(baseCfg, {
      now: () => now,
      fetch: async () => {
        if (shouldFailUpstream) throw new Error("network down");
        return Response.json({
          choices: [{ message: { role: "assistant", content: "hi" } }],
          usage: { total_tokens: 50 },
        });
      },
    });
    gateway.setToken(BOT_A, "t".repeat(64));

    // Token denial
    await gateway.handle(BOT_A, new Request("http://gateway/v1/models", { method: "GET" }));
    // Route denial
    await gateway.handle(BOT_A, new Request("http://gateway/v1/unknown", {
      method: "GET",
      headers: { authorization: `Bearer ${"t".repeat(64)}` },
    }));
    // Body size denial
    await gateway.handle(BOT_A, new Request("http://gateway/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${"t".repeat(64)}`, "content-length": "99999" },
      body: "{}",
    }));
    // Successful chat that trips turnSoftLimit (50 > 20)
    gateway.beginTurn(BOT_A);
    const okRes = await gateway.handle(BOT_A, new Request("http://gateway/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${"t".repeat(64)}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "hi" }] }),
    }));
    expect(okRes.status).toBe(200);
    await okRes.text();
    await gateway.endTurn(BOT_A);

    // Upstream error
    shouldFailUpstream = true;
    const errRes = await gateway.handle(BOT_A, new Request("http://gateway/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${"t".repeat(64)}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "hi" }] }),
    }));
    expect(errRes.status).toBe(502);

    now += 15_000;
    const snap = gateway.telemetry({
      dstackSocketReachable: true,
      secretsReady: true,
      approvalRequesterDid: "did:key:z6Mkexample",
      courierEnabled: false,
    });
    expect(snap.reachable).toBe(true);
    expect(snap.uptimeSec).toBe(15);
    expect(snap.dstackSocketReachable).toBe(true);
    expect(snap.secretsReady).toBe(true);
    expect(snap.approvalRequesterDid).toBe("did:key:z6Mkexample");
    expect(snap.budgetStoreHealthy).toBe(true);
    expect(snap.ownersStoreHealthy).toBe(true);
    expect(snap.inflightModelCalls).toBe(0);
    expect(snap.openMcpCalls).toBe(0);
    expect(snap.budget.globalDailyTokensUsed).toBe(50);
    expect(snap.budget.globalDailyTokens).toBe(1000);
    expect(snap.counters.denials.token).toBe(1);
    expect(snap.counters.denials.route).toBe(1);
    expect(snap.counters.denials.body_size).toBe(1);
    expect(snap.counters.upstreamErrors).toBe(1);
    expect(snap.counters.turnSoftLimitTrips).toBe(1);
  });
});

describe("BotManager.telemetrySnapshot", () => {
  test("counts running capacity, at_capacity refusals, start failures, and latencies", async () => {
    const dir = makeTempDir("bots-manager-telemetry-");
    try {
      const dataRoot = join(dir, "data");
      const runRoot = join(dir, "run");
      const egressRoot = join(dir, "egress");
      mkdirSync(dataRoot, { recursive: true });
      mkdirSync(runRoot, { recursive: true });
      mkdirSync(egressRoot, { recursive: true });
      mkdirSync(join(dataRoot, BOT_C));

      let failNextLaunch = false;
      let emitReply = true;
      const sandboxes: Array<{ resolveExit: () => void }> = [];
      const launcher: SandboxLauncher = {
        hasState: () => false,
        leftover: () => false,
        async launch(_layout: BotLayout): Promise<Sandbox> {
          if (failNextLaunch) {
            failNextLaunch = false;
            throw new Error("launch boom");
          }
          const { promise: exited, resolve: resolveExit } = Promise.withResolvers<void>();
          sandboxes.push({ resolveExit });
          const listeners = new Set<(frame: Record<string, unknown>) => void>();
          return {
            nextId: () => "req-1",
            async request(cmd) {
              if (cmd.type === "prompt") {
                queueMicrotask(() => {
                  if (emitReply) for (const delta of [" ", "hello", " again"]) {
                    for (const fn of listeners) fn({ type: "message_update", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta } });
                  }
                  for (const fn of listeners) fn({ type: "prompt_result", id: cmd.id, status: "completed", sessionSettled: true });
                });
              }
              return {};
            },
            onFrame(listener) {
              listeners.add(listener as (frame: Record<string, unknown>) => void);
              return () => listeners.delete(listener as (frame: Record<string, unknown>) => void);
            },
            exited,
            refreshEgress: async () => {},
            snapshot: async () => {},
            stop: async () => { resolveExit(); },
          };
        },
      };

      const manager = new BotManager(
        launcher,
        { dataRoot, runRoot, egressRoot },
        { idleMs: 60_000, turnTimeoutMs: 5_000, maxTurnBytes: 4096 },
        1,
      );

      // Bot 1 starts and completes a turn (takes the single running slot).
      const owner1 = "did:pkh:eip155:1:0x" + "11".repeat(20);
      const owner2 = "did:pkh:eip155:1:0x" + "22".repeat(20);
      const owner3 = "did:pkh:eip155:1:0x" + "33".repeat(20);
      const errors1: string[] = [];
      await manager.forOwner(owner1).send("hello", {
        status() {},
        delta() {},
        done() {},
        error(code) { errors1.push(code); },
      });
      expect(errors1).toEqual([]);

      // Bot 2 hits at_capacity.
      const errors2: string[] = [];
      await manager.forOwner(owner2).send("hello", {
        status() {},
        delta() {},
        done() {},
        error(code) { errors2.push(code); },
      });
      expect(errors2).toEqual(["at_capacity"]);

      const snapWhileRunning = manager.telemetrySnapshot();
      expect(snapWhileRunning.capacity.maxRunning).toBe(1);
      expect(snapWhileRunning.capacity.awake).toBe(1);
      expect(snapWhileRunning.capacity.asleepOnDisk).toBe(1);
      expect(snapWhileRunning.counters.errors.at_capacity).toBe(1);
      expect(snapWhileRunning.latencies.coldStartMs.count).toBe(1);
      expect(snapWhileRunning.latencies.turnMs.count).toBe(1);
      expect(snapWhileRunning.latencies.firstTextColdMs.count).toBe(1);
      expect(snapWhileRunning.latencies.firstTextWarmMs.count).toBe(0);
      const sink = { status() {}, delta() {}, done() {}, error(code: string) { errors1.push(code); } };
      await manager.forOwner(owner1).send("next", sink);
      await manager.forOwner(owner1).send("automated", sink, undefined, undefined, "bot");
      emitReply = false;
      await manager.forOwner(owner1).send("no text", sink);
      expect(manager.telemetrySnapshot().latencies.firstTextColdMs.count).toBe(1);
      expect(manager.telemetrySnapshot().latencies.firstTextWarmMs.count).toBe(1);
      expect(errors1).toEqual([]);

      // Stop all sandboxes so slot frees up, then trigger start_failed.
      await manager.stopAll();
      // Create a second manager to test start_failed cleanly.
      failNextLaunch = true;
      const manager2 = new BotManager(
        launcher,
        { dataRoot, runRoot, egressRoot },
        { idleMs: 60_000, turnTimeoutMs: 5_000, maxTurnBytes: 4096 },
        1,
      );
      const errors3: string[] = [];
      await manager2.forOwner(owner3).send("hello", {
        status() {},
        delta() {},
        done() {},
        error(code) { errors3.push(code); },
      });
      expect(errors3).toEqual(["bot_unavailable"]);
      const snapFailed = manager2.telemetrySnapshot();
      expect(snapFailed.counters.startFailed).toBe(1);
      expect(snapFailed.counters.errors.bot_unavailable).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("server GET /v1/internal/telemetry", () => {
  const sampleTelemetry = (serverStats: { sseSlowReaderDrops: number; invalidErrors: number }): SupervisorTelemetry => ({
    collectedAt: "2026-12-01T15:00:00.000Z",
    environment: "private",
    uptimeSec: 120,
    model: "test-model",
    featureFlags: {
      historyEnabled: false,
      courierEnabled: false,
      admissionEnabled: true,
      legacyOwnerHeaderAccepted: false,
      allowlistMode: "allowlist",
      allowlistCount: 0,
    },
    capacity: {
      maxRunning: 3,
      awake: 1,
      waking: 0,
      stopping: 0,
      activeTurns: 0,
      activeLists: 0,
      activeDeletions: 0,
      asleepOnDisk: 2,
      leftoverPinned: 0,
      copierLeftover: 0,
      activeStateCopies: 0,
    },
    cgroup: null,
    disk: { data: null, run: null, egress: null },
    limits: {
      memoryMb: 1536,
      cpus: 1,
      pids: 256,
      overlayMb: 512,
      tmpMb: 256,
      stateMb: 256,
      perBotMb: 1792,
      totalMemoryMb: 6144,
      totalPids: 2048,
      maxRunning: 3,
      maxBotsPerOwner: 10,
      idleMs: 600_000,
      turnTimeoutMs: 300_000,
      stateCopyTimeoutMs: 60_000,
      maxTurnBytes: 262_144,
      maxQueuedBytes: 1_048_576,
      retentionDays: 30,
    },
    counters: {
      errors: {
        at_capacity: 0,
        busy: 0,
        turn_timeout: 0,
        model_unavailable: 0,
        bot_unavailable: 0,
        invalid: serverStats.invalidErrors,
      },
      startFailed: 0,
      stopFailed: 0,
      snapshotFailed: 0,
      snapshotSkipped: 0,
      teardownUnconfirmed: 0,
      stateDeleteSkipped: 0,
      historyFull: 0,
      turnTooLong: 0,
      sseSlowReaderDrops: serverStats.sseSlowReaderDrops,
    },
    latencies: {
      coldStartMs: { count: 0, lastMs: null, p50Ms: null, p95Ms: null, maxMs: null },
      firstTextColdMs: { count: 0, lastMs: null, p50Ms: null, p95Ms: null, maxMs: null },
      firstTextWarmMs: { count: 0, lastMs: null, p50Ms: null, p95Ms: null, maxMs: null },
      turnMs: { count: 0, lastMs: null, p50Ms: null, p95Ms: null, maxMs: null },
      stateCopyMs: { count: 0, lastMs: null, p50Ms: null, p95Ms: null, maxMs: null },
    },
    gateway: { reachable: false },
  });

  const dummyBots = {
    forOwner: () => ({
      send: async () => {},
      list: async () => [],
    }),
  };

  test("returns 404 when telemetry callback is not provided", async () => {
    const app = createApp({ secret: SECRET, accounts: new Set(), bots: dummyBots });
    const res = await app(new Request(`http://bots${INTERNAL_TELEMETRY_PATH}`, { method: "GET" }));
    expect(res.status).toBe(404);
  });

  test("requires TinyCloud-Signed auth bound to INTERNAL_SYSTEM_OWNER and rejects legacy/replayed/wrong-owner calls", async () => {
    const app = createApp({
      secret: SECRET,
      accounts: new Set(),
      acceptLegacyOwnerHeader: true,
      bots: dummyBots,
      telemetry: sampleTelemetry,
    });

    // Non-GET returns 405
    expect((await app(new Request(`http://bots${INTERNAL_TELEMETRY_PATH}`, { method: "POST" }))).status).toBe(405);

    // Unauthenticated returns 401
    expect((await app(new Request(`http://bots${INTERNAL_TELEMETRY_PATH}`, { method: "GET" }))).status).toBe(401);

    // Legacy bearer rejected even when acceptLegacyOwnerHeader is true
    expect((await app(new Request(`http://bots${INTERNAL_TELEMETRY_PATH}`, {
      method: "GET",
      headers: { authorization: `Bearer ${SECRET}`, "x-tinycloud-owner-did": INTERNAL_SYSTEM_OWNER },
    }))).status).toBe(401);

    // Signed call with non-system owner rejected
    const wrongOwnerAuth = signedCallHeader(SECRET, {
      direction: "to-service",
      environment: "private",
      owner: "did:pkh:eip155:1:0x" + "11".repeat(20),
      bot: "main",
      method: "GET",
      path: INTERNAL_TELEMETRY_PATH,
      body: "",
    });
    expect((await app(new Request(`http://bots${INTERNAL_TELEMETRY_PATH}`, {
      method: "GET",
      headers: { authorization: wrongOwnerAuth },
    }))).status).toBe(401);

    // Valid signed call succeeds with Cache-Control: no-store even when accounts is empty
    const validAuth = signedCallHeader(SECRET, {
      direction: "to-service",
      environment: "private",
      owner: INTERNAL_SYSTEM_OWNER,
      bot: "main",
      method: "GET",
      path: INTERNAL_TELEMETRY_PATH,
      body: "",
    });
    const okRes = await app(new Request(`http://bots${INTERNAL_TELEMETRY_PATH}`, {
      method: "GET",
      headers: { authorization: validAuth },
    }));
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    const payload = await okRes.json();
    expect(payload.environment).toBe("private");
    expect(payload.capacity.maxRunning).toBe(3);

    // Zero PII check on serialized payload
    const text = JSON.stringify(payload);
    expect(text).not.toMatch(/did:pkh:/i);
    expect(text).not.toMatch(/0x[0-9a-f]{40}/i);
    expect(text).not.toMatch(/[0-9a-f]{64}/i);

    // Replay of same nonce is rejected (401)
    const replayRes = await app(new Request(`http://bots${INTERNAL_TELEMETRY_PATH}`, {
      method: "GET",
      headers: { authorization: validAuth },
    }));
    expect(replayRes.status).toBe(401);
  });
});
