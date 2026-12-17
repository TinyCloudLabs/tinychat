// The owner's Feed as the ranker's history: every known revision of each card, and what the owner did with it.
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { isTypedPayload } from "../feedLineage";
import type { HomeFeedEntry, HomeFeedSnapshot } from "../feedStoreTypes";
import { isOwnerAction } from "../ownerActions";
import type { CardHistory, VisitCard } from "./visits";

type StoredCard = HomeFeedEntry["state"]["card"];

/** One card across its revisions. */
export function rankerCardKey(sourceId: string, cardId: string): string {
  return JSON.stringify([sourceId, cardId]);
}

type HashedCard = Pick<VisitCard, "kind" | "title" | "body" | "choices" | "payload">;
const contentHashes = new WeakMap<HashedCard, string>();
/** Changes when what the card says or asks for changes, so a first look is made again only then. */
export function cardContentHash(card: HashedCard): string {
  const known = contentHashes.get(card);
  if (known) return known;
  const choices = (card.choices ?? []).map((choice) => (choice as { label?: unknown }).label ?? null);
  const hash = bytesToHex(sha256(utf8ToBytes(JSON.stringify([card.kind, card.payload.type ?? null, card.title, card.body, choices])))).slice(0, 16);
  contentHashes.set(card, hash);
  return hash;
}

const visitCards = new WeakMap<StoredCard, VisitCard>();
/** The same object for the same stored card, so what is worked out from it once (its hash) is kept. */
export function visitCard(card: StoredCard): VisitCard {
  let known = visitCards.get(card);
  if (!known) visitCards.set(card, (known = { ...card, payload: card.payload ?? {} }));
  return known;
}

export function historyOf(snapshot: Pick<HomeFeedSnapshot, "entries" | "historicalEntries" | "sitrep">): CardHistory[] {
  // "Drop this card" on a board question goes out as an answer; the response and the answer carry the same time.
  const droppedAt = new Set((snapshot.sitrep?.answers ?? []).filter(({ value }) => value.action === "drop").map(({ value }) => value.at));
  const cards = new Map<string, { history: CardHistory; revisions: Set<string>; responses: Set<string> }>();
  for (const entry of [...snapshot.entries, ...(snapshot.historicalEntries ?? [])]) {
    const key = rankerCardKey(entry.source.sourceId, entry.state.card.cardId);
    let known = cards.get(key);
    if (!known) {
      known = { history: { key, sourceId: entry.source.sourceId, revisions: [], actions: [] }, revisions: new Set(), responses: new Set() };
      cards.set(key, known);
    }
    const { history, revisions, responses } = known;
    for (const card of [...(entry.earlierRevisions ?? []), entry.state.card]) {
      const id = `${card.revision}\0${card.issuanceId}`;
      const createdMs = Date.parse(card.createdAt);
      if (revisions.has(id) || !Number.isFinite(createdMs)) continue;
      revisions.add(id);
      history.revisions.push({ sequence: card.revision, createdMs, card: visitCard(card) });
    }
    for (const response of entry.responses ?? []) {
      const atMs = Date.parse(response.createdAt);
      if (responses.has(response.responseId) || !Number.isFinite(atMs)) continue;
      responses.add(response.responseId);
      const leaves = () => { history.leftMs = Math.min(history.leftMs ?? Number.POSITIVE_INFINITY, atMs); };
      if (isOwnerAction(response)) {
        // Ask me later says nothing yet. A dropped card was not wanted: it leaves without counting as acted on.
        if (response.payloadType === "feed.snooze") continue;
        if (response.payloadType === "feed.acknowledge") history.actions.push({ atMs, gain: 0.5 });
        leaves();
      } else if (isTypedPayload(entry) && droppedAt.has(response.createdAt)) {
        leaves();
      } else {
        history.actions.push({ atMs, gain: 1 });
        if (response.kind === "answer") leaves();
      }
    }
  }
  return [...cards.values()].map(({ history }) => history);
}
