// Replays past visits in order and asks, for each: with only what was known before it, would the learned order have put
// the cards the owner acted on nearer the top than the rules did?
import { AffinityState } from "./affinity";
import { featureVector } from "./features";
import { predict } from "./logistic";
import { rankItems } from "./score";
import { trainRanker } from "./train";
import type { RankSession } from "./types";
import { urgentTier } from "./urgent";

export interface RankMetrics {
  ndcg5: number;
  ndcg10: number;
  /** Cards acted on that made the top 5, out of as many as could fit there. */
  recall5: number;
  /** 1 / place of the first card acted on. */
  mrr: number;
}

const dcg = (gains: readonly number[], depth: number) =>
  gains.slice(0, depth).reduce((sum, gain, index) => sum + (2 ** gain - 1) / Math.log2(index + 2), 0);

/** `gains` in shown order: 1 acted on, 0.5 opened, 0 left alone. Needs at least one gain above 0. */
export function rankMetrics(gains: readonly number[]): RankMetrics {
  const ideal = [...gains].sort((a, b) => b - a);
  const acted = gains.filter((gain) => gain > 0).length;
  const first = gains.findIndex((gain) => gain > 0);
  return {
    ndcg5: dcg(gains, 5) / dcg(ideal, 5),
    ndcg10: dcg(gains, 10) / dcg(ideal, 10),
    recall5: gains.slice(0, 5).filter((gain) => gain > 0).length / Math.min(5, acted),
    mrr: first < 0 ? 0 : 1 / (first + 1),
  };
}

/** The order a baseline shows one section in, as item keys. */
export type BaselineOrder = (session: RankSession, keys: ReadonlySet<string>) => string[];

export interface ReplayVisit {
  startMs: number;
  /** Cards below the pinned top, and how many of them the owner acted on. */
  cards: number;
  acted: number;
  labeled: number;
  learned: RankMetrics;
  baselines: Record<string, RankMetrics>;
  /** The same over every card, pinned ones included. */
  fullLearned: RankMetrics;
  fullBaselines: Record<string, RankMetrics>;
}

export interface ReplayReport {
  visits: ReplayVisit[];
  /** Urgent cards the learned order put below a card that is not urgent, in the same section. */
  urgentDemotions: number;
  /** Mean squared error of the learned chance that a card is acted on; null when no visit had a model. */
  brier: number | null;
}

/**
 * Both orders keep the Feed's sections: cards that need the owner, then updates. A visit counts when it had at least
 * three cards below the pinned top, some of them acted on and some not.
 */
export function replayRanker(sessions: readonly RankSession[], baselines: Record<string, BaselineOrder>): ReplayReport {
  const ordered = [...sessions].sort((a, b) => a.startMs - b.startMs);
  const visits: ReplayVisit[] = [];
  let urgentDemotions = 0;
  let squared = 0;
  let predictions = 0;
  for (const session of ordered) {
    const { startMs, windowId } = session;
    const model = trainRanker(ordered.filter((other) => other.startMs < startMs), startMs);
    const gainOf = (key: string) => session.outcomes[key]?.gain ?? 0;
    const urgent = new Set(session.items.filter((item) => urgentTier(item, startMs) !== null).map((item) => item.key));
    const sections = [true, false].map((needs) => session.items.filter((item) => item.needsResponse === needs));

    const learned = sections.flatMap((section) => {
      const keys = rankItems(section, { nowMs: startMs, windowId }, model).map((ranked) => ranked.key);
      const firstOther = keys.findIndex((key) => !urgent.has(key));
      if (firstOther >= 0) urgentDemotions += keys.slice(firstOther).filter((key) => urgent.has(key)).length;
      return keys;
    });

    const rest = session.items.filter((item) => !urgent.has(item.key));
    const acted = rest.filter((item) => gainOf(item.key) > 0).length;
    if (rest.length < 3 || acted === 0 || acted === rest.length) continue;

    if (model) {
      const affinity = AffinityState.from(model.affinity);
      for (const item of rest) {
        const x = featureVector(item, affinity.read({ agent: item.agent, cardType: item.cardType, windowId }, startMs), startMs);
        squared += (predict(model, x) - gainOf(item.key)) ** 2;
        predictions += 1;
      }
    }
    const measure = (keys: readonly string[]) => rankMetrics(keys.filter((key) => !urgent.has(key)).map(gainOf));
    const measureFull = (keys: readonly string[]) => rankMetrics(keys.map(gainOf));
    const orders = Object.entries(baselines).map(([name, order]) =>
      [name, sections.flatMap((section) => order(session, new Set(section.map((item) => item.key))))] as const);
    visits.push({
      startMs,
      cards: rest.length,
      acted,
      labeled: model?.labeled ?? 0,
      learned: measure(learned),
      baselines: Object.fromEntries(orders.map(([name, keys]) => [name, measure(keys)])),
      fullLearned: measureFull(learned),
      fullBaselines: Object.fromEntries(orders.map(([name, keys]) => [name, measureFull(keys)])),
    });
  }
  return { visits, urgentDemotions, brier: predictions ? squared / predictions : null };
}

export const meanOf = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);

/** The learned order needs this much more NDCG@5 than the baseline, as a share of the baseline's. */
export const REQUIRED_TOP5_LIFT = 0.05;
/** Fewer visits than this cannot turn the learned order on: over a handful, a 5% difference comes and goes by chance. */
export const REQUIRED_VISITS = 20;

export interface ReplayVerdict {
  passes: boolean;
  visits: number;
  /** Relative NDCG@5 gain over the baseline, below the pinned top. */
  top5Lift: number;
  recall5Change: number;
  urgentDemotions: number;
}

/** Whether the learned order earned its place over one baseline. Anything short of every condition keeps the rules. */
export function replayVerdict(report: ReplayReport, baseline: string): ReplayVerdict {
  const base = meanOf(report.visits.map((visit) => visit.baselines[baseline]!.ndcg5));
  const learned = meanOf(report.visits.map((visit) => visit.learned.ndcg5));
  const recall5Change = meanOf(report.visits.map((visit) => visit.learned.recall5 - visit.baselines[baseline]!.recall5));
  // A baseline that never put an acted-on card in its top 5 still needs a finite number to compare with.
  const top5Lift = learned / Math.max(base, 0.01) - 1;
  return {
    passes: report.visits.length >= REQUIRED_VISITS && top5Lift >= REQUIRED_TOP5_LIFT && recall5Change >= -1e-9 && report.urgentDemotions === 0,
    visits: report.visits.length,
    top5Lift,
    recall5Change,
    urgentDemotions: report.urgentDemotions,
  };
}
