import { describe, expect, test } from "bun:test";
import { compareDecide, decideTier, decisionsCount, rankDecisions, type DecideKey } from "./decideRank";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const key = (tieBreak: string, over: Partial<DecideKey> = {}): DecideKey => ({ createdAt: "2026-12-01T00:00:00Z", tieBreak, ...over });
const ids = (items: DecideKey[]) => rankDecisions(items, (item) => item, NOW).map((item) => item.tieBreak);

describe("Decide ranking", () => {
  test("tiers: overdue, due within 24 hours, then the rest", () => {
    expect(decideTier({ deadline: "2026-12-03T11:59:00Z" }, NOW)).toBe("overdue");
    expect(decideTier({ deadline: "2026-12-03T12:00:00Z" }, NOW)).toBe("overdue");
    expect(decideTier({ deadline: "2026-12-04T12:00:00Z" }, NOW)).toBe("due-soon");
    expect(decideTier({ deadline: "2026-12-04T12:00:01Z" }, NOW)).toBe("rest");
    expect(decideTier({}, NOW)).toBe("rest");
    expect(decideTier({ deadline: "not a date" }, NOW)).toBe("rest");
  });

  test("overdue beats due soon beats priority; within a tier the earliest deadline leads", () => {
    expect(ids([
      key("p0-no-deadline", { priority: 0 }),
      key("soon-late", { deadline: "2026-12-04T06:00:00Z", priority: 5 }),
      key("overdue-recent", { deadline: "2026-12-03T11:00:00Z", priority: 4 }),
      key("soon-early", { deadline: "2026-12-03T13:00:00Z" }),
      key("overdue-old", { deadline: "2026-12-02T09:00:00Z" }),
    ])).toEqual(["overdue-old", "overdue-recent", "soon-early", "soon-late", "p0-no-deadline"]);
  });

  test("then priority, P0 first, unset or invalid after P5", () => {
    expect(ids([
      key("unset"), key("p3", { priority: 3 }), key("p0", { priority: 0 }), key("bad", { priority: 9 }), key("p5", { priority: 5 }), key("frac", { priority: 1.5 }),
    ])).toEqual(["p0", "p3", "p5", "bad", "frac", "unset"]);
  });

  test("a deadline beyond 24 hours does not lift a card over higher priority", () => {
    expect(ids([key("far-deadline", { deadline: "2026-12-10T00:00:00Z", priority: 4 }), key("p1", { priority: 1 })])).toEqual(["p1", "far-deadline"]);
  });

  test("then the card that has waited longest; then a stable tie-break", () => {
    expect(ids([
      key("new", { createdAt: "2026-12-03T10:00:00Z" }),
      key("old", { createdAt: "2026-11-30T10:00:00Z" }),
      key("b", { createdAt: "2026-12-02T10:00:00Z" }),
      key("a", { createdAt: "2026-12-02T10:00:00Z" }),
      key("no-date", { createdAt: "" }),
    ])).toEqual(["old", "a", "b", "new", "no-date"]);
  });

  test("deterministic: the same cards give the same order whatever order they arrive in", () => {
    const cards = [
      key("x", { priority: 2 }), key("y", { deadline: "2026-12-03T18:00:00Z" }), key("z", { createdAt: "2026-11-01T00:00:00Z" }),
      key("w", { priority: 2, createdAt: "2026-11-15T00:00:00Z" }),
    ];
    const expected = ids(cards);
    expect(ids([...cards].reverse())).toEqual(expected);
    expect(ids([cards[2]!, cards[0]!, cards[3]!, cards[1]!])).toEqual(expected);
    expect(compareDecide(cards[0]!, cards[0]!, NOW)).toBe(0);
  });

  test("rankDecisions does not change its input", () => {
    const cards = [key("b", { priority: 3 }), key("a", { priority: 1 })];
    rankDecisions(cards, (item) => item, NOW);
    expect(cards.map((item) => item.tieBreak)).toEqual(["b", "a"]);
  });

  test("the counter", () => {
    expect(decisionsCount(0)).toBe("No decisions");
    expect(decisionsCount(1)).toBe("1 decision");
    expect(decisionsCount(3)).toBe("3 decisions");
  });
});
