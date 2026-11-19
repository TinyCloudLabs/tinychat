// The records an ask writes through the real store, on bun:sqlite behind the SDK's SQL handle (TC-3130): one
// owner-ask card in the agent's output and one message in its responses, read back as an ask and never as a card.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { IDBFactory } from "fake-indexeddb";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { feedResourceNames, initializeFeedDatabases, listFeedCards, listFeedResponses, publishFeedCard, recordFeedHandling, type FeedDatabase } from "@tinycloud/sdk-services/feed";
import { useLocalThreadStorage } from "../lib/threadStore";
import { resetLocalCacheForTests } from "../lib/localFirst/localCache";
import { createHomeFeedSource, HOME_FEED_RESOURCE } from "./feedStore";
import { agentThreads } from "./AgentConversation";
import type { HomeFeedEntry } from "./feedStoreTypes";
import { newOwnerAsk, OWNER_ASK_KIND } from "./ownerAsk";

const SPACE = "isolated-owner-ask-test";
const databases: Database[] = [];
let stored: Map<string, string>;

beforeEach(() => {
  stored = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key) },
  });
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: new IDBFactory() });
  resetLocalCacheForTests();
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, "localStorage");
  Reflect.deleteProperty(globalThis, "indexedDB");
  resetLocalCacheForTests();
  for (const database of databases.splice(0)) database.close();
});

function value<T>(result: { ok: boolean; data?: T; error?: { message?: string } }): T {
  if (!result.ok) throw new Error(result.error?.message);
  return result.data as T;
}

function sqliteHandle(database: Database): FeedDatabase {
  const execute: FeedDatabase["execute"] = async (sql, params = []) => {
    const result = database.query(sql).run(...params);
    return { ok: true, data: { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) } };
  };
  return {
    query: async <T>(sql: string, params: (string | number | null | Uint8Array)[] = []) => {
      try {
        const statement = database.query(sql);
        const rows = statement.values(...params) as T[][];
        return { ok: true, data: { columns: statement.columnNames, rows, rowCount: rows.length } };
      } catch (error) {
        return { ok: false, error: { code: "SQL_ERROR", message: (error as Error).message, service: "sql" } };
      }
    },
    execute,
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(value(await execute(statement.sql, statement.params)));
      return { ok: true, data: { results } };
    },
  };
}

/** One account with one connected agent that has posted one card. */
async function account() {
  const handles = new Map<string, FeedDatabase>();
  const handle = (resource: string) => {
    let existing = handles.get(resource);
    if (!existing) {
      const database = new Database(":memory:");
      databases.push(database);
      existing = sqliteHandle(database);
      handles.set(resource, existing);
    }
    return existing;
  };
  const client = { spaceId: SPACE, did: "did:pkh:eip155:1:0xa5c", hooks: {}, sql: { db: handle } };
  const store = createHomeFeedSource(useLocalThreadStorage(client as unknown as TinyCloudWeb));
  await store.load();
  const names = value(feedResourceNames("xyz.tinycloud.tinychat/feed", "asktest"));
  const output = handle(names.outputResource);
  const responses = handle(names.responseResource);
  value(await initializeFeedDatabases({ output, responses }));
  value(await handle(HOME_FEED_RESOURCE).execute("INSERT INTO feed_agents (agent_id,agent_did,label,output_resource,response_resource,authorization_json) VALUES (?,?,?,?,?,?)",
    ["ask-agent", "did:key:ask-test-agent", "Test agent", names.outputResource, names.responseResource, "{}"]));
  value(await publishFeedCard(output, { cardId: "update", revision: 1, issuanceId: "issuance-1", kind: "progress", needsResponse: false, title: "Weekly update", body: "Body", urgency: 1, createdAt: "2026-10-29T00:00:00Z" }));
  const first = await store.load();
  return { store, output, responses, source: first.agents![0]! };
}

const threads = (entries: HomeFeedEntry[], asks: HomeFeedEntry[] = []) => agentThreads(entries, {
  contextFor: () => undefined, author: (entry) => ({ name: entry.source.label }), key: (entry) => JSON.stringify([entry.source.sourceId, entry.source.label]),
  needsYou: () => false, unread: () => 0, asks,
});

test("an ask writes one owner-ask card and one message to that agent, which a load keeps out of the cards", async () => {
  const { store, output, responses, source } = await account();
  const to = JSON.stringify([source.sourceId, source.label]);
  const ask = newOwnerAsk(to, " Book the venue for Friday ", new Date("2026-10-29T01:00:00Z"));
  const shown = await store.askAgent!(source, ask);
  // Sent again (a retry after a lost answer): the same records, matched rather than doubled.
  await store.askAgent!(source, ask);

  const cards = value(await listFeedCards(output)).filter((card) => card.kind === OWNER_ASK_KIND);
  expect(cards).toEqual([{
    cardId: `owner-ask-${ask.askId}`, revision: 1, issuanceId: ask.askId, kind: "owner-ask", needsResponse: false,
    title: "Book the venue for Friday", body: "Book the venue for Friday", urgency: 0, createdAt: "2026-10-29T01:00:00.000Z",
    payload: { v: 1, to, askId: ask.askId },
  }]);
  const messages = value(await listFeedResponses(responses));
  expect(messages).toEqual([{ responseId: ask.askId, cardId: `owner-ask-${ask.askId}`, revision: 1, issuanceId: ask.askId, kind: "message", text: "Book the venue for Friday", createdAt: "2026-10-29T01:00:00.000Z", sequence: 1 }]);
  expect(shown.responses).toEqual(messages);

  const snapshot = await store.load();
  expect(snapshot.entries.map((entry) => entry.state.card.cardId)).toEqual(["update"]);
  expect(snapshot.historicalEntries ?? []).toEqual([]);
  expect(snapshot.ownerAsks?.map((entry) => entry.state.card.cardId)).toEqual([`owner-ask-${ask.askId}`]);
  expect(threads(snapshot.entries, snapshot.ownerAsks)[0]!.lines.map((line) => [line.side, line.text, line.note])).toEqual([
    ["card", "Weekly update", undefined],
    ["you", "Book the venue for Friday", "Sent to Test agent"],
  ]);
});

test("the agent's acknowledgement reads as received, and its outcome's message is its line on the page", async () => {
  const { store, output, source } = await account();
  const ask = newOwnerAsk(JSON.stringify([source.sourceId, source.label]), "Archive last week's notes", new Date("2026-10-29T01:00:00Z"));
  await store.askAgent!(source, ask);
  const identity = { responseId: ask.askId, cardId: `owner-ask-${ask.askId}`, revision: 1, issuanceId: ask.askId };
  value(await recordFeedHandling(output, { ...identity, handlingId: "ack-1", phase: "acknowledged", createdAt: "2026-10-29T01:00:20Z" }));
  let snapshot = await store.load();
  expect(threads(snapshot.entries, snapshot.ownerAsks)[0]!.lines.at(-1)).toMatchObject({ side: "you", note: "Test agent received it" });

  value(await recordFeedHandling(output, { ...identity, handlingId: "done-1", phase: "succeeded", createdAt: "2026-10-29T01:05:00Z", detail: { message: "Archived 12 notes." } }));
  snapshot = await store.load();
  expect(threads(snapshot.entries, snapshot.ownerAsks)[0]!.lines.slice(-2).map((line) => [line.side, line.text, line.note])).toEqual([
    ["you", "Archive last week's notes", "Test agent received it"],
    ["agent", "Archived 12 notes.", "Done"],
  ]);
});

test("an ask to a connection this account does not have is refused before anything is written", async () => {
  const { store, output, source } = await account();
  const stranger = { ...source, sourceId: "not-connected" };
  await expect(store.askAgent!(stranger, newOwnerAsk("[\"not-connected\",\"Test agent\"]", "Hello"))).rejects.toThrow();
  expect(value(await listFeedCards(output)).filter((card) => card.kind === OWNER_ASK_KIND)).toEqual([]);
});
