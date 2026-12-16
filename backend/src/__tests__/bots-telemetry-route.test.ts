import { describe, expect, test } from "bun:test";
import express from "express";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NonceGuard, verifyCall } from "../bots-signed-call.js";
import { bucketFor, createBotsTelemetryLimiters } from "../rate-limits.js";
import {
  BOTS_INTERNAL_SYSTEM_OWNER,
  BOTS_INTERNAL_TELEMETRY_PATH,
  BOTS_TELEMETRY_ROUTE_PATH,
  BOTS_TELEMETRY_SECRET_ENV,
  BOTS_TELEMETRY_SHORT_SECRET_LOG,
  createBotsTelemetryRouter,
  sanitizeSupervisorTelemetry,
} from "../routes/bots-telemetry.js";

const VALID_SECRET = "t".repeat(64);
const SERVICE_SECRET = "s".repeat(64);

test("first text summaries work across supervisor versions and forward only numeric timing fields", () => {
  const legacy = makeSampleSupervisorPayload();
  expect(sanitizeSupervisorTelemetry(legacy)?.latencies).toEqual(legacy.latencies);
  const summary = legacy.latencies.turnMs;
  const latencies = { ...legacy.latencies, firstTextColdMs: { ...summary, prompt: "private" }, firstTextWarmMs: summary };
  expect(sanitizeSupervisorTelemetry({ ...legacy, latencies })?.latencies)
    .toEqual({ ...legacy.latencies, firstTextColdMs: summary, firstTextWarmMs: summary });
  for (const key of ["firstTextColdMs", "firstTextWarmMs"]) {
    expect(sanitizeSupervisorTelemetry({ ...legacy, latencies: { ...latencies, [key]: { ...summary, lastMs: "private" } } })).toBeNull();
  }
});

function makeSampleSupervisorPayload() {
  return {
    collectedAt: "2026-12-01T15:00:00.000Z",
    environment: "private",
    uptimeSec: 3600,
    model: "z-ai/glm-5.2",
    featureFlags: {
      historyEnabled: true,
      courierEnabled: false,
      admissionEnabled: true,
      legacyOwnerHeaderAccepted: false,
      allowlistMode: "allowlist",
      allowlistCount: 4,
    },
    capacity: {
      maxRunning: 3,
      awake: 2,
      waking: 0,
      stopping: 0,
      activeTurns: 1,
      activeLists: 0,
      activeDeletions: 0,
      asleepOnDisk: 5,
      leftoverPinned: 0,
      copierLeftover: 0,
      activeStateCopies: 0,
    },
    cgroup: {
      memoryCurrentBytes: 2_000_000_000,
      memoryMaxBytes: 6_442_450_944,
      memorySwapMaxBytes: 0,
      memoryOomEvents: 0,
      memoryOomKillEvents: 0,
      pidsCurrent: 80,
      pidsMax: 2048,
      cpuNrThrottled: 2,
      cpuThrottledUsec: 5000,
      maxSandboxMemoryBytes: 1_100_000_000,
      maxSandboxPids: 45,
    },
    disk: {
      data: { usedBytes: 1000, totalBytes: 10000, freeBytes: 9000, usedInodes: 50, totalInodes: 1000 },
      run: { usedBytes: 200, totalBytes: 2000, freeBytes: 1800, usedInodes: 10, totalInodes: 500 },
      egress: { usedBytes: 100, totalBytes: 2000, freeBytes: 1900, usedInodes: 5, totalInodes: 500 },
    },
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
        at_capacity: 1,
        busy: 2,
        turn_timeout: 0,
        model_unavailable: 0,
        bot_unavailable: 0,
        invalid: 3,
      },
      startFailed: 0,
      stopFailed: 0,
      snapshotFailed: 0,
      snapshotSkipped: 0,
      teardownUnconfirmed: 0,
      stateDeleteSkipped: 0,
      historyFull: 0,
      turnTooLong: 0,
      sseSlowReaderDrops: 0,
    },
    latencies: {
      coldStartMs: { count: 4, lastMs: 1200, p50Ms: 1100, p95Ms: 1500, maxMs: 1500 },
      turnMs: { count: 10, lastMs: 2500, p50Ms: 2200, p95Ms: 4100, maxMs: 4100 },
      stateCopyMs: { count: 6, lastMs: 180, p50Ms: 150, p95Ms: 250, maxMs: 250 },
    },
    gateway: {
      reachable: true,
      uptimeSec: 3600,
      dstackSocketReachable: true,
      secretsReady: true,
      approvalRequesterDid: "did:key:z6Mkexample",
      budgetStoreHealthy: true,
      ownersStoreHealthy: true,
      webAvailable: true,
      courierEnabled: false,
      inflightModelCalls: 1,
      openMcpCalls: 0,
      budget: {
        day: "2026-12-01",
        globalDailyTokensUsed: 500_000,
        globalDailyTokens: 20_000_000,
        maxTokens: 8192,
        botDailyTokens: 2_000_000,
        ownerDailyTokens: 2_000_000,
        turnSoftLimit: 0,
        webTotal: { searches: 12, pages: 34 },
        globalDailySearches: 2000,
        globalDailyPages: 6000,
        botDailySearches: 100,
        botDailyPages: 300,
      },
      counters: {
        denials: {
          budget: 0,
          budget_store: 0,
          concurrency: 1,
          body_size: 0,
          body_timeout: 0,
          mcp_limit: 0,
          token: 0,
          route: 0,
        },
        upstreamErrors: 0,
        turnSoftLimitTrips: 0,
      },
    },
  };
}

async function withServer(app: express.Express, run: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolveReady) => server.once("listening", resolveReady));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolveClosed) => server.close(() => resolveClosed()));
  }
}

describe("GET /api/internal/bots/telemetry", () => {
  test("fails closed (404) when BOTS_TELEMETRY_SECRET is absent or too short without echoing the value", async () => {
    const appOff = express();
    appOff.use(createBotsTelemetryRouter({ env: {}, botsConfig: undefined }));
    await withServer(appOff, async (base) => {
      const res = await fetch(`${base}${BOTS_TELEMETRY_ROUTE_PATH}`);
      expect(res.status).toBe(404);
    });

    const logs: string[] = [];
    const shortSecret = "too-short-secret-value";
    const appShort = express();
    appShort.use(createBotsTelemetryRouter({
      env: { [BOTS_TELEMETRY_SECRET_ENV]: shortSecret },
      botsConfig: undefined,
      log: (line) => logs.push(line),
    }));
    expect(logs).toEqual([BOTS_TELEMETRY_SHORT_SECRET_LOG]);
    expect(logs[0]).not.toContain(shortSecret);
    await withServer(appShort, async (base) => {
      const res = await fetch(`${base}${BOTS_TELEMETRY_ROUTE_PATH}`, {
        headers: { authorization: `Bearer ${shortSecret}` },
      });
      expect(res.status).toBe(404);
    });
  });

  test("enforces Bearer auth, split failure/success rate limiters, and Cache-Control: no-store", async () => {
    const app = express();
    app.use(createBotsTelemetryRouter({
      env: { [BOTS_TELEMETRY_SECRET_ENV]: VALID_SECRET },
      botsConfig: {
        serviceUrl: "https://bots.example",
        serviceSecret: SERVICE_SECRET,
        fetchImpl: (async () => Response.json(makeSampleSupervisorPayload())) as unknown as typeof fetch,
      },
      limiters: createBotsTelemetryLimiters(),
    }));

    await withServer(app, async (base) => {
      // Missing/wrong auth gets bare 401 up to 5 times, then bare 429 on 6th failure.
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`${base}${BOTS_TELEMETRY_ROUTE_PATH}`, {
          headers: { authorization: "Bearer wrong-secret" },
        });
        expect(res.status).toBe(401);
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(await res.text()).toBe("");
      }
      const throttled = await fetch(`${base}${BOTS_TELEMETRY_ROUTE_PATH}`, {
        headers: { authorization: "Bearer wrong-secret" },
      });
      expect(throttled.status).toBe(429);
      expect(throttled.headers.get("cache-control")).toBe("no-store");
      expect(await throttled.text()).toBe("");

      // Valid bearer is NOT locked out by the exhausted failure bucket.
      const ok = await fetch(`${base}${BOTS_TELEMETRY_ROUTE_PATH}`, {
        headers: { authorization: `Bearer ${VALID_SECRET}` },
      });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("cache-control")).toBe("no-store");
    });
  });

  test("returns 503 when botsConfig is absent", async () => {
    const app = express();
    app.use(createBotsTelemetryRouter({
      env: { [BOTS_TELEMETRY_SECRET_ENV]: VALID_SECRET },
      botsConfig: undefined,
      limiters: createBotsTelemetryLimiters(),
    }));
    await withServer(app, async (base) => {
      const res = await fetch(`${base}${BOTS_TELEMETRY_ROUTE_PATH}`, {
        headers: { authorization: `Bearer ${VALID_SECRET}` },
      });
      expect(res.status).toBe(503);
      expect(res.headers.get("cache-control")).toBe("no-store");
    });
  });

  test("signs upstream call with TinyCloud-Signed, strips unexpected fields, enriches backendLimits, and never leaks PII", async () => {
    const nonces = new NonceGuard();
    let seenUrl = "";
    let seenAuth = "";
    const fakeOwners = ["0x" + "aa".repeat(20), "0x" + "bb".repeat(20)];

    const app = express();
    app.use(createBotsTelemetryRouter({
      env: { [BOTS_TELEMETRY_SECRET_ENV]: VALID_SECRET },
      botsConfig: {
        serviceUrl: "https://bots.example",
        serviceSecret: SERVICE_SECRET,
        environment: "private",
        fetchImpl: (async (input, init) => {
          seenUrl = String(input);
          seenAuth = new Headers(init?.headers).get("authorization") ?? "";
          return Response.json({
            ...makeSampleSupervisorPayload(),
            unexpectedExtra: "should-be-stripped",
          });
        }) as unknown as typeof fetch,
      },
      registry: { owners: async () => fakeOwners },
      capMode: "flat3",
      limiters: createBotsTelemetryLimiters(),
    }));

    await withServer(app, async (base) => {
      const res = await fetch(`${base}${BOTS_TELEMETRY_ROUTE_PATH}`, {
        headers: { authorization: `Bearer ${VALID_SECRET}` },
      });
      expect(res.status).toBe(200);
      expect(seenUrl).toBe(`https://bots.example${BOTS_INTERNAL_TELEMETRY_PATH}`);

      const verified = verifyCall(
        seenAuth,
        { method: "GET", path: BOTS_INTERNAL_TELEMETRY_PATH, body: "" },
        { secret: SERVICE_SECRET, direction: "to-service", environment: "private", nonces },
      );
      expect(verified).not.toBeNull();
      expect(verified?.owner).toBe(BOTS_INTERNAL_SYSTEM_OWNER);
      expect(verified?.bot).toBe("main");

      const body = await res.json();
      expect(body.unexpectedExtra).toBeUndefined();
      expect(body.backendLimits).toEqual({
        capMode: "flat3",
        flatLimit: 3,
        registeredOwnersCount: 2,
      });

      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain(fakeOwners[0]!);
      expect(serialized).not.toContain(fakeOwners[1]!);
      expect(serialized).not.toMatch(/did:pkh:/i);
      expect(serialized).not.toMatch(/0x[0-9a-f]{40}/i);
    });
  });

  test("degrades registeredOwnersCount to null when registry listing fails, and returns 502 on upstream failure or malformed payload", async () => {
    let mode: "ok" | "500" | "network" | "bad-json" = "ok";
    const app = express();
    app.use(createBotsTelemetryRouter({
      env: { [BOTS_TELEMETRY_SECRET_ENV]: VALID_SECRET },
      botsConfig: {
        serviceUrl: "https://bots.example",
        serviceSecret: SERVICE_SECRET,
        fetchImpl: (async () => {
          if (mode === "network") throw new Error("connection refused");
          if (mode === "500") return new Response("error", { status: 500 });
          if (mode === "bad-json") return Response.json({ not: "telemetry" });
          return Response.json(makeSampleSupervisorPayload());
        }) as unknown as typeof fetch,
      },
      registry: { owners: async () => { throw new Error("kv unavailable"); } },
      limiters: createBotsTelemetryLimiters(),
    }));

    await withServer(app, async (base) => {
      const ok = await fetch(`${base}${BOTS_TELEMETRY_ROUTE_PATH}`, {
        headers: { authorization: `Bearer ${VALID_SECRET}` },
      });
      expect(ok.status).toBe(200);
      expect((await ok.json()).backendLimits.registeredOwnersCount).toBeNull();

      for (const nextMode of ["500", "network", "bad-json"] as const) {
        mode = nextMode;
        const bad = await fetch(`${base}${BOTS_TELEMETRY_ROUTE_PATH}`, {
          headers: { authorization: `Bearer ${VALID_SECRET}` },
        });
        expect(bad.status).toBe(502);
        expect(bad.headers.get("cache-control")).toBe("no-store");
      }
    });
  });

  test("keeps /api/internal/bots/telemetry out of the global rate-limit bucket and wires BOTS_TELEMETRY_SECRET in compose", () => {
    expect(bucketFor("GET", BOTS_TELEMETRY_ROUTE_PATH)).toBe("credentialCount");

    const repoRoot = resolve(import.meta.dir, "../../..");
    const compose = readFileSync(resolve(repoRoot, "docker-compose.phala.yml"), "utf8");
    expect(compose).toContain("BOTS_TELEMETRY_SECRET: ${BOTS_TELEMETRY_SECRET:-}");
  });
});
