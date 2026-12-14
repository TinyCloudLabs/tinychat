import type { FirstLookScore, RankableItem } from "./types";

/** The parts of a Feed card the ranker reads. */
export interface RankerCard {
  kind: string;
  createdAt: string;
  title: string;
  body: string;
  needsResponse: boolean;
  choices?: readonly unknown[];
  payload: Record<string, unknown>;
}

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** The agent named on the card, or the source that posted it: one source can carry many agents. */
export function rankerAgent(payload: Record<string, unknown>, sourceId: string): string {
  const agent = payload.agent;
  const job = agent && typeof agent === "object" ? text((agent as { job?: unknown }).job) : text(agent);
  return job ?? sourceId;
}

/** Facts the app works out with its own rules win over what the payload says. */
export interface RankerCardFacts {
  key: string;
  sourceId: string;
  needsResponse: boolean;
  agentLabel?: string;
  priority?: number;
  severity?: RankableItem["severity"];
  deadline?: string;
  expiresAt?: string;
  fromCourier?: boolean;
  unreadReply?: boolean;
  matchesWindowRule?: boolean;
  ruleScore?: number;
  firstLook?: FirstLookScore;
}

export function rankableItem(card: RankerCard, facts: RankerCardFacts): RankableItem {
  const { sourceId, fromCourier = false, ...rest } = facts;
  return {
    ...rest,
    agent: rankerAgent(card.payload, sourceId),
    cardType: text(card.payload.type) ?? card.kind,
    kind: card.kind,
    createdAt: card.createdAt,
    hasChoices: Boolean(card.choices?.length),
    hasDraft: card.payload.draft !== undefined,
    textLength: card.title.length + card.body.length,
    fromCourier,
  };
}
