// What one round of learning produces: a model, and whether it may be used.
import {
  isUsableModel,
  rankItems,
  replayRanker,
  replayVerdict,
  trainRanker,
  type BaselineOrder,
  type RankSession,
  type RankerModelV1,
  type ReplayVerdict,
} from "@tinyboilerplate/core/feed/ranker";

export interface LearnedState {
  model: RankerModelV1 | null;
  /** Past visits replayed: the learned order against the rules' order. */
  verdict: ReplayVerdict;
  /** Outcomes known when this was learned. */
  outcomes: number;
  trainedAtMs: number;
}

/** "For you" as the rules alone order it. */
const rulesOrder: BaselineOrder = (session, keys) =>
  rankItems(
    session.items.filter((item) => keys.has(item.key)).map(({ firstLook: _unused, ...item }) => item),
    { nowMs: session.startMs, windowId: session.windowId },
    null,
  ).map((ranked) => ranked.key);

export const countOutcomes = (session: RankSession) => Object.keys(session.outcomes).length;

export function learn(sessions: readonly RankSession[], nowMs: number): LearnedState {
  return {
    model: trainRanker(sessions, nowMs),
    verdict: replayVerdict(replayRanker(sessions, { rules: rulesOrder }), "rules"),
    outcomes: sessions.reduce((sum, session) => sum + countOutcomes(session), 0),
    trainedAtMs: nowMs,
  };
}

/** A stored state this build can read, or null. */
export function parseLearnedState(value: unknown): LearnedState | null {
  const state = value as LearnedState | null;
  if (!state || typeof state !== "object" || !state.verdict || typeof state.verdict.passes !== "boolean") return null;
  if (![state.outcomes, state.trainedAtMs, state.verdict.visits].every(Number.isFinite)) return null;
  return state.model === null || isUsableModel(state.model) ? state : null;
}
