import { describe, expect, test } from "bun:test";
import { replayRanker } from "@tinyboilerplate/core/feed/ranker";
import { createDefaultFeedPolicy } from "../adaptive/parse";
import { buildVisits, liftInterval, type ReplayResponse, type RevisionRow } from "../../../../scripts/feed-ranker-replay";

const START = Date.parse("2026-03-02T15:00:00.000Z");
const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const policy = { ...createDefaultFeedPolicy(), timezone: "UTC" };

let sequence = 0;
function revision(cardId: string, atMs: number, payload: Record<string, unknown> = {}, number = 1): RevisionRow {
  sequence += 1;
  return [sequence, cardId, number, `${cardId}-${number}`, JSON.stringify({
    cardId, kind: "decision", createdAt: iso(atMs), title: cardId, body: "Sample", urgency: 1, needsResponse: true,
    payload: { type: "ship", agent: { job: "Harbor" }, priority: 2, ...payload },
  })];
}
const answer = (cardId: string, atMs: number): ReplayResponse => ({ cardId, kind: "answer", createdAt: iso(atMs) });

describe("buildVisits", () => {
  test("rebuilds the Feed as it stood just before the first answer", () => {
    const rows = [
      revision("open", START - 60 * MINUTE),
      revision("answered", START - 50 * MINUTE),
      revision("expired", START - 50 * MINUTE, { expiresAt: iso(START - MINUTE) }),
      revision("closed-later", START - 40 * MINUTE),
      revision("closed-before", START - 40 * MINUTE),
      revision("closed-before", START - 30 * MINUTE, { resolution: { state: "resolved" } }, 2),
      revision("posted-after", START + MINUTE),
      revision("closed-later", START + MINUTE, { resolution: { state: "resolved" } }, 2),
    ];
    const { sessions } = buildVisits(rows, [answer("answered", START)], policy);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.startMs).toBe(START - 1000);
    expect(sessions[0]!.items.map((item) => item.key).sort()).toEqual(["answered", "closed-later", "open"]);
    expect(Object.keys(sessions[0]!.outcomes)).toEqual(["answered"]);
  });

  test("half an hour without an answer starts a new visit, and an answered card leaves it", () => {
    const rows = ["a", "b", "c", "d"].map((cardId, index) => revision(cardId, START - (index + 1) * 60 * MINUTE));
    const { sessions } = buildVisits(rows, [answer("a", START), answer("b", START + 20 * MINUTE), answer("c", START + 60 * MINUTE)], policy);
    expect(sessions.map((session) => Object.keys(session.outcomes))).toEqual([["a", "b"], ["c"]]);
    expect(sessions[1]!.items.map((item) => item.key).sort()).toEqual(["c", "d"]);
  });

  test("comments are not answers", () => {
    expect(buildVisits([revision("a", START)], [{ ...answer("a", START + MINUTE), kind: "message" }], policy).sessions).toHaveLength(0);
  });

  test("before there is a model the learned order is the rules' order", () => {
    const rows = Array.from({ length: 12 }, (_, index) =>
      revision(`card-${(index * 7) % 12}`, START - (1 + (index % 4)) * 3000 * MINUTE, { priority: 2 + (index % 3) }));
    const { sessions, baselines } = buildVisits(rows, [answer("card-3", START), answer("card-8", START)], policy);
    const [visit] = replayRanker(sessions, baselines).visits;
    expect(visit!.learned).toEqual(visit!.baselines["For you (rules)"]!);
  });
});

test("the interval is repeatable and contains a steady gain", () => {
  const pairs = Array.from({ length: 10 }, () => [0.6, 0.5] as const);
  const [low, high] = liftInterval(pairs);
  expect(low).toBeCloseTo(0.2, 10);
  expect(high).toBeCloseTo(0.2, 10);
  expect(liftInterval([[1, 0.5], [0.2, 0.9], [0.4, 0.4]])).toEqual(liftInterval([[1, 0.5], [0.2, 0.9], [0.4, 0.4]]));
});
