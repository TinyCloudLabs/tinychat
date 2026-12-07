import type { FeedCard } from "@tinycloud/sdk-services/feed";
import { parseCardDisplay } from "./adaptive/parse";

/**
 * When a card reached the Feed: its `createdAt`, or, while the adaptive scheduling gate is on (`scheduling`), the later
 * of that and its `display.notBefore` (an agent may publish this morning's digest last night, for 05:30). NaN when
 * still scheduled for later (it is not on the Feed yet) or when the card has no valid time.
 */
export function arrivalMs(card: Pick<FeedCard, "createdAt" | "payload">, clock: number, scheduling: boolean): number {
  const created = Date.parse(card.createdAt);
  if (!scheduling) return created;
  const notBefore = Date.parse(parseCardDisplay(card.payload)?.notBefore ?? "");
  if (!Number.isFinite(notBefore)) return created;
  if (notBefore > clock) return Number.NaN;
  return Number.isFinite(created) ? Math.max(created, notBefore) : notBefore;
}

/**
 * The header's "N updates today": cards `counts` lets in (nothing to answer, not expired) that reached the Feed on the
 * clock's calendar day, in this device's time zone.
 */
export function updatesToday<T extends { state: { card: Pick<FeedCard, "createdAt" | "payload"> } }>(
  entries: readonly T[], clock: number, scheduling: boolean, counts: (entry: T) => boolean,
): number {
  const day = new Date(clock).toDateString();
  let count = 0;
  for (const entry of entries) {
    if (!counts(entry)) continue;
    const at = arrivalMs(entry.state.card, clock, scheduling);
    if (Number.isFinite(at) && new Date(at).toDateString() === day) count += 1;
  }
  return count;
}
