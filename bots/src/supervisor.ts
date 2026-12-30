// Supervisor process: the internal API plus the bot sandboxes. Holds the secrets for signed bots calls.
// The model key lives only in the gateway container.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { rootProblem } from "./retention";
import { BotManager } from "./bot";
import { createAdmissionClient } from "./bot-admission";
import { inferenceProvider, supervisorConfig } from "./config";
import { OwnerManifests } from "./manifest";
import { RunscHost } from "./sandbox";
import { createApp, MAX_QUEUED_BYTES } from "./server";
import { createSovereignStateHook, SovereignStateStore } from "./sovereign-state";
import { createSovereignStateHandler, wrapWithStateHydrationGate } from "./sovereign-state-routes";
import { defaultRuntimeDescriptor, privacyRegimeForProvider } from "./tcap/index";
import { readCgroupTelemetry, readDiskTelemetry, type SupervisorTelemetry } from "./telemetry";

const DAY_MS = 24 * 60 * 60_000;
const SWEEP_MS = 6 * 60 * 60_000;
const ASK_SWEEP_MS = 15 * 60_000;

const cfg = supervisorConfig(process.env);
// Which siblings the backend has announced, per owner. On the data volume, beside the bots' own directories (which
// are named by 64 hex characters, so the sweep never takes this one for a bot) and never mounted into a sandbox.
const manifestRoot = join(cfg.dataRoot, "owners");
for (const root of [cfg.dataRoot, cfg.runRoot, manifestRoot]) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (rootProblem(root, process.geteuid!())) throw new Error("untrusted bot root");
}
const sovereignState = new SovereignStateStore();
const host = new RunscHost(cfg, sovereignState);
await host.init();
const bots = new BotManager(
  host,
  cfg,
  {
    idleMs: cfg.idleMs,
    turnTimeoutMs: cfg.turnTimeoutMs,
    maxTurnBytes: cfg.maxTurnBytes,
    history: cfg.history,
    stateHook: createSovereignStateHook(sovereignState, { hasLegacyState: layout => host.hasState(layout) }),
  },
  cfg.maxRunning,
);

const startedAt = Date.now();
const courierEnabled = process.env.BOTS_COURIER_ENABLED === "true";

async function collectTelemetry(serverStats: { sseSlowReaderDrops: number; invalidErrors: number }): Promise<SupervisorTelemetry> {
  const botStats = bots.telemetrySnapshot();
  const hostStats = host.telemetrySnapshot();
  const gateway = await host.fetchGatewayTelemetry();
  return {
    collectedAt: new Date().toISOString(),
    environment: "private",
    uptimeSec: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
    model: cfg.model,
    featureFlags: {
      historyEnabled: cfg.history !== undefined,
      courierEnabled,
      admissionEnabled: cfg.admissionControlKey !== undefined,
      legacyOwnerHeaderAccepted: cfg.acceptLegacyOwnerHeader,
      allowlistMode: cfg.accounts === "*" ? "wildcard" : "allowlist",
      allowlistCount: cfg.accounts === "*" ? null : cfg.accounts.size,
    },
    capacity: {
      ...botStats.capacity,
      leftoverPinned: hostStats.leftoverPinned,
      copierLeftover: hostStats.copierLeftover,
      activeStateCopies: hostStats.activeStateCopies,
    },
    cgroup: readCgroupTelemetry("/sys/fs/cgroup/bots"),
    disk: {
      data: readDiskTelemetry(cfg.dataRoot),
      run: readDiskTelemetry(cfg.runRoot),
      egress: readDiskTelemetry(cfg.egressRoot),
    },
    limits: {
      memoryMb: cfg.limits.memoryMb,
      cpus: cfg.limits.cpus,
      pids: cfg.limits.pids,
      overlayMb: cfg.limits.overlayMb,
      tmpMb: cfg.limits.tmpMb,
      stateMb: cfg.limits.stateMb,
      perBotMb: cfg.limits.memoryMb + cfg.limits.stateMb,
      totalMemoryMb: cfg.totalMemoryMb,
      totalPids: cfg.totalPids,
      maxRunning: cfg.maxRunning,
      maxBotsPerOwner: cfg.maxBotsPerOwner,
      idleMs: cfg.idleMs,
      turnTimeoutMs: cfg.turnTimeoutMs,
      stateCopyTimeoutMs: cfg.stateCopyTimeoutMs,
      maxTurnBytes: cfg.maxTurnBytes,
      maxQueuedBytes: MAX_QUEUED_BYTES,
      retentionDays: cfg.retentionDays,
    },
    counters: {
      errors: {
        ...botStats.counters.errors,
        invalid: botStats.counters.errors.invalid + serverStats.invalidErrors,
      },
      startFailed: botStats.counters.startFailed,
      stopFailed: botStats.counters.stopFailed,
      snapshotFailed: hostStats.snapshotFailed,
      snapshotSkipped: hostStats.snapshotSkipped,
      teardownUnconfirmed: hostStats.teardownUnconfirmed,
      stateDeleteSkipped: botStats.counters.stateDeleteSkipped,
      historyFull: botStats.counters.historyFull,
      turnTooLong: botStats.counters.turnTooLong,
      sseSlowReaderDrops: serverStats.sseSlowReaderDrops,
    },
    latencies: {
      coldStartMs: botStats.latencies.coldStartMs,
      firstTextColdMs: botStats.latencies.firstTextColdMs,
      firstTextWarmMs: botStats.latencies.firstTextWarmMs,
      turnMs: botStats.latencies.turnMs,
      stateCopyMs: hostStats.stateCopyMs,
    },
    gateway,
  };
}

const manifest = new OwnerManifests(manifestRoot, cfg.maxBotsPerOwner);
const app = createApp({
  secret: cfg.serviceSecret, accounts: cfg.accounts, environment: "private", acceptLegacyOwnerHeader: cfg.acceptLegacyOwnerHeader,
  bots, manifest,
  admit: cfg.admissionControlKey ? createAdmissionClient(cfg.egressRoot, cfg.admissionControlKey) : undefined,
  courierControlSocket: courierEnabled ? join(cfg.egressRoot, "control.sock") : undefined,
  feedTasksControlSocket: join(cfg.egressRoot, "control.sock"),
  mcpEventsControlSocket: process.env.BOTS_MCP_EVENTS_ENABLED === "true" ? join(cfg.egressRoot, "control.sock") : undefined,
  telemetry: collectTelemetry,
  stateHandler: createSovereignStateHandler({ store: sovereignState, roots: cfg }),
  runtimeDescriptor: defaultRuntimeDescriptor("private", {
    runtime: "phala-tdx",
    teeHost: true,
    privacyRegime: privacyRegimeForProvider(inferenceProvider(process.env)),
    capabilities: { cardInvariants: true, reportCards: true },
  }),
});

Bun.serve({
  port: cfg.port,
  // Cold starts can take a while before the first byte of a list response.
  idleTimeout: 120,
  maxRequestBodySize: 1024 * 1024,
  fetch: wrapWithStateHydrationGate(app, {
    secret: cfg.serviceSecret,
    accounts: cfg.accounts,
    environment: "private",
    manifest,
    roots: cfg,
    store: sovereignState,
    hasLocalState: layout => host.hasState(layout),
  }),
});
console.log(
  JSON.stringify({ bots: "listening", port: cfg.port, model: cfg.model, idleMs: cfg.idleMs, retentionDays: cfg.retentionDays, limits: cfg.limits, acceptLegacyOwnerHeader: cfg.acceptLegacyOwnerHeader }),
);

// Working state unused for BOTS_RETENTION_DAYS is deleted: checked at startup, then every 6 hours.
const sweep = () => void bots.sweepUnused(cfg.retentionDays * DAY_MS);
sweep();
const sweeps = setInterval(sweep, SWEEP_MS);
sweeps.unref();
// Owners' questions from Main: the text of an expired question, or of an answer Main was never told, goes on time even if
// nobody opens the chat (the stores also apply the clock whenever they are touched).
bots.sweepAsks();
const askSweeps = setInterval(() => bots.sweepAsks(), ASK_SWEEP_MS);
askSweeps.unref();

let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    clearInterval(sweeps);
    clearInterval(askSweeps);
    void bots.stopAll().finally(() => process.exit(0));
  });
}
