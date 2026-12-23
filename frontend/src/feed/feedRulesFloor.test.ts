import { describe, expect, test } from "bun:test";
import type { FeedCard } from "@tinycloud/sdk-services/feed";
import { batchApprovalOf, riskFlagged } from "./cardLifecycle";
import { ruleFloorRefusal, type FeedRule, type RuleView } from "./feedRules";
import { autoApprovalMatched, ruleScope, ruleSentence } from "./ruleSuggest";

// Security review regressions: the rule floor and Approve several fail closed on risk flags and urgency, matching the
// publisher's check (feed-publish-decision.mjs ruleFloorRefusal).
const NOW = Date.parse("2026-12-03T12:00:00Z");
function card(payload: Record<string, unknown> = {}, over: Partial<FeedCard> = {}): FeedCard {
  return {
    cardId: "c", revision: 1, issuanceId: "i-c", kind: "decision", needsResponse: true, title: "Is the docs fix right?", body: "", urgency: 1,
    createdAt: "2026-12-03T10:00:00Z", choices: [{ id: "ok", label: "Looks good" }, { id: "hold", label: "Hold" }],
    payload: { type: "review", project: "tinychat", priority: 3, outward: false, destructive: false, batch: { eligible: true, choiceId: "ok" }, ...payload }, ...over,
  } as FeedCard;
}
const FLAGGED = [true, "true", "yes", "false", 1, 0, "", null, {}, []];
const NOT_FLAGGED = [undefined, false];
const BAD_URGENCY = [-9, -1, -0.5, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "1" as never];

describe("risk flags fail closed", () => {
  test("any outward or destructive value other than undefined or false counts", () => {
    for (const flag of ["outward", "destructive"]) {
      for (const value of FLAGGED) expect(riskFlagged({ [flag]: value })).toBe(true);
      for (const value of NOT_FLAGGED) expect(riskFlagged({ [flag]: value })).toBe(false);
    }
  });

  test("the rule floor refuses string and number flags, not only true", () => {
    for (const flag of ["outward", "destructive"]) {
      for (const value of FLAGGED) expect(ruleFloorRefusal(card({ [flag]: value }), "ok")).toBe("outward-facing or destructive");
      expect(ruleFloorRefusal(card({ [flag]: false }), "ok")).toBeUndefined();
      expect(ruleFloorRefusal(card({ [flag]: undefined }), "ok")).toBe("not marked as neither outward-facing nor destructive");
    }
  });

  test("Approve several leaves out outward-facing and destructive cards", () => {
    expect(batchApprovalOf(card(), NOW)).toBeDefined();
    for (const flag of ["outward", "destructive"]) {
      for (const value of FLAGGED) expect(batchApprovalOf(card({ [flag]: value }), NOW)).toBeUndefined();
      for (const value of NOT_FLAGGED) expect(batchApprovalOf(card({ [flag]: value }), NOW)).toBeDefined();
    }
  });
});

describe("urgency must be an integer from 0 to 1", () => {
  test("the rule floor refuses negative, fractional and non-number urgency", () => {
    for (const urgency of [0, 1]) expect(ruleFloorRefusal(card({}, { urgency }), "ok")).toBeUndefined();
    for (const urgency of [...BAD_URGENCY, 2]) expect(ruleFloorRefusal(card({}, { urgency }), "ok")).toBe("urgent cards need you");
  });

  test("Approve several refuses them too", () => {
    for (const urgency of [0, 1]) expect(batchApprovalOf(card({}, { urgency }), NOW)).toBeDefined();
    for (const urgency of [...BAD_URGENCY, 2]) expect(batchApprovalOf(card({}, { urgency }), NOW)).toBeUndefined();
  });
});

describe("drafts", () => {
  test("any draft key, even a malformed one, keeps a card out of the floor and the batch", () => {
    for (const draft of [{ kind: "tweet", markdown: "x" }, { kind: "post", markdown: "" }, "post", null, 0, false]) {
      expect(ruleFloorRefusal(card({ draft }), "ok")).toBe("a draft is read before it is approved");
      expect(batchApprovalOf(card({ draft }), NOW)).toBeUndefined();
    }
  });
});

describe("rule sentences", () => {
  test("card types read as task, review, direction and question; a rule key in plain words", () => {
    expect(ruleScope({ type: "do", project: "site" })).toBe("task cards for site");
    expect(ruleScope({ type: "review", project: "site" })).toBe("review cards for site");
    expect(ruleScope({ type: "direction", project: "site" })).toBe("direction cards for site");
    expect(ruleScope({ type: "answer", project: "site" })).toBe("question cards for site");
    expect(ruleSentence({ condition: { type: "do", project: "site", ruleKey: "release-notes" }, action: { choiceId: "ok", choiceLabel: "Ship it" } }))
      .toBe("Answer “Ship it” on task cards for site about “release notes”.");
  });
});

describe("a card that claims a rule answered it", () => {
  const rule = (over: Partial<FeedRule> = {}): FeedRule => ({ id: "rule-a", condition: { type: "review", project: "tinychat" }, action: { choiceId: "ok", choiceLabel: "Looks good" },
    createdAt: "2026-12-01T00:00:00Z", approvedByResponseId: "r", expiresAt: null, state: "active", ...over });
  const view = (value: FeedRule, over: Partial<RuleView> = {}): RuleView => ({ sourceId: "agent-1", agent: "Avery", rule: value, status: value.state === "revoked" ? "revoked" : "active", origin: { responseId: "r", cardId: "c", revision: 1, issuanceId: "i", createdAt: value.createdAt }, ...over });
  const claimed = (autoApproval: unknown, createdAt = "2026-12-03T10:00:00Z") => card({ autoApproval }, { createdAt });

  test("matches only an active rule of the same agent, at that time, with the same choice", () => {
    expect(autoApprovalMatched(claimed({ ruleId: "rule-a", choiceId: "ok" }), "agent-1", [view(rule())])).toBe(true);
    expect(autoApprovalMatched(claimed({ ruleId: "rule-a" }), "agent-1", [view(rule())])).toBe(true);
    // Revoked after the card was written: it was active then.
    expect(autoApprovalMatched(claimed({ ruleId: "rule-a" }), "agent-1", [view(rule({ state: "revoked", revokedAt: "2026-12-03T11:00:00Z" }))])).toBe(true);
  });

  test("anything else is not matched", () => {
    const views = [view(rule())];
    for (const autoApproval of [undefined, null, "rule-a", { ruleId: 7 }, { ruleId: "rule-b" }, { ruleId: "rule-a", choiceId: "hold" }]) {
      expect(autoApprovalMatched(claimed(autoApproval), "agent-1", views)).toBe(false);
    }
    expect(autoApprovalMatched(claimed({ ruleId: "rule-a" }), "agent-2", views)).toBe(false);
    expect(autoApprovalMatched(claimed({ ruleId: "rule-a" }, "2026-11-30T00:00:00Z"), "agent-1", views)).toBe(false);
    expect(autoApprovalMatched(claimed({ ruleId: "rule-a" }), "agent-1", [view(rule({ expiresAt: "2026-12-02T00:00:00Z" }))])).toBe(false);
    expect(autoApprovalMatched(claimed({ ruleId: "rule-a" }), "agent-1", [view(rule({ state: "revoked", revokedAt: "2026-12-02T00:00:00Z" }))])).toBe(false);
    expect(autoApprovalMatched(claimed({ ruleId: "rule-a" }), "agent-1", [view(rule({ state: "revoked" }))])).toBe(false);
    expect(autoApprovalMatched(claimed({ ruleId: "rule-a" }), "agent-1", [view(rule(), { status: "outside-floor" })])).toBe(false);
    expect(autoApprovalMatched(claimed({ ruleId: "rule-a" }, "not a date"), "agent-1", views)).toBe(false);
  });
});

describe("a claimed rule must be one that could have answered the card", () => {
  const rule: FeedRule = { id: "rule-a", condition: { type: "review", project: "tinychat" }, action: { choiceId: "ok", choiceLabel: "Looks good" },
    createdAt: "2026-12-01T00:00:00Z", approvedByResponseId: "r", expiresAt: null, state: "active" };
  const views: RuleView[] = [{ sourceId: "agent-1", agent: "Avery", rule, status: "active", origin: { responseId: "r", cardId: "c", revision: 1, issuanceId: "i", createdAt: rule.createdAt } }];
  const claim = { ruleId: "rule-a", choiceId: "ok" };

  test("a resolution revision outside the rule's condition or the floor is not matched", () => {
    expect(autoApprovalMatched(card({ autoApproval: claim }), "agent-1", views)).toBe(true);
    for (const [name, claimed] of [
      ["another project", card({ autoApproval: claim, project: "openkey" })],
      ["a spend card", card({ autoApproval: claim, type: "spend" })],
      ["an outward card", card({ autoApproval: claim, outward: true })],
      ["a P0 card", card({ autoApproval: claim, priority: 0 })],
      ["an urgent card", card({ autoApproval: claim }, { urgency: 3 })],
      ["no condition", card({ autoApproval: claim, project: undefined })],
    ] as const) {
      expect({ name, matched: autoApprovalMatched(claimed, "agent-1", views) }).toEqual({ name, matched: false });
    }
  });

  test("a relabelled choice is not matched", () => {
    const relabelled = card({ autoApproval: claim }, { choices: [{ id: "ok", label: "Looks fine" }, { id: "hold", label: "Hold" }] });
    expect(autoApprovalMatched(relabelled, "agent-1", views)).toBe(false);
    expect(autoApprovalMatched(card({ autoApproval: claim }, { choices: [{ id: "hold", label: "Hold" }] }), "agent-1", views)).toBe(false);
  });

  test("an update is checked against the card it names, which must be found at that exact revision", () => {
    const original = card();
    const names = { ...claim, cardId: original.cardId, revision: original.revision, issuanceId: original.issuanceId };
    const update = card({ type: "news", autoApproval: names }, { kind: "update", needsResponse: false, choices: [] });
    expect(autoApprovalMatched(update, "agent-1", views, original)).toBe(true);
    // Not found, or another revision or issuance: not matched.
    expect(autoApprovalMatched(update, "agent-1", views, null)).toBe(false);
    expect(autoApprovalMatched(update, "agent-1", views)).toBe(false);
    expect(autoApprovalMatched(update, "agent-1", views, { ...original, revision: 2 })).toBe(false);
    expect(autoApprovalMatched(update, "agent-1", views, { ...original, issuanceId: "other" })).toBe(false);
    // An incomplete reference never falls back to the update itself.
    for (const partial of [{ ...claim, cardId: "c" }, { ...names, revision: "1" }, { ...names, issuanceId: 7 }]) {
      expect(autoApprovalMatched(card({ type: "news", autoApproval: partial }, { kind: "update", needsResponse: false, choices: [] }), "agent-1", views, original)).toBe(false);
    }
    // The named card is held to the same checks as a resolution revision.
    for (const named of [
      card({ project: "openkey" }), card({ type: "spend" }), card({ outward: true }), card({ priority: 0 }),
      card({}, { choices: [{ id: "ok", label: "Looks fine" }] }),
    ]) {
      expect(autoApprovalMatched(update, "agent-1", views, named)).toBe(false);
    }
  });
});
