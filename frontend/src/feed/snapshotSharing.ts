// Structural sharing across Feed loads. Every load returns fresh objects, even when nothing changed, and the Feed's
// memos and WeakMap caches are keyed on object identity, so each sync used to cost a full first render. This keeps
// the previous object wherever the new one has the same content: an unchanged load returns the previous snapshot
// itself (React then skips the render), and a load that changes one card keeps every other card's objects.
import type { HomeFeedEntry, HomeFeedSnapshot } from "./feedStoreTypes";

const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * Deep equality for JSON-like data: primitives, arrays and plain objects. Anything else (Map, Set, Date, class
 * instances, typed arrays) is equal only to itself, so an unknown shape is never wrongly shared. A key whose value is
 * undefined counts the same as a missing key, as it does once written to storage.
 */
export function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) if (!sameData(a[index], b[index])) return false;
    return true;
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  // One pass over each side's own keys, without allocating key lists: this runs on every object of every card on
  // every load (a whole 3-9 MB snapshot on the first network load after boot).
  let defined = 0;
  for (const key in a) {
    if (!hasOwn(a, key)) continue;
    const value = a[key];
    if (value === undefined) continue;
    defined += 1;
    if (!hasOwn(b, key) || !sameData(value, b[key])) return false;
  }
  for (const key in b) if (hasOwn(b, key) && b[key] !== undefined) defined -= 1;
  return defined === 0;
}

const identityOf = (entry: HomeFeedEntry) => JSON.stringify([entry.source.sourceId, entry.state.card.cardId, entry.state.card.revision, entry.state.card.issuanceId]);

/**
 * `next`'s entries, each replaced by the previous object of the same issuance when the content is the same. The entry at
 * the same position is tried first; the index by issuance (`known`, built on first need) only when that one differs.
 */
function shareEntries(previous: readonly HomeFeedEntry[] | undefined, next: HomeFeedEntry[] | undefined, known: () => Map<string, HomeFeedEntry[]>): HomeFeedEntry[] | undefined {
  if (!next) return next;
  let changed = !previous || previous.length !== next.length;
  const shared = next.map((entry, index) => {
    const positional = previous?.[index];
    if (positional && sameData(positional, entry)) return positional;
    changed = true;
    return known().get(identityOf(entry))?.find((candidate) => candidate !== positional && sameData(candidate, entry)) ?? entry;
  });
  return changed ? shared : previous as HomeFeedEntry[];
}

/**
 * The snapshot to show after a load: `previous` itself when the load changed nothing, else `next` with every unchanged
 * entry (and unchanged owner data) kept as the previous object.
 */
export function shareSnapshot(previous: HomeFeedSnapshot | null, next: HomeFeedSnapshot): HomeFeedSnapshot {
  if (!previous) return next;
  let index: Map<string, HomeFeedEntry[]> | undefined;
  const known = () => {
    if (index) return index;
    const built = new Map<string, HomeFeedEntry[]>();
    const add = (entry: HomeFeedEntry | undefined) => {
      if (!entry) return;
      const key = identityOf(entry);
      const list = built.get(key);
      if (list) list.push(entry); else built.set(key, [entry]);
    };
    for (const entry of previous.entries) add(entry);
    for (const entry of previous.historicalEntries ?? []) add(entry);
    for (const entry of previous.relatedEntries ?? []) add(entry);
    add(previous.focusedEntry);
    return index = built;
  };

  const entries = shareEntries(previous.entries, next.entries, known)!;
  const historicalEntries = shareEntries(previous.historicalEntries, next.historicalEntries, known);
  const relatedEntries = shareEntries(previous.relatedEntries, next.relatedEntries, known);
  const focusedEntry = next.focusedEntry && previous.focusedEntry && sameData(previous.focusedEntry, next.focusedEntry) ? previous.focusedEntry : next.focusedEntry;
  const sitrep = next.sitrep && previous.sitrep && sameData(previous.sitrep, next.sitrep) ? previous.sitrep : next.sitrep;
  const settings = sameData(previous.settings, next.settings) ? previous.settings : next.settings;
  const result: HomeFeedSnapshot = { ...next, entries, settings };
  // Keep each optional field exactly as the load gave it: present (shared or new) or absent.
  if ("historicalEntries" in next) result.historicalEntries = historicalEntries;
  if ("relatedEntries" in next) result.relatedEntries = relatedEntries;
  if ("focusedEntry" in next) result.focusedEntry = focusedEntry;
  if ("sitrep" in next) result.sitrep = sitrep;
  const same = entries === previous.entries && historicalEntries === previous.historicalEntries && relatedEntries === previous.relatedEntries
    && focusedEntry === previous.focusedEntry && sitrep === previous.sitrep && settings === previous.settings
    && sameData({ ...previous, entries: undefined, historicalEntries: undefined, relatedEntries: undefined, focusedEntry: undefined, sitrep: undefined, settings: undefined },
      { ...next, entries: undefined, historicalEntries: undefined, relatedEntries: undefined, focusedEntry: undefined, sitrep: undefined, settings: undefined });
  return same ? previous : result;
}
