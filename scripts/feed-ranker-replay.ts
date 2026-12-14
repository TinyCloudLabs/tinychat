#!/usr/bin/env bun
// Replays a Feed's own history through the "For you" ranker and prints totals only: no card text, names or ids.
//
//   bun scripts/feed-ranker-replay.ts --revisions revisions.jsonl --responses responses.json --policy policy.json \
//     --timezone America/New_York
//
// revisions.jsonl   one [sequence, cardId, revision, issuanceId, cardJson] row per line, every revision ever posted
// responses.json    [{ cardId, kind, createdAt }, …]
// policy.json       the owner's feed_policy (FeedPolicyV1)
//
// Everything is read from local files and nothing is written or sent. For each visit the script rebuilds the Feed as it
// stood one second before the owner's first answer, then compares the learned order with the rules the app uses today.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  meanOf,
  replayRanker,
  replayVerdict,
  urgentTier,
  type BaselineOrder,
} from "@tinyboilerplate/core/feed/ranker";
import { evaluateAdaptiveFeed } from "../frontend/src/feed/adaptive/engine";
import { parseFeedPolicy } from "../frontend/src/feed/adaptive/parse";
import type { AdaptiveCardInput, FeedPolicyV1 } from "../frontend/src/feed/adaptive/types";
import { compareNeedsKeys } from "../frontend/src/feed/feedSort";
import { rebuildVisits, type CardHistory, type VisitCard } from "../frontend/src/feed/ranker/visits";

export type RevisionRow = [sequence: number, cardId: string, revision: number, issuanceId: string, cardJson: string];
export interface ReplayResponse {
  cardId: string;
  kind: string;
  createdAt: string;
}

/** Rebuilds the visits: which cards were open when each began, and which the owner answered during it. */
export function buildVisits(rows: readonly RevisionRow[], responses: readonly ReplayResponse[], policy: FeedPolicyV1) {
  const history = new Map<string, CardHistory>();
  for (const [sequence, cardId, , , json] of rows) {
    const card = JSON.parse(json) as VisitCard;
    const known = history.get(cardId) ?? { key: cardId, sourceId: "feed", revisions: [], actions: [] };
    known.revisions.push({ sequence, createdMs: Date.parse(card.createdAt), card });
    history.set(cardId, known);
  }
  const answeredAt = new Map<string, number>();
  for (const response of responses) {
    if (response.kind !== "answer") continue;
    const at = Date.parse(response.createdAt);
    answeredAt.set(response.cardId, Math.min(answeredAt.get(response.cardId) ?? Number.POSITIVE_INFINITY, at));
  }
  for (const [key, atMs] of answeredAt) {
    // An answer to a card that is not in the export still marks a visit.
    const known = history.get(key) ?? { key, sourceId: "feed", revisions: [], actions: [] };
    history.set(key, { ...known, actions: [{ atMs, gain: 1 }], leftMs: atMs });
  }
  const visits = rebuildVisits([...history.values()], policy);
  const sessions = visits.map((visit) => visit.session);
  const liveOrders = new Map(visits.map((visit) => [visit.session, visit.inputs]));

  /** "For you" as it ships today. */
  const forYou: BaselineOrder = (session, keys) => {
    const ranked = evaluateAdaptiveFeed(liveOrders.get(session)!, policy, session.startMs, { bypassQuiet: true });
    return [...ranked.active, ...ranked.laterToday].map((entry) => entry.key).filter((key) => keys.has(key));
  };
  /** "Priority first" as it ships today. */
  const priorityFirst: BaselineOrder = (session, keys) => {
    const itemOf = new Map(session.items.map((item) => [item.key, item]));
    return liveOrders.get(session)!
      .filter((input) => keys.has(input.key))
      .sort((a, b) => compareNeedsKeys(sortKey(a), sortKey(b)))
      .map((input) => input.key);
    function sortKey(input: AdaptiveCardInput<string>) {
      const deadline = itemOf.get(input.key)?.deadline;
      return {
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(deadline ? { deadline } : {}),
        urgency: input.urgency,
        createdAt: input.createdAt,
        tieBreak: input.key,
      };
    }
  };
  return { sessions, baselines: { "Priority first": priorityFirst, "For you (rules)": forYou } };
}

/** 90% interval of the relative gain, resampling whole visits (fixed seed, so reruns agree). */
export function liftInterval(pairs: readonly (readonly [learned: number, base: number])[], rounds = 5000): [number, number] {
  let state = 4665;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const lifts = Array.from({ length: rounds }, () => {
    let learned = 0;
    let base = 0;
    for (let i = 0; i < pairs.length; i += 1) {
      const pair = pairs[Math.floor(random() * pairs.length)]!;
      learned += pair[0];
      base += pair[1];
    }
    return base > 0 ? learned / base - 1 : 0;
  }).sort((a, b) => a - b);
  return [lifts[Math.floor(rounds * 0.05)]!, lifts[Math.floor(rounds * 0.95)]!];
}

const percent = (value: number) => `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)}%`;

function main() {
  const { values } = parseArgs({
    options: {
      revisions: { type: "string" },
      responses: { type: "string" },
      policy: { type: "string" },
      timezone: { type: "string" },
    },
  });
  if (!values.revisions || !values.responses || !values.policy) {
    console.error("Usage: bun scripts/feed-ranker-replay.ts --revisions <jsonl> --responses <json> --policy <json> [--timezone <IANA name>]");
    process.exit(2);
  }
  const parsed = parseFeedPolicy(JSON.parse(readFileSync(values.policy, "utf8")));
  if (!parsed) throw new Error("The policy file is not a feed_policy this app can read.");
  const policy = { ...parsed, ...(values.timezone ? { timezone: values.timezone } : {}) };
  const rows = readFileSync(values.revisions, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as RevisionRow);
  const responses = JSON.parse(readFileSync(values.responses, "utf8")) as ReplayResponse[];

  const { sessions, baselines } = buildVisits(rows, responses, policy);
  const report = replayRanker(sessions, baselines);
  const { visits } = report;
  const urgentCards = sessions.reduce((sum, session) => sum + session.items.filter((item) => urgentTier(item, session.startMs)).length, 0);
  console.log(`Visits: ${sessions.length}, scored: ${visits.length}; urgent placements checked: ${urgentCards}`);
  console.log("\nvisit  cards  acted  learned-from  NDCG@5: learned  " + Object.keys(baselines).join("  "));
  visits.forEach((visit, index) => console.log([
    String(index + 1).padStart(5), String(visit.cards).padStart(5), String(visit.acted).padStart(5), String(visit.labeled).padStart(12),
    visit.learned.ndcg5.toFixed(3).padStart(15), ...Object.values(visit.baselines).map((metrics) => metrics.ndcg5.toFixed(3).padStart(14)),
  ].join("  ")));
  for (const scope of ["below the pinned top", "every card"] as const) {
    const full = scope === "every card";
    const learnedOf = (visit: (typeof visits)[number]) => (full ? visit.fullLearned : visit.learned);
    console.log(`\nMeans, ${scope}:            NDCG@5  NDCG@10  Recall@5  MRR`);
    const line = (name: string, pick: (visit: (typeof visits)[number]) => ReturnType<typeof learnedOf>) =>
      console.log(`  ${name.padEnd(28)} ${(["ndcg5", "ndcg10", "recall5", "mrr"] as const).map((metric) => meanOf(visits.map((visit) => pick(visit)[metric])).toFixed(3)).join("   ")}`);
    line("Learned", learnedOf);
    for (const name of Object.keys(baselines)) line(name, (visit) => (full ? visit.fullBaselines : visit.baselines)[name]!);
  }
  console.log(`\nBrier score: ${report.brier?.toFixed(3) ?? "no model"}; urgent cards moved down: ${report.urgentDemotions}`);
  for (const name of Object.keys(baselines)) {
    const verdict = replayVerdict(report, name);
    const [low, high] = liftInterval(visits.map((visit) => [visit.learned.ndcg5, visit.baselines[name]!.ndcg5]));
    console.log(`vs ${name}: top-5 lift ${percent(verdict.top5Lift)} (90% interval ${percent(low)} to ${percent(high)}), Recall@5 ${percent(verdict.recall5Change)} points, ${verdict.passes ? "PASS" : "NO PASS"}`);
  }
}

if (import.meta.main) main();
