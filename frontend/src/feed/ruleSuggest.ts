// Every tap teaches, the part loaded on demand: rule status, rule suggestions, and the rule, revoke and reason
// messages the owner writes. The floor and the record format are in feedRules.ts.
import type { FeedCard, FeedResponse, FeedResponsePayload, NewFeedMessage } from "@tinycloud/sdk-services/feed";
import { lifecycleOver } from "./cardLifecycle";
import { DISMISSED_RULES_KEY } from "./ruleDismissedStore";
import { RULE_ANSWER_TYPE } from "./feedRuleNames";
import {
  RULE_DEFAULT_DAYS, RULE_FLOOR_TYPES, RULE_MESSAGE_TYPE, RULE_REPEATS, RULE_TYPES, REASON_MESSAGE_TYPE, ruleConditionOf, ruleFloorRefusal, sameCondition,
  type FeedRule, type FeedRuleRecord, type RuleAction, type RuleCondition, type RuleView, type RuleStatus,
} from "./feedRules";

/**
 * Every rule, once, with its status. A revoked record for an id ends it for good; an id with two different active
 * records is not trusted (outside-floor); an expired rule has ended; a rule whose type the floor refuses never applies.
 */
export function ruleViews(records: readonly FeedRuleRecord[], now: number): RuleView[] {
  const byId = new Map<string, { active?: FeedRuleRecord; conflict: boolean; revoked?: FeedRuleRecord }>();
  for (const item of records) {
    const key = JSON.stringify([item.sourceId, item.rule.id]);
    const slot = byId.get(key) ?? { conflict: false };
    if (item.rule.state === "revoked") slot.revoked ??= item;
    else if (slot.active && JSON.stringify({ ...slot.active.rule }) !== JSON.stringify({ ...item.rule })) slot.conflict = true;
    else slot.active ??= item;
    byId.set(key, slot);
  }
  const views: RuleView[] = [];
  for (const slot of byId.values()) {
    const shown = slot.active ?? slot.revoked;
    if (!shown) continue;
    const rule = slot.active ? { ...slot.active.rule, ...(slot.revoked ? { state: "revoked" as const, ...(slot.revoked.rule.revokedAt ? { revokedAt: slot.revoked.rule.revokedAt } : {}) } : {}) } : shown.rule;
    const status: RuleStatus = slot.revoked || !slot.active ? "revoked"
      : slot.conflict || RULE_FLOOR_TYPES.has(rule.condition.type) || !RULE_TYPES.has(rule.condition.type) ? "outside-floor"
      : rule.expiresAt !== null && Date.parse(rule.expiresAt) <= now ? "expired"
      : "active";
    views.push({ sourceId: shown.sourceId, agent: shown.agent, rule, status, origin: (slot.active ?? shown).response });
  }
  return views.sort((a, b) => Date.parse(b.rule.createdAt) - Date.parse(a.rule.createdAt) || a.rule.id.localeCompare(b.rule.id));
}

/** The active rules that cover this card now, after the floor and the card's own lifecycle, newest first. */
export function rulesFor(card: FeedCard, sourceId: string, views: readonly RuleView[], now: number): RuleView[] {
  const condition = ruleConditionOf(card);
  if (!condition || lifecycleOver(card, now)) return [];
  return views.filter((view) => view.status === "active" && view.sourceId === sourceId && sameCondition(view.rule.condition, condition)
    && !ruleFloorRefusal(card, view.rule.action.choiceId)
    && card.choices?.find((choice) => choice.id === view.rule.action.choiceId)?.label === view.rule.action.choiceLabel);
}

/**
 * The rule that may answer this card now, from the agent's complete rule records; undefined leaves it to the owner.
 * Several rules that give the same answer count as one, the oldest; rules with different answers give none.
 */
export function decidingRule(card: FeedCard, sourceId: string, records: readonly FeedRuleRecord[], now: number): FeedRule | undefined {
  const condition = ruleConditionOf(card);
  // A post is answered question by question on its page (postAnswers.ts); a rule only ever gives one choice.
  if (!condition || card.payload?.page !== undefined) return undefined;
  const own = records.filter((item) => item.sourceId === sourceId);
  if (!own.some((item) => sameCondition(item.rule.condition, condition))) return undefined;
  const views = ruleViews(own, now);
  // An id whose records disagree is not trusted, whichever of its records is about cards like this one.
  const untrusted = new Set(views.filter((view) => view.status === "outside-floor").map((view) => view.rule.id));
  if (own.some((item) => untrusted.has(item.rule.id) && sameCondition(item.rule.condition, condition))) return undefined;
  const matches = rulesFor(card, sourceId, views, now);
  // Newest first (ruleViews), so the last is the oldest.
  const rule = matches.at(-1)?.rule;
  if (!rule || matches.some((match) => match.rule.action.choiceId !== rule.action.choiceId)) return undefined;
  // Two choices under one id: which one the rule means is not certain.
  return card.choices!.filter((choice) => choice.id === rule.action.choiceId).length === 1 ? rule : undefined;
}

/** One plain answered card, as rule suggestions see it. */
export interface AnsweredCard { sourceId: string; agent: string; card: FeedCard; response: Pick<FeedResponse, "kind" | "choiceId" | "text" | "createdAt" | "payloadType"> | null }

export interface RuleSuggestion {
  key: string;
  sourceId: string;
  agent: string;
  condition: RuleCondition;
  action: RuleAction;
  count: number;
  /** The newest card answered this way: the rule is written on it. */
  anchor: FeedCard;
}

/**
 * A rule worth suggesting: the owner gave the same plain answer (no words) on RULE_REPEATS cards of one agent with the
 * same type, project and rule key, every one inside the floor, and no rule covers it yet. The newest such group wins.
 * Dismissed suggestions and anything the owner revoked are not offered again. An answer a rule gave is not the owner's
 * and never counts.
 */
export function ruleSuggestion(answered: readonly AnsweredCard[], views: readonly RuleView[], dismissed: ReadonlySet<string>): RuleSuggestion | undefined {
  const groups = new Map<string, { cards: Map<string, AnsweredCard>; condition: RuleCondition; action: RuleAction }>();
  for (const item of answered) {
    const response = item.response;
    if (!response || response.kind !== "answer" || !response.choiceId || response.text !== undefined || response.payloadType === RULE_ANSWER_TYPE) continue;
    const condition = ruleConditionOf(item.card);
    const choice = item.card.choices?.find((candidate) => candidate.id === response.choiceId);
    if (!condition || !choice || ruleFloorRefusal(item.card, choice.id)) continue;
    const action = { choiceId: choice.id, choiceLabel: choice.label };
    const key = suggestionKey(item.sourceId, condition, action);
    const group = groups.get(key) ?? { cards: new Map(), condition, action };
    const known = group.cards.get(item.card.cardId);
    if (!known || Date.parse(response.createdAt) > Date.parse(known.response!.createdAt)) group.cards.set(item.card.cardId, item);
    groups.set(key, group);
  }
  let best: RuleSuggestion | undefined;
  let bestAt = -Infinity;
  for (const [key, group] of groups) {
    if (group.cards.size < RULE_REPEATS || dismissed.has(key)) continue;
    const first = [...group.cards.values()][0]!;
    const covered = views.some((view) => view.sourceId === first.sourceId && sameCondition(view.rule.condition, group.condition)
      && (view.status === "active" || (view.status === "revoked" && view.rule.action.choiceId === group.action.choiceId)));
    if (covered) continue;
    const newest = [...group.cards.values()].sort((a, b) => Date.parse(b.response!.createdAt) - Date.parse(a.response!.createdAt))[0]!;
    const at = Date.parse(newest.response!.createdAt);
    if (at > bestAt) {
      bestAt = at;
      best = { key, sourceId: first.sourceId, agent: first.agent, condition: group.condition, action: group.action, count: group.cards.size, anchor: newest.card };
    }
  }
  return best;
}

export const suggestionKey = (sourceId: string, condition: RuleCondition, action: RuleAction) =>
  JSON.stringify([sourceId, condition.type, condition.project, condition.ruleKey ?? null, action.choiceId, action.choiceLabel]);

/** The card types in the owner's words: the sentence the owner approves and revokes by never shows a raw type. */
const TYPE_WORD: Record<string, string> = { do: "task", review: "review", direction: "direction", answer: "question" };
/** A rule key in plain words: "release-notes" reads "release notes". */
const keyWords = (key: string) => key.replace(/[-_.:/]+/g, " ").replace(/\s+/g, " ").trim();
/** "review cards for tinychat", "task cards for site about “release notes”". */
export const ruleScope = (condition: RuleCondition) =>
  `${TYPE_WORD[condition.type] ?? condition.type} cards for ${condition.project}${condition.ruleKey ? ` about “${keyWords(condition.ruleKey)}”` : ""}`;
/** "Answer “Approve” on review cards for tinychat." */
export const ruleSentence = (rule: Pick<FeedRule, "condition" | "action">) => `Answer “${rule.action.choiceLabel}” on ${ruleScope(rule.condition)}.`;

/**
 * Whether a card that says a rule answered it (`payload.autoApproval.ruleId`) names a rule of the same agent that was
 * active when the card was written, with the same choice, and whether that rule could really have answered the card it
 * names. False for a missing, unknown, revoked, expired, conflicting or not-yet-created rule: the Feed then marks the
 * card "Not matched to an active rule".
 *
 * Which card the rule answered:
 * - an update that names one (`autoApproval.cardId`, `revision`, `issuanceId`): that card, passed in as `named` once the
 *   Feed has found it. Not found, or not the card named: not matched.
 * - otherwise the card itself (the resolution revision of the answered card).
 * That card must be inside the rule's condition, pass the safety floor for the rule's choice, and still offer that
 * choice under the rule's label: the same checks the publisher makes before a rule answers (rulesFor).
 */
export function autoApprovalMatched(card: FeedCard, sourceId: string, views: readonly RuleView[], named?: FeedCard | null): boolean {
  const claim = card.payload?.autoApproval;
  const value = claim && typeof claim === "object" && !Array.isArray(claim) ? claim as Record<string, unknown> : undefined;
  const ruleId = typeof value?.ruleId === "string" ? value.ruleId : undefined;
  const at = Date.parse(card.createdAt);
  if (!value || !ruleId || !Number.isFinite(at)) return false;
  const view = views.find((candidate) => candidate.sourceId === sourceId && candidate.rule.id === ruleId);
  if (!view || view.status === "outside-floor") return false;
  if (!(Date.parse(view.rule.createdAt) <= at)) return false;
  if (view.rule.expiresAt !== null && !(Date.parse(view.rule.expiresAt) > at)) return false;
  if (view.rule.state === "revoked" && !(view.rule.revokedAt && Date.parse(view.rule.revokedAt) > at)) return false;
  if (value.choiceId !== undefined && value.choiceId !== view.rule.action.choiceId) return false;
  const answered = autoApprovedCard(card, value, named);
  return !!answered && ruleCouldAnswer(answered, view.rule);
}

/** The card an auto-approval claim says the rule answered: the named card, or the claiming card itself; else undefined. */
export function autoApprovedCard(card: FeedCard, claim: Record<string, unknown>, named?: FeedCard | null): FeedCard | undefined {
  if (claim.cardId === undefined && claim.revision === undefined && claim.issuanceId === undefined) return card;
  const ref = autoApprovalRef(claim);
  if (!ref || !named) return undefined;
  return named.cardId === ref.cardId && named.revision === ref.revision && named.issuanceId === ref.issuanceId ? named : undefined;
}

/** The card an update's auto-approval claim names, when it names one completely. */
export function autoApprovalRef(claim: unknown): Pick<FeedCard, "cardId" | "revision" | "issuanceId"> | undefined {
  const value = claim && typeof claim === "object" && !Array.isArray(claim) ? claim as Record<string, unknown> : undefined;
  if (!value || typeof value.cardId !== "string" || typeof value.issuanceId !== "string" || !Number.isInteger(value.revision)) return undefined;
  return { cardId: value.cardId, revision: value.revision as number, issuanceId: value.issuanceId };
}

/** The publisher's checks before a rule answers a card, without the clock: condition, floor, and the choice's label. */
function ruleCouldAnswer(card: FeedCard, rule: FeedRule): boolean {
  const condition = ruleConditionOf(card);
  return !!condition && sameCondition(rule.condition, condition)
    && ruleFloorRefusal(card, rule.action.choiceId) === undefined
    && card.choices?.find((choice) => choice.id === rule.action.choiceId)?.label === rule.action.choiceLabel;
}

/** The rule record the owner approves, written as a message on the suggestion's newest card. */
export function newRuleMessage(suggestion: RuleSuggestion, options: { untilRevoked: boolean; now: Date; id?: string; responseId?: string }): { message: NewFeedMessage; payload: FeedResponsePayload; rule: FeedRule } {
  const responseId = options.responseId ?? crypto.randomUUID();
  const createdAt = options.now.toISOString();
  const rule: FeedRule = {
    id: options.id ?? crypto.randomUUID(), condition: suggestion.condition, action: suggestion.action, createdAt,
    approvedByResponseId: responseId,
    expiresAt: options.untilRevoked ? null : new Date(options.now.getTime() + RULE_DEFAULT_DAYS * 86_400_000).toISOString(),
    state: "active",
  };
  const card = suggestion.anchor;
  return {
    rule,
    message: { responseId, cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId, kind: "message", createdAt,
      text: `Rule approved (${rule.id}): ${ruleSentence(rule)} ${rule.expiresAt ? `Until ${rule.expiresAt}.` : "Until revoked."}` },
    payload: { type: RULE_MESSAGE_TYPE, version: 1, data: { ...rule } as never },
  };
}

/** The revocation: the same rule, state "revoked", appended on a card of the same agent. */
export function revokeRuleMessage(rule: FeedRule, card: Pick<FeedCard, "cardId" | "revision" | "issuanceId">, now: Date, responseId: string = crypto.randomUUID()): { message: NewFeedMessage; payload: FeedResponsePayload } {
  const revokedAt = now.toISOString();
  return {
    message: { responseId, cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId, kind: "message", createdAt: revokedAt, text: `Rule revoked (${rule.id}): ${ruleSentence(rule)}` },
    payload: { type: RULE_MESSAGE_TYPE, version: 1, data: { ...rule, state: "revoked", revokedAt } as never },
  };
}

/** The owner's reason for an answer: a message on the answered card. */
export function reasonMessage(card: Pick<FeedCard, "cardId" | "revision" | "issuanceId">, chip: string, choiceId: string | undefined, now: Date, responseId: string = crypto.randomUUID()): { message: NewFeedMessage; payload: FeedResponsePayload } {
  return {
    message: { responseId, cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId, kind: "message", createdAt: now.toISOString(), text: `Why: ${chip}` },
    payload: { type: REASON_MESSAGE_TYPE, version: 1, data: { chip, ...(choiceId ? { choiceId } : {}) } },
  };
}

/** Suggestions the owner said "Not now" to, on this device. */
export function readDismissedSuggestions(): Set<string> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(DISMISSED_RULES_KEY) ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
  } catch { return new Set(); }
}
export function dismissSuggestion(key: string): Set<string> {
  const next = readDismissedSuggestions();
  next.add(key);
  try { window.localStorage.setItem(DISMISSED_RULES_KEY, JSON.stringify([...next].slice(-200))); } catch { /* private mode: dismissed for this visit */ }
  return next;
}
