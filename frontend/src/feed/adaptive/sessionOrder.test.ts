import { expect, test } from "bun:test";
import { evaluateAdaptiveFeed } from "./engine";
import { createDefaultFeedPolicy } from "./parse";
import type { AdaptiveCardInput } from "./types";

const now = Date.parse("2026-06-15T08:00:00Z");
const cards: AdaptiveCardInput<string>[] = ["newer", "older"].map((key, index) => ({
  key, item: key, sourceId: "bot", kind: "update", urgency: 1, needsResponse: false,
  seen: false, createdAt: new Date(now - (index + 1) * 60_000).toISOString(),
}));

for (const behavior of ["hide_on_return", "demote", "keep"] as const) {
  test(`reading a card leaves its rank alone until the next visit (${behavior})`, () => {
    const policy = createDefaultFeedPolicy();
    policy.timezone = "UTC";
    policy.seenBehavior = behavior;
    const rank = (seen: boolean, seenThisSession: boolean) => evaluateAdaptiveFeed(
      [{ ...cards[0]!, seen, seenThisSession }, cards[1]!], policy, now,
    );
    const before = rank(false, false);
    expect(before.active.map(r => r.key)).toEqual(["newer", "older"]);
    expect(rank(true, true).active).toEqual(before.active);
    const next = rank(true, false);
    expect(next.active.map(r => r.key)).toEqual(behavior === "hide_on_return" ? ["older"]
      : behavior === "demote" ? ["older", "newer"] : ["newer", "older"]);
    expect(next.seenEarlier.map(r => r.key)).toEqual(behavior === "hide_on_return" ? ["newer"] : []);
  });
}

test("a one-card slot does not cycle through unseen updates during dwell", () => {
  const policy = createDefaultFeedPolicy();
  policy.timezone = "UTC";
  policy.windowRules.morning = [
    { id: "brief", label: "Brief", match: { kinds: ["update"] }, boost: 10, maxVisible: 1 },
  ];
  for (const seen of [false, true]) {
    const result = evaluateAdaptiveFeed([{ ...cards[0]!, seen, seenThisSession: seen }, cards[1]!], policy, now);
    expect(result.active.map(r => r.key)).toEqual(["newer"]);
    expect(result.laterToday.map(r => r.key)).toEqual(["older"]);
  }
});
