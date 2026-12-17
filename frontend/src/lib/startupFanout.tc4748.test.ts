import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { CONNECTOR_SCHEMA } from "@tinyboilerplate/core";
import { feedResourceNames, initializeFeedDatabases, type FeedDatabase } from "@tinycloud/sdk-services/feed";
import { getThread } from "./threadStore";
import { createPrefetchQueue } from "./historyPrefetch";
import { FEED_FIRST_MAX_MS, resetLanesForTests } from "./localFirst/requestLanes";
import {
  _resetConnectorSchemaMemoForTests,
  clearDeletedMeetings,
  CONNECTORS_SQL_DB_NAME,
  deleteGranolaMeeting,
  deleteSourceMeeting,
  getConnectorStartupSummary,
  removeGmeetNotes,
  updateSyncState,
} from "./connectors/connectorStore";
import {
  _resetFeedSyncCheckForTests,
  clearAccountFeedSyncCheck,
  FEED_SYNC_CHECK_PREFIX,
  feedSyncCheckAccount,
  feedSyncCheckKey,
  markFeedPolicyClearPending,
  isFeedPolicyClearPending,
  readFeedSyncCheckedAt,
  writeFeedSyncCheckedAt,
} from "./feedSyncCheck";
import { rememberExistingWebConnectors } from "./rememberWebConnectors";
import {
  resolveActiveReplicationPrefixes,
  startReplicationFill,
  stopReplicationFill,
} from "./replication/replicationClient";
import { replicationPrefixes, replicationPrefixesForSources } from "./replication/replicationPrefixes";
import { createHomeFeedSource, HOME_FEED_RESOURCE } from "../feed/feedStore";
import { readCardMd, saveCardMd, syncCardMd } from "../feed/cardMd";
import { clearFeedPolicy, saveFeedPolicy, syncFeedPolicy, readFeedPolicy } from "../feed/adaptive/store";
import { createDefaultFeedPolicy } from "../feed/adaptive/parse";
import { syncOnboardingBriefToAgents } from "../feed/adaptive/operatorStore";
import { createRuntimeShim } from "../harness/runtimeShim";
import { THREADS_SQL_DB_NAME } from "./threadKeys";

function sqliteDb(counter: { invokes: number; sqls: string[] }) {
  const sqlite = new Database(":memory:");
  const query = async (sql: string, params: unknown[] = []) => {
    counter.invokes += 1;
    counter.sqls.push(sql);
    try {
      const stmt = sqlite.query(sql);
      const rows = stmt.values(...(params as never[]));
      return { ok: true as const, data: { columns: stmt.columnNames, rows, rowCount: rows.length } };
    } catch (error) {
      return { ok: false as const, error: { code: "SQL_ERROR", message: String(error), service: "sql" } };
    }
  };
  const execute = async (sql: string, params: unknown[] = []) => {
    counter.invokes += 1;
    counter.sqls.push(sql);
    try {
      const res = sqlite.query(sql).run(...(params as never[]));
      return { ok: true as const, data: { changes: res.changes, lastInsertRowId: Number(res.lastInsertRowid) } };
    } catch (error) {
      return { ok: false as const, error: { code: "SQL_ERROR", message: String(error), service: "sql" } };
    }
  };
  const batch = async (statements: Array<{ sql: string; params?: unknown[] }>) => {
    counter.invokes += 1;
    for (const s of statements) counter.sqls.push(s.sql);
    try {
      sqlite.transaction(() => {
        for (const s of statements) sqlite.query(s.sql).run(...((s.params ?? []) as never[]));
      })();
      return { ok: true as const, data: { results: [] } };
    } catch (error) {
      return { ok: false as const, error: { code: "SQL_ERROR", message: String(error), service: "sql" } };
    }
  };
  return { sqlite, db: { query, execute, batch } as unknown as FeedDatabase };
}

async function flush(turns = 30): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

beforeEach(() => {
  resetLanesForTests();
  _resetConnectorSchemaMemoForTests();
  _resetFeedSyncCheckForTests();
});

afterEach(() => {
  resetLanesForTests();
  _resetConnectorSchemaMemoForTests();
  _resetFeedSyncCheckForTests();
});

describe("TC-4748 startup request fan-out cleanup", () => {
  test("getThread reads thread metadata and ordered messages in 1 SQL invoke", async () => {
    const counter = { invokes: 0, sqls: [] as string[] };
    const { sqlite, db } = sqliteDb(counter);
    sqlite.run(
      "CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT NOT NULL, model TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
    );
    sqlite.run(
      "CREATE TABLE messages (thread_id TEXT NOT NULL, position INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (thread_id, position))",
    );
    sqlite.run("INSERT INTO threads VALUES (?, ?, ?, ?, ?)", [
      "t1",
      "Planning",
      "m1",
      "2026-12-17T00:00:00.000Z",
      "2026-12-17T01:00:00.000Z",
    ]);
    sqlite.run("INSERT INTO messages VALUES (?, ?, ?, ?)", [
      "t1",
      2,
      JSON.stringify({ message: { id: "m2", role: "assistant", content: [{ type: "text", text: "second" }] } }),
      "2026-12-17T00:02:00.000Z",
    ]);
    sqlite.run("INSERT INTO messages VALUES (?, ?, ?, ?)", [
      "t1",
      0,
      JSON.stringify({ message: { id: "m0", role: "user", content: [{ type: "text", text: "first" }] } }),
      "2026-12-17T00:00:00.000Z",
    ]);
    sqlite.run("INSERT INTO messages VALUES (?, ?, ?, ?)", [
      "t1",
      1,
      "{not-valid-json",
      "2026-12-17T00:01:00.000Z",
    ]);

    const tcw = { did: "did:test:single-get-thread", sql: { db: () => db } } as unknown as TinyCloudWeb;

    counter.invokes = 0;
    const fg = await getThread(tcw, "t1", undefined, "foreground");
    expect(counter.invokes).toBe(1);
    expect(fg).toMatchObject({
      id: "t1",
      title: "Planning",
      model: "m1",
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T01:00:00.000Z",
    });
    expect(fg?.messages.map((m) => (m.message as { id: string }).id)).toEqual(["m0", "m2"]);

    counter.invokes = 0;
    const bg = await getThread(tcw, "t1", undefined, "background");
    expect(counter.invokes).toBe(1);
    expect(bg?.messages).toHaveLength(2);

    counter.invokes = 0;
    expect(await getThread(tcw, "missing", undefined, "background")).toBeNull();
    expect(counter.invokes).toBe(1);
  });

  test("FEED_FIRST_MAX_MS accommodates cold Feed loads and historyPrefetch pauses drain until Chat opens", async () => {
    expect(FEED_FIRST_MAX_MS).toBeGreaterThanOrEqual(10_000);

    const calls: Array<{ id: string; lane: string }> = [];
    const queue = createPrefetchQueue(async (id, lane) => {
      calls.push({ id, lane });
      return {
        id,
        title: id,
        model: "m",
        createdAt: "2026-12-17T00:00:00.000Z",
        updatedAt: "2026-12-17T00:00:00.000Z",
        messages: [],
      };
    });

    queue.setDrainEnabled(false);
    const ids = Array.from({ length: 30 }, (_, i) => `t-${i}`);
    queue.enqueueAll(ids);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toEqual([]);

    // Explicit foreground promote still works immediately even while background drain is paused.
    const opened = await queue.promote("t-0");
    expect(opened?.id).toBe("t-0");
    expect(calls).toEqual([{ id: "t-0", lane: "foreground" }]);

    // Opening Chat resumes draining the remaining queued threads sequentially.
    queue.setDrainEnabled(true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.slice(1).every((c) => c.lane === "background")).toBe(true);
  });

  test("feedStore registeredSources eliminates duplicate feed_agents queries and passive null policy skips agent probes", async () => {
    const counters = new Map<string, { invokes: number; sqls: string[] }>();
    const handles = new Map<string, ReturnType<typeof sqliteDb>>();
    const getHandle = (resource: string) => {
      let existing = handles.get(resource);
      if (!existing) {
        const counter = { invokes: 0, sqls: [] as string[] };
        counters.set(resource, counter);
        existing = sqliteDb(counter);
        handles.set(resource, existing);
      }
      return existing;
    };

    const resA = feedResourceNames("xyz.tinycloud.tinychat/feed", "agenta");
    const resB = feedResourceNames("xyz.tinycloud.tinychat/feed", "agentb");
    if (!resA.ok || !resB.ok) throw new Error("unexpected resource name failure");

    await initializeFeedDatabases({
      output: getHandle(resA.data.outputResource).db,
      responses: getHandle(resA.data.responseResource).db,
    });
    await initializeFeedDatabases({
      output: getHandle(resB.data.outputResource).db,
      responses: getHandle(resB.data.responseResource).db,
    });

    const tcw = {
      did: "did:pkh:eip155:1:0xfeeddedup",
      spaceId: "space-feed-dedup",
      hooks: {},
      sql: { db: (resource: string) => getHandle(resource).db },
      kv: { get: async () => ({ ok: false, error: { code: "KV_NOT_FOUND", message: "missing" } }) },
    } as unknown as TinyCloudWeb;

    // Seed registry + master card_md.
    const source = createHomeFeedSource(tcw);
    await source.load();
    getHandle(HOME_FEED_RESOURCE).sqlite
      .query("INSERT INTO feed_agents VALUES (?, ?, ?, ?, ?, ?)")
      .run("agenta", "did:key:za", "Agent A", resA.data.outputResource, resA.data.responseResource, "{}");
    getHandle(HOME_FEED_RESOURCE).sqlite
      .query("INSERT INTO feed_agents VALUES (?, ?, ?, ?, ?, ?)")
      .run("agentb", "did:key:zb", "Agent B", resB.data.outputResource, resB.data.responseResource, "{}");
    await saveCardMd(getHandle(THREADS_SQL_DB_NAME).db, "Keep it concise.");

    // Reset counters and run one Feed load + shared-agent syncs.
    for (const c of counters.values()) { c.invokes = 0; c.sqls.length = 0; }

    await source.load();
    const liveSources = source.registeredSources?.();
    expect(liveSources?.map((s) => s.sourceId)).toEqual(["agenta", "agentb"]);

    const homeFeedInvokesAfterLoad = counters.get(HOME_FEED_RESOURCE)!.invokes;
    const sharedAgents = liveSources!.map((s) => ({ sourceId: s.sourceId, responses: s.responses.database }));

    // Reset response DB counters before passive startup syncs.
    counters.get(resA.data.responseResource)!.invokes = 0;
    counters.get(resB.data.responseResource)!.invokes = 0;

    await syncCardMd(tcw, { agents: sharedAgents });
    const afterCardMdA = counters.get(resA.data.responseResource)!.invokes;
    const afterCardMdB = counters.get(resB.data.responseResource)!.invokes;

    // Passive null policy sync: 0 feed_agents queries and 0 response DB probes.
    await syncFeedPolicy(tcw, { agents: sharedAgents, record: null, skipClearWhenNull: true });
    await syncOnboardingBriefToAgents(tcw, { agents: sharedAgents });

    // HOME_FEED_RESOURCE had ZERO additional queries after source.load().
    expect(counters.get(HOME_FEED_RESOURCE)!.invokes).toBe(homeFeedInvokesAfterLoad);
    expect(counters.get(resA.data.responseResource)!.invokes).toBe(afterCardMdA);
    expect(counters.get(resB.data.responseResource)!.invokes).toBe(afterCardMdB);

    // Explicit clear (no skipClearWhenNull) still clears an existing agent policy copy.
    const savedPolicy = await saveFeedPolicy(
      getHandle(THREADS_SQL_DB_NAME).db,
      createDefaultFeedPolicy("Daily"),
      "Focus",
    );
    await syncFeedPolicy(tcw, { agents: sharedAgents, record: savedPolicy });
    expect(await readFeedPolicy(getHandle(resA.data.responseResource).db)).not.toBeNull();
    await syncFeedPolicy(tcw, { agents: sharedAgents, record: null });
    expect(await readFeedPolicy(getHandle(resA.data.responseResource).db)).toBeNull();
  });

  test("getConnectorStartupSummary coalesces startup reads and startReplicationFill syncs only active prefixes", async () => {
    const counter = { invokes: 0, sqls: [] as string[] };
    const { sqlite, db } = sqliteDb(counter);
    for (const { sql } of CONNECTOR_SCHEMA) sqlite.run(sql);
    // Simulate D2 baseline: 20 voice notes (`exo-voice-note`), 0 connected external connectors.
    sqlite.run(
      `INSERT INTO connector_meeting (id, source, source_id, title, started_at, duration_secs, participants, metadata, created_at, updated_at)
       VALUES ('vn-1', 'exo-voice-note', 'vn-1', 'Note 1', '2026-12-17T00:00:00.000Z', 30, '[]', '{}', '2026-12-17T00:00:00.000Z', '2026-12-17T00:00:00.000Z')`,
    );

    const syncedPrefixes: string[] = [];
    const storeMap = new Map<string, string>();
    const storage = {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storeMap.set(k, v); },
    };

    const tcw = {
      did: "did:pkh:eip155:1:0xd2perf",
      spaceId: "space-d2perf",
      hasPermissions: () => true,
      sql: {
        db: (name: string) => {
          expect(name).toBe(CONNECTORS_SQL_DB_NAME);
          return db;
        },
      },
      replication: {
        sync: async ({ prefix }: { prefix: string }) => { syncedPrefixes.push(prefix); },
        status: async () => [],
      },
    } as unknown as TinyCloudWeb;

    // 1. FeedView summary + rememberExistingWebConnectors + startReplicationFill share ONE SQL invoke.
    const [summary1] = await Promise.all([
      getConnectorStartupSummary(tcw),
      rememberExistingWebConnectors(storage, tcw, "0x00000000000000000000000000000000000000a1"),
    ]);
    expect(summary1.ok).toBe(true);
    if (summary1.ok) {
      expect(summary1.data.meetingSources).toEqual(["exo-voice-note"]);
      expect(summary1.data.connections).toEqual({});
    }
    expect(counter.invokes).toBe(1);

    startReplicationFill(tcw, () => true, { firstLoadSettled: async () => {}, startGapMs: 0 });
    await flush();

    // Still only 1 SQL invoke total, and only the 2 exo-voice-note prefixes synced (not 9).
    expect(counter.invokes).toBe(1);
    expect(syncedPrefixes).toEqual(replicationPrefixesForSources(["exo-voice-note"]));
    expect(syncedPrefixes).toHaveLength(2);

    // 2. Writing a connected connector invalidates the summary cache so new prefixes become active.
    await updateSyncState(tcw, {
      connectorId: "fireflies",
      status: "connected",
      lastSyncedAt: "2026-12-17T01:00:00.000Z",
      lastSyncStatus: "ok",
      lastSyncError: null,
      itemCount: 3,
    });
    const activeAfterConnect = await resolveActiveReplicationPrefixes(tcw);
    expect(activeAfterConnect).toEqual(replicationPrefixesForSources(["fireflies", "exo-voice-note"]));
  });

  test("startReplicationFill skips all kv/sync on empty space, keeps opened prefixes, and fails safe on SQL errors", async () => {
    // Empty space (no tables yet -> 0 active prefixes -> 0 kv/sync invokes).
    const emptyCounter = { invokes: 0, sqls: [] as string[] };
    const { db: emptyDb } = sqliteDb(emptyCounter);
    const emptySynced: string[] = [];
    const emptyTcw = {
      did: "did:pkh:eip155:1:0xempty",
      spaceId: "space-empty",
      sql: { db: () => emptyDb },
      replication: {
        sync: async ({ prefix }: { prefix: string }) => { emptySynced.push(prefix); },
        status: async () => [],
      },
    } as unknown as TinyCloudWeb;

    startReplicationFill(emptyTcw, () => true, { firstLoadSettled: async () => {}, startGapMs: 0 });
    await flush();
    expect(emptySynced).toEqual([]);

    // Already-opened prefix in local replica status is preserved even with empty SQL.
    const openedPrefix = replicationPrefixes()[0]!;
    const preservedTcw = {
      did: "did:pkh:eip155:1:0xopened",
      spaceId: "space-opened",
      sql: { db: () => emptyDb },
      replication: {
        sync: async () => {},
        status: async () => [{ prefix: openedPrefix }],
      },
    } as unknown as TinyCloudWeb;
    expect(await resolveActiveReplicationPrefixes(preservedTcw)).toEqual([openedPrefix]);

    // Transient SQL network error fails safe to all 9 replicationPrefixes().
    const failingTcw = {
      did: "did:pkh:eip155:1:0xfailing",
      spaceId: "space-failing",
      sql: {
        db: () => ({
          query: async () => ({ ok: false, error: { code: "NETWORK_ERROR", message: "offline" } }),
        }),
      },
    } as unknown as TinyCloudWeb;
    expect(await resolveActiveReplicationPrefixes(failingTcw)).toEqual(replicationPrefixes());

    // AUTH_UNAUTHORIZED is not-ok so resolveActiveReplicationPrefixes fails safe to full prefixes.
    const unauthorizedTcw = {
      did: "did:pkh:eip155:1:0xunauth",
      spaceId: "space-unauth",
      sql: {
        db: () => ({
          query: async () => ({ ok: false, error: { code: "AUTH_UNAUTHORIZED", message: "unauthorized" } }),
        }),
      },
    } as unknown as TinyCloudWeb;
    const unauthSummary = await getConnectorStartupSummary(unauthorizedTcw);
    expect(unauthSummary.ok).toBe(false);
    expect(await resolveActiveReplicationPrefixes(unauthorizedTcw)).toEqual(replicationPrefixes());
  });

  test("runtimeShim reopen scenario serves combined getThread UNION ALL query", async () => {
    const shim = createRuntimeShim({ scenario: "reopen" });
    const loaded = await getThread(shim.tcw, "saved-thread", undefined, "foreground");
    expect(loaded).not.toBeNull();
    expect(loaded?.id).toBe("saved-thread");
    expect(loaded?.title).toBe("Saved");
    expect(loaded?.messages).toHaveLength(1);
    expect((loaded?.messages[0]?.message as { id: string }).id).toBe("old-user");
  });

  test("syncFeedPolicy overlapping saves A -> B -> C delivers C and passive + clear coalescing never masks clear", async () => {
    const handles = new Map<string, ReturnType<typeof sqliteDb>>();
    let blockAgentFirstRead: (() => void) | null = null;
    const firstReadGate = new Promise<void>((resolve) => { blockAgentFirstRead = resolve; });
    let blockedOnce = false;
    const getHandle = (resource: string) => {
      let existing = handles.get(resource);
      if (!existing) {
        existing = sqliteDb({ invokes: 0, sqls: [] });
        handles.set(resource, existing);
      }
      return existing;
    };

    const resA = feedResourceNames("xyz.tinycloud.tinychat/feed", "agenta");
    if (!resA.ok) throw new Error("unexpected resource name failure");
    await initializeFeedDatabases({
      output: getHandle(resA.data.outputResource).db,
      responses: getHandle(resA.data.responseResource).db,
    });
    const baseAgentDb = getHandle(resA.data.responseResource).db;
    const gatedAgentDb: FeedDatabase = {
      ...baseAgentDb,
      query: async (sql: string, params?: unknown[]) => {
        if (!blockedOnce && sql.includes("FROM feed_policy")) {
          blockedOnce = true;
          await firstReadGate;
        }
        return baseAgentDb.query(sql, params);
      },
    };
    const tcw = {
      did: "did:pkh:eip155:1:0xpolicycoalesce",
      spaceId: "space-policy-coalesce",
      sql: {
        db: (resource: string) => (resource === resA.data.responseResource ? gatedAgentDb : getHandle(resource).db),
      },
    } as unknown as TinyCloudWeb;
    const agents = [{ sourceId: "agenta", responses: resA.data.responseResource }];

    const recA = await saveFeedPolicy(getHandle(THREADS_SQL_DB_NAME).db, createDefaultFeedPolicy("A"), "Prompt A");
    const runA = syncFeedPolicy(tcw, { agents, record: recA });
    await flush(5);

    const recB = await saveFeedPolicy(getHandle(THREADS_SQL_DB_NAME).db, createDefaultFeedPolicy("B"), "Prompt B");
    const runB = syncFeedPolicy(tcw, { agents, record: recB });
    const recC = await saveFeedPolicy(getHandle(THREADS_SQL_DB_NAME).db, createDefaultFeedPolicy("C"), "Prompt C");
    const runC = syncFeedPolicy(tcw, { agents, record: recC });
    expect(runB).toBe(runC);

    blockAgentFirstRead!();
    await Promise.all([runA, runC]);
    const agentAfterSave = await readFeedPolicy(baseAgentDb);
    expect(agentAfterSave?.promptText).toBe("Prompt C");

    // Now test passive skipClearWhenNull coalescing with explicit clear() in both orders.
    let blockClearGate: (() => void) | null = null;
    const clearGate = new Promise<void>((resolve) => { blockClearGate = resolve; });
    let blockedForClear = false;
    const gatedClearTcw = {
      did: "did:pkh:eip155:1:0xpolicycoalesce",
      spaceId: "space-policy-coalesce-clear",
      sql: {
        db: (resource: string) => {
          if (resource !== resA.data.responseResource) return getHandle(resource).db;
          return {
            ...baseAgentDb,
            query: async (sql: string, params?: unknown[]) => {
              if (!blockedForClear && sql.includes("FROM feed_policy")) {
                blockedForClear = true;
                await clearGate;
              }
              return baseAgentDb.query(sql, params);
            },
          };
        },
      },
    } as unknown as TinyCloudWeb;

    // Seed an in-flight save, then queue explicit clear followed by passive skipClearWhenNull.
    const inFlight = syncFeedPolicy(gatedClearTcw, { agents, record: recC });
    await flush(5);
    await clearFeedPolicy(getHandle(THREADS_SQL_DB_NAME).db);
    const queuedClear = syncFeedPolicy(gatedClearTcw, { agents, record: null });
    const coalescedPassive = syncFeedPolicy(gatedClearTcw, { agents, skipClearWhenNull: true });
    expect(queuedClear).toBe(coalescedPassive);
    blockClearGate!();
    await Promise.all([inFlight, coalescedPassive]);
    expect(await readFeedPolicy(baseAgentDb)).toBeNull();

    // Reverse order: passive skipClearWhenNull queues first, then explicit clear joins -> still clears!
    let blockReverseGate: (() => void) | null = null;
    const reverseGate = new Promise<void>((resolve) => { blockReverseGate = resolve; });
    let blockedReverse = false;
    const reverseTcw = {
      did: "did:pkh:eip155:1:0xpolicycoalesce",
      spaceId: "space-policy-coalesce-reverse",
      sql: {
        db: (resource: string) => {
          if (resource !== resA.data.responseResource) return getHandle(resource).db;
          return {
            ...baseAgentDb,
            query: async (sql: string, params?: unknown[]) => {
              if (!blockedReverse && sql.includes("FROM feed_policy")) {
                blockedReverse = true;
                await reverseGate;
              }
              return baseAgentDb.query(sql, params);
            },
          };
        },
      },
    } as unknown as TinyCloudWeb;
    const recD = await saveFeedPolicy(getHandle(THREADS_SQL_DB_NAME).db, createDefaultFeedPolicy("D"), "Prompt D");
    const inFlight2 = syncFeedPolicy(reverseTcw, { agents, record: recD });
    await flush(5);
    await clearFeedPolicy(getHandle(THREADS_SQL_DB_NAME).db);
    const queuedPassive = syncFeedPolicy(reverseTcw, { agents, skipClearWhenNull: true });
    const joinedClear = syncFeedPolicy(reverseTcw, { agents, record: null });
    expect(queuedPassive).toBe(joinedClear);
    blockReverseGate!();
    await Promise.all([inFlight2, joinedClear]);
    expect(await readFeedPolicy(baseAgentDb)).toBeNull();
  });

  test("syncCardMd queued run uses newer options.agents rather than dropping them", async () => {
    const handles = new Map<string, ReturnType<typeof sqliteDb>>();
    let releaseFirst: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let blockedOnce = false;
    const getHandle = (resource: string) => {
      let existing = handles.get(resource);
      if (!existing) {
        existing = sqliteDb({ invokes: 0, sqls: [] });
        handles.set(resource, existing);
      }
      return existing;
    };

    const resA = feedResourceNames("xyz.tinycloud.tinychat/feed", "agenta");
    const resB = feedResourceNames("xyz.tinycloud.tinychat/feed", "agentb");
    if (!resA.ok || !resB.ok) throw new Error("unexpected resource name failure");
    await initializeFeedDatabases({
      output: getHandle(resA.data.outputResource).db,
      responses: getHandle(resA.data.responseResource).db,
    });
    await initializeFeedDatabases({
      output: getHandle(resB.data.outputResource).db,
      responses: getHandle(resB.data.responseResource).db,
    });
    await saveCardMd(getHandle(THREADS_SQL_DB_NAME).db, "Card rules v1");

    const baseA = getHandle(resA.data.responseResource).db;
    const tcw = {
      did: "did:pkh:eip155:1:0xcardmdqueue",
      spaceId: "space-cardmd-queue",
      sql: {
        db: (resource: string) => {
          if (resource === resA.data.responseResource) {
            return {
              ...baseA,
              query: async (sql: string, params?: unknown[]) => {
                if (!blockedOnce && sql.includes("FROM card_md")) {
                  blockedOnce = true;
                  await gate;
                }
                return baseA.query(sql, params);
              },
            };
          }
          return getHandle(resource).db;
        },
      },
    } as unknown as TinyCloudWeb;

    const agentA = [{ sourceId: "agenta", responses: resA.data.responseResource }];
    const agentsAB = [...agentA, { sourceId: "agentb", responses: resB.data.responseResource }];

    const run1 = syncCardMd(tcw, { agents: agentA });
    await flush(5);
    const run2 = syncCardMd(tcw, { agents: agentA });
    const run3 = syncCardMd(tcw, { agents: agentsAB });
    expect(run2).toBe(run3);

    releaseFirst!();
    const [, deliveries] = await Promise.all([run1, run3]);
    expect(deliveries.map((d) => d.sourceId)).toEqual(["agenta", "agentb"]);
    expect((await readCardMd(getHandle(resB.data.responseResource).db))?.text).toBe("Card rules v1");
  });

  test("partial/failed feed_policy clear keeps clear-pending marker until passive sync retry succeeds", async () => {
    const counters = new Map<string, { invokes: number; sqls: string[] }>();
    const handles = new Map<string, ReturnType<typeof sqliteDb>>();
    const getHandle = (resource: string) => {
      let existing = handles.get(resource);
      if (!existing) {
        const counter = { invokes: 0, sqls: [] as string[] };
        counters.set(resource, counter);
        existing = sqliteDb(counter);
        handles.set(resource, existing);
      }
      return existing;
    };

    const resA = feedResourceNames("xyz.tinycloud.tinychat/feed", "agenta");
    const resB = feedResourceNames("xyz.tinycloud.tinychat/feed", "agentb");
    if (!resA.ok || !resB.ok) throw new Error("unexpected resource name failure");
    await initializeFeedDatabases({
      output: getHandle(resA.data.outputResource).db,
      responses: getHandle(resA.data.responseResource).db,
    });
    await initializeFeedDatabases({
      output: getHandle(resB.data.outputResource).db,
      responses: getHandle(resB.data.responseResource).db,
    });

    let failAgentB = false;
    const baseB = getHandle(resB.data.responseResource).db;
    const tcw = {
      did: "did:pkh:eip155:1:0xclearretry",
      spaceId: "space-clear-retry",
      sql: {
        db: (resource: string) => {
          if (resource !== resB.data.responseResource) return getHandle(resource).db;
          return {
            ...baseB,
            execute: async (sql: string, params?: unknown[]) => {
              if (failAgentB && sql.includes("DELETE FROM feed_policy")) {
                return { ok: false as const, error: { code: "NETWORK_ERROR", message: "unreachable" } };
              }
              return baseB.execute(sql, params);
            },
          };
        },
      },
    } as unknown as TinyCloudWeb;
    const agents = [
      { sourceId: "agenta", responses: resA.data.responseResource },
      { sourceId: "agentb", responses: resB.data.responseResource },
    ];

    const saved = await saveFeedPolicy(getHandle(THREADS_SQL_DB_NAME).db, createDefaultFeedPolicy("ClearMe"), "Prompt");
    await syncFeedPolicy(tcw, { agents, record: saved });
    expect(await readFeedPolicy(getHandle(resA.data.responseResource).db)).not.toBeNull();
    expect(await readFeedPolicy(baseB)).not.toBeNull();

    // Clear master while agent B is unreachable: agent A clears, agent B retains stale policy, marker stays set.
    failAgentB = true;
    await clearFeedPolicy(getHandle(THREADS_SQL_DB_NAME).db);
    markFeedPolicyClearPending(tcw);
    const partial = await syncFeedPolicy(tcw, { agents, record: null });
    expect(partial).toEqual([
      { sourceId: "agenta", ok: true },
      { sourceId: "agentb", ok: false },
    ]);
    expect(isFeedPolicyClearPending(tcw)).toBe(true);
    expect(await readFeedPolicy(getHandle(resA.data.responseResource).db)).toBeNull();
    expect(await readFeedPolicy(baseB)).not.toBeNull();

    // Agent B recovers: passive sync with skipClearWhenNull: true MUST retry and clear both policy and marker.
    failAgentB = false;
    const retried = await syncFeedPolicy(tcw, { agents, skipClearWhenNull: true });
    expect(retried).toEqual([
      { sourceId: "agenta", ok: true },
      { sourceId: "agentb", ok: true },
    ]);
    expect(isFeedPolicyClearPending(tcw)).toBe(false);
    expect(await readFeedPolicy(baseB)).toBeNull();

    // Subsequent passive sync skips agent probes completely.
    counters.get(resA.data.responseResource)!.invokes = 0;
    counters.get(resB.data.responseResource)!.invokes = 0;
    const skipped = await syncFeedPolicy(tcw, { agents, skipClearWhenNull: true });
    expect(skipped).toEqual([]);
    expect(counters.get(resA.data.responseResource)!.invokes).toBe(0);
    expect(counters.get(resB.data.responseResource)!.invokes).toBe(0);
  });

  test("readFeedSyncCheckedAt drops future timestamps from both memory and sessionStorage and clearAccountFeedSyncCheck scopes by account", () => {
    const store = new Map<string, string>();
    const sessionStorage = {
      get length() { return store.size; },
      key: (i: number) => [...store.keys()][i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    const originalWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: { sessionStorage },
    });
    try {
      const now = 1_700_000_000_000;
      const future = now + 60_000;
      const keyA = feedSyncCheckKey(feedSyncCheckAccount("did:pkh:eip155:1:0xaaa", "space-a"), "agenta");
      const keyB = feedSyncCheckKey(feedSyncCheckAccount("did:pkh:eip155:1:0xbbb", "space-b"), "agentb");

      // Future stamp written directly to sessionStorage is treated as absent and dropped.
      sessionStorage.setItem(`${FEED_SYNC_CHECK_PREFIX}${keyA}`, String(future));
      expect(readFeedSyncCheckedAt(keyA, now)).toBe(Number.NEGATIVE_INFINITY);
      expect(store.has(`${FEED_SYNC_CHECK_PREFIX}${keyA}`)).toBe(false);

      // Future stamp written in memory (clock moved back) is also dropped from both memory and sessionStorage.
      writeFeedSyncCheckedAt(keyA, future);
      expect(readFeedSyncCheckedAt(keyA, now)).toBe(Number.NEGATIVE_INFINITY);
      expect(store.has(`${FEED_SYNC_CHECK_PREFIX}${keyA}`)).toBe(false);

      // Valid stamps survive and clearAccountFeedSyncCheck removes only the target account.
      writeFeedSyncCheckedAt(keyA, now - 1000);
      writeFeedSyncCheckedAt(keyB, now - 1000);
      clearAccountFeedSyncCheck("did:pkh:eip155:1:0xaaa", "space-a");
      expect(readFeedSyncCheckedAt(keyA, now)).toBe(Number.NEGATIVE_INFINITY);
      expect(readFeedSyncCheckedAt(keyB, now)).toBe(now - 1000);
    } finally {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: originalWindow,
      });
    }
  });

  test("meeting delete paths invalidate startup summary cache and active replication fill picks up newly connected connectors mid-session", async () => {
    const counter = { invokes: 0, sqls: [] as string[] };
    const { sqlite, db } = sqliteDb(counter);
    for (const { sql } of CONNECTOR_SCHEMA) sqlite.run(sql);
    const kvData = new Map<string, unknown>();
    const syncedPrefixes: string[] = [];

    const tcw = {
      did: "did:pkh:eip155:1:0xsessionfill",
      spaceId: "space-session-fill",
      sql: { db: () => db },
      kv: {
        get: async (key: string) =>
          kvData.has(key)
            ? { ok: true as const, data: { data: kvData.get(key) } }
            : { ok: false as const, error: { code: "KV_NOT_FOUND", message: "missing" } },
        put: async (key: string, value: unknown) => {
          kvData.set(key, value);
          return { ok: true as const, data: undefined };
        },
        delete: async (key: string) => {
          kvData.delete(key);
          return { ok: true as const, data: undefined };
        },
        list: async ({ prefix }: { prefix: string }) => ({
          ok: true as const,
          data: { keys: [...kvData.keys()].filter((k) => k.startsWith(prefix)), cursor: undefined },
        }),
      },
      replication: {
        sync: async ({ prefix }: { prefix: string }) => { syncedPrefixes.push(prefix); },
        status: async () => [],
      },
    } as unknown as TinyCloudWeb;

    // 1. Start active session on empty space -> 0 kv/sync calls initially.
    startReplicationFill(tcw, () => true, { firstLoadSettled: async () => {}, startGapMs: 0 });
    await flush();
    expect(syncedPrefixes).toEqual([]);

    // 2. Connect Fireflies mid-session -> invalidation triggers re-resolve and fills Fireflies prefixes automatically.
    await updateSyncState(tcw, {
      connectorId: "fireflies",
      status: "connected",
      lastSyncedAt: "2026-12-17T01:00:00.000Z",
      lastSyncStatus: "ok",
      lastSyncError: null,
      itemCount: 1,
    });
    await flush();
    expect(syncedPrefixes).toEqual(replicationPrefixesForSources(["fireflies"]));

    // 3. Connect Granola mid-session -> syncs ONLY newly active Granola prefixes (no duplicate Fireflies sync).
    await updateSyncState(tcw, {
      connectorId: "granola",
      status: "connected",
      lastSyncedAt: "2026-12-17T01:05:00.000Z",
      lastSyncStatus: "ok",
      lastSyncError: null,
      itemCount: 1,
    });
    await flush();
    expect(syncedPrefixes).toEqual([
      ...replicationPrefixesForSources(["fireflies"]),
      ...replicationPrefixesForSources(["granola"]),
    ]);

    // 4. Meeting delete paths invalidate the startup summary cache.
    sqlite.run(
      `INSERT INTO connector_meeting (id, source, source_id, title, started_at, duration_secs, participants, metadata, created_at, updated_at)
       VALUES ('g-1', 'granola', 'g-1', 'G1', '2026-12-17T00:00:00.000Z', 30, '[]', '{}', '2026-12-17T00:00:00.000Z', '2026-12-17T00:00:00.000Z')`,
    );
    sqlite.run(
      `INSERT INTO connector_meeting (id, source, source_id, title, started_at, duration_secs, participants, metadata, created_at, updated_at)
       VALUES ('f-1', 'fireflies', 'f-1', 'F1', '2026-12-17T00:00:00.000Z', 30, '[]', '{}', '2026-12-17T00:00:00.000Z', '2026-12-17T00:00:00.000Z')`,
    );
    sqlite.run(
      `INSERT INTO connector_meeting (id, source, source_id, title, started_at, duration_secs, participants, metadata, created_at, updated_at)
       VALUES ('gm-1', 'google-meet', 'file-1', 'GM1', '2026-12-17T00:00:00.000Z', 30, '[]', '{}', '2026-12-17T00:00:00.000Z', '2026-12-17T00:00:00.000Z')`,
    );
    _resetConnectorSchemaMemoForTests();

    // Populate cache.
    const s1 = await getConnectorStartupSummary(tcw);
    expect(s1.ok && s1.data.meetingSources.sort()).toEqual(["fireflies", "google-meet", "granola"]);

    // deleteGranolaMeeting invalidates cache.
    expect((await deleteGranolaMeeting(tcw, "granola", "g-1")).ok).toBe(true);
    const s2 = await getConnectorStartupSummary(tcw);
    expect(s2.ok && s2.data.meetingSources.sort()).toEqual(["fireflies", "google-meet"]);

    // deleteSourceMeeting invalidates cache.
    expect((await deleteSourceMeeting(tcw, "fireflies", "f-1")).ok).toBe(true);
    const s3 = await getConnectorStartupSummary(tcw);
    expect(s3.ok && s3.data.meetingSources).toEqual(["google-meet"]);

    // removeGmeetNotes invalidates cache.
    expect((await removeGmeetNotes(tcw, "google-meet", "file-1")).ok).toBe(true);
    const s4 = await getConnectorStartupSummary(tcw);
    expect(s4.ok && s4.data.meetingSources).toEqual([]);

    // clearDeletedMeetings invalidates cache (triggers a fresh SQL read on next summary call).
    const invokesBeforeClear = counter.invokes;
    await getConnectorStartupSummary(tcw);
    expect(counter.invokes).toBe(invokesBeforeClear); // cache hit
    expect((await clearDeletedMeetings(tcw, "granola")).ok).toBe(true);
    await getConnectorStartupSummary(tcw);
    expect(counter.invokes).toBeGreaterThan(invokesBeforeClear); // cache invalidated

    // 5. After stopReplicationFill(tcw), subsequent connector connects do not trigger sync.
    stopReplicationFill(tcw);
    const countAfterStop = syncedPrefixes.length;
    await updateSyncState(tcw, {
      connectorId: "google-meet",
      status: "connected",
      lastSyncedAt: "2026-12-17T01:10:00.000Z",
      lastSyncStatus: "ok",
      lastSyncError: null,
      itemCount: 1,
    });
    await flush();
    expect(syncedPrefixes).toHaveLength(countAfterStop);
  });
});
