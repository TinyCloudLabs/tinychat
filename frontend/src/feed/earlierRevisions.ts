import type { FeedCard } from "@tinycloud/sdk-services/feed";

/** Typed (a sitrep record or thread event), the same test as `feedLineage.isTypedPayload` and `ruleFloorRefusal`. */
const typed = (card: FeedCard) => card.payload?.sitrep !== undefined || card.payload?.sitrepThread !== undefined;

/**
 * The earlier revisions a loaded card carries (`HomeFeedEntry.earlierRevisions`): every stored revision below it,
 * except the ones nothing on Home can read.
 *
 * What reads them, and why a typed card's typed, reply-less revisions are unread:
 * - `feedLineage.lineageIndex`: a typed card is its own reply chain (`replyChain` returns `[entry]`, `answeredIn` is
 *   undefined), so its revisions never extend a chain or carry its answer.
 * - `plainConversation` (via `revisionsOf`): takes only `payload.replies` from a stored revision (it has no responses
 *   of its own), so a revision with no replies adds no line and moves no reply's time.
 * - `RulesPanel.namedCard`: finds the card an auto-approval names; a typed card is never answered by rule
 *   (`ruleFloorRefusal`), so a typed revision and a missing one both read as "not matched".
 *
 * A plain card keeps every revision: a typed revision below it is where its reply chain stops. On Sam's feed the typed
 * board's old revisions were 63% of the 9 MB local copy, and each load redacted every one of them.
 */
export function keptEarlierRevisions(card: FeedCard, revisions: readonly FeedCard[]): FeedCard[] {
  if (!typed(card)) return [...revisions];
  return revisions.filter((revision) => !typed(revision) || (Array.isArray(revision.payload?.replies) && revision.payload.replies.length > 0));
}
