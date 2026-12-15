import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  appendFeedMessage,
  appendFeedResponse,
  getFeedCardState,
  initializeFeedDatabases,
  listFeedCardHistory,
  listFeedCards,
  listFeedResponses,
  publishFeedCard,
  readFeedResponseHandling,
  readFeedResponsePayload,
  recordFeedHandling,
  type FeedCard,
  type FeedDatabase,
} from "@tinycloud/sdk-services/feed";
import { AgentHistoryReader, FEED_READ_PAGE, OUTPUT_TALLY, readAgent, readTally, RESPONSES_TALLY } from "./feedRead";

const databases: Database[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });

function value<T>(result: { ok: boolean; data?: T; error?: { message?: string } }): T {
  if (!result.ok) throw new Error(result.error?.message);
  return result.data as T;
}

function sqlite(requests: string[]): FeedDatabase {
  const database = new Database(":memory:");
  databases.push(database);
  const execute: FeedDatabase["execute"] = async (sql, params = []) => {
    const result = database.query(sql).run(...params);
    return { ok: true, data: { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) } };
  };
  return {
    query: async <T>(sql: string, params: (string | number | null | Uint8Array)[] = []) => {
      requests.push(sql);
      const statement = database.query(sql);
      const rows = statement.values(...params) as T[][];
      return { ok: true, data: { columns: statement.columnNames, rows, rowCount: rows.length } };
    },
    execute,
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(value(await execute(statement.sql, statement.params)));
      return { ok: true, data: { results } };
    },
  };
}

const card = (cardId: string, revision: number, title: string): FeedCard => ({ cardId, revision, issuanceId: `${cardId}-issuance`, kind: "ask", needsResponse: true, title, body: "Body", urgency: 1, createdAt: `2026-10-29T00:00:0${revision}Z`, choices: [{ id: "yes", label: "Yes" }] });

/** Two cards (one with two revisions), answers, a follow-up, a message, payloads and handling. */
async function seeded() {
  const requests: string[] = [];
  const output = sqlite(requests);
  const responses = sqlite(requests);
  value(await initializeFeedDatabases({ output, responses }));
  for (const published of [card("b-card", 1, "B one"), card("a-card", 1, "A one"), card("b-card", 2, "B two")]) value(await publishFeedCard(output, published));
  const answer = value(await appendFeedResponse(output, responses, { responseId: "r1", cardId: "a-card", revision: 1, issuanceId: "a-card-issuance", kind: "answer", choiceId: "yes", createdAt: "2026-10-29T01:00:00Z" }, { type: "sitrep.answer", version: 1, data: { text: "yes" } }));
  const followup = value(await appendFeedResponse(output, responses, { responseId: "r2", cardId: "a-card", revision: 1, issuanceId: "a-card-issuance", kind: "followup", text: "Actually", supersedesResponseId: "r1", createdAt: "2026-10-29T02:00:00Z" }));
  value(await appendFeedMessage(output, responses, { responseId: "m1", cardId: "b-card", revision: 2, issuanceId: "b-card-issuance", kind: "message", text: "Hello", createdAt: "2026-10-29T03:00:00Z" }));
  for (const [handlingId, phase] of [["h1", "acknowledged"], ["h2", "succeeded"]] as const) {
    value(await recordFeedHandling(output, { handlingId, responseId: followup.responseId, cardId: "a-card", revision: 1, issuanceId: "a-card-issuance", phase, createdAt: "2026-10-29T04:00:00Z" }));
  }
  requests.length = 0;
  return { output, responses, requests, answer, followup };
}

test("one read per database returns what the SDK's separate reads return", async () => {
  const { output, responses, requests, answer, followup } = await seeded();
  const read = await readAgent(output, responses);
  expect(requests).toHaveLength(2);

  expect(read.cards).toEqual(value(await listFeedCards(output)));
  expect(read.history).toEqual(value(await listFeedCardHistory(output, { limit: 1000 })).cards);
  expect(read.responses).toEqual(value(await listFeedResponses(responses, { limit: 1000 })));
  for (const response of read.responses) {
    const handling = await readFeedResponseHandling(output, response);
    expect(read.handling(response)).toEqual(handling.ok ? handling.data : undefined);
    expect(read.payload(response)).toEqual(value(await readFeedResponsePayload(responses, response)));
  }
  expect(read.handling(answer)).toBeUndefined();
  expect(read.handling(followup)?.outcome?.phase).toBe("succeeded");
  for (const identity of read.history) expect(read.cardState(identity)).toEqual(value(await getFeedCardState(output, responses, identity)));
  expect(read.cardState({ cardId: "missing", revision: 1, issuanceId: "x" })).toBeUndefined();
});

test("the read's tally is the fingerprint's, from the same snapshot", async () => {
  const { output, responses } = await seeded();
  const read = await readAgent(output, responses);
  expect(read.tally).toEqual([...await readTally(output, OUTPUT_TALLY), ...await readTally(responses, RESPONSES_TALLY)]);
  value(await publishFeedCard(output, card("c-card", 1, "C one")));
  expect((await readAgent(output, responses)).tally).not.toEqual(read.tally);
});

test("past a page of rows, the read pages as the SDK's list reads do and still matches them", async () => {
  const requests: string[] = [];
  const output = sqlite(requests);
  const responses = sqlite(requests);
  value(await initializeFeedDatabases({ output, responses }));
  for (let index = 0; index <= FEED_READ_PAGE; index++) value(await publishFeedCard(output, card(`card-${String(index).padStart(4, "0")}`, 1, `Card ${index}`)));
  requests.length = 0;
  const read = await readAgent(output, responses);
  // Output: a full page of cards, then the rest; responses: one short page.
  expect(requests).toHaveLength(3);
  const history = [...value(await listFeedCardHistory(output, { limit: 1000 })).cards, ...value(await listFeedCardHistory(output, { limit: 1000, afterIdentity: { cardId: "card-0999", revision: 1, issuanceId: "card-0999-issuance" } })).cards];
  expect(read.history).toEqual(history);
  expect(read.cards).toEqual(value(await listFeedCards(output)));
  expect(read.tally).toEqual([...await readTally(output, OUTPUT_TALLY), ...await readTally(responses, RESPONSES_TALLY)]);
});

test("a payload read for a response the database does not hold fails as the SDK's does", async () => {
  const { output, responses } = await seeded();
  const read = await readAgent(output, responses);
  expect(() => read.payload({ responseId: "r1", cardId: "b-card", revision: 1, issuanceId: "b-card-issuance" })).toThrow("does not match a saved response");
});


test("recent cards publish first, then the reader backfills and advances its append cursor", async () => {
  const requests: string[] = [];
  const output = sqlite(requests);
  const responses = sqlite(requests);
  value(await initializeFeedDatabases({ output, responses }));
  for (let index = 0; index < 118; index++) value(await publishFeedCard(output, card(`card-${index}`, 1, `Card ${index}`)));
  const reader = new AgentHistoryReader(output, responses);
  const recent = await reader.read(true);
  expect(recent.complete).toBe(false);
  expect(recent.cards.map((entry) => entry.title)).toEqual(Array.from({ length: 48 }, (_, index) => `Card ${117 - index}`));

  const full = await reader.read();
  expect(full.complete).toBe(true);
  expect(full.cards).toHaveLength(118);
  expect(await reader.read()).toBe(full);

  value(await publishFeedCard(output, card("card-0", 2, "Updated")));
  const next = await reader.read();
  expect(next.cards).toHaveLength(118);
  expect(next.cards[0]?.title).toBe("Updated");
  expect(next.history).toHaveLength(119);
  expect(next.cards[1]).toBe(full.cards[0]);
});

test("freshness tallies preserve the exact count and highest rowid, including gaps and empty tables", async () => {
  const requests: string[] = [];
  const output = sqlite(requests);
  const responses = sqlite(requests);
  value(await initializeFeedDatabases({ output, responses }));
  expect(await readTally(output, OUTPUT_TALLY)).toEqual(["0:0", "0:0"]);
  value(await publishFeedCard(output, card("first", 1, "First")));
  value(await publishFeedCard(output, card("second", 1, "Second")));
  value(await output.execute("DELETE FROM feed_cards WHERE sequence = 1"));
  expect(await readTally(output, OUTPUT_TALLY)).toEqual(["1:2", "0:0"]);
  expect((await readAgent(output, responses)).tally).toEqual(["1:2", "0:0", "0:0", "0:0"]);
});

test("a reply reuses card history and a handling update keeps responses without changing earlier reads", async () => {
  const { output, responses } = await seeded();
  const reader = new AgentHistoryReader(output, responses);
  const initial = await reader.read();
  const identity = { cardId: "b-card", revision: 2, issuanceId: "b-card-issuance" };
  const answer = value(await appendFeedResponse(output, responses, {
    ...identity, responseId: "new-answer", kind: "answer", choiceId: "yes", createdAt: "2026-10-29T05:00:00Z",
  }));
  const replied = await reader.read();
  expect(replied.cards).toBe(initial.cards);
  expect(replied.history).toBe(initial.history);
  expect(replied.cardState(identity)).toEqual(value(await getFeedCardState(output, responses, identity)));
  expect(initial.cardState(identity)?.response).toBeNull();

  value(await recordFeedHandling(output, {
    ...identity, responseId: answer.responseId, handlingId: "new-ack", phase: "acknowledged", createdAt: "2026-10-29T06:00:00Z",
  }));
  const handled = await reader.read();
  expect(handled.responses).toBe(replied.responses);
  expect(handled.cardState(identity)).toEqual(value(await getFeedCardState(output, responses, identity)));
  expect(handled.handling(answer)?.acknowledgement?.handlingId).toBe("new-ack");
  expect(replied.handling(answer)).toBeUndefined();
  expect(await reader.read()).toBe(handled);
});

test("card and issuance order matches SQLite across shared prefixes and supplementary characters", async () => {
  const { output, responses } = await seeded();
  for (const id of ["🌱z", "🌱", "🌱a", "\uE000", "🌲", "a"]) {
    value(await publishFeedCard(output, card(id, 1, id)));
    value(await publishFeedCard(output, { ...card("same", 1, id), issuanceId: id }));
  }
  expect((await readAgent(output, responses)).history).toEqual(value(await listFeedCardHistory(output)).cards);
});

test("failed response validation leaves both cursors ready to retry", async () => {
  const { output, responses } = await seeded();
  const reader = new AgentHistoryReader(output, responses);
  const initial = await reader.read();
  const added = card("retry", 1, "Retry");
  value(await publishFeedCard(output, added));
  value(await responses.execute("INSERT INTO feed_responses (response_id, card_id, revision, issuance_id, response_json) VALUES (?, ?, ?, ?, ?)",
    ["bad", added.cardId, added.revision, added.issuanceId, "{}"]));
  await expect(reader.read()).rejects.toThrow("Could not list feed responses");
  expect(initial.cardState(added)).toBeUndefined();
  value(await responses.execute("DELETE FROM feed_responses WHERE response_id = ?", ["bad"]));
  const recovered = await reader.read();
  expect(recovered.cardState(added)?.card).toEqual(added);
  expect(recovered.responses).toBe(initial.responses);
});
