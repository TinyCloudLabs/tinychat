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
  CONNECTORS_SQL_DB_NAME,
  getConnectorStartupSummary,
  updateSyncState,
} from "./connectors/connectorStore";
import { rememberExistingWebConnectors } from "./rememberWebConnectors";
import { resolveActiveReplicationPrefixes, startReplicationFill } from "./replication/replicationClient";
import { replicationPrefixes, replicationPrefixesForSources } from "./replication/replicationPrefixes";
import { createHomeFeedSource, HOME_FEED_RESOURCE } from "../feed/feedStore";
import { saveCardMd, syncCardMd } from "../feed/cardMd";
import { saveFeedPolicy, syncFeedPolicy, readFeedPolicy } from "../feed/adaptive/store";
import { createDefaultFeedPolicy } from "../feed/adaptive/parse";
import { syncOnboardingBriefToAgents } from "../feed/adaptive/operatorStore";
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
});

afterEach(() => {
  resetLanesForTests();
  _resetConnectorSchemaMemoForTests();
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
  });
});
