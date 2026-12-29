import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { IDBFactory } from "fake-indexeddb";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import {
  appendFeedMessage,
  feedCardSchema,
  feedResourceNames,
  initializeFeedDatabases,
  publishFeedCard,
  type FeedCard,
  type FeedDatabase,
  type FeedHooks,
} from "@tinycloud/sdk-services/feed";
import { installDom } from "@/test/dom";
import * as localCache from "../lib/localFirst/localCache";
import { resetLocalCacheForTests } from "../lib/localFirst/localCache";
import { resetLanesForTests } from "../lib/localFirst/requestLanes";
import { setSetting } from "../lib/threadStore";
import { createHomeFeedSource, HOME_FEED_DEFAULT_KEY, HOME_FEED_RESOURCE } from "./feedStore";
import type { HomeFeedSnapshot } from "./feedStoreTypes";
import { syntheticRecord } from "./sitrep.fixtures";

type SqlValue = string | number | null | Uint8Array;
type Result<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

interface RecordedQuery {
  resource: string;
  sql: string;
  params: unknown[];
  rowCount: number;
}

class SpyNode {
  readonly queries: RecordedQuery[] = [];
  readonly databases = new Map<string, FeedDatabase>();
  readonly sqliteByResource = new Map<string, Database>();
  readonly hooks: FeedHooks = {
    async *subscribe(_subs, options) {
      options?.onReady?.();
      const { promise, resolve } = Promise.withResolvers<void>();
      if (options?.signal?.aborted) resolve();
      else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
      await promise;
      yield* [];
    },
  };

  db(resource: string): FeedDatabase {
    const existing = this.databases.get(resource);
    if (existing) return existing;
    const sqlite = new Database(":memory:");
    this.sqliteByResource.set(resource, sqlite);
    const failed = (error: unknown) => ({ ok: false as const, error: { code: "SQL_ERROR", message: String(error) } });
    const run = (sql: string, params: SqlValue[]) => {
      const result = sqlite.query(sql).run(...params);
      return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) };
    };
    const handle: FeedDatabase = {
      query: async <T,>(sql: string, params: SqlValue[] = []): Promise<Result<{ columns: string[]; rows: T[][]; rowCount: number }>> => {
        try {
          const statement = sqlite.query(sql);
          const rows = statement.values(...params) as T[][];
          this.queries.push({ resource, sql, params, rowCount: rows.length });
          return { ok: true, data: { columns: statement.columnNames, rows, rowCount: rows.length } };
        } catch (error) { return failed(error); }
      },
      execute: async (sql: string, params: SqlValue[] = []) => {
        try { return { ok: true, data: run(sql, params) }; } catch (error) { return failed(error); }
      },
      batch: async (statements) => {
        sqlite.exec("BEGIN");
        try {
          const results = statements.map((statement) => run(statement.sql, (statement.params ?? []) as SqlValue[]));
          sqlite.exec("COMMIT");
          return { ok: true, data: { results } };
        } catch (error) { sqlite.exec("ROLLBACK"); return failed(error); }
      },
    } as FeedDatabase;
    this.databases.set(resource, handle);
    return handle;
  }

  close() {
    for (const db of this.sqliteByResource.values()) db.close();
  }
}

const cleanups: (() => void)[] = [];
const nodes: SpyNode[] = [];
const SPACE = "delta-warm-space";
const OWNER_DID = "did:pkh:eip155:1:0x1234567890abcdef1234567890abcdef12345678";

function makeClient(node: SpyNode): TinyCloudWeb {
  return { spaceId: SPACE, did: OWNER_DID, hooks: node.hooks, sql: { db: (resource: string) => node.db(resource) } } as unknown as TinyCloudWeb;
}

function unwrap<T>(result: { ok: boolean; data?: T; error?: { message?: string } }): T {
  if (!result.ok) throw new Error(result.error?.message ?? "Failed");
  return result.data as T;
}

function makeCard(cardId: string, revision = 1, overrides: Partial<FeedCard> = {}): FeedCard {
  return {
    cardId,
    revision,
    issuanceId: `${cardId}-r${revision}`,
    kind: "ask",
    needsResponse: true,
    title: `Title ${cardId} r${revision}`,
    body: `Body for ${cardId} r${revision}.`,
    urgency: 2,
    createdAt: "2026-12-01T12:00:00.000Z",
    choices: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
    ...overrides,
  };
}

async function seedAndPrime(node: SpyNode) {
  const names = unwrap(feedResourceNames("xyz.tinycloud.tinychat/feed", "deltaagent"));
  const output = node.db(names.outputResource);
  const responses = node.db(names.responseResource);
  const seeder = makeClient(node);
  await createHomeFeedSource(seeder).load();
  await setSetting(seeder, HOME_FEED_DEFAULT_KEY, "both");
  unwrap(await initializeFeedDatabases({ output, responses }));
  unwrap(await node.db(HOME_FEED_RESOURCE).execute(
    "INSERT INTO feed_agents (agent_id,agent_did,label,output_resource,response_resource,authorization_json) VALUES (?,?,?,?,?,?)",
    ["delta-agent", "did:key:delta-agent", "Delta agent", names.outputResource, names.responseResource, "{}"],
  ));
  unwrap(await publishFeedCard(output, makeCard("card-1")));
  unwrap(await publishFeedCard(output, makeCard("card-2")));

  // First open populates localCache with snapshot + fingerprint + agentCursors.
  const first = createHomeFeedSource(makeClient(node));
  await first.load(undefined, { feed: true });
  for (let i = 0; i < 60 && !(await first.cached?.()); i++) await Bun.sleep(2);
  if (!(await first.cached?.())) throw new Error("Failed to prime localCache");
  node.queries.length = 0;
  return { names, output, responses };
}

beforeEach(() => {
  cleanups.push(installDom());
  const stored = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
      clear: () => stored.clear(),
    },
  });
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: new IDBFactory() });
  resetLocalCacheForTests();
  resetLanesForTests();
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  Reflect.deleteProperty(globalThis, "localStorage");
  Reflect.deleteProperty(globalThis, "indexedDB");
  resetLocalCacheForTests();
  resetLanesForTests();
  for (const node of nodes.splice(0)) node.close();
});

test("warm reload unchanged transfers zero card/response rows, skips Zod parsing, and skips IndexedDB re-write", async () => {
  const node = new SpyNode();
  nodes.push(node);
  const { names } = await seedAndPrime(node);

  const parseSpy = spyOn(feedCardSchema, "parse");
  const writeSpy = spyOn(localCache, "writeLocalProjection");
  try {
    const second = createHomeFeedSource(makeClient(node));
    const cached = await second.cached?.();
    expect(cached?.entries).toHaveLength(2);
    const snap = await second.load(undefined, { feed: true });
    expect(snap.entries).toHaveLength(2);

    const outputQueries = node.queries.filter((q) => q.resource === names.outputResource);
    expect(outputQueries).toHaveLength(1);
    expect(outputQueries[0]!.params).toEqual([2, 0]);
    // Only the tally row ('t') comes back when nothing changed.
    expect(outputQueries[0]!.rowCount).toBe(1);
    expect(parseSpy).toHaveBeenCalledTimes(0);
    expect(writeSpy).toHaveBeenCalledTimes(0);
  } finally {
    parseSpy.mockRestore();
    writeSpy.mockRestore();
  }
});

test("an older device snapshot stays usable and the next hydrated conversation survives a warm reload", async () => {
  const node = new SpyNode();
  nodes.push(node);
  const { names, output, responses } = await seedAndPrime(node);
  const before = createHomeFeedSource(makeClient(node));
  expect((await before.cached?.())?.entries.map((entry) => entry.state.card.cardId)).toEqual(["card-2", "card-1"]);
  unwrap(await appendFeedMessage(output, responses, { cardId: "card-1", revision: 1, issuanceId: "card-1-r1",
    responseId: "old-comment", kind: "message", text: "Leave enough room.", createdAt: "2026-12-01T12:01:00.000Z" }));
  unwrap(await publishFeedCard(output, makeCard("card-1", 2)));
  const next = await before.load(undefined, { feed: true });
  const conversation = (snapshot: typeof next | null | undefined) => snapshot?.entries.find((entry) => entry.state.card.issuanceId === "card-1-r2")?.earlierConversation;
  expect(conversation(next)?.map(({ id, text }) => [id, text])).toEqual([["old-comment", "Leave enough room."]]);
  const reopened = createHomeFeedSource(makeClient(node));
  expect(conversation(await reopened.cached?.())).toEqual(conversation(next));
  node.queries.length = 0;
  expect(conversation(await reopened.load(undefined, { feed: true }))).toEqual(conversation(next));
  expect(node.queries.filter(({ resource }) => resource === names.outputResource).map(({ rowCount }) => rowCount)).toEqual([1]);
});

test("a device copy refreshes its conversation without a publication change", async () => {
  const node = new SpyNode();
  nodes.push(node);
  const { names, output, responses } = await seedAndPrime(node);
  unwrap(await appendFeedMessage(output, responses, { cardId: "card-1", revision: 1, issuanceId: "card-1-r1",
    responseId: "old-comment", kind: "message", text: "Leave enough room.", createdAt: "2026-12-01T12:01:00.000Z" }));
  unwrap(await publishFeedCard(output, makeCard("card-1", 2)));
  const client = makeClient(node);
  await createHomeFeedSource(client).load(undefined, { feed: true });
  const key = localCache.accountCacheKey(OWNER_DID, "home-feed");
  const copy = await localCache.readLocalProjection<{ snapshot: HomeFeedSnapshot; sources: unknown; fingerprint: unknown; agentCursors: unknown }>(client, "home-feed", key);
  const { snapshot, sources, fingerprint, agentCursors } = copy!.value;
  const entries = snapshot.entries.map((entry) => {
    const old = { ...entry };
    delete old.earlierConversation;
    return old;
  });
  await localCache.writeLocalProjection(client, "home-feed", key, { snapshot: { ...snapshot, entries }, sources, fingerprint, agentCursors });

  const conversation = (value: HomeFeedSnapshot | null | undefined) => value?.entries
    .find((entry) => entry.state.card.issuanceId === "card-1-r2")?.earlierConversation?.map(({ text }) => text);
  const upgraded = createHomeFeedSource(makeClient(node));
  const cached = await upgraded.cached?.();
  expect(cached?.entries.map((entry) => entry.state.card.issuanceId)).toEqual(["card-1-r2", "card-2-r1"]);
  expect(conversation(cached)).toBeUndefined();
  node.queries.length = 0;
  expect(conversation(await upgraded.load(undefined, { feed: true }))).toEqual(["Leave enough room."]);
  expect(node.queries.filter(({ resource }) => resource === names.outputResource).map(({ rowCount }) => rowCount)).toEqual([4]);

  const reopened = createHomeFeedSource(makeClient(node));
  expect(conversation(await reopened.cached?.())).toEqual(["Leave enough room."]);
  node.queries.length = 0;
  expect(conversation(await reopened.load(undefined, { feed: true }))).toEqual(["Leave enough room."]);
  expect(node.queries.filter(({ resource }) => resource === names.outputResource).map(({ rowCount }) => rowCount)).toEqual([1]);
});

test("warm reload with a new card published while closed detects delta, hydrates, and returns it", async () => {
  const node = new SpyNode();
  nodes.push(node);
  const { output } = await seedAndPrime(node);
  unwrap(await publishFeedCard(output, makeCard("card-3")));
  node.queries.length = 0;

  const second = createHomeFeedSource(makeClient(node));
  await second.cached?.();
  const snap = await second.load(undefined, { feed: true });
  expect(snap.entries.map((e) => e.state.card.cardId)).toEqual(["card-3", "card-2", "card-1"]);
});

test("warm reload where only registry/settings changed hydrates agent rows and reflects the new setting", async () => {
  const node = new SpyNode();
  nodes.push(node);
  await seedAndPrime(node);
  await setSetting(makeClient(node), HOME_FEED_DEFAULT_KEY, "information");
  node.queries.length = 0;

  const second = createHomeFeedSource(makeClient(node));
  await second.cached?.();
  const snap = await second.load(undefined, { feed: true });
  expect(snap.settings.defaultSelector).toBe("information");
  expect(snap.entries).toHaveLength(2);
});

test("warm reload with DB restored/truncated (smaller tally) detects rollback and reloads cleanly", async () => {
  const node = new SpyNode();
  nodes.push(node);
  const { names } = await seedAndPrime(node);
  // Simulate a restore that dropped card-2 (row count and max rowid shrank).
  node.sqliteByResource.get(names.outputResource)!.exec("DELETE FROM feed_cards WHERE card_id = 'card-2'");
  node.queries.length = 0;

  const second = createHomeFeedSource(makeClient(node));
  await second.cached?.();
  const snap = await second.load(undefined, { feed: true });
  expect(snap.entries.map((e) => e.state.card.cardId)).toEqual(["card-1"]);
});

test("warm reload unchanged followed by a live mutation in the same session hydrates and shows the new card", async () => {
  const node = new SpyNode();
  nodes.push(node);
  const { output } = await seedAndPrime(node);

  const second = createHomeFeedSource(makeClient(node));
  await second.cached?.();
  const snap1 = await second.load(undefined, { feed: true });
  expect(snap1.entries).toHaveLength(2);

  unwrap(await publishFeedCard(output, makeCard("card-live")));
  const snap2 = await second.load(undefined, { feed: true });
  expect(snap2.entries.map((e) => e.state.card.cardId)).toEqual(["card-live", "card-2", "card-1"]);
});

test("O(1) approval re-issuance check queries only the latest row for that card and blocks stale issuance", async () => {
  const node = new SpyNode();
  nodes.push(node);
  const { names, output } = await seedAndPrime(node);
  const record = syntheticRecord("approval");
  const approvalV1 = makeCard("approval-1", 1, {
    kind: "approval",
    payload: { sitrep: { version: 1, record } },
  });
  unwrap(await publishFeedCard(output, approvalV1));

  const source = createHomeFeedSource(makeClient(node));
  const snap = await source.load();
  const entry = snap.entries.find((e) => e.state.card.cardId === "approval-1")!;
  node.queries.length = 0;

  const at = new Date().toISOString();
  const makePayload = () => ({
    type: "sitrep.answer" as const,
    version: 1 as const,
    data: {
      askId: String(record.id),
      action: "done",
      text: "",
      at,
      issuedAt: String(record.issuedAt),
    },
  });

  await source.saveResponse(entry, {
    responseId: "resp-1",
    cardId: approvalV1.cardId,
    revision: approvalV1.revision,
    issuanceId: approvalV1.issuanceId,
    kind: "answer",
    text: "Done",
    createdAt: at,
  }, makePayload());

  const checkQuery = node.queries.find((q) => q.resource === names.outputResource && q.sql.includes("ORDER BY sequence DESC LIMIT 1"));
  expect(checkQuery).toBeDefined();
  expect(checkQuery!.params).toEqual(["approval-1"]);
  expect(node.queries.some((q) => q.sql.includes("card_json") && q.resource === names.outputResource && !q.sql.includes("WHERE card_id = ? AND revision = ?"))).toBe(false);

  // Re-issue approval-1 at revision 2 and confirm stale v1 save throws.
  unwrap(await publishFeedCard(output, makeCard("approval-1", 2, {
    kind: "approval",
    payload: { sitrep: { version: 1, record } },
  })));
  await expect(source.saveResponse(entry, {
    responseId: "resp-2",
    cardId: approvalV1.cardId,
    revision: approvalV1.revision,
    issuanceId: approvalV1.issuanceId,
    kind: "answer",
    text: "Done stale",
    createdAt: at,
  }, makePayload())).rejects.toThrow("Approval was re-issued; open its current issuance");
});
