import type { AffinitySnapshot } from "./affinity";

// Shared types of the "For you" ranker. Pure data: no storage, no network, no DOM, so the same code runs in the app, in
// its training worker and in the offline replay (scripts/feed-ranker-replay.ts).

/** The plain topics a first-look score can name. */
export const RANK_TOPICS = ["deploy", "decision", "spend", "security", "status", "research", "personal"] as const;
export type RankTopic = (typeof RANK_TOPICS)[number];

/** A first-look score for one card revision, made once by the owner's private chat model. */
export interface FirstLookScore {
  /** 0..100: how likely the owner is to want this card now. */
  score: number;
  topic: RankTopic;
  /** Plain words, at most 60 characters. */
  why?: string;
}

/** One item the ranker can order. It carries facts about a card, never the card's text. */
export interface RankableItem {
  key: string;
  /** Who posted it: an agent's name or source id. Learned rates are kept per agent. */
  agent: string;
  /** The name the owner sees for that agent, for the reason line only. */
  agentLabel?: string;
  /** What the card asks for ("ship", "spend", "news"…). Learned rates are kept per type. */
  cardType: string;
  /** "decision", "ask", "update", "page", "incident". */
  kind: string;
  createdAt: string;
  /** 0 (highest) to 5. */
  priority?: number;
  severity?: "sev1" | "sev2" | "sev3";
  deadline?: string;
  expiresAt?: string;
  needsResponse: boolean;
  hasChoices: boolean;
  hasDraft: boolean;
  textLength: number;
  fromCourier: boolean;
  /** An agent replied to the owner's comment or answer, and the owner has not seen the reply. */
  unreadReply?: boolean;
  /** The owner's own feed rules name this card for the current part of the day. */
  matchesWindowRule?: boolean;
  /** Score the owner's feed rules gave the card; higher shows first. */
  ruleScore?: number;
  firstLook?: FirstLookScore;
}

/** Where and when a list is being ordered. */
export interface RelevanceContext {
  nowMs: number;
  /** The part of the day ("morning", "workday"…). Learned rates are also kept per agent and part of the day. */
  windowId: string;
}

/** What the owner did with one item of a session. */
export interface RankOutcome {
  /** 1 answered or commented, 0.5 opened. Absent from the session's outcomes: left alone. */
  gain: 1 | 0.5;
  /** When the owner acted. */
  atMs: number;
}

/** One visit: the items that were open, and what the owner did with them. */
export interface RankSession {
  startMs: number;
  endMs: number;
  windowId: string;
  items: RankableItem[];
  outcomes: Record<string, RankOutcome>;
}

export interface RankerModelV1 {
  version: 1;
  features: readonly string[];
  weights: number[];
  bias: number;
  means: number[];
  scales: number[];
  /** Learned rates as of `trainedAtMs`. */
  affinity: AffinitySnapshot;
  /** Distinct cards with a known outcome that the model learned from. */
  labeled: number;
  trainedAtMs: number;
}
