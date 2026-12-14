import { AffinityState, type Affinities } from "./affinity";
import { FEATURE_NAMES, featureVector } from "./features";
import { contributions, predict } from "./logistic";
import type { RankableItem, RankerModelV1, RelevanceContext } from "./types";
import { compareUrgent, shortName, urgentReason, urgentTier, type UrgentTier } from "./urgent";

/** The owner's own rule for this part of the day adds this much to a score of 0..1. */
const WINDOW_RULE_BONUS = 0.1;
export const REASON_MAX_LENGTH = 60;

/** How much the learned part counts: nothing under 20 labelled cards, then growing to at most 85%. */
export function learnedShare(labeled: number): number {
  return Math.min(0.85, Math.max(0, (labeled - 20) / 80));
}

export interface RankedItem {
  key: string;
  /** Set when the card is pinned on top; its score does not move it. */
  urgent: UrgentTier | null;
  score: number;
  /**
   * "Why it's here": plain words, at most 60 characters, never a number from the model. Absent when there is nothing to
   * say that the card does not show itself, such as who posted it or that it needs an answer.
   */
  reason?: string;
}

const CARD_TYPE_WORDS: Record<string, string> = {
  spend: "spending approvals",
  publish: "things to publish",
  send: "messages to send",
  access: "access requests",
  rule: "rule changes",
  ship: "things to ship",
  do: "tasks",
  review: "reviews",
  direction: "direction questions",
  answer: "questions",
  news: "news",
  alert: "alerts",
};

const nameOf = (item: RankableItem) => shortName(item.agentLabel ?? item.agent);
const fit = (text: string) => (text.length <= REASON_MAX_LENGTH ? text : `${text.slice(0, REASON_MAX_LENGTH - 1).trimEnd()}…`);

function learnedReason(item: RankableItem, model: RankerModelV1, x: readonly number[], affinities: Affinities): string | undefined {
  const pushes = contributions(model, x);
  const push = (name: string) => pushes[FEATURE_NAMES.indexOf(name)] ?? 0;
  const candidates: [number, string][] = [
    [push("agent_action_rate"), `You often answer ${nameOf(item)}`],
    [push("window_agent_affinity"), `You often answer ${nameOf(item)} at this time`],
  ];
  const words = CARD_TYPE_WORDS[item.cardType];
  if (words) candidates.push([push("card_type_action_rate"), `You often act on ${words}`]);
  // "Often" has to be true of the owner's history, not only of the model's arithmetic.
  const rates = [affinities.agentRate, affinities.windowAgentRate, affinities.cardTypeRate];
  const best = candidates.map(([value, text], index) => ({ value, text, rate: rates[index]! }))
    .filter(({ value, rate }) => value > 0 && rate >= 0.5)
    .sort((a, b) => b.value - a.value)[0];
  return best?.text;
}

/**
 * Orders one section of "For you". Urgent cards come first in a fixed order; the rest follow by score. Without a first
 * look at a card its place among the owner's own rules stands in, and without a model the rules decide alone.
 */
export function rankItems(items: readonly RankableItem[], context: RelevanceContext, model: RankerModelV1 | null): RankedItem[] {
  const { nowMs, windowId } = context;
  const pinned: { item: RankableItem; tier: UrgentTier }[] = [];
  const rest: RankableItem[] = [];
  for (const item of items) {
    const tier = urgentTier(item, nowMs);
    if (tier) pinned.push({ item, tier });
    else rest.push(item);
  }
  pinned.sort(compareUrgent);

  const ruleScores = rest.map((item) => item.ruleScore ?? 0);
  const low = Math.min(...ruleScores);
  const spread = Math.max(...ruleScores) - low;
  const share = model ? learnedShare(model.labeled) : 0;
  const affinity = model ? AffinityState.from(model.affinity) : null;
  const scored = rest.map((item, index) => {
    const base = item.firstLook ? item.firstLook.score / 100 : spread > 0 ? (ruleScores[index]! - low) / spread : 0.5;
    let score = base;
    let learned: string | undefined;
    if (model && affinity && share > 0) {
      const affinities = affinity.read({ agent: item.agent, cardType: item.cardType, windowId }, nowMs);
      const x = featureVector(item, affinities, nowMs);
      score = (1 - share) * base + share * predict(model, x);
      learned = learnedReason(item, model, x, affinities);
    }
    // The rules' own score already counts this; a first look does not.
    if (item.firstLook && item.matchesWindowRule) score += WINDOW_RULE_BONUS;
    const reason = item.firstLook?.why || learned;
    return { item, score, ruleScore: ruleScores[index]!, ...(reason ? { reason: fit(reason) } : {}) };
  });
  // Ties fall back to the rules' own order: their score, then the newest card.
  const createdMs = (item: RankableItem) => Date.parse(item.createdAt) || 0;
  scored.sort((a, b) => b.score - a.score || b.ruleScore - a.ruleScore || createdMs(b.item) - createdMs(a.item) || a.item.key.localeCompare(b.item.key));

  return [
    ...pinned.map(({ item, tier }) => ({ key: item.key, urgent: tier, score: 1, reason: fit(urgentReason(item, tier)) })),
    ...scored.map(({ item, score, reason }) => ({ key: item.key, urgent: null, score, ...(reason ? { reason } : {}) })),
  ];
}
