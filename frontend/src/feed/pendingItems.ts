import type { HomeFeedEntry } from "./feedStoreTypes";
import type { PendingInteraction } from "./PendingCard";

/**
 * A Pending row's bottom-left stamp: the latest of the card's interactions with a valid time (Posted, Read, Answered,
 * Acknowledged, Done or Failed). `answered` is the revision that carries the owner's answer (the card itself when the
 * answer is on it). Of equal times the later step wins; with no valid time at all, "Posted".
 */
export function lastInteractionOf(entry: HomeFeedEntry, answered: HomeFeedEntry = entry): PendingInteraction {
  const candidates: PendingInteraction[] = [{ verb: "Posted", at: entry.state.card.createdAt }];
  if (entry.view.seenAt) candidates.push({ verb: "Read", at: entry.view.seenAt });
  if (answered.state.response?.createdAt) candidates.push({ verb: "Answered", at: answered.state.response.createdAt });
  if (answered.state.acknowledgement?.createdAt) candidates.push({ verb: "Acknowledged", at: answered.state.acknowledgement.createdAt });
  if (answered.state.outcome?.createdAt) {
    candidates.push({ verb: answered.state.outcome.phase === "failed" ? "Failed" : "Done", at: answered.state.outcome.createdAt });
  }
  return candidates.reduce((latest, candidate) => {
    const latestMs = Date.parse(latest.at);
    const candidateMs = Date.parse(candidate.at);
    return Number.isFinite(candidateMs) && (!Number.isFinite(latestMs) || candidateMs >= latestMs) ? candidate : latest;
  });
}
