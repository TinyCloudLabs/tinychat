/**
 * Authenticated, read-only operator proxy for bots CVM telemetry (`GET /api/internal/bots/telemetry`).
 *
 * Off unless `BOTS_TELEMETRY_SECRET` is set to at least 43 characters (after trim): otherwise the
 * route is not registered at all (404), and a too-short secret logs one fixed line without the
 * value. Callers present `Authorization: Bearer <secret>`, compared in constant time over SHA-256
 * digests BEFORE charging split hourly buckets (failure 5/h, success 120/h) so guessing cannot
 * lock operators out. Every response sets `Cache-Control: no-store`.
 *
 * Upstream calls to `bots-supervisor` (`GET /v1/internal/telemetry`) reuse the existing
 * `botsConnectFetch` transport and `TinyCloud-Signed` HMAC auth (`BOTS_SERVICE_SECRET`).
 * Every returned field is strictly validated and contains aggregate counts/metrics only — never
 * owner DIDs, wallet addresses, bot IDs, prompts, or secrets.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { CAP_MODE, FLAT_LIMIT, type CapMode } from "../bot-caps.js";
import { MAIN_BOT_KEY, type BotsRegistry } from "../bots-registry.js";
import { signedCallHeader } from "../bots-signed-call.js";
import {
  BOTS_TELEMETRY_PATHS,
  createBotsTelemetryLimiters,
  type CredentialCountLimiters,
} from "../rate-limits.js";
import type { BotsConfig } from "./bots.js";

export const BOTS_TELEMETRY_SECRET_ENV = "BOTS_TELEMETRY_SECRET";
export const BOTS_TELEMETRY_SECRET_MIN_LENGTH = 43;
export const BOTS_TELEMETRY_ROUTE_PATH = BOTS_TELEMETRY_PATHS[0];
export const BOTS_TELEMETRY_SHORT_SECRET_LOG =
  "bots_telemetry_route disabled: BOTS_TELEMETRY_SECRET is shorter than the minimum length";
export const BOTS_INTERNAL_TELEMETRY_PATH = "/v1/internal/telemetry";
export const BOTS_INTERNAL_SYSTEM_OWNER = "did:pkh:eip155:1:0x0000000000000000000000000000000000000000";

const UPSTREAM_TIMEOUT_MS = 10_000;
const REGISTRY_COUNT_TIMEOUT_MS = 2_000;
const MAX_UPSTREAM_BYTES = 128 * 1024;

export type BotsTelemetrySecret =
  | { state: "off" }
  | { state: "short" }
  | { state: "on"; secret: string };

export function resolveBotsTelemetrySecret(
  env: Record<string, string | undefined>,
): BotsTelemetrySecret {
  const secret = env[BOTS_TELEMETRY_SECRET_ENV]?.trim() ?? "";
  if (secret.length === 0) return { state: "off" };
  if (secret.length < BOTS_TELEMETRY_SECRET_MIN_LENGTH) return { state: "short" };
  return { state: "on", secret };
}

/** Constant-time compare of SHA-256 digests for `Authorization: Bearer <secret>`. */
export function bearerSecretMatches(authorization: string | undefined, expected: string): boolean {
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return false;
  const presented = authorization.slice("Bearer ".length);
  if (presented.length === 0) return false;
  return timingSafeEqual(
    createHash("sha256").update(presented).digest(),
    createHash("sha256").update(expected).digest(),
  );
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isNonNegInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isNullableNonNegInt = (v: unknown): v is number | null => v === null || isNonNegInt(v);
const isNonNegFinite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;
const isString = (v: unknown): v is string => typeof v === "string";
const isNullableString = (v: unknown): v is string | null => v === null || typeof v === "string";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";

export interface SanitizedLatencySummary {
  count: number;
  lastMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

export interface SanitizedCgroupTelemetry {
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

export interface SanitizedDiskTelemetry {
  usedBytes: number;
  totalBytes: number;
  freeBytes: number;
  usedInodes: number;
  totalInodes: number;
}

export interface SanitizedGatewayReachable {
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
    denials: {
      budget: number;
      budget_store: number;
      concurrency: number;
      body_size: number;
      body_timeout: number;
      mcp_limit: number;
      token: number;
      route: number;
    };
    upstreamErrors: number;
    turnSoftLimitTrips: number;
  };
}

export type SanitizedGatewayTelemetry = SanitizedGatewayReachable | { reachable: false };

export interface SanitizedSupervisorTelemetry {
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
  cgroup: SanitizedCgroupTelemetry | null;
  disk: {
    data: SanitizedDiskTelemetry | null;
    run: SanitizedDiskTelemetry | null;
    egress: SanitizedDiskTelemetry | null;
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
    coldStartMs: SanitizedLatencySummary;
    firstTextColdMs?: SanitizedLatencySummary;
    firstTextWarmMs?: SanitizedLatencySummary;
    turnMs: SanitizedLatencySummary;
    stateCopyMs: SanitizedLatencySummary;
  };
  gateway: SanitizedGatewayTelemetry;
}

export interface BotsTelemetryResponse extends SanitizedSupervisorTelemetry {
  backendLimits: {
    capMode: CapMode;
    flatLimit: number;
    registeredOwnersCount: number | null;
  };
}

function parseLatency(raw: unknown): SanitizedLatencySummary | null {
  if (!isRecord(raw)) return null;
  if (
    !isNonNegInt(raw.count) ||
    !isNullableNonNegInt(raw.lastMs) ||
    !isNullableNonNegInt(raw.p50Ms) ||
    !isNullableNonNegInt(raw.p95Ms) ||
    !isNullableNonNegInt(raw.maxMs)
  ) {
    return null;
  }
  return {
    count: raw.count,
    lastMs: raw.lastMs,
    p50Ms: raw.p50Ms,
    p95Ms: raw.p95Ms,
    maxMs: raw.maxMs,
  };
}

function parseCgroup(raw: unknown): SanitizedCgroupTelemetry | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  if (
    !isNullableNonNegInt(raw.memoryCurrentBytes) ||
    !isNullableNonNegInt(raw.memoryMaxBytes) ||
    !isNullableNonNegInt(raw.memorySwapMaxBytes) ||
    !isNullableNonNegInt(raw.memoryOomEvents) ||
    !isNullableNonNegInt(raw.memoryOomKillEvents) ||
    !isNullableNonNegInt(raw.pidsCurrent) ||
    !isNullableNonNegInt(raw.pidsMax) ||
    !isNullableNonNegInt(raw.cpuNrThrottled) ||
    !isNullableNonNegInt(raw.cpuThrottledUsec) ||
    !isNullableNonNegInt(raw.maxSandboxMemoryBytes) ||
    !isNullableNonNegInt(raw.maxSandboxPids)
  ) {
    return undefined;
  }
  return {
    memoryCurrentBytes: raw.memoryCurrentBytes,
    memoryMaxBytes: raw.memoryMaxBytes,
    memorySwapMaxBytes: raw.memorySwapMaxBytes,
    memoryOomEvents: raw.memoryOomEvents,
    memoryOomKillEvents: raw.memoryOomKillEvents,
    pidsCurrent: raw.pidsCurrent,
    pidsMax: raw.pidsMax,
    cpuNrThrottled: raw.cpuNrThrottled,
    cpuThrottledUsec: raw.cpuThrottledUsec,
    maxSandboxMemoryBytes: raw.maxSandboxMemoryBytes,
    maxSandboxPids: raw.maxSandboxPids,
  };
}

function parseDisk(raw: unknown): SanitizedDiskTelemetry | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  if (
    !isNonNegInt(raw.usedBytes) ||
    !isNonNegInt(raw.totalBytes) ||
    !isNonNegInt(raw.freeBytes) ||
    !isNonNegInt(raw.usedInodes) ||
    !isNonNegInt(raw.totalInodes)
  ) {
    return undefined;
  }
  return {
    usedBytes: raw.usedBytes,
    totalBytes: raw.totalBytes,
    freeBytes: raw.freeBytes,
    usedInodes: raw.usedInodes,
    totalInodes: raw.totalInodes,
  };
}

function parseGateway(raw: unknown): SanitizedGatewayTelemetry | null {
  if (!isRecord(raw) || typeof raw.reachable !== "boolean") return null;
  if (raw.reachable === false) return { reachable: false };
  if (
    !isNonNegInt(raw.uptimeSec) ||
    !isBool(raw.dstackSocketReachable) ||
    !isBool(raw.secretsReady) ||
    !isNullableString(raw.approvalRequesterDid) ||
    !isBool(raw.budgetStoreHealthy) ||
    !isBool(raw.ownersStoreHealthy) ||
    !isBool(raw.webAvailable) ||
    !isBool(raw.courierEnabled) ||
    !isNonNegInt(raw.inflightModelCalls) ||
    !isNonNegInt(raw.openMcpCalls) ||
    !isRecord(raw.budget) ||
    !isRecord(raw.counters)
  ) {
    return null;
  }
  const b = raw.budget;
  if (
    !isString(b.day) ||
    !isNonNegInt(b.globalDailyTokensUsed) ||
    !isNonNegInt(b.globalDailyTokens) ||
    !isNonNegInt(b.maxTokens) ||
    !isNonNegInt(b.botDailyTokens) ||
    !isNonNegInt(b.ownerDailyTokens) ||
    !isNonNegInt(b.turnSoftLimit) ||
    !isRecord(b.webTotal) ||
    !isNonNegInt(b.webTotal.searches) ||
    !isNonNegInt(b.webTotal.pages) ||
    !isNonNegInt(b.globalDailySearches) ||
    !isNonNegInt(b.globalDailyPages) ||
    !isNonNegInt(b.botDailySearches) ||
    !isNonNegInt(b.botDailyPages)
  ) {
    return null;
  }
  const c = raw.counters;
  if (
    !isRecord(c.denials) ||
    !isNonNegInt(c.denials.budget) ||
    !isNonNegInt(c.denials.budget_store) ||
    !isNonNegInt(c.denials.concurrency) ||
    !isNonNegInt(c.denials.body_size) ||
    !isNonNegInt(c.denials.body_timeout) ||
    !isNonNegInt(c.denials.mcp_limit) ||
    !isNonNegInt(c.denials.token) ||
    !isNonNegInt(c.denials.route) ||
    !isNonNegInt(c.upstreamErrors) ||
    !isNonNegInt(c.turnSoftLimitTrips)
  ) {
    return null;
  }
  return {
    reachable: true,
    uptimeSec: raw.uptimeSec,
    dstackSocketReachable: raw.dstackSocketReachable,
    secretsReady: raw.secretsReady,
    approvalRequesterDid: raw.approvalRequesterDid,
    budgetStoreHealthy: raw.budgetStoreHealthy,
    ownersStoreHealthy: raw.ownersStoreHealthy,
    webAvailable: raw.webAvailable,
    courierEnabled: raw.courierEnabled,
    inflightModelCalls: raw.inflightModelCalls,
    openMcpCalls: raw.openMcpCalls,
    budget: {
      day: b.day,
      globalDailyTokensUsed: b.globalDailyTokensUsed,
      globalDailyTokens: b.globalDailyTokens,
      maxTokens: b.maxTokens,
      botDailyTokens: b.botDailyTokens,
      ownerDailyTokens: b.ownerDailyTokens,
      turnSoftLimit: b.turnSoftLimit,
      webTotal: { searches: b.webTotal.searches, pages: b.webTotal.pages },
      globalDailySearches: b.globalDailySearches,
      globalDailyPages: b.globalDailyPages,
      botDailySearches: b.botDailySearches,
      botDailyPages: b.botDailyPages,
    },
    counters: {
      denials: {
        budget: c.denials.budget,
        budget_store: c.denials.budget_store,
        concurrency: c.denials.concurrency,
        body_size: c.denials.body_size,
        body_timeout: c.denials.body_timeout,
        mcp_limit: c.denials.mcp_limit,
        token: c.denials.token,
        route: c.denials.route,
      },
      upstreamErrors: c.upstreamErrors,
      turnSoftLimitTrips: c.turnSoftLimitTrips,
    },
  };
}

/** Validates and rebuilds the supervisor telemetry payload from allowlisted fields only. */
export function sanitizeSupervisorTelemetry(raw: unknown): SanitizedSupervisorTelemetry | null {
  if (!isRecord(raw)) return null;
  if (
    !isString(raw.collectedAt) ||
    (raw.environment !== "private" && raw.environment !== "regular") ||
    !isNonNegInt(raw.uptimeSec) ||
    !isString(raw.model) ||
    !isRecord(raw.featureFlags) ||
    !isRecord(raw.capacity) ||
    !isRecord(raw.disk) ||
    !isRecord(raw.limits) ||
    !isRecord(raw.counters) ||
    !isRecord(raw.latencies)
  ) {
    return null;
  }

  const ff = raw.featureFlags;
  if (
    !isBool(ff.historyEnabled) ||
    !isBool(ff.courierEnabled) ||
    !isBool(ff.admissionEnabled) ||
    !isBool(ff.legacyOwnerHeaderAccepted) ||
    (ff.allowlistMode !== "wildcard" && ff.allowlistMode !== "allowlist") ||
    !isNullableNonNegInt(ff.allowlistCount)
  ) {
    return null;
  }

  const cap = raw.capacity;
  if (
    !isNonNegInt(cap.maxRunning) ||
    !isNonNegInt(cap.awake) ||
    !isNonNegInt(cap.waking) ||
    !isNonNegInt(cap.stopping) ||
    !isNonNegInt(cap.activeTurns) ||
    !isNonNegInt(cap.activeLists) ||
    !isNonNegInt(cap.activeDeletions) ||
    !isNullableNonNegInt(cap.asleepOnDisk) ||
    !isNonNegInt(cap.leftoverPinned) ||
    !isNonNegInt(cap.copierLeftover) ||
    !isNonNegInt(cap.activeStateCopies)
  ) {
    return null;
  }

  const cgroup = parseCgroup(raw.cgroup);
  if (cgroup === undefined) return null;

  const dataDisk = parseDisk(raw.disk.data);
  const runDisk = parseDisk(raw.disk.run);
  const egressDisk = parseDisk(raw.disk.egress);
  if (dataDisk === undefined || runDisk === undefined || egressDisk === undefined) return null;

  const lim = raw.limits;
  if (
    !isNonNegInt(lim.memoryMb) ||
    !isNonNegFinite(lim.cpus) ||
    !isNonNegInt(lim.pids) ||
    !isNonNegInt(lim.overlayMb) ||
    !isNonNegInt(lim.tmpMb) ||
    !isNonNegInt(lim.stateMb) ||
    !isNonNegInt(lim.perBotMb) ||
    !isNonNegInt(lim.totalMemoryMb) ||
    !isNonNegInt(lim.totalPids) ||
    !isNonNegInt(lim.maxRunning) ||
    !isNonNegInt(lim.maxBotsPerOwner) ||
    !isNonNegInt(lim.idleMs) ||
    !isNonNegInt(lim.turnTimeoutMs) ||
    !isNonNegInt(lim.stateCopyTimeoutMs) ||
    !isNonNegInt(lim.maxTurnBytes) ||
    !isNonNegInt(lim.maxQueuedBytes) ||
    !isNonNegInt(lim.retentionDays)
  ) {
    return null;
  }

  const cnt = raw.counters;
  if (
    !isRecord(cnt.errors) ||
    !isNonNegInt(cnt.errors.at_capacity) ||
    !isNonNegInt(cnt.errors.busy) ||
    !isNonNegInt(cnt.errors.turn_timeout) ||
    !isNonNegInt(cnt.errors.model_unavailable) ||
    !isNonNegInt(cnt.errors.bot_unavailable) ||
    !isNonNegInt(cnt.errors.invalid) ||
    !isNonNegInt(cnt.startFailed) ||
    !isNonNegInt(cnt.stopFailed) ||
    !isNonNegInt(cnt.snapshotFailed) ||
    !isNonNegInt(cnt.snapshotSkipped) ||
    !isNonNegInt(cnt.teardownUnconfirmed) ||
    !isNonNegInt(cnt.stateDeleteSkipped) ||
    !isNonNegInt(cnt.historyFull) ||
    !isNonNegInt(cnt.turnTooLong) ||
    !isNonNegInt(cnt.sseSlowReaderDrops)
  ) {
    return null;
  }

  const coldStartMs = parseLatency(raw.latencies.coldStartMs);
  // Older supervisors omit both fields. Keep the existing numeric allowlist
  // for every sample summary when upgrading either service independently.
  const firstTextColdMs = raw.latencies.firstTextColdMs === undefined ? undefined : parseLatency(raw.latencies.firstTextColdMs);
  const firstTextWarmMs = raw.latencies.firstTextWarmMs === undefined ? undefined : parseLatency(raw.latencies.firstTextWarmMs);
  if (firstTextColdMs === null || firstTextWarmMs === null) return null;
  const turnMs = parseLatency(raw.latencies.turnMs);
  const stateCopyMs = parseLatency(raw.latencies.stateCopyMs);
  if (!coldStartMs || !turnMs || !stateCopyMs) return null;

  const gateway = parseGateway(raw.gateway);
  if (!gateway) return null;

  return {
    collectedAt: raw.collectedAt,
    environment: raw.environment,
    uptimeSec: raw.uptimeSec,
    model: raw.model,
    featureFlags: {
      historyEnabled: ff.historyEnabled,
      courierEnabled: ff.courierEnabled,
      admissionEnabled: ff.admissionEnabled,
      legacyOwnerHeaderAccepted: ff.legacyOwnerHeaderAccepted,
      allowlistMode: ff.allowlistMode,
      allowlistCount: ff.allowlistCount,
    },
    capacity: {
      maxRunning: cap.maxRunning,
      awake: cap.awake,
      waking: cap.waking,
      stopping: cap.stopping,
      activeTurns: cap.activeTurns,
      activeLists: cap.activeLists,
      activeDeletions: cap.activeDeletions,
      asleepOnDisk: cap.asleepOnDisk,
      leftoverPinned: cap.leftoverPinned,
      copierLeftover: cap.copierLeftover,
      activeStateCopies: cap.activeStateCopies,
    },
    cgroup,
    disk: {
      data: dataDisk,
      run: runDisk,
      egress: egressDisk,
    },
    limits: {
      memoryMb: lim.memoryMb,
      cpus: lim.cpus,
      pids: lim.pids,
      overlayMb: lim.overlayMb,
      tmpMb: lim.tmpMb,
      stateMb: lim.stateMb,
      perBotMb: lim.perBotMb,
      totalMemoryMb: lim.totalMemoryMb,
      totalPids: lim.totalPids,
      maxRunning: lim.maxRunning,
      maxBotsPerOwner: lim.maxBotsPerOwner,
      idleMs: lim.idleMs,
      turnTimeoutMs: lim.turnTimeoutMs,
      stateCopyTimeoutMs: lim.stateCopyTimeoutMs,
      maxTurnBytes: lim.maxTurnBytes,
      maxQueuedBytes: lim.maxQueuedBytes,
      retentionDays: lim.retentionDays,
    },
    counters: {
      errors: {
        at_capacity: cnt.errors.at_capacity,
        busy: cnt.errors.busy,
        turn_timeout: cnt.errors.turn_timeout,
        model_unavailable: cnt.errors.model_unavailable,
        bot_unavailable: cnt.errors.bot_unavailable,
        invalid: cnt.errors.invalid,
      },
      startFailed: cnt.startFailed,
      stopFailed: cnt.stopFailed,
      snapshotFailed: cnt.snapshotFailed,
      snapshotSkipped: cnt.snapshotSkipped,
      teardownUnconfirmed: cnt.teardownUnconfirmed,
      stateDeleteSkipped: cnt.stateDeleteSkipped,
      historyFull: cnt.historyFull,
      turnTooLong: cnt.turnTooLong,
      sseSlowReaderDrops: cnt.sseSlowReaderDrops,
    },
    latencies: {
      coldStartMs,
      ...(firstTextColdMs && { firstTextColdMs }),
      ...(firstTextWarmMs && { firstTextWarmMs }),
      turnMs,
      stateCopyMs,
    },
    gateway,
  };
}

async function readCappedJson(response: Response, maxBytes: number): Promise<unknown> {
  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new Error("response_too_large");
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("response_too_large");
    }
    chunks.push(value);
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(combined));
}

async function countRegisteredOwners(registry: Pick<BotsRegistry, "owners"> | undefined): Promise<number | null> {
  if (!registry) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const count = await Promise.race([
      registry.owners().then((owners) => owners.length),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), REGISTRY_COUNT_TIMEOUT_MS);
      }),
    ]);
    return count;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface BotsTelemetryRouterOptions {
  env: Record<string, string | undefined>;
  botsConfig: Pick<BotsConfig, "serviceUrl" | "serviceSecret" | "environment" | "fetchImpl"> | undefined;
  registry?: Pick<BotsRegistry, "owners">;
  capMode?: CapMode;
  limiters?: CredentialCountLimiters;
  log?: (line: string) => void;
}

export function createBotsTelemetryRouter(options: BotsTelemetryRouterOptions): Router {
  const router = Router();
  const resolved = resolveBotsTelemetrySecret(options.env);
  if (resolved.state === "short") {
    (options.log ?? ((line: string) => console.log(line)))(BOTS_TELEMETRY_SHORT_SECRET_LOG);
  }
  if (resolved.state !== "on") return router;

  const limiters = options.limiters ?? createBotsTelemetryLimiters();
  const capMode = options.capMode ?? CAP_MODE;

  router.get(BOTS_TELEMETRY_ROUTE_PATH, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!bearerSecretMatches(req.get("authorization"), resolved.secret)) {
      if (await limiters.failure(req, res)) res.status(401).end();
      return;
    }
    if (!(await limiters.success(req, res))) return;
    if (!options.botsConfig) {
      res.status(503).json({ error: "bots_unconfigured" });
      return;
    }

    const fetchImpl = options.botsConfig.fetchImpl ?? fetch;
    const url = `${options.botsConfig.serviceUrl.replace(/\/$/, "")}${BOTS_INTERNAL_TELEMETRY_PATH}`;
    const authorization = signedCallHeader(options.botsConfig.serviceSecret, {
      direction: "to-service",
      environment: options.botsConfig.environment ?? "private",
      owner: BOTS_INTERNAL_SYSTEM_OWNER,
      bot: MAIN_BOT_KEY,
      method: "GET",
      path: BOTS_INTERNAL_TELEMETRY_PATH,
      body: "",
    });

    let upstream: Response;
    try {
      upstream = await fetchImpl(url, {
        method: "GET",
        headers: { authorization, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch {
      res.status(502).json({ error: "bots_telemetry_unavailable" });
      return;
    }

    if (!upstream.ok) {
      void upstream.body?.cancel().catch(() => {});
      res.status(502).json({ error: "bots_telemetry_unavailable" });
      return;
    }

    let parsed: unknown;
    try {
      parsed = await readCappedJson(upstream, MAX_UPSTREAM_BYTES);
    } catch {
      res.status(502).json({ error: "bots_telemetry_invalid" });
      return;
    }

    const sanitized = sanitizeSupervisorTelemetry(parsed);
    if (!sanitized) {
      res.status(502).json({ error: "bots_telemetry_invalid" });
      return;
    }

    const registeredOwnersCount = await countRegisteredOwners(options.registry);
    const body: BotsTelemetryResponse = {
      ...sanitized,
      backendLimits: {
        capMode,
        flatLimit: FLAT_LIMIT,
        registeredOwnersCount,
      },
    };
    res.status(200).json(body);
  });

  return router;
}
