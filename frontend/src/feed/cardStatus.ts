import type { SitrepProjection } from "@tinyboilerplate/core/feed/sitrep";
import type { HomeFeedEntry } from "./feedStoreTypes";
import { RESOLUTION_WORD, resolutionOf } from "./cardLifecycle";

/** The latest answer's handling, of the given phase, once its agent records it; an earlier answer's never counts. */
function latestHandling(entry: HomeFeedEntry, handling: "acknowledgement" | "outcome") {
  const record = entry.state[handling];
  const latest = entry.state.response;
  return !record || (latest && latest.kind !== "message" && latest.responseId !== record.responseId) ? undefined : record;
}

/** What came of the card's latest answer: Done or Failed once its agent reports it, Answered once it acknowledges it. */
function outcomeWord(entry: HomeFeedEntry): string | undefined {
  const outcome = latestHandling(entry, "outcome");
  if (outcome) return outcome.phase === "failed" ? "Failed" : "Done";
  return latestHandling(entry, "acknowledgement") ? "Answered" : undefined;
}

/**
 * One plain word for where a card stands, the same on the card and in the list: "Needs you", "Waiting on <agent>",
 * "Answered" (the agent acknowledged the answer), "Done", or the state it is in (Snoozed, Expired, Resolved, Superseded,
 * Closed, Not needed, Information). A closed ask says what came of it on the board: "Answered" or "Dropped". `typed` is a typed card's
 * projection; a plain card goes by its answer and its agent's report.
 */
export function cardStatus(entry: HomeFeedEntry, typed: SitrepProjection | undefined, now: number, agent: string): string {
  const snoozed = Date.parse(entry.view.snoozedUntil ?? "") > now;
  const payloadExpiresAt = typeof entry.state.card.payload?.expiresAt === "string"
    ? Date.parse(entry.state.card.payload.expiresAt)
    : Number.NaN;
  const payloadExpired = Number.isFinite(payloadExpiresAt) && payloadExpiresAt <= now;
  if (typed) {
    const recordStatus = typed.record && "status" in typed.record ? typed.record.status : undefined;
    if (typed.attention === "expired" || recordStatus === "expired") return "Expired";
    // A typed ask or task expires by its projection alone (its "never", snooze or deadline stand over the payload). For
    // other kinds, a payload expiry only ends a card still waiting on Sam: never one closed, snoozed, not needed or handled.
    const projectedKind = typed.record?.kind === "ask" || typed.record?.kind === "task";
    if (!projectedKind && payloadExpired && (typed.attention === "needs-action" || typed.attention === "information")) return "Expired";
    switch (typed.attention) {
      case "closed": {
        // The board's own outcome, not only this revision's answer: closing an ask publishes a new revision, and Sam's
        // answer stays with the revision he answered.
        const outcome = typed.record?.kind === "ask" ? typed.record.status : undefined;
        return outcome === "dropped" ? "Dropped" : typed.answer || outcome === "answered" ? "Answered" : "Closed";
      }
      case "snoozed": return "Snoozed";
      case "not-needed": return "Not needed";
      case "needs-action": return snoozed ? "Snoozed" : "Needs you";
      case "handled": return outcomeWord(entry) ?? `Waiting on ${agent}`;
      default: return "Information";
    }
  }
  // The agent's own word that the card is over (cardLifecycle.ts): Resolved, Superseded or Expired.
  const resolution = resolutionOf(entry.state.card);
  if (resolution) return RESOLUTION_WORD[resolution.state];
  // An answered card keeps its answer's word after its expiry passes: only an unanswered one expires.
  const answered = entry.state.card.needsResponse && Boolean(entry.state.response);
  if (payloadExpired && !answered) return "Expired";
  if (snoozed) return "Snoozed";
  if (!entry.state.card.needsResponse) return "Information";
  if (!entry.state.response) return "Needs you";
  return outcomeWord(entry) ?? `Waiting on ${agent}`;
}
