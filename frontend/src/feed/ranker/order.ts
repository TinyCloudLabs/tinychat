// The learned order, applied to the cards the owner's rules already chose to show. It never adds, hides or holds a
// card, and never changes what the rules call urgent: quiet hours, limits and sections stay as the rules set them.
import { rankItems, REASON_MAX_LENGTH, type RankableItem } from "@tinyboilerplate/core/feed/ranker";
import type { RankedAdaptiveItem } from "../adaptive/types";
import type { LearnedState } from "./learn";

/** A card in its order, with "Why it's here": a line only when it says something the card does not show itself. */
export type PlacedItem<T> = RankedAdaptiveItem<T> & { why?: string };

/** "Why it's here" while the rules decide: what is urgent, or the window rule that put the card there. */
export function ruleWhy({ reason, urgent, slotId }: Pick<RankedAdaptiveItem, "reason" | "urgent" | "slotId">): string | undefined {
  if (!urgent && !slotId) return undefined;
  // "Urgent · U3" names an internal level; P0, P1 and sev1 are words the card itself shows.
  const text = urgent ? reason.replace(/ · U\d+$/, "") : reason;
  return text.length <= REASON_MAX_LENGTH ? text : `${text.slice(0, REASON_MAX_LENGTH - 1).trimEnd()}…`;
}

export const placedByRules = <T>(active: readonly RankedAdaptiveItem<T>[]): PlacedItem<T>[] =>
  active.map((ranked) => ({ ...ranked, why: ruleWhy(ranked) }));

export function orderByLearned<T>(
  active: readonly RankedAdaptiveItem<T>[],
  factsOf: (ranked: RankedAdaptiveItem<T>) => RankableItem,
  state: LearnedState,
  at: { nowMs: number; windowId: string },
): PlacedItem<T>[] {
  const byKey = new Map(active.map((ranked) => [ranked.key, ranked]));
  const ordered = rankItems(active.map(factsOf), at, state.model).map(({ key, urgent, reason }) => {
    const ranked = byKey.get(key)!;
    const pinned = urgent !== null;
    // What the owner's own rules call urgent keeps the rule's reason.
    return { pinned, placed: { ...ranked, why: pinned || !ranked.urgent ? reason ?? ruleWhy(ranked) : ruleWhy(ranked) } };
  });
  // Pinned cards lead, then what the rules call urgent, then the learned order. A pin only places a card: `urgent`
  // stays the rules' own word, which also decides whether a window's updates may stand above Needs you.
  return [
    ...ordered.filter(({ pinned }) => pinned),
    ...ordered.filter(({ pinned, placed }) => !pinned && placed.urgent),
    ...ordered.filter(({ pinned, placed }) => !pinned && !placed.urgent),
  ].map(({ placed }) => placed);
}
