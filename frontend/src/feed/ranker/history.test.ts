import { describe, expect, test } from "bun:test";
import type { HomeFeedEntry, HomeFeedSnapshot } from "../feedStoreTypes";
import { cardContentHash, historyOf, rankerCardKey, visitCard } from "./history";

const START = Date.parse("2026-03-02T15:00:00.000Z");
const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

const card = (cardId: string, revision = 1, extra: Record<string, unknown> = {}) => ({
  cardId, revision, issuanceId: `${cardId}-${revision}`, kind: "decision", createdAt: iso(START + revision * MINUTE), title: cardId, body: "Sample",
  urgency: 1, needsResponse: true, payload: { type: "ship" }, ...extra,
});
const entry = (current: ReturnType<typeof card>, responses: Record<string, unknown>[] = [], earlier: unknown[] = []) =>
  ({ source: { sourceId: "harbor" }, state: { card: current }, earlierRevisions: earlier, responses }) as unknown as HomeFeedEntry;
const response = (responseId: string, atMs: number, extra: Record<string, unknown> = {}) => ({ responseId, kind: "answer", createdAt: iso(atMs), ...extra });
const action = (responseId: string, atMs: number, type: string) => response(responseId, atMs, { kind: "message", payloadType: type, payloadVersion: 1 });
const snapshot = (entries: HomeFeedEntry[], answers: unknown[] = []) => ({ entries, sitrep: { answers } }) as unknown as HomeFeedSnapshot;

describe("historyOf", () => {
  test("what the owner did, and when the card left", () => {
    const at = START + 10 * MINUTE;
    const history = historyOf(snapshot([
      entry(card("answered"), [response("r1", at)]),
      entry(card("commented"), [response("r2", at, { kind: "message" })]),
      entry(card("acknowledged"), [action("r3", at, "feed.acknowledge")]),
      entry(card("dropped"), [action("r4", at, "feed.drop")]),
      entry(card("later"), [action("r5", at, "feed.snooze")]),
    ]));
    expect(history.map(({ key, actions, leftMs }) => [JSON.parse(key)[1], actions, leftMs])).toEqual([
      ["answered", [{ atMs: at, gain: 1 }], at],
      ["commented", [{ atMs: at, gain: 1 }], undefined],
      ["acknowledged", [{ atMs: at, gain: 0.5 }], at],
      ["dropped", [], at],
      ["later", [], undefined],
    ]);
  });

  test("dropping a board question leaves without counting as an answer", () => {
    const at = START + 10 * MINUTE;
    const typed = card("question", 1, { payload: { sitrep: {} } });
    const value = { askId: "a", at: iso(at), action: "drop" };
    const [dropped] = historyOf(snapshot([entry(typed, [response("r1", at)])], [{ sourceKey: "s", card: {}, value }]));
    expect(dropped).toMatchObject({ actions: [], leftMs: at });
    const [answered] = historyOf(snapshot([entry(typed, [response("r1", at)])], [{ sourceKey: "s", card: {}, value: { ...value, action: "approve" } }]));
    expect(answered!.actions).toEqual([{ atMs: at, gain: 1 }]);
  });

  test("one card across its revisions, each counted once", () => {
    const answer = response("r1", START + 10 * MINUTE);
    const history = historyOf(snapshot([
      entry(card("a", 1), [answer]),
      entry(card("a", 2), [answer], [card("a", 1)]),
    ]));
    expect(history).toHaveLength(1);
    expect(history[0]!.key).toBe(rankerCardKey("harbor", "a"));
    expect(history[0]!.revisions.map(({ sequence }) => sequence)).toEqual([1, 2]);
    expect(history[0]!.actions).toHaveLength(1);
  });
});

test("the content hash follows what the card says, not when it was posted", () => {
  const first = card("a") as never as Parameters<typeof cardContentHash>[0];
  expect(cardContentHash(first)).toMatch(/^[0-9a-f]{16}$/);
  expect(cardContentHash({ ...first, createdAt: "later", revision: 2 } as never)).toBe(cardContentHash(first));
  for (const change of [{ title: "b" }, { body: "b" }, { kind: "post" }, { choices: [{ label: "Yes" }] }, { payload: { type: "bug" } }]) {
    expect(cardContentHash({ ...first, ...change } as never)).not.toBe(cardContentHash(first));
  }
});

test("the same stored card gives the same visit card, so its hash is worked out once", () => {
  const stored = { ...card("a"), payload: undefined } as never as Parameters<typeof visitCard>[0];
  expect(visitCard(stored)).toBe(visitCard(stored));
  expect(visitCard(stored).payload).toEqual({});
});
