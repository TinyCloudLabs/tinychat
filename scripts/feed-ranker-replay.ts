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
  rankableItem,
  replayRanker,
  replayVerdict,
  urgentTier,
  type BaselineOrder,
  type RankOutcome,
  type RankSession,
  type RankerCard,
} from "@tinyboilerplate/core/feed/ranker";
import { evaluateAdaptiveFeed } from "../frontend/src/feed/adaptive/engine";
import { parseCardDisplay, parseFeedPolicy } from "../frontend/src/feed/adaptive/parse";
import type { AdaptiveCardInput, FeedPolicyV1 } from "../frontend/src/feed/adaptive/types";
import { compareNeedsKeys } from "../frontend/src/feed/feedSort";

const VISIT_GAP_MS = 30 * 60_000;

interface Card extends RankerCard {
  cardId: string;
  urgency: number;
}
export type RevisionRow = [sequence: number, cardId: string, revision: number, issuanceId: string, cardJson: string];
export interface ReplayResponse {
  cardId: string;
  kind: string;
  createdAt: string;
}

const iso = (value: unknown) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined);

/** Rebuilds the visits: which cards were open when each began, and which the owner answered during it. */
export function buildVisits(rows: readonly RevisionRow[], responses: readonly ReplayResponse[], policy: FeedPolicyV1) {
  const revisions = new Map<string, { sequence: number; createdMs: number; card: Card }[]>();
  for (const [sequence, cardId, , , json] of rows) {
    const card = JSON.parse(json) as Card;
    const list = revisions.get(cardId) ?? [];
    list.push({ sequence, createdMs: Date.parse(card.createdAt), card });
    revisions.set(cardId, list);
  }
  const answeredAt = new Map<string, number>();
  for (const response of responses) {
    if (response.kind !== "answer") continue;
    const at = Date.parse(response.createdAt);
    answeredAt.set(response.cardId, Math.min(answeredAt.get(response.cardId) ?? Number.POSITIVE_INFINITY, at));
  }
  const groups: { cardId: string; atMs: number }[][] = [];
  for (const [cardId, atMs] of [...answeredAt].sort((a, b) => a[1] - b[1])) {
    const group = groups.at(-1);
    if (group && atMs - group.at(-1)!.atMs <= VISIT_GAP_MS) group.push({ cardId, atMs });
    else groups.push([{ cardId, atMs }]);
  }

  const liveOrders = new Map<RankSession, AdaptiveCardInput<string>[]>();
  const sessions = groups.map((group): RankSession => {
    const startMs = group[0]!.atMs - 1000;
    const inputs: AdaptiveCardInput<string>[] = [];
    const cards = new Map<string, Card>();
    for (const [cardId, list] of revisions) {
      const live = list.filter((revision) => revision.createdMs <= startMs).sort((a, b) => b.sequence - a.sequence)[0]?.card;
      if (!live || live.payload.resolution || live.payload.withdrawn || (answeredAt.get(cardId) ?? Infinity) <= startMs) continue;
      const expiresAt = iso(live.payload.expiresAt);
      if (expiresAt && Date.parse(expiresAt) <= startMs) continue;
      cards.set(cardId, live);
      inputs.push({
        key: cardId,
        sourceId: "feed",
        kind: live.kind,
        createdAt: live.createdAt,
        urgency: live.urgency,
        ...(typeof live.payload.priority === "number" ? { priority: live.payload.priority } : {}),
        needsResponse: live.needsResponse,
        seen: false,
        seenThisSession: false,
        display: parseCardDisplay(live.payload),
        item: cardId,
      });
    }
    // Quiet hours hold cards back; the owner answered these, so the replay looks at the order with them shown.
    const ranked = evaluateAdaptiveFeed(inputs, policy, startMs, { bypassQuiet: true });
    const byKey = new Map([...ranked.active, ...ranked.laterToday].map((entry) => [entry.key, entry]));
    const items = [...cards].map(([key, card]) => {
      const priority = card.payload.priority;
      const deadline = iso(card.payload.deadline);
      const expiresAt = iso(card.payload.expiresAt);
      return rankableItem(card, {
        key,
        sourceId: "feed",
        needsResponse: card.needsResponse,
        ...(typeof priority === "number" ? { priority } : {}),
        ...(deadline ? { deadline } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        matchesWindowRule: byKey.get(key)?.curated === true,
        ruleScore: byKey.get(key)?.score ?? 0,
      });
    });
    const outcomes: Record<string, RankOutcome> = {};
    for (const { cardId, atMs } of group) if (cards.has(cardId)) outcomes[cardId] = { gain: 1, atMs };
    const session: RankSession = { startMs, endMs: group.at(-1)!.atMs, windowId: ranked.activeWindow.id, items, outcomes };
    liveOrders.set(session, inputs);
    return session;
  });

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
