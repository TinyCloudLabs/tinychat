// Aggregate, zero-PII telemetry types and host collectors for bots-gateway and bots-supervisor.
// Never includes owner DIDs, wallet addresses, bot IDs, names, prompts, or secrets.

import { readdirSync, readFileSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { BOT_ID } from "./owner";

export interface LatencySummary {
  count: number;
  lastMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

/** Fixed-size ring buffer of non-negative millisecond samples with monotonic total count. */
export class RollingLatency {
  readonly #cap: number;
  readonly #samples: number[] = [];
  #cursor = 0;
  #count = 0;
  #lastMs: number | null = null;

  constructor(capacity = 256) {
    this.#cap = Math.max(1, capacity);
  }

  record(ms: number): void {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return;
    const value = Math.max(0, Math.round(ms));
    this.#count++;
    this.#lastMs = value;
    if (this.#samples.length < this.#cap) {
      this.#samples.push(value);
    } else {
      this.#samples[this.#cursor] = value;
      this.#cursor = (this.#cursor + 1) % this.#cap;
    }
  }

  summary(): LatencySummary {
    if (this.#samples.length === 0) {
      return { count: this.#count, lastMs: null, p50Ms: null, p95Ms: null, maxMs: null };
    }
    const sorted = [...this.#samples].sort((a, b) => a - b);
    const percentile = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))]!;
    return {
      count: this.#count,
      lastMs: this.#lastMs,
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      maxMs: sorted[sorted.length - 1]!,
    };
  }
}

export interface CgroupTelemetry {
  memoryCurrentBytes: number | null;
  memoryMaxBytes: number | null;
  memorySwapMaxBytes: number | null;
  memoryOomEvents: number | null;
  memoryOomKillEvents: number | null;
  pidsCurrent: number | null;
  pidsMax: number | null;
  cpuNrThrottled: number | null;
  cpuThrottledUsec: number | null;
  maxSandboxMemoryBytes: number | null;
  maxSandboxPids: number | null;
}

export interface DiskTelemetry {
  usedBytes: number;
  totalBytes: number;
  freeBytes: number;
  usedInodes: number;
  totalInodes: number;
}

export type GatewayDenialReason =
  | "budget"
  | "budget_store"
  | "concurrency"
  | "body_size"
  | "body_timeout"
  | "mcp_limit"
  | "token"
  | "route";

export type GatewayDenialCounters = Record<GatewayDenialReason, number>;

export interface GatewayTelemetry {
  reachable: true;
  uptimeSec: number;
  dstackSocketReachable: boolean;
  secretsReady: boolean;
  approvalRequesterDid: string | null;
  budgetStoreHealthy: boolean;
  ownersStoreHealthy: boolean;
  webAvailable: boolean;
  courierEnabled: boolean;
  inflightModelCalls: number;
  openMcpCalls: number;
  budget: {
    day: string;
    globalDailyTokensUsed: number;
    globalDailyTokens: number;
    maxTokens: number;
    botDailyTokens: number;
    ownerDailyTokens: number;
    turnSoftLimit: number;
    webTotal: { searches: number; pages: number };
    globalDailySearches: number;
    globalDailyPages: number;
    botDailySearches: number;
    botDailyPages: number;
  };
  counters: {
    denials: GatewayDenialCounters;
    upstreamErrors: number;
    turnSoftLimitTrips: number;
  };
}

export type GatewayTelemetryResult = GatewayTelemetry | { reachable: false };

export interface SupervisorTelemetry {
  collectedAt: string;
  environment: "private" | "regular";
  uptimeSec: number;
  model: string;
  featureFlags: {
    historyEnabled: boolean;
    courierEnabled: boolean;
    admissionEnabled: boolean;
    legacyOwnerHeaderAccepted: boolean;
    allowlistMode: "wildcard" | "allowlist";
    allowlistCount: number | null;
  };
  capacity: {
    maxRunning: number;
    awake: number;
    waking: number;
    stopping: number;
    activeTurns: number;
    activeLists: number;
    activeDeletions: number;
    asleepOnDisk: number | null;
    leftoverPinned: number;
    copierLeftover: number;
    activeStateCopies: number;
  };
  cgroup: CgroupTelemetry | null;
  disk: {
    data: DiskTelemetry | null;
    run: DiskTelemetry | null;
    egress: DiskTelemetry | null;
  };
  limits: {
    memoryMb: number;
    cpus: number;
    pids: number;
    overlayMb: number;
    tmpMb: number;
    stateMb: number;
    perBotMb: number;
    totalMemoryMb: number;
    totalPids: number;
    maxRunning: number;
    maxBotsPerOwner: number;
    idleMs: number;
    turnTimeoutMs: number;
    stateCopyTimeoutMs: number;
    maxTurnBytes: number;
    maxQueuedBytes: number;
    retentionDays: number;
  };
  counters: {
    errors: {
      at_capacity: number;
      busy: number;
      turn_timeout: number;
      model_unavailable: number;
      bot_unavailable: number;
      invalid: number;
    };
    startFailed: number;
    stopFailed: number;
    snapshotFailed: number;
    snapshotSkipped: number;
    teardownUnconfirmed: number;
    stateDeleteSkipped: number;
    historyFull: number;
    turnTooLong: number;
    sseSlowReaderDrops: number;
  };
  latencies: {
    coldStartMs: LatencySummary;
    firstTextColdMs: LatencySummary;
    firstTextWarmMs: LatencySummary;
    turnMs: LatencySummary;
    stateCopyMs: LatencySummary;
  };
  gateway: GatewayTelemetryResult;
}

function readIntFile(path: string): number | null {
  try {
    const raw = readFileSync(path, "utf8").trim();
    if (!raw || raw === "max") return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

function readKeyValueFile(path: string): Map<string, number> | null {
  try {
    const raw = readFileSync(path, "utf8");
    const out = new Map<string, number>();
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 2) continue;
      const value = Number(parts[1]);
      if (Number.isSafeInteger(value) && value >= 0) out.set(parts[0]!, value);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Reads aggregate cgroup v2 stats for `/sys/fs/cgroup/bots` and computes max memory/pids
 * across child sandbox cgroups without ever returning directory names or bot IDs.
 * Returns null if the root directory does not exist or cannot be inspected.
 */
export function readCgroupTelemetry(root = "/sys/fs/cgroup/bots"): CgroupTelemetry | null {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  const memEvents = readKeyValueFile(join(root, "memory.events"));
  const cpuStat = readKeyValueFile(join(root, "cpu.stat"));

  let maxSandboxMemoryBytes: number | null = null;
  let maxSandboxPids: number | null = null;
  for (const entry of entries) {
    if (!entry.isDirectory() || !BOT_ID.test(entry.name)) continue;
    const childDir = join(root, entry.name);
    const childMem = readIntFile(join(childDir, "memory.current"));
    if (childMem !== null && (maxSandboxMemoryBytes === null || childMem > maxSandboxMemoryBytes)) {
      maxSandboxMemoryBytes = childMem;
    }
    const childPids = readIntFile(join(childDir, "pids.current"));
    if (childPids !== null && (maxSandboxPids === null || childPids > maxSandboxPids)) {
      maxSandboxPids = childPids;
    }
  }

  return {
    memoryCurrentBytes: readIntFile(join(root, "memory.current")),
    memoryMaxBytes: readIntFile(join(root, "memory.max")),
    memorySwapMaxBytes: readIntFile(join(root, "memory.swap.max")),
    memoryOomEvents: memEvents?.get("oom") ?? null,
    memoryOomKillEvents: memEvents?.get("oom_kill") ?? null,
    pidsCurrent: readIntFile(join(root, "pids.current")),
    pidsMax: readIntFile(join(root, "pids.max")),
    cpuNrThrottled: cpuStat?.get("nr_throttled") ?? null,
    cpuThrottledUsec: cpuStat?.get("throttled_usec") ?? null,
    maxSandboxMemoryBytes,
    maxSandboxPids,
  };
}

/** Reads filesystem capacity and inode utilization via statfsSync; returns null if unavailable. */
export function readDiskTelemetry(path: string): DiskTelemetry | null {
  try {
    const stat = statfsSync(path);
    const bsize = Number(stat.bsize);
    const blocks = Number(stat.blocks);
    const bfree = Number(stat.bfree);
    const bavail = Number(stat.bavail);
    const files = Number(stat.files);
    const ffree = Number(stat.ffree);
    if (![bsize, blocks, bfree, bavail, files, ffree].every(v => Number.isFinite(v) && v >= 0)) return null;
    const totalBytes = Math.round(blocks * bsize);
    const freeBytes = Math.round(bavail * bsize);
    const usedBytes = Math.max(0, Math.round((blocks - bfree) * bsize));
    const totalInodes = Math.round(files);
    const usedInodes = Math.max(0, Math.round(files - ffree));
    return { usedBytes, totalBytes, freeBytes, usedInodes, totalInodes };
  } catch {
    return null;
  }
}

/**
 * Counts persisted 64-hex bot directories on disk that are not currently awake, waking, or stopping.
 * Excludes non-bot directories (such as `owners/`) and symlinks.
 */
export function countAsleepOnDisk(dataRoot: string, activeBotIds: ReadonlySet<string>): number | null {
  try {
    const entries = readdirSync(dataRoot, { withFileTypes: true });
    let count = 0;
    for (const entry of entries) {
      if (entry.isDirectory() && BOT_ID.test(entry.name) && !activeBotIds.has(entry.name)) {
        count++;
      }
    }
    return count;
  } catch {
    return null;
  }
}
