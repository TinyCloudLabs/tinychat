import type { HomeFeedEntry } from "./feedStoreTypes";
import { isReplyOnlyRevision, isReportedAnswerRevision, storedRevisionEntry } from "./replyOnlyRevision";

/**
 * A Home card's identity and lineage, computed once per snapshot instead of per render, click or scroll:
 * `entryKey` (one issuance), revisions per (sourceId, cardId), reply-only chains, and the lineage key a card keeps
 * across revisions that only gained agent replies.
 */

// Entries are replaced, never edited in place, so a card's key is computed once per entry object: sorting, Set
// lookups and the stream's derived lists call it many times per render on every card.
const entryKeys = new WeakMap<HomeFeedEntry, string>();
export function entryKey(entry: HomeFeedEntry): string {
  const cached = entryKeys.get(entry);
  if (cached !== undefined) return cached;
  const card = entry.state.card;
  const key = JSON.stringify([entry.source.sourceId, card.cardId, card.revision, card.issuanceId]);
  entryKeys.set(entry, key);
  return key;
}

export function isTypedPayload(entry: HomeFeedEntry): boolean {
  return entry.state.card.payload?.sitrep !== undefined || entry.state.card.payload?.sitrepThread !== undefined;
}

/**
 * The newest revision of each lineage, by lineage key: one pass, so opening a post's page is a Map lookup instead of a
 * scan of every card against every other card (O(n²)). Of equal newest revisions the first in `entries` order wins.
 */
export function newestByLineage(entries: readonly HomeFeedEntry[], lineageKey: (entry: HomeFeedEntry) => string): Map<string, HomeFeedEntry> {
  const newest = new Map<string, HomeFeedEntry>();
  for (const entry of entries) {
    const lineage = lineageKey(entry);
    const current = newest.get(lineage);
    if (!current || entry.state.card.revision > current.state.card.revision) newest.set(lineage, entry);
  }
  return newest;
}

export interface LineageIndex {
  /** Every known revision of the entry's card, oldest first (stored earlier revisions included). */
  revisionsOf: (entry: HomeFeedEntry) => HomeFeedEntry[];
  /**
   * The entry and the revisions before it that only added agent replies, or only closed the card as answered elsewhere,
   * oldest first. A typed card is its own chain.
   */
  replyChain: (entry: HomeFeedEntry) => HomeFeedEntry[];
  /** The key of the chain's first revision: the same for a card along its chain. */
  lineageKey: (entry: HomeFeedEntry) => string;
  /** The newest revision of a plain card's chain that carries the owner's answer. */
  answeredIn: (entry: HomeFeedEntry) => HomeFeedEntry | undefined;
}

/**
 * Pre-indexed revisions, reply chains and lineage keys per (sourceId, cardId) over every entry the feed knows (current,
 * historical, focused, the one being worked on), avoiding O(N^3) rescans across every render, click and scroll.
 */
export function lineageIndex(allKnown: readonly HomeFeedEntry[]): LineageIndex {
  const byCard = new Map<string, Map<number, HomeFeedEntry>>();
  for (const candidate of allKnown) {
    const cardKey = `${candidate.source.sourceId}\0${candidate.state.card.cardId}`;
    let map = byCard.get(cardKey);
    if (!map) {
      map = new Map<number, HomeFeedEntry>();
      byCard.set(cardKey, map);
    }
    map.set(candidate.state.card.revision, candidate);
  }
  const sortedByCard = new Map<string, HomeFeedEntry[]>();
  for (const [cardKey, map] of byCard) {
    const sampleSource = map.values().next().value!.source;
    const existing = [...map.values()];
    for (const candidate of existing) {
      for (const card of candidate.earlierRevisions ?? []) {
        if (!map.has(card.revision)) map.set(card.revision, storedRevisionEntry(sampleSource, card));
      }
    }
    sortedByCard.set(cardKey, [...map.values()].sort((a, b) => a.state.card.revision - b.state.card.revision));
  }
  const revisionsOf = (entry: HomeFeedEntry): HomeFeedEntry[] => {
    const cardKey = `${entry.source.sourceId}\0${entry.state.card.cardId}`;
    const base = byCard.get(cardKey);
    if (base && base.get(entry.state.card.revision) === entry) {
      return sortedByCard.get(cardKey)!;
    }
    const known = new Map<number, HomeFeedEntry>(base);
    known.set(entry.state.card.revision, entry);
    for (const card of entry.earlierRevisions ?? []) {
      if (!known.has(card.revision)) known.set(card.revision, storedRevisionEntry(entry.source, card));
    }
    return [...known.values()].sort((a, b) => a.state.card.revision - b.state.card.revision);
  };
  const chainCache = new WeakMap<HomeFeedEntry, HomeFeedEntry[]>();
  const replyChain = (entry: HomeFeedEntry): HomeFeedEntry[] => {
    const cached = chainCache.get(entry);
    if (cached) return cached;
    if (isTypedPayload(entry)) {
      const single = [entry];
      chainCache.set(entry, single);
      return single;
    }
    const chain = [entry];
    const revisions = revisionsOf(entry);
    for (let i = revisions.length - 1; i >= 0; i -= 1) {
      const previous = revisions[i]!;
      if (previous.state.card.revision >= entry.state.card.revision) continue;
      if (!isReplyOnlyRevision(previous, chain[0]!) && !isReportedAnswerRevision(previous, chain[0]!)) break;
      chain.unshift(previous);
    }
    chainCache.set(entry, chain);
    return chain;
  };
  const lineageCache = new WeakMap<HomeFeedEntry, string>();
  const lineageKey = (entry: HomeFeedEntry): string => {
    const cached = lineageCache.get(entry);
    if (cached !== undefined) return cached;
    const computed = entryKey(replyChain(entry)[0]!);
    lineageCache.set(entry, computed);
    return computed;
  };
  const answeredIn = (entry: HomeFeedEntry) => {
    if (isTypedPayload(entry)) return undefined;
    const chain = replyChain(entry);
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      if (chain[i]!.state.response) return chain[i];
    }
    return undefined;
  };
  return { revisionsOf, replyChain, lineageKey, answeredIn };
}
