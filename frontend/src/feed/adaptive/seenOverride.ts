// Per-device override map for cards the owner explicitly unclicked ("keep unseen") or manually marked seen.
// Because `home_feed` records `seen` as an append-only event without a delete path, keeping explicit
// unmark overrides here lets the owner unclick the Seen icon cleanly without schema migrations or
// fighting the scroll observer on reload.

const UNMARKED_KEY = "tinychat:adaptive-unmarked-seen:v1";
const MAX_ENTRIES = 250;

function readSet(storageKey: string): Set<string> {
  try {
    if (typeof window === "undefined" || !window.localStorage) return new Set();
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === "string"));
  } catch {
    return new Set();
  }
}

function writeSet(storageKey: string, keys: ReadonlySet<string>): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    const trimmed = [...keys].slice(-MAX_ENTRIES);
    if (trimmed.length === 0) window.localStorage.removeItem(storageKey);
    else window.localStorage.setItem(storageKey, JSON.stringify(trimmed));
  } catch {
    /* ignore storage quota / private mode errors */
  }
}

/** Reads card keys the owner explicitly unclicked from Seen so they stay active on reload. */
export function readUnmarkedSeen(): Set<string> {
  return readSet(UNMARKED_KEY);
}

/** Persists the current unmarked-seen set. */
export function saveUnmarkedSeen(keys: ReadonlySet<string>): void {
  writeSet(UNMARKED_KEY, keys);
}
