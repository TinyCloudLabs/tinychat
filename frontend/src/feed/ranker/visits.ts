// Turns a Feed's history into visits: which cards were open each time the owner sat down with the Feed, and which of
// them the owner acted on. The app learns from these, and scripts/feed-ranker-replay.ts replays the same ones.
import { rankableItem, type FirstLookScore, type RankOutcome, type RankSession, type RankerCard } from "@tinyboilerplate/core/feed/ranker";
import { evaluateAdaptiveFeed } from "../adaptive/engine";
import { parseCardDisplay } from "../adaptive/parse";
import type { AdaptiveCardInput, FeedPolicyV1 } from "../adaptive/types";

/** This long without an action ends a visit. */
export const VISIT_GAP_MS = 30 * 60_000;

export interface VisitCard extends RankerCard {
  urgency: number;
}

export interface CardHistory {
  key: string;
  sourceId: string;
  revisions: { sequence: number; createdMs: number; card: VisitCard }[];
  /** What the owner did: 1 answered or commented, 0.5 acknowledged. */
  actions: { atMs: number; gain: 1 | 0.5 }[];
  /** When the owner's answer, drop or acknowledgement took the card out of the Feed. */
  leftMs?: number;
}

export interface Visit {
  session: RankSession;
  /** The same cards as the owner's feed rules read them. */
  inputs: AdaptiveCardInput<string>[];
}

const iso = (value: unknown) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined);

/** A visit starts one second before its first action, so nothing the owner did in it is known at its start. */
export function rebuildVisits(
  history: readonly CardHistory[],
  policy: FeedPolicyV1,
  firstLookAt: (key: string, card: VisitCard, startMs: number) => FirstLookScore | undefined = () => undefined,
): Visit[] {
  const groups: { key: string; atMs: number; gain: 1 | 0.5 }[][] = [];
  const actions = history.flatMap(({ key, actions: own }) => own.map((action) => ({ key, ...action }))).sort((a, b) => a.atMs - b.atMs);
  for (const action of actions) {
    const group = groups.at(-1);
    if (group && action.atMs - group.at(-1)!.atMs <= VISIT_GAP_MS) group.push(action);
    else groups.push([action]);
  }

  return groups.map((group): Visit => {
    const startMs = group[0]!.atMs - 1000;
    const inputs: AdaptiveCardInput<string>[] = [];
    const live = new Map<string, { card: VisitCard; sourceId: string }>();
    for (const { key, sourceId, revisions, leftMs } of history) {
      if ((leftMs ?? Number.POSITIVE_INFINITY) <= startMs) continue;
      const card = revisions.filter((revision) => revision.createdMs <= startMs).sort((a, b) => b.sequence - a.sequence)[0]?.card;
      if (!card || card.payload.resolution || card.payload.withdrawn) continue;
      const expiresAt = iso(card.payload.expiresAt);
      if (expiresAt && Date.parse(expiresAt) <= startMs) continue;
      live.set(key, { card, sourceId });
      inputs.push({
        key,
        sourceId,
        kind: card.kind,
        createdAt: card.createdAt,
        urgency: card.urgency,
        ...(typeof card.payload.priority === "number" ? { priority: card.payload.priority } : {}),
        needsResponse: card.needsResponse,
        seen: false,
        seenThisSession: false,
        display: parseCardDisplay(card.payload),
        item: key,
      });
    }
    // Quiet hours hold cards back; the owner acted on these, so the order is worked out with them shown.
    const ranked = evaluateAdaptiveFeed(inputs, policy, startMs, { bypassQuiet: true });
    const byKey = new Map([...ranked.active, ...ranked.laterToday].map((entry) => [entry.key, entry]));
    const items = [...live].map(([key, { card, sourceId }]) => {
      const { priority } = card.payload;
      const deadline = iso(card.payload.deadline);
      const expiresAt = iso(card.payload.expiresAt);
      const firstLook = firstLookAt(key, card, startMs);
      return rankableItem(card, {
        key,
        sourceId,
        needsResponse: card.needsResponse,
        ...(typeof priority === "number" ? { priority } : {}),
        ...(deadline ? { deadline } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        matchesWindowRule: byKey.get(key)?.curated === true,
        ruleScore: byKey.get(key)?.score ?? 0,
        ...(firstLook ? { firstLook } : {}),
      });
    });
    const outcomes: Record<string, RankOutcome> = {};
    for (const { key, atMs, gain } of group) {
      if (live.has(key) && gain > (outcomes[key]?.gain ?? 0)) outcomes[key] = { gain, atMs };
    }
    return { session: { startMs, endMs: group.at(-1)!.atMs, windowId: ranked.activeWindow.id, items, outcomes }, inputs };
  });
}
