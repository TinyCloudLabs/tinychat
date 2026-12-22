import { describe, expect, test } from "bun:test";
import type { FeedCard } from "@tinycloud/sdk-services/feed";
import { ownerTeachRefusal, parseRule, reasonChipsOf, ruleFloorRefusal, RULE_FLOOR_TYPES, type FeedRule, type FeedRuleRecord } from "./feedRules";
import { newRuleMessage, reasonMessage, revokeRuleMessage, rulesFor, ruleSuggestion, ruleViews, suggestionKey, type AnsweredCard } from "./ruleSuggest";

const NOW = Date.parse("2026-12-03T12:00:00Z");
function card(cardId: string, payload: Record<string, unknown> = {}, over: Partial<FeedCard> = {}): FeedCard {
  return {
    cardId, revision: 1, issuanceId: `i-${cardId}`, kind: "decision", needsResponse: true, title: cardId, body: "", urgency: 1, createdAt: "2026-12-01T00:00:00Z",
    choices: [{ id: "ok", label: "Looks good" }, { id: "hold", label: "Hold" }],
    payload: { type: "review", project: "tinychat", priority: 3, outward: false, destructive: false, ...payload }, ...over,
  } as FeedCard;
}
const rule = (over: Partial<FeedRule> = {}): FeedRule => ({
  id: "rule-a", condition: { type: "review", project: "tinychat" }, action: { choiceId: "ok", choiceLabel: "Looks good" },
  createdAt: "2026-12-01T00:00:00Z", approvedByResponseId: "resp-a", expiresAt: null, state: "active", ...over,
});
const rec = (value: FeedRule, responseId = value.approvedByResponseId, sourceId = "agent-1"): FeedRuleRecord =>
  ({ sourceId, agent: "Avery", rule: value, response: { responseId, cardId: "c1", revision: 1, issuanceId: "i-c1", createdAt: value.createdAt } });
const answered = (cardId: string, choiceId = "ok", payload: Record<string, unknown> = {}, extra: Partial<AnsweredCard["response"] & object> = {}, over: Partial<FeedCard> = {}): AnsweredCard =>
  ({ sourceId: "agent-1", agent: "Avery", card: card(cardId, payload, over), response: { kind: "answer", choiceId, createdAt: `2026-12-0${cardId.length % 3 + 1}T10:00:00Z`, ...extra } });

describe("safety floor", () => {
  test("a low-risk review card with a plain choice is allowed", () => {
    expect(ruleFloorRefusal(card("a"), "ok")).toBeUndefined();
  });

  test("floor types are refused even if they were ever allowed by type", () => {
    for (const type of RULE_FLOOR_TYPES) expect(ruleFloorRefusal(card("a", { type }), "ok")).toBeDefined();
    expect([...RULE_FLOOR_TYPES].sort()).toEqual(["access", "publish", "rule", "send", "ship", "spend"]);
  });

  test("outward-facing, destructive, drafts, edits, P0/P1, urgent, typed, rule-proposing and non-decisions are refused", () => {
    const refused: FeedCard[] = [
      card("a", { outward: true }), card("a", { destructive: true }), card("a", { draft: { kind: "post", markdown: "x" } }),
      card("a", { edit: { choiceId: "ok" } }), card("a", { priority: 0 }), card("a", { priority: 1 }), card("a", { priority: undefined }),
      card("a", {}, { urgency: 2 }), card("a", { sitrep: {} }), card("a", { proposedRule: {} }), card("a", { rule: {} }),
      card("a", { type: "news" }), card("a", {}, { kind: "update", needsResponse: false }),
      card("a", {}, { choices: [{ id: "ok", label: "Looks good", edit: {} } as never, { id: "hold", label: "Hold" }] }),
    ];
    for (const item of refused) expect(ruleFloorRefusal(item, "ok")).toBeDefined();
    expect(ruleFloorRefusal(card("a"), "missing")).toBeDefined();
  });
});

describe("rule records", () => {
  test("an active record must approve itself", () => {
    expect(parseRule(rule(), { responseId: "resp-a" })).toEqual(rule());
    expect(parseRule(rule(), { responseId: "someone-else" })).toBeUndefined();
    expect(parseRule({ ...rule(), state: "revoked", revokedAt: "2026-12-02T00:00:00Z" }, { responseId: "other" })?.state).toBe("revoked");
  });

  test("malformed records are not rules", () => {
    for (const bad of [null, "rule", { ...rule(), state: "on" }, { ...rule(), id: "" }, { ...rule(), action: {} }, { ...rule(), expiresAt: "soon" }, { ...rule(), condition: { type: "review" } }, { ...rule(), condition: { type: "review", project: "p", ruleKey: "" } }]) {
      expect(parseRule(bad, { responseId: "resp-a" })).toBeUndefined();
    }
  });

  test("revoked is final, in any order; expired ends; conflicts and floor types never apply", () => {
    const revoked = rule({ state: "revoked", revokedAt: "2026-12-02T00:00:00Z" });
    for (const records of [[rec(rule()), rec(revoked, "r2")], [rec(revoked, "r2"), rec(rule())]]) {
      expect(ruleViews(records, NOW).map((view) => view.status)).toEqual(["revoked"]);
    }
    expect(ruleViews([rec(rule({ expiresAt: "2026-12-03T11:00:00Z" }))], NOW)[0]!.status).toBe("expired");
    expect(ruleViews([rec(rule()), rec(rule({ action: { choiceId: "hold", choiceLabel: "Hold" } }), "resp-b")], NOW)[0]!.status).toBe("outside-floor");
    expect(ruleViews([rec(rule({ condition: { type: "spend", project: "tinychat" } }))], NOW)[0]!.status).toBe("outside-floor");
    expect(ruleViews([rec(rule({ condition: { type: "rule", project: "tinychat" } }))], NOW)[0]!.status).toBe("outside-floor");
  });

  test("rulesFor: only an active rule of the same agent, condition and choice label, inside the floor, on a live card", () => {
    const views = ruleViews([rec(rule())], NOW);
    expect(rulesFor(card("x"), "agent-1", views, NOW).map((view) => view.rule.id)).toEqual(["rule-a"]);
    expect(rulesFor(card("x"), "agent-2", views, NOW)).toEqual([]);
    expect(rulesFor(card("x", { project: "other" }), "agent-1", views, NOW)).toEqual([]);
    expect(rulesFor(card("x", { ruleKey: "k" }), "agent-1", views, NOW)).toEqual([]);
    expect(rulesFor(card("x", {}, { choices: [{ id: "ok", label: "Looks fine" }, { id: "hold", label: "Hold" }] }), "agent-1", views, NOW)).toEqual([]);
    expect(rulesFor(card("x", { priority: 1 }), "agent-1", views, NOW)).toEqual([]);
    expect(rulesFor(card("x", { resolution: { state: "resolved", reason: "done" } }), "agent-1", views, NOW)).toEqual([]);
    expect(rulesFor(card("x"), "agent-1", ruleViews([rec(rule()), rec(rule({ state: "revoked" }), "r2")], NOW), NOW)).toEqual([]);
  });
});

describe("rule suggestions", () => {
  test("three of the same plain answer on one kind of card suggests a rule; two do not", () => {
    expect(ruleSuggestion([answered("a"), answered("bb")], [], new Set())).toBeUndefined();
    const suggestion = ruleSuggestion([answered("a"), answered("bb"), answered("ccc")], [], new Set())!;
    expect(suggestion).toMatchObject({ sourceId: "agent-1", condition: { type: "review", project: "tinychat" }, action: { choiceId: "ok", choiceLabel: "Looks good" }, count: 3 });
  });

  test("never for floor cards, edited or worded answers, mixed choices, or another agent's cards", () => {
    expect(ruleSuggestion(["a", "bb", "ccc"].map((id) => answered(id, "ok", { type: "spend" })), [], new Set())).toBeUndefined();
    expect(ruleSuggestion(["a", "bb", "ccc"].map((id) => answered(id, "ok", { outward: true })), [], new Set())).toBeUndefined();
    expect(ruleSuggestion(["a", "bb", "ccc"].map((id) => answered(id, "ok", { priority: 1 })), [], new Set())).toBeUndefined();
    expect(ruleSuggestion(["a", "bb", "ccc"].map((id) => answered(id, "ok", { outward: undefined })), [], new Set())).toBeUndefined();
    expect(ruleSuggestion(["a", "bb", "ccc"].map((id) => answered(id, "ok", { decisionTrigger: "breaking-change" })), [], new Set())).toBeUndefined();
    expect(ruleSuggestion(["a", "bb", "ccc"].map((id) => answered(id, "ok", { summary: "Then merge it" })), [], new Set())).toBeUndefined();
    expect(ruleSuggestion(["a", "bb", "ccc"].map((id) => answered(id, "ok", {}, { text: "my words" })), [], new Set())).toBeUndefined();
    expect(ruleSuggestion([answered("a"), answered("bb"), answered("ccc", "hold")], [], new Set())).toBeUndefined();
    expect(ruleSuggestion([answered("a"), answered("bb"), { ...answered("ccc"), sourceId: "agent-2" }], [], new Set())).toBeUndefined();
    expect(ruleSuggestion([answered("a"), answered("a"), answered("a")], [], new Set())).toBeUndefined();
  });

  test("not when dismissed, already ruled, or the owner revoked that rule", () => {
    const items = [answered("a"), answered("bb"), answered("ccc")];
    const key = suggestionKey("agent-1", { type: "review", project: "tinychat" }, { choiceId: "ok", choiceLabel: "Looks good" });
    expect(ruleSuggestion(items, [], new Set([key]))).toBeUndefined();
    expect(ruleSuggestion(items, ruleViews([rec(rule())], NOW), new Set())).toBeUndefined();
    expect(ruleSuggestion(items, ruleViews([rec(rule()), rec(rule({ state: "revoked" }), "r2")], NOW), new Set())).toBeUndefined();
    // An expired rule may be suggested again.
    expect(ruleSuggestion(items, ruleViews([rec(rule({ expiresAt: "2026-12-02T00:00:00Z" }))], NOW), new Set())).toBeDefined();
  });
});

describe("writes", () => {
  const suggestion = ruleSuggestion([answered("a"), answered("bb"), answered("ccc")], [], new Set())!;

  test("a new rule approves itself, lasts 30 days by default, and is written on the newest matching card", () => {
    const { message, payload, rule: written } = newRuleMessage(suggestion, { untilRevoked: false, now: new Date(NOW), id: "rule-x", responseId: "resp-x" });
    expect(written).toMatchObject({ id: "rule-x", approvedByResponseId: "resp-x", state: "active", expiresAt: "2027-01-02T12:00:00.000Z" });
    expect(message).toMatchObject({ responseId: "resp-x", kind: "message", cardId: suggestion.anchor.cardId });
    expect(payload).toMatchObject({ type: "feed.rule", version: 1 });
    expect(ownerTeachRefusal(suggestion.anchor, message, payload)).toBeUndefined();
    expect(newRuleMessage(suggestion, { untilRevoked: true, now: new Date(NOW) }).rule.expiresAt).toBeNull();
  });

  test("the store refuses a rule outside the floor, a forged approval, a rule for another card, and unknown rule types", () => {
    const { message, payload } = newRuleMessage(suggestion, { untilRevoked: true, now: new Date(NOW), responseId: "resp-x" });
    expect(ownerTeachRefusal(card("z", { type: "spend" }), message, { ...payload, data: { ...(payload.data as object), condition: { type: "spend", project: "tinychat" } } as never })).toBeDefined();
    expect(ownerTeachRefusal(suggestion.anchor, { responseId: "not-it" }, payload)).toBeDefined();
    expect(ownerTeachRefusal(card("z", { project: "other" }), message, payload)).toBeDefined();
    expect(ownerTeachRefusal(card("z", { priority: 0 }), message, payload)).toBeDefined();
    expect(ownerTeachRefusal(suggestion.anchor, message, { type: "feed.rule.approve", version: 1, data: {} })).toBeDefined();
    expect(ownerTeachRefusal(suggestion.anchor, message, { ...payload, version: 2 })).toBeDefined();
  });

  test("a revocation is always accepted", () => {
    const { message, payload } = revokeRuleMessage(rule(), card("any", { type: "spend" }), new Date(NOW), "resp-r");
    expect(payload.data).toMatchObject({ id: "rule-a", state: "revoked" });
    expect(ownerTeachRefusal(card("any", { type: "spend" }), message, payload)).toBeUndefined();
  });

  test("reason chips: at most five short labels, and only the card's own chips are sent", () => {
    expect(reasonChipsOf(card("a", { reasonChips: ["Low risk", " Low risk ", "", "x".repeat(33), "Trust it", "A", "B", "C", "D"] }))).toEqual(["Low risk", "Trust it", "A", "B", "C"]);
    expect(reasonChipsOf(card("a", { reasonChips: "Low risk" }))).toEqual([]);
    const chipCard = card("a", { reasonChips: ["Low risk"] });
    const ok = reasonMessage(chipCard, "Low risk", "ok", new Date(NOW), "resp-1");
    expect(ok.message.text).toBe("Why: Low risk");
    expect(ownerTeachRefusal(chipCard, ok.message, ok.payload)).toBeUndefined();
    const bad = reasonMessage(chipCard, "Because", "ok", new Date(NOW));
    expect(ownerTeachRefusal(chipCard, bad.message, bad.payload)).toBeDefined();
  });
});
