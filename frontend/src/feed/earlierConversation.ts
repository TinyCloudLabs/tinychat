import { expiryOf, isClosed, ownerThreadResponseKey, parseSitrepCardPayload, stateFor, type BoardRecord } from "@tinyboilerplate/core/feed/sitrep";
import type { FeedCard } from "@tinycloud/sdk-services/feed";
import { lifecycleOver } from "./cardLifecycle";
import { compareConversationTime, plainConversation, type ConversationLine } from "./CardConversation";
import { courierMessage, isCourierPublisher } from "./feedData";
import type { HomeFeedEntry } from "./feedStoreTypes";
import { typedConversation } from "./HomeCardThread";
import { ownerClosure } from "./ownerActions";
import { redactedCard } from "./redactedCard";
import { isReplyOnlyRevision, storedRevisionEntry } from "./replyOnlyRevision";

function ended(card: FeedCard, entry: HomeFeedEntry | undefined, record: BoardRecord | undefined, at: number) {
  const owner = entry?.owner;
  const state = owner && record && stateFor(owner.states, record.kind, record.id);
  return !!entry?.state.response || !!ownerClosure(entry?.responses ?? []) || !!lifecycleOver(card, at)
    || !!owner?.answers.length || !!owner?.claimDecisions.length || !!state?.doneAt || !!state?.dismissedAt
    || !!record && (isClosed(record) || (record.kind === "ask" || record.kind === "task"
      ? (expiryOf(record, state) ?? Infinity) <= at : "expiresAt" in record && Date.parse(record.expiresAt ?? "") <= at));
}

/** Only the live issuance gets a transcript. Walk back by SQLite publication sequence, not revision or authored time. */
export function projectConversation(entry: HomeFeedEntry, versions: readonly FeedCard[], sequence: ReadonlyMap<FeedCard, number>,
  lookup: (card: FeedCard) => HomeFeedEntry | undefined, now: number) {
  const { source, state: { card: current } } = entry;
  const courier = isCourierPublisher(source);
  const currentRecord = parseSitrepCardPayload(current.payload?.sitrep, { courier })?.record;
  if (ended(current, entry, currentRecord, now)) return;
  const ordered = versions.slice().sort((a, b) => sequence.get(a)! - sequence.get(b)!);
  let first = ordered.length - 1;
  for (; first > 0; first--) {
    const card = ordered[first - 1]!;
    const record = parseSitrepCardPayload(card.payload?.sitrep, { courier })?.record;
    if (ended(card, lookup(card), record, Date.parse(ordered[first]!.createdAt))) break;
  }
  // Replies added without re-asking still belong to the issuance that ended.
  while (first > 0 && first < ordered.length
    && isReplyOnlyRevision(storedRevisionEntry(source, ordered[first - 1]!), storedRevisionEntry(source, ordered[first]!))) first++;
  if (first === ordered.length) return;
  const words = new Map<string, ConversationLine>();
  const publishedReplyKeys = new Set<string>();
  for (let i = 0; i < ordered.length - 1; i++) {
    const card = ordered[i]!;
    const loaded = i >= first ? lookup(card) : undefined;
    // A reply published separately on a closed issuance may be echoed inline in this episode.
    if (i < first && currentRecord) {
      const owner = lookup(card)?.owner;
      if (owner?.threadOrigins) for (const message of owner.threads) {
        if (message.side !== "officer" || message.kind !== currentRecord.kind || message.id !== currentRecord.id) continue;
        const origin = owner.threadOrigins[ownerThreadResponseKey(message)];
        if (origin?.kind === "agent-output" && origin.sourceId === source.sourceId) publishedReplyKeys.add(`agent:${message.messageId}`);
      }
    }
    if (!loaded && !Array.isArray(card.payload?.replies)) continue;
    const version = loaded ?? storedRevisionEntry(source, redactedCard(card, !!courierMessage(source, card.payload)));
    // A copy belongs to its first publication, including one before the current conversation.
    const plain = plainConversation(version, [], true).filter((line) => line.mine || (!publishedReplyKeys.has(line.key) && publishedReplyKeys.add(line.key)));
    if (i < first) continue;
    const record = loaded?.owner && parseSitrepCardPayload(card.payload?.sitrep, { courier })?.record;
    const lines = record && loaded?.owner
      ? [...typedConversation(version, record, loaded.owner, now, record.from, true, true).lines, ...plain.filter((line) => !line.mine)] : plain;
    for (const line of lines) if (!words.has(line.key)) words.set(line.key, line.mine && !line.noResend ? { ...line, noResend: true } : line);
  }
  entry.earlierConversation = [...words.values()].sort(compareConversationTime);
  if (publishedReplyKeys.size && Array.isArray(current.payload?.replies)) {
    const copies = plainConversation(entry, [], true).filter((line) => !line.mine && publishedReplyKeys.has(line.key)).map((line) => line.key);
    if (copies.length) entry.copiedInlineReplyKeys = copies;
  }
}
