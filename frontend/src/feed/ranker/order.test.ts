import { describe, expect, test } from "bun:test";
import type { RankableItem } from "@tinyboilerplate/core/feed/ranker";
import { sampleVisits } from "@/harness/screens/learnedFeed";
import type { RankedAdaptiveItem } from "../adaptive/types";
import { learn } from "./learn";
import { orderByLearned, ruleWhy } from "./order";

const NOW = Date.parse("2026-03-30T14:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const state = learn(sampleVisits(NOW), NOW);
const at = { nowMs: NOW, windowId: "morning" };

function ranked(key: string, over: Partial<RankedAdaptiveItem<Partial<RankableItem>>> = {}): RankedAdaptiveItem<Partial<RankableItem>> {
  return { key, item: {}, score: 0, urgent: false, reason: "Morning", ...over };
}
const facts = ({ key, item, score }: RankedAdaptiveItem<Partial<RankableItem>>): RankableItem => ({
  key, agent: "lantern", cardType: "update", kind: "update", createdAt: iso(NOW - 3_600_000), priority: 3, needsResponse: false,
  hasChoices: false, hasDraft: false, textLength: 120, fromCourier: false, ruleScore: score, ...item,
});
const order = (active: RankedAdaptiveItem<Partial<RankableItem>>[]) => orderByLearned(active, facts, state, at);

describe("the learned order", () => {
  test("puts the agent the owner answers first, though the rules prefer the other", () => {
    expect(state.verdict.passes).toBe(true);
    const result = order([ranked("lantern-card", { score: 10 }), ranked("harbor-card", { item: { agent: "harbor", agentLabel: "Harbor" } })]);
    expect(result.map(({ key }) => key)).toEqual(["harbor-card", "lantern-card"]);
    expect(result[0]!.why).toStartWith("You often answer Harbor");
  });

  test("pins urgent cards on top, then what the owner's rules call urgent, and leaves the rules' own word alone", () => {
    const result = order([
      ranked("harbor-card", { item: { agent: "harbor" } }),
      ranked("rule-urgent", { urgent: true, reason: "Urgent · U5" }),
      ranked("reply", { item: { unreadReply: true, agentLabel: "Cedar" } }),
      ranked("p1", { item: { priority: 1 } }),
      ranked("sev1", { item: { severity: "sev1" } }),
      ranked("overdue", { item: { deadline: iso(NOW - 1000) } }),
    ]);
    expect(result.map(({ key, urgent, why }) => [key, urgent, why]).slice(0, 5)).toEqual([
      ["overdue", false, "Overdue"],
      ["sev1", false, "Urgent · sev1 incident"],
      ["p1", false, "Urgent · P1"],
      ["reply", false, "Cedar replied to you"],
      ["rule-urgent", true, "Urgent"],
    ]);
    expect(result.at(-1)!.key).toBe("harbor-card");
  });

  test("only changes the order: the same cards, with what the rules said about them", () => {
    const active = [ranked("a", { slotId: "brief", curated: true }), ranked("b", { keptByAlgo: true }), ranked("c", { item: { agent: "harbor" } })];
    const result = order(active);
    expect(result.map(({ key }) => key).sort()).toEqual(["a", "b", "c"]);
    for (const before of active) expect(result.find(({ key }) => key === before.key)).toMatchObject(before);
    expect(order([])).toEqual([]);
  });
});

describe("the rules' reason in plain words", () => {
  const why = (over: Partial<RankedAdaptiveItem>) => ruleWhy({ reason: "Morning", urgent: false, ...over });
  test("says nothing the card shows itself", () => {
    expect(why({})).toBeUndefined();
    expect(why({ reason: "Needs your response" })).toBeUndefined();
    expect(order([ranked("ask", { item: { agent: "cedar", needsResponse: true } })])[0]!.why).toBeUndefined();
  });
  test("says what each rule says, without its internal levels", () => {
    expect(why({ reason: "Morning · Morning brief", slotId: "brief" })).toBe("Morning · Morning brief");
    expect(why({ reason: "Urgent · P0", urgent: true })).toBe("Urgent · P0");
    expect(why({ reason: "Urgent · U5", urgent: true })).toBe("Urgent");
  });
  test("is at most 60 characters", () => {
    expect(why({ reason: `Morning · ${"long ".repeat(20)}`, slotId: "x" })!.length).toBeLessThanOrEqual(60);
  });
});
