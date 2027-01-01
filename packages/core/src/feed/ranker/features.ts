import type { Affinities } from "./affinity";
import { RANK_TOPICS, type RankableItem } from "./types";

const HOUR_MS = 3_600_000;
const KINDS = ["decision", "ask", "update", "page", "incident"] as const;
const CARD_TYPES = ["spend", "publish", "send", "access", "alert"] as const;
const PRIORITIES = [2, 3, 4, 5] as const;

/** The model's inputs, in order. A stored model with another list is discarded, never reinterpreted. */
export const FEATURE_NAMES: readonly string[] = [
  "llm_score",
  "llm_missing",
  ...RANK_TOPICS.map((topic) => `topic_${topic}`),
  "needs_response",
  ...KINDS.map((kind) => `kind_${kind}`),
  ...CARD_TYPES.map((type) => `type_${type}`),
  ...PRIORITIES.map((priority) => `priority_${priority}`),
  "priority_unset",
  "has_choices",
  "has_draft",
  "text_length_log",
  "is_courier",
  "age_hours_log",
  "hours_to_deadline_inv",
  "hours_to_expiry_inv",
  "matches_window_rule",
  "agent_action_rate",
  "agent_response_speed",
  "card_type_action_rate",
  "window_agent_affinity",
];

const flag = (value: boolean | undefined) => (value ? 1 : 0);

function hoursUntilInverse(iso: string | undefined, nowMs: number): number {
  const at = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(at) ? 1 / (1 + Math.max(0, at - nowMs) / HOUR_MS) : 0;
}

export function featureVector(item: RankableItem, affinities: Affinities, nowMs: number): number[] {
  const created = Date.parse(item.createdAt);
  const ageHours = Number.isFinite(created) ? Math.max(0, nowMs - created) / HOUR_MS : 0;
  return [
    item.firstLook ? item.firstLook.score / 100 : 0.5,
    flag(!item.firstLook),
    ...RANK_TOPICS.map((topic) => flag(item.firstLook?.topic === topic)),
    flag(item.needsResponse),
    ...KINDS.map((kind) => flag(item.kind === kind)),
    ...CARD_TYPES.map((type) => flag(item.cardType === type)),
    ...PRIORITIES.map((priority) => flag(item.priority === priority)),
    flag(item.priority === undefined),
    flag(item.hasChoices),
    flag(item.hasDraft),
    Math.log1p(Math.max(0, item.textLength)),
    flag(item.fromCourier),
    Math.log1p(ageHours),
    hoursUntilInverse(item.deadline, nowMs),
    hoursUntilInverse(item.expiresAt, nowMs),
    flag(item.matchesWindowRule),
    affinities.agentRate,
    affinities.agentSpeed,
    affinities.cardTypeRate,
    affinities.windowAgentRate,
  ];
}
