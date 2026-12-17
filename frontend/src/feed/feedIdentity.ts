import type { FeedCardIdentity } from "@tinycloud/sdk-services/feed";
import type { HomeFeedEntry } from "./feedStoreTypes";
import { parseOwnerJSON } from "./privateFeedDatabase";

export function ownerCardKey(sourceId: string, card: FeedCardIdentity): string {
  return JSON.stringify([sourceId, card.cardId, card.revision, card.issuanceId]);
}
// homeFeedKey runs on every typed-context lookup, several times per card per render; the key is kept per card object
// and handed back only while the four parts it was made from are still the same (an in-place edit gets a fresh key).
const homeKeys = new WeakMap<FeedCardIdentity, { sourceId: string; cardId: string; revision: number; issuanceId: string; key: string }>();
export function homeFeedKey(entry: HomeFeedEntry): string {
  const card = entry.state.card; const sourceId = entry.source.sourceId;
  const hit = homeKeys.get(card);
  if (hit && hit.sourceId === sourceId && hit.cardId === card.cardId && hit.revision === card.revision && hit.issuanceId === card.issuanceId) return hit.key;
  const key = ownerCardKey(sourceId, card);
  homeKeys.set(card, { sourceId, cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId, key });
  return key;
}

/** Only a validated archive origin joins sources; snapshot IDs are not preference namespaces. */
export function homeGroupScope(sourceId: string, modelScope?: string): string {
  if (modelScope === undefined) return JSON.stringify(["source", sourceId]);
  const origin = parseOwnerJSON(modelScope, "Invalid validated Home archive scope");
  if (!Array.isArray(origin) || origin.length !== 3 || typeof origin[0] !== "string" || !origin[0] || typeof origin[1] !== "string" || !origin[1] || typeof origin[2] !== "string" || !origin[2]) throw new Error("Invalid validated Home archive scope");
  return JSON.stringify(["archive", origin[0], origin[1]]);
}
function shortReference(entry: HomeFeedEntry): string {
  const card = entry.state.card;
  return `F-${card.cardId.slice(0, 8)}/${card.revision}/${card.issuanceId.slice(0, 8)}`;
}
/**
 * Short-reference collision index for an entries array: maps each `shortReference` to the single canonical
 * `homeFeedKey` that uses it, or `null` when two or more distinct canonical keys share the same short reference.
 */
export type HumanFeedReferenceIndex = ReadonlyMap<string, string | null>;

export function humanFeedReferenceIndex(entries: readonly HomeFeedEntry[]): HumanFeedReferenceIndex {
  const index = new Map<string, string | null>();
  for (const other of entries) {
    const short = shortReference(other);
    const key = homeFeedKey(other);
    const existing = index.get(short);
    if (existing === undefined) index.set(short, key);
    else if (existing !== key) index.set(short, null);
  }
  return index;
}

const referenceIndexes = new WeakMap<readonly HomeFeedEntry[], { keys: string[]; index: HumanFeedReferenceIndex }>();

function entriesMatchKeys(entries: readonly HomeFeedEntry[], keys: readonly string[]): boolean {
  if (entries.length !== keys.length) return false;
  for (let i = 0; i < entries.length; i += 1) {
    if (homeFeedKey(entries[i]!) !== keys[i]) return false;
  }
  return true;
}

/** Display only. All reads/writes still require the complete canonical identity. */
export function humanFeedReference(
  entry: HomeFeedEntry,
  entries: readonly HomeFeedEntry[],
  index?: HumanFeedReferenceIndex,
): string {
  const short = shortReference(entry);
  const key = homeFeedKey(entry);
  let resolved = index;
  if (!resolved) {
    const cached = referenceIndexes.get(entries);
    if (cached && entriesMatchKeys(entries, cached.keys)) {
      resolved = cached.index;
    } else {
      resolved = humanFeedReferenceIndex(entries);
      referenceIndexes.set(entries, { keys: entries.map(homeFeedKey), index: resolved });
    }
  }
  const existing = resolved.get(short);
  return existing !== undefined && existing !== key
    ? `${entry.source.sourceId}:${entry.state.card.cardId}/${entry.state.card.revision}/${entry.state.card.issuanceId}`
    : short;
}
