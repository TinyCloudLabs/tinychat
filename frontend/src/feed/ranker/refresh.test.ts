import { afterEach, describe, expect, test } from "bun:test";
import type { FeedDatabase } from "@tinycloud/sdk-services/feed";
import { installDom } from "@/test/dom";
import { sqliteFeedDatabase } from "@/test/sqliteFeedDatabase.fixture";
import { createDefaultFeedPolicy } from "../adaptive/parse";
import type { ReadFirstLooks } from "./firstLook";
import { learn, parseLearnedState } from "./learn";
import { readCachedLearnedOrder, writeCachedLearnedOrder } from "./learnedCache";
import { FIRST_LOOKS_PER_ROUND, openCards, refreshLearnedOrder, type RefreshInput } from "./refresh";
import { KEPT_VISITS, readFirstLooks, readLearnedState, readVisitLog, readVisits, RETENTION_MS, saveVisits } from "./store";
import { rebuildVisits, type CardHistory, type VisitCard } from "./visits";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const START = Date.parse("2026-03-02T15:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const policy = { ...createDefaultFeedPolicy(), timezone: "UTC" };
const SECRET = "Only the card says this";

const card = (createdMs: number, agent: string, payload: Record<string, unknown> = {}): VisitCard =>
  ({ kind: "decision", createdAt: iso(createdMs), title: `${SECRET} ${agent}`, body: SECRET, urgency: 1, needsResponse: true, payload: { type: "ship", agent: { job: agent }, priority: 2, ...payload } }) as VisitCard;
const history = (key: string, createdMs: number, agent: string, extra: Partial<CardHistory> = {}, payload = {}): CardHistory =>
  ({ key, sourceId: "harbor", revisions: [{ sequence: 1, createdMs, card: card(createdMs, agent, payload) }], actions: [], ...extra });

/** One visit a day: five cards are posted, and the owner answers the one from Harbor. */
const days = (count: number): CardHistory[] => Array.from({ length: count }, (_, day) =>
  ["Mill", "Harbor", "Quarry", "Orchard", "Lantern"].map((agent, place) => {
    const posted = START + day * DAY - (place + 1) * HOUR;
    const at = START + day * DAY;
    return history(`${agent}-${day}`, posted, agent, agent === "Harbor" ? { actions: [{ atMs: at, gain: 1 }], leftMs: at } : { leftMs: at + HOUR });
  })).flat();

const noLook: ReadFirstLooks = async () => new Map();
const everyLook = (asked: number[] = []): ReadFirstLooks => async (cards) => {
  asked.push(cards.length);
  return new Map(cards.map((_, index) => [index, { score: 40 + index, topic: "decision" as const, why: "Waits on you" }]));
};
const run = (db: FeedDatabase, extra: Partial<RefreshInput> = {}) => refreshLearnedOrder({
  db, history: days(3), policy, feedRules: "", nowMs: START + 2 * DAY + 5 * HOUR, look: noLook,
  learn: async (sessions, nowMs) => learn(sessions, nowMs), signal: new AbortController().signal, ...extra,
});

describe("refreshLearnedOrder", () => {
  test("logs finished visits, learns, and remembers both without any card text", async () => {
    const db = sqliteFeedDatabase();
    const { state } = await run(db);
    expect(state!.outcomes).toBe(3);
    expect(state!.verdict.passes).toBe(false);
    const visits = await readVisits(db);
    expect(visits.map(({ startMs }) => startMs)).toEqual([0, 1, 2].map((day) => START + day * DAY - 1000));
    expect(await readLearnedState(db)).toEqual(state);
    const stored = await Promise.all(["feed_ml_events", "feed_ml_model"].map((table) => db.query(`SELECT * FROM ${table}`)));
    expect(JSON.stringify(stored)).not.toContain(SECRET);
  });

  test("a visit that may still be going on waits", async () => {
    const db = sqliteFeedDatabase();
    await run(db, { nowMs: START + 2 * DAY + 10 * 60_000 });
    expect((await readVisitLog(db)).starts.size).toBe(2);
  });

  test("learns again after a day or ten new outcomes, not before", async () => {
    const db = sqliteFeedDatabase();
    let learned = 0;
    const counting: RefreshInput["learn"] = async (sessions, nowMs) => { learned += 1; return learn(sessions, nowMs); };
    const nowMs = START + 2 * DAY + 5 * HOUR;
    await run(db, { learn: counting, nowMs });
    await run(db, { learn: counting, nowMs: nowMs + HOUR });
    expect(learned).toBe(1);
    await run(db, { learn: counting, nowMs: nowMs + DAY });
    expect(learned).toBe(2);
    await run(sqliteFeedDatabase(), { learn: counting, history: [] });
    expect(learned).toBe(2);
  });

  test("an answer that synced late does not add its visit twice", async () => {
    const db = sqliteFeedDatabase();
    await run(db);
    const late = days(3).map((item) => (item.key === "Mill-1" ? { ...item, actions: [{ atMs: START + DAY - 5 * 60_000, gain: 1 as const }] } : item));
    await run(db, { history: late });
    expect((await readVisitLog(db)).starts.size).toBe(3);
  });

  test("first looks: urgent, closed and known cards are skipped, and a failed call stops only the looks", async () => {
    const db = sqliteFeedDatabase();
    const nowMs = START + 2 * DAY + 5 * HOUR;
    const open = [
      history("fresh", nowMs - HOUR, "Mill"),
      history("p1", nowMs - HOUR, "Mill", {}, { priority: 1 }),
      history("left", nowMs - HOUR, "Mill", { leftMs: nowMs - 60_000 }),
      history("expired", nowMs - 2 * HOUR, "Mill", {}, { expiresAt: iso(nowMs - HOUR) }),
      history("resolved", nowMs - HOUR, "Mill", {}, { resolution: { state: "resolved" } }),
    ];
    const failing = await run(db, { history: [...days(3), ...open], look: async () => { throw new Error("offline"); } });
    expect(failing.state).not.toBeNull();
    expect(failing.firstLooks.size).toBe(0);

    const asked: number[] = [];
    const first = await run(db, { history: open, look: everyLook(asked) });
    expect(asked).toEqual([1]);
    expect([...first.firstLooks.values()]).toEqual([expect.objectContaining({ score: 40, topic: "decision", why: "Waits on you" })]);
    const again = await run(db, { history: open, look: everyLook(asked) });
    expect(asked).toEqual([1]);
    expect(again.firstLooks).toEqual(first.firstLooks);
    expect((await readFirstLooks(db)).size).toBe(1);
  });

  test("a round looks at a limited number of cards, in small batches", async () => {
    const asked: number[] = [];
    const many = Array.from({ length: FIRST_LOOKS_PER_ROUND + 9 }, (_, index) => history(`c${index}`, START - index * HOUR, `Agent ${index}`));
    await run(sqliteFeedDatabase(), { history: many, look: everyLook(asked) });
    expect(asked).toEqual([8, 8, 8, 8, 8]);
  });

  test("a visit carries a first look only when it was taken before the visit, and never its line", async () => {
    const db = sqliteFeedDatabase();
    // everyLook stamps its scores with the real clock, so the visit is placed after it.
    const base = Date.now() + HOUR;
    const open = history("a", base - 2 * HOUR, "Mill");
    const other = history("b", base - 2 * HOUR, "Quarry");
    await run(db, { history: [open, other], look: everyLook(), nowMs: base - HOUR });
    const answered = { ...open, actions: [{ atMs: base, gain: 1 as const }], leftMs: base };
    await run(db, { history: [answered, other], nowMs: base + HOUR });
    const [visit] = await readVisits(db);
    expect(visit!.items.map(({ firstLook }) => firstLook)).toEqual([{ score: 40, topic: "decision" }, { score: 41, topic: "decision" }]);

    const late = sqliteFeedDatabase();
    await run(late, { history: [open, other], look: everyLook(), nowMs: base - HOUR });
    const before = { ...open, actions: [{ atMs: base - 1.5 * HOUR, gain: 1 as const }], leftMs: base - 1.5 * HOUR };
    await run(late, { history: [before, other], nowMs: base + HOUR });
    expect((await readVisits(late))[0]!.items.every(({ firstLook }) => firstLook === undefined)).toBe(true);
  });
});

test("the log keeps the newest visits and forgets old ones", async () => {
  const db = sqliteFeedDatabase();
  const sessions = rebuildVisits(days(KEPT_VISITS + 7), policy).map(({ session }) => session);
  await saveVisits(db, sessions, START + (KEPT_VISITS + 7) * DAY);
  const kept = await readVisits(db);
  expect(kept).toHaveLength(KEPT_VISITS);
  expect(kept.at(-1)!.startMs).toBe(sessions.at(-1)!.startMs);
  await saveVisits(db, sessions.slice(-1), sessions.at(-2)!.startMs + RETENTION_MS + 1);
  expect((await readVisitLog(db)).starts.size).toBe(1);
});

test("a storage failure is an error, an empty space is not", async () => {
  expect(await readLearnedState(sqliteFeedDatabase())).toBeNull();
  const broken = { query: async () => ({ ok: false, error: { code: "NETWORK", message: "offline" } }) } as unknown as FeedDatabase;
  await expect(readVisitLog(broken)).rejects.toThrow("offline");
});

test("openCards reads the newest revision", () => {
  const twice = history("a", START, "Mill");
  twice.revisions.push({ sequence: 2, createdMs: START + HOUR, card: card(START + HOUR, "Mill", { withdrawn: true }) });
  expect(openCards([twice], START + DAY)).toHaveLength(0);
  expect(openCards([history("b", START, "Mill")], START + DAY).map(({ cardKey, urgent }) => [cardKey, urgent])).toEqual([["b", false]]);
});

describe("the device copy", () => {
  let restore: (() => void) | undefined;
  afterEach(() => { restore?.(); restore = undefined; });
  const values = new Map<string, string>();
  const storage = {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    clear: () => values.clear(),
  } as Storage;
  const account = { did: "did:pkh:eip155:1:0xABC", spaceId: "space-a" };

  test("one per account and space, without a first look's line of text", async () => {
    values.clear();
    restore = installDom({ localStorage: storage });
    const learned = await run(sqliteFeedDatabase(), { history: [...days(3), history("open", START, "Mill")], look: everyLook() });
    writeCachedLearnedOrder(account, learned);
    const read = readCachedLearnedOrder(account)!;
    expect(read.state).toEqual(learned.state);
    expect([...read.firstLooks.keys()]).toEqual([...learned.firstLooks.keys()]);
    expect([...values.values()].join()).not.toContain("Waits on you");
    expect(readCachedLearnedOrder({ ...account, spaceId: "space-b" })).toBeNull();
  });

  test("a damaged copy reads as none", () => {
    values.clear();
    restore = installDom({ localStorage: storage });
    const key = `tinychat:feed-ranker:${account.did.toLowerCase()}\u0000${account.spaceId}`;
    for (const value of ["{not json", "null", "{}", JSON.stringify({ state: { verdict: { passes: true } }, firstLooks: [] })]) {
      values.set(key, value);
      expect(readCachedLearnedOrder(account)).toBeNull();
    }
  });

  test("a state with an unreadable model is none", () => {
    const state = learn([], START);
    expect(parseLearnedState(state)).toEqual(state);
    expect(parseLearnedState({ ...state, model: { version: 99 } })).toBeNull();
  });
});
