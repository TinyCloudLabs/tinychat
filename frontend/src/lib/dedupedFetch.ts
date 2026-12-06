/**
 * One request per key for non-secret capability and config reads
 * (the transcriber capabilities, `billing/config`, registry status).
 *
 * Concurrent callers share one in-flight promise; a successful answer is reused
 * for `ttlMs`. A failure is never cached, so the next caller asks again. The key
 * must carry the account (or the bearer it is read with), so two accounts never
 * share an answer. Memory only: nothing here is persisted or logged.
 */

interface Entry {
  promise: Promise<unknown>;
  /** When the settled value stops being reused; Infinity while in flight. */
  expiresAt: number;
}

const entries = new Map<string, Entry>();

export interface DedupeOptions {
  ttlMs: number;
  now?: () => number;
}

export function dedupedRequest<T>(key: string, load: () => Promise<T>, { ttlMs, now = Date.now }: DedupeOptions): Promise<T> {
  const held = entries.get(key);
  if (held && held.expiresAt > now()) return held.promise as Promise<T>;
  const entry: Entry = { promise: Promise.resolve(), expiresAt: Number.POSITIVE_INFINITY };
  const promise = (async () => load())().then(
    (value) => {
      if (entries.get(key) === entry) entry.expiresAt = now() + ttlMs;
      return value;
    },
    (error: unknown) => {
      if (entries.get(key) === entry) entries.delete(key);
      throw error;
    },
  );
  entry.promise = promise;
  entries.set(key, entry);
  // Drop expired answers so the map stays small.
  if (entries.size > 64) {
    const at = now();
    for (const [other, value] of entries) if (value.expiresAt <= at) entries.delete(other);
  }
  return promise;
}

/** Forget one key (an explicit retry or repair) or, with a prefix, every key under it. */
export function invalidateDeduped(keyOrPrefix: string, { prefix = false } = {}): void {
  if (!prefix) {
    entries.delete(keyOrPrefix);
    return;
  }
  for (const key of [...entries.keys()]) if (key.startsWith(keyOrPrefix)) entries.delete(key);
}

/** Tests only. */
export function __resetDedupedForTests(): void {
  entries.clear();
}
