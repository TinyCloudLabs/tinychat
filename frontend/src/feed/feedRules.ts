// Every tap teaches (TC-2205): reason chips, rule suggestions and the owner's rules.
//
// Trust model, in one place:
// - A rule is a `message` response in the agent's own response database, written by the owner (Sam) from this app.
//   Agents can read that database but never write it, so an agent can neither create, edit nor revive a rule.
// - A rule takes effect only after the owner approves it here, in a confirm step that shows exactly what it does.
//   The approving write is the rule record itself; its `approvedByResponseId` must equal the response that carries it.
// - Records are append-only. Revoking appends a record with the same id and state "revoked"; any revoked record for an
//   id ends that rule for good, and an expired rule ends on its own. Anything malformed or conflicting is not a rule.
// - The safety floor (ruleFloorRefusal) is checked when a rule is suggested, when it is written, and when it is read,
//   and again on fresh data by the app's own enforcer (ruleEnforcer.ts) before a rule answers a card:
//   only cards marked as neither outward-facing nor destructive; nothing that spends, grants access, sends, publishes,
//   ships or makes a rule, by its type or by its words (ruleText.ts); no card that names a reason to decide; no drafts,
//   no edited answers, no P0/P1, nothing urgent. A rule can never approve a rule.
// - An answer a rule gave carries its own private payload (feed.rule-answer), so it is never taken for the owner's tap.
// The floor and the record format. Loaded on demand like the rest (the store imports it before a rule or reason write
// or read); only the names in feedRuleNames.ts are in the app's first chunk. The suggestion, the Rules list and the
// messages they write are in ruleSuggest.ts and RulesPanel.tsx.
import type { FeedCard, FeedResponse, FeedResponsePayload, NewFeedMessage } from "@tinycloud/sdk-services/feed";
import { choiceEdit, riskFlagged } from "./cardLifecycle";
import { ruleTextRefusal } from "./ruleText";

/** Card types a rule may answer. Everything else is never offered. */
export const RULE_TYPES: ReadonlySet<string> = new Set(["do", "review", "direction", "answer"]);
/** Never answered by a rule, whatever else a card says (checked on its own, so widening RULE_TYPES can't let these in). */
export const RULE_FLOOR_TYPES: ReadonlySet<string> = new Set(["spend", "access", "send", "publish", "ship", "rule"]);
/** P0 and P1 always need their own tap. */
export const RULE_MIN_PRIORITY = 2;
export const RULE_MAX_URGENCY = 1;
/** The same choice on this many cards of one kind suggests a rule. */
export const RULE_REPEATS = 3;
/** A new rule lasts this long unless the owner picks "until I revoke it". */
export const RULE_DEFAULT_DAYS = 30;
export const RULE_TEXT_MAX = 100;
export const REASON_CHIPS_MAX = 5;
export const REASON_CHIP_MAX = 32;

export { REASON_MESSAGE_TYPE, RULE_MESSAGE_TYPE, RULES_LINK_PARAM } from "./feedRuleNames";
import { isRuleType, REASON_MESSAGE_TYPE, RULE_MESSAGE_TYPE } from "./feedRuleNames";

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const shortText = (value: unknown, max = RULE_TEXT_MAX): string | undefined =>
  typeof value === "string" && value.trim() && value.trim().length <= max ? value.trim() : undefined;
const iso = (value: unknown): string | undefined => typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;

/** The short reasons a card offers after it is answered (`payload.reasonChips`): at most 5, each up to 32 characters. */
export function reasonChipsOf(card: Pick<FeedCard, "payload">): string[] {
  const chips = card.payload?.reasonChips;
  if (!Array.isArray(chips)) return [];
  const seen = new Set<string>();
  for (const chip of chips) {
    const text = shortText(chip, REASON_CHIP_MAX);
    if (text && !seen.has(text)) seen.add(text);
    if (seen.size === REASON_CHIPS_MAX) break;
  }
  return [...seen];
}

/** What a rule matches: the card's type and project, and its `payload.ruleKey` when it has one. */
export interface RuleCondition { type: string; project: string; ruleKey?: string }
/** What a rule does: answers with this choice, only while the card still offers it under the same label. */
export interface RuleAction { choiceId: string; choiceLabel: string }

export interface FeedRule {
  id: string;
  condition: RuleCondition;
  action: RuleAction;
  createdAt: string;
  /** The owner's response that approved the rule: the record's own response. */
  approvedByResponseId: string;
  /** null: until revoked. */
  expiresAt: string | null;
  state: "active" | "revoked";
  revokedAt?: string;
}

/** A rule as read back: the record, the agent whose response database holds it, and the card it was written on. */
export interface FeedRuleRecord {
  sourceId: string;
  agent: string;
  rule: FeedRule;
  response: Pick<FeedResponse, "responseId" | "cardId" | "revision" | "issuanceId" | "createdAt">;
}

export type RuleStatus = "active" | "revoked" | "expired" | "outside-floor";
export interface RuleView { sourceId: string; agent: string; rule: FeedRule; status: RuleStatus; origin: FeedRuleRecord["response"] }

/** The card's rule key, if a rule could ever be about it. */
export function ruleConditionOf(card: Pick<FeedCard, "payload">): RuleCondition | undefined {
  const payload = card.payload ?? {};
  const type = typeof payload.type === "string" ? payload.type : undefined;
  const project = shortText(payload.project);
  if (!type || !project) return undefined;
  if (payload.ruleKey !== undefined && !shortText(payload.ruleKey)) return undefined;
  const ruleKey = shortText(payload.ruleKey);
  return { type, project, ...(ruleKey ? { ruleKey } : {}) };
}

export const sameCondition = (a: RuleCondition, b: RuleCondition) => a.type === b.type && a.project === b.project && (a.ruleKey ?? null) === (b.ruleKey ?? null);

/**
 * The safety floor for answering `choiceId` on `card` by rule: a reason it is refused, or undefined when allowed.
 * Static (no clock); rulesFor adds the card's own lifecycle.
 */
export function ruleFloorRefusal(card: FeedCard, choiceId: string): string | undefined {
  const payload = card.payload ?? {};
  if (card.kind !== "decision" || !card.needsResponse) return "not a decision";
  if (payload.sitrep !== undefined || payload.sitrepThread !== undefined) return "typed cards are never answered by rule";
  const type = typeof payload.type === "string" ? payload.type : "";
  if (RULE_FLOOR_TYPES.has(type)) return `${type} cards always need you`;
  if (!RULE_TYPES.has(type)) return "only do, review, direction and answer cards";
  if (payload.rule !== undefined || payload.proposedRule !== undefined) return "a rule can never approve a rule";
  if (riskFlagged(payload)) return "outward-facing or destructive";
  // Only a card that says so itself is neither: a flag left out is not an answer.
  if (payload.outward !== false || payload.destructive !== false) return "not marked as neither outward-facing nor destructive";
  if (payload.decisionTrigger !== undefined) return "it names a reason to decide";
  if (payload.draft !== undefined) return "a draft is read before it is approved";
  const priority = payload.priority;
  if (typeof priority !== "number" || !Number.isInteger(priority) || priority < RULE_MIN_PRIORITY || priority > 5) return "P0, P1 and unprioritized cards need you";
  if (!Number.isInteger(card.urgency) || card.urgency < 0 || card.urgency > RULE_MAX_URGENCY) return "urgent cards need you";
  const choice = card.choices?.find((candidate) => candidate.id === choiceId);
  if (!choice) return "no such choice";
  if (choiceEdit(card, choiceId) !== undefined) return "an editable choice needs your words";
  return ruleTextRefusal(card);
}

/** A rule record from a message payload, or undefined (malformed, outside the floor's types, or not self-approved). */
export function parseRule(data: unknown, response: Pick<FeedResponse, "responseId">): FeedRule | undefined {
  const value = record(data);
  if (!value) return undefined;
  const id = shortText(value.id);
  const condition = record(value.condition);
  const action = record(value.action);
  const state = value.state;
  if (!id || !condition || !action || (state !== "active" && state !== "revoked")) return undefined;
  const type = shortText(condition.type);
  const project = shortText(condition.project);
  const ruleKey = condition.ruleKey === undefined ? undefined : shortText(condition.ruleKey);
  const choiceId = shortText(action.choiceId);
  const choiceLabel = shortText(action.choiceLabel, 200);
  const createdAt = iso(value.createdAt);
  const approvedByResponseId = shortText(value.approvedByResponseId);
  const expiresAt = value.expiresAt === null ? null : iso(value.expiresAt);
  if (!type || !project || (condition.ruleKey !== undefined && !ruleKey) || !choiceId || !choiceLabel || !createdAt || !approvedByResponseId || expiresAt === undefined) return undefined;
  if (state === "active" && approvedByResponseId !== response.responseId) return undefined;
  const revokedAt = state === "revoked" ? iso(value.revokedAt) : undefined;
  return {
    id, condition: { type, project, ...(ruleKey ? { ruleKey } : {}) }, action: { choiceId, choiceLabel },
    createdAt, approvedByResponseId, expiresAt, state, ...(revokedAt ? { revokedAt } : {}),
  };
}

/**
 * The store's last check before a rule or reason message is written (feedStore.sendMessage): a reason it is refused,
 * or undefined. A new rule must be inside the floor for the very card it is written on, approve itself, and match
 * that card; a reason must be one of the card's own chips. Other feed.rule* types are refused.
 */
export function ownerTeachRefusal(card: FeedCard, message: Pick<NewFeedMessage, "responseId">, payload: FeedResponsePayload | undefined): string | undefined {
  if (!payload) return undefined;
  if (payload.type === REASON_MESSAGE_TYPE) {
    const chip = record(payload.data)?.chip;
    return payload.version === 1 && typeof chip === "string" && reasonChipsOf(card).includes(chip) ? undefined : "not one of this card's reasons";
  }
  if (payload.type !== RULE_MESSAGE_TYPE) return isRuleType(payload.type) ? "unknown rule message" : undefined;
  if (payload.version !== 1) return "unknown rule version";
  const rule = parseRule(payload.data, message);
  if (!rule) return "malformed rule";
  if (rule.state === "revoked") return undefined;
  const condition = ruleConditionOf(card);
  if (!condition || !sameCondition(condition, rule.condition)) return "the rule does not match this card";
  const floor = ruleFloorRefusal(card, rule.action.choiceId);
  if (floor) return floor;
  if (card.choices?.find((choice) => choice.id === rule.action.choiceId)?.label !== rule.action.choiceLabel) return "the choice changed";
  return undefined;
}
