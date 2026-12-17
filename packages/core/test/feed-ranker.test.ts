import { describe, expect, test } from "bun:test";
import {
  AffinityState,
  FEATURE_NAMES,
  REASON_MAX_LENGTH,
  fitLogistic,
  isUsableModel,
  learnedShare,
  predict,
  rankItems,
  rankMetrics,
  rankableItem,
  replayRanker,
  replayVerdict,
  trainRanker,
  urgentTier,
  type BaselineOrder,
  type RankSession,
  type RankableItem,
} from "../src/feed/ranker";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse("2026-03-02T15:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function item(key: string, over: Partial<RankableItem> = {}): RankableItem {
  return {
    key, agent: "Harbor", cardType: "ship", kind: "decision", createdAt: iso(START - 2 * HOUR), priority: 2,
    needsResponse: true, hasChoices: true, hasDraft: false, textLength: 200, fromCourier: false, ruleScore: 0, ...over,
  };
}

/** Daily visits with six cards from each of two agents; the owner answers only Harbor, and the rules favour Lantern. */
function habit(days: number): RankSession[] {
  return Array.from({ length: days }, (_, day) => {
    const startMs = START + day * DAY;
    const items = Array.from({ length: 12 }, (_, index) => item(`d${day}-${index}`, {
      agent: index % 2 ? "Harbor" : "Lantern", createdAt: iso(startMs - HOUR * (1 + index)), ruleScore: index % 2 ? 0 : 10,
    }));
    const outcomes = Object.fromEntries(items.filter((entry) => entry.agent === "Harbor").map((entry) => [entry.key, { gain: 1 as const, atMs: startMs + 60_000 }]));
    return { startMs, endMs: startMs + 120_000, windowId: "workday", items, outcomes };
  });
}
const byRules: BaselineOrder = (session, keys) =>
  session.items.filter((entry) => keys.has(entry.key)).sort((a, b) => (b.ruleScore ?? 0) - (a.ruleScore ?? 0)).map((entry) => entry.key);

describe("pinned top", () => {
  test("names every urgent case and nothing else", () => {
    expect(urgentTier(item("a", { deadline: iso(START - 1) }), START)).toBe("overdue");
    expect(urgentTier(item("a", { priority: 0 }), START)).toBe("p0");
    expect(urgentTier(item("a", { severity: "sev1" }), START)).toBe("sev1");
    expect(urgentTier(item("a", { priority: 1 }), START)).toBe("p1");
    expect(urgentTier(item("a", { unreadReply: true }), START)).toBe("reply");
    expect(urgentTier(item("a", { deadline: iso(START + 1), severity: "sev2" }), START)).toBeNull();
    expect(urgentTier(item("a", { priority: undefined, deadline: "soon" }), START)).toBeNull();
  });

  test("stays on top in its fixed order, whatever the other scores are", () => {
    const model = trainRanker(habit(12), START + 13 * DAY);
    const loud = { score: 100, topic: "deploy" as const };
    const ranked = rankItems([
      item("loud", { firstLook: loud, matchesWindowRule: true }),
      item("reply", { unreadReply: true, agent: "Lantern" }),
      item("p1-new", { priority: 1, agent: "Lantern" }),
      item("p1-old", { priority: 1, agent: "Lantern", createdAt: iso(START - 9 * HOUR) }),
      item("p0", { priority: 0, agent: "Lantern", firstLook: { score: 0, topic: "status" } }),
      item("due-late", { deadline: iso(START - HOUR) }),
      item("due-early", { deadline: iso(START - 3 * HOUR) }),
    ], { nowMs: START, windowId: "workday" }, model);
    expect(ranked.map((entry) => entry.key)).toEqual(["due-early", "due-late", "p0", "p1-old", "p1-new", "reply", "loud"]);
  });
});

describe("the reason line", () => {
  test("uses the agent's shown name, while learning stays with its id", () => {
    const named = { agent: "agent-7f3", agentLabel: "Harbor" };
    const reasons = (items: RankableItem[]) => rankItems(items, { nowMs: START, windowId: "workday" }, null).map((entry) => entry.reason);
    expect(reasons([item("reply", { ...named, unreadReply: true })])).toEqual(["Harbor replied to you"]);
    const renamed = habit(12).map((session) => ({ ...session, items: session.items.map((entry) => ({ ...entry, agentLabel: "Someone else" })) }));
    expect(trainRanker(renamed, START + 13 * DAY)).toEqual(trainRanker(habit(12), START + 13 * DAY));
  });
});

describe("logistic regression", () => {
  const examples = Array.from({ length: 80 }, (_, index) => {
    const on = index % 2;
    return { x: [on, index % 5, 7], y: (index % 10 === 0 ? 1 - on : on) as 0 | 1, weight: 1 };
  });

  test("learns the signal, ignores a constant column and repeats exactly", () => {
    const fit = fitLogistic(examples)!;
    expect(fit.weights[0]).toBeGreaterThan(0.5);
    expect(fit.weights[2]).toBe(0);
    expect(predict(fit, [1, 2, 7])).toBeGreaterThan(0.75);
    expect(predict(fit, [0, 2, 7])).toBeLessThan(0.35);
    expect(fitLogistic(examples)).toEqual(fit);
  });

  test("is at the optimum: the penalised gradient is zero", () => {
    const fit = fitLogistic(examples, 4)!;
    for (const column of [0, 1]) {
      const pull = examples.reduce((sum, { x, y, weight }) =>
        sum + weight * (y - predict(fit, x)) * ((x[column]! - fit.means[column]!) / fit.scales[column]!), 0);
      expect(pull - 4 * fit.weights[column]!).toBeCloseTo(0, 6);
    }
  });

  test("has nothing to learn from one kind of outcome", () => {
    expect(fitLogistic([])).toBeNull();
    expect(fitLogistic(examples.map((example) => ({ ...example, y: 1 as const })))).toBeNull();
  });
});

describe("learned rates", () => {
  const event = (agent: string, acted: number) => ({ agent, cardType: "ship", windowId: "workday", acted });

  test("stay near the overall rate until there is history, and fade with time", () => {
    const state = new AffinityState();
    for (let index = 0; index < 20; index += 1) state.observe(event("Harbor", 1), START);
    for (let index = 0; index < 20; index += 1) state.observe(event("Lantern", 0), START);
    const read = (agent: string, atMs: number) => state.read({ agent, cardType: "ship", windowId: "workday" }, atMs).agentRate;
    expect(read("Harbor", START)).toBeGreaterThan(0.85);
    expect(read("Lantern", START)).toBeLessThan(0.15);
    expect(read("Newcomer", START)).toBeCloseTo(0.5, 5);
    expect(read("Harbor", START + 90 * DAY)).toBeLessThan(0.65);
    expect(AffinityState.from(JSON.parse(JSON.stringify(state.snapshot()))).read({ agent: "Harbor", cardType: "ship", windowId: "workday" }, START))
      .toEqual(state.read({ agent: "Harbor", cardType: "ship", windowId: "workday" }, START));
  });
});

describe("training", () => {
  test("uses nothing that happened after the moment it trains for", () => {
    const sessions = habit(8);
    const nowMs = START + 5 * DAY;
    const known = trainRanker(sessions, nowMs);
    const future = sessions.map((session) => session.startMs < nowMs ? session : { ...session, outcomes: {} });
    expect(trainRanker(future, nowMs)).toEqual(known);
    // The visit before `nowMs` is under a day old: its cards left alone are still undecided.
    const [only] = habit(1);
    expect(trainRanker([only!], START + HOUR)).toBeNull();
    expect(trainRanker([only!], START + 25 * HOUR)?.labeled).toBe(12);
  });

  test("a card acted on later the same day is not a no for the earlier visit", () => {
    const [first] = habit(1);
    const late = first!.items.find((entry) => entry.agent === "Lantern")!;
    const second: RankSession = {
      ...first!, startMs: START + 5 * HOUR, endMs: START + 6 * HOUR, items: [late], outcomes: { [late.key]: { gain: 1, atMs: START + 5 * HOUR } },
    };
    const model = trainRanker([first!, second], START + 2 * DAY)!;
    expect(model.labeled).toBe(12);
    const rows = new Map(model.affinity.rates.map(([key, weight]) => [key, weight]));
    // Six cards: five left alone and one acted on, not seven.
    expect(Math.round(rows.get("agent\0Lantern")!)).toBe(6);
  });

  test("a stored model is used only when its inputs match this build", () => {
    const model = trainRanker(habit(6), START + 7 * DAY)!;
    expect(isUsableModel(JSON.parse(JSON.stringify(model)))).toBe(true);
    expect(isUsableModel({ ...model, features: [...FEATURE_NAMES].reverse() })).toBe(false);
    expect(isUsableModel({ ...model, weights: model.weights.map(() => null) })).toBe(false);
    expect(isUsableModel({ ...model, affinity: undefined })).toBe(false);
    expect(isUsableModel(null)).toBe(false);
  });
});

describe("order below the pinned top", () => {
  const context = { nowMs: START + 13 * DAY, windowId: "workday" };

  test("without a model the owner's rules decide", () => {
    const ranked = rankItems([item("low", { ruleScore: 1 }), item("mid", { ruleScore: 8, matchesWindowRule: true }), item("high", { ruleScore: 9 })], context, null);
    expect(ranked.map((entry) => entry.key)).toEqual(["high", "mid", "low"]);
    const tied = [item("a-old", { createdAt: iso(START - 5 * HOUR) }), item("z-new", { createdAt: iso(START - HOUR) })];
    expect(rankItems(tied, context, null).map((entry) => entry.key)).toEqual(["z-new", "a-old"]);
  });

  test("with a model the owner's habits win over the rules", () => {
    const model = trainRanker(habit(12), context.nowMs);
    const fresh = { createdAt: iso(context.nowMs - HOUR) };
    const ranked = rankItems([item("lantern", { ...fresh, agent: "Lantern", ruleScore: 10 }), item("harbor", { ...fresh })], context, model);
    expect(ranked.map((entry) => entry.key)).toEqual(["harbor", "lantern"]);
    expect(ranked[0]!.reason).toStartWith("You often a");
    expect(ranked[1]!.reason).toBeUndefined();
  });

  test("a reason says only what the card does not show itself", () => {
    const reasonOf = (over: Partial<RankableItem>) => rankItems([item("a", over)], context, null)[0]!.reason;
    expect(reasonOf({})).toBeUndefined();
    expect(reasonOf({ needsResponse: false })).toBeUndefined();
    expect(reasonOf({ deadline: iso(context.nowMs + HOUR) })).toBeUndefined();
    expect(reasonOf({ firstLook: { score: 50, topic: "status", why: "Two people wait for it" } })).toBe("Two people wait for it");
  });

  test("the learned part grows with history and is capped", () => {
    expect([0, 20, 60, 100, 5000].map(learnedShare)).toEqual([0, 0, 0.5, 0.85, 0.85]);
  });

  test("a reason always fits one short line", () => {
    const agent = "The very long name of an agent that looks after many different things";
    for (const over of [{ priority: 1 }, { unreadReply: true }, { firstLook: { score: 50, topic: "status" as const, why: "x".repeat(90) } }]) {
      const [ranked] = rankItems([item("a", { agent, ...over })], context, null);
      expect(ranked!.reason!.length).toBeLessThanOrEqual(REASON_MAX_LENGTH);
      expect(ranked!.reason).not.toBe("");
    }
  });
});

describe("replay", () => {
  test("metrics match a worked example", () => {
    const metrics = rankMetrics([0, 1, 0, 1, 0, 1]);
    const at = (place: number) => 1 / Math.log2(place + 1);
    expect(metrics.ndcg5).toBeCloseTo((at(2) + at(4)) / (at(1) + at(2) + at(3)), 10);
    expect(metrics.recall5).toBeCloseTo(2 / 3, 10);
    expect(metrics.mrr).toBe(0.5);
  });

  test("passes when habits are real, with no urgent card moved down", () => {
    const sessions = habit(24).map((session, day) => ({ ...session, items: [...session.items, item(`urgent-${day}`, { priority: 1, agent: "Lantern" })] }));
    const report = replayRanker(sessions, { rules: byRules });
    const verdict = replayVerdict(report, "rules");
    expect(report.visits).toHaveLength(24);
    expect(verdict.urgentDemotions).toBe(0);
    expect(verdict.top5Lift).toBeGreaterThan(0.5);
    expect(verdict.passes).toBe(true);
  });

  test("does not pass on too few visits, or when the rules already had it right", () => {
    expect(replayVerdict(replayRanker(habit(19), { rules: byRules }), "rules").passes).toBe(false);
    const right: BaselineOrder = (session, keys) => session.items.filter((entry) => keys.has(entry.key))
      .sort((a, b) => Number(b.key in session.outcomes) - Number(a.key in session.outcomes)).map((entry) => entry.key);
    expect(replayVerdict(replayRanker(habit(24), { right }), "right").passes).toBe(false);
  });

  test("skips visits where every card, or none, was acted on", () => {
    const all = habit(2).map((session) => ({ ...session, items: session.items.filter((entry) => entry.agent === "Harbor") }));
    expect(replayRanker(all, { rules: byRules }).visits).toHaveLength(0);
  });
});

test("a card becomes ranker facts without its text", () => {
  const card = {
    kind: "decision", createdAt: iso(START), title: "Ship the harbor map", body: "Body text", needsResponse: true, choices: [{}],
    payload: { type: "ship", agent: { job: "Harbor" }, draft: { text: "x" } },
  };
  const facts = rankableItem(card, { key: "k", sourceId: "feed", needsResponse: true, priority: 2 });
  expect(facts).toMatchObject({ agent: "Harbor", cardType: "ship", hasChoices: true, hasDraft: true, textLength: 28, fromCourier: false });
  expect(JSON.stringify(facts)).not.toContain("Ship the");
  expect(rankableItem({ ...card, payload: {} }, { key: "k", sourceId: "feed", needsResponse: true })).toMatchObject({ agent: "feed", cardType: "decision" });
});
