// Shared throttle state for passive Feed agent sync (`card.md` + `feed_policy` + onboarding brief).
// Kept in a small leaf module so FeedView, CardMdSettings, policy sync, and sign-out cleanup
// share the same in-memory Map and sessionStorage prefix without circular imports.

export const FEED_SYNC_CHECK_PREFIX = "tinychat:feed-sync-check:";

const cardMdCheckedAt = new Map<string, number>();

export function feedSyncCheckAccount(did: string | null | undefined, spaceId: string | null | undefined): string {
  return JSON.stringify([did ?? null, spaceId ?? null]);
}

export function feedSyncCheckKey(account: string, agentKey: string): string {
  return `${account}\u0000${agentKey}`;
}

/**
 * Returns the last successful passive-sync timestamp for `key`, or `-Infinity` if absent.
 * Any future timestamp (`at > now`) or non-finite value is treated as absent and dropped
 * from both the in-memory Map and sessionStorage so a clock jump or stray writer cannot
 * suppress repair indefinitely.
 */
export function readFeedSyncCheckedAt(key: string, now: number = Date.now()): number {
  const inMemory = cardMdCheckedAt.get(key);
  if (inMemory !== undefined) {
    if (!Number.isFinite(inMemory) || inMemory > now) {
      clearFeedSyncCheckedAt(key);
      return Number.NEGATIVE_INFINITY;
    }
    return inMemory;
  }
  try {
    const storage = typeof window === "undefined" ? undefined : window.sessionStorage;
    const raw = storage?.getItem(`${FEED_SYNC_CHECK_PREFIX}${key}`);
    if (raw === null || raw === undefined) return Number.NEGATIVE_INFINITY;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed <= now) {
      cardMdCheckedAt.set(key, parsed);
      return parsed;
    }
    storage?.removeItem(`${FEED_SYNC_CHECK_PREFIX}${key}`);
  } catch {
    /* sessionStorage unavailable */
  }
  return Number.NEGATIVE_INFINITY;
}

export function markFeedSyncCheckedInMemory(key: string, at: number): void {
  cardMdCheckedAt.set(key, at);
}

export function writeFeedSyncCheckedAt(key: string, at: number): void {
  cardMdCheckedAt.set(key, at);
  try {
    if (typeof window !== "undefined") window.sessionStorage?.setItem(`${FEED_SYNC_CHECK_PREFIX}${key}`, String(at));
  } catch {
    /* sessionStorage unavailable */
  }
}

export function clearFeedSyncCheckedAt(key: string): void {
  cardMdCheckedAt.delete(key);
  try {
    if (typeof window !== "undefined") window.sessionStorage?.removeItem(`${FEED_SYNC_CHECK_PREFIX}${key}`);
  } catch {
    /* sessionStorage unavailable */
  }
}

/** Clear every passive-sync stamp for a specific `(did, spaceId)` account across all agent sets. */
export function clearAccountFeedSyncCheck(did: string | null | undefined, spaceId: string | null | undefined): void {
  if (!did || !spaceId) return;
  const keyPrefix = `${feedSyncCheckAccount(did, spaceId)}\u0000`;
  for (const key of [...cardMdCheckedAt.keys()]) {
    if (key.startsWith(keyPrefix)) cardMdCheckedAt.delete(key);
  }
  try {
    const storage = typeof window === "undefined" ? undefined : window.sessionStorage;
    if (!storage) return;
    const storagePrefix = `${FEED_SYNC_CHECK_PREFIX}${keyPrefix}`;
    for (let index = storage.length - 1; index >= 0; index--) {
      const key = storage.key(index);
      if (key?.startsWith(storagePrefix)) storage.removeItem(key);
    }
  } catch {
    /* sessionStorage unavailable */
  }
}

/** Sweep every passive-sync stamp from both memory and sessionStorage (used on sign-out). */
export function clearAllFeedSyncChecks(): void {
  cardMdCheckedAt.clear();
  try {
    const storage = typeof window === "undefined" ? undefined : window.sessionStorage;
    if (!storage) return;
    for (let index = storage.length - 1; index >= 0; index--) {
      const key = storage.key(index);
      if (key?.startsWith(FEED_SYNC_CHECK_PREFIX)) storage.removeItem(key);
    }
  } catch {
    /* sessionStorage unavailable */
  }
}

function feedSyncKeyMatchesDid(key: string, lowerDid: string): boolean {
  const sep = key.indexOf("\u0000");
  if (sep < 0) return false;
  try {
    const parsed = JSON.parse(key.slice(0, sep)) as unknown;
    return Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0].toLowerCase() === lowerDid;
  } catch {
    return false;
  }
}

/** Sweep passive-sync stamps for one account DID from both memory and sessionStorage. */
export function clearFeedSyncChecksForDid(did: string): void {
  if (!did) return;
  const target = did.toLowerCase();
  for (const key of [...cardMdCheckedAt.keys()]) {
    if (feedSyncKeyMatchesDid(key, target)) cardMdCheckedAt.delete(key);
  }
  try {
    const storage = typeof window === "undefined" ? undefined : window.sessionStorage;
    if (!storage) return;
    for (let index = storage.length - 1; index >= 0; index--) {
      const key = storage.key(index);
      if (key?.startsWith(FEED_SYNC_CHECK_PREFIX) && feedSyncKeyMatchesDid(key.slice(FEED_SYNC_CHECK_PREFIX.length), target)) {
        storage.removeItem(key);
      }
    }
  } catch {
    /* sessionStorage unavailable */
  }
}

/** Per-account marker set when an owner clears `feed_policy` and removed only once every agent clear succeeds. */
export const FEED_POLICY_CLEAR_PENDING_PREFIX = "tinychat:feed-policy-clear-pending:";

const clearPendingAccounts = new Set<string>();

function clearPendingKey(account: { did?: string | null; spaceId?: string | null }): string | null {
  if (!account.spaceId) return null;
  const did = typeof account.did === "string" ? account.did.toLowerCase() : "";
  return `${FEED_POLICY_CLEAR_PENDING_PREFIX}${did}\u0000${account.spaceId}`;
}

function browserLocalStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function markFeedPolicyClearPending(account: { did?: string | null; spaceId?: string | null }): void {
  const key = clearPendingKey(account);
  if (!key) return;
  clearPendingAccounts.add(key);
  try {
    browserLocalStorage()?.setItem(key, "1");
  } catch {
    /* localStorage unavailable */
  }
}

export function clearFeedPolicyClearPending(account: { did?: string | null; spaceId?: string | null }): void {
  const key = clearPendingKey(account);
  if (!key) return;
  clearPendingAccounts.delete(key);
  try {
    browserLocalStorage()?.removeItem(key);
  } catch {
    /* localStorage unavailable */
  }
}

export function isFeedPolicyClearPending(account: { did?: string | null; spaceId?: string | null }): boolean {
  const key = clearPendingKey(account);
  if (!key) return false;
  if (clearPendingAccounts.has(key)) return true;
  try {
    if (browserLocalStorage()?.getItem(key) === "1") {
      clearPendingAccounts.add(key);
      return true;
    }
  } catch {
    /* localStorage unavailable */
  }
  return false;
}

export function clearFeedPolicyClearPendingForDid(did: string): void {
  const prefix = `${FEED_POLICY_CLEAR_PENDING_PREFIX}${did.toLowerCase()}\u0000`;
  for (const key of [...clearPendingAccounts]) {
    if (key.startsWith(prefix)) clearPendingAccounts.delete(key);
  }
}

export function clearAllFeedPolicyClearPending(): void {
  clearPendingAccounts.clear();
}

/** Test helper: drop in-memory clear-pending state between cases. */
export function _resetFeedSyncCheckForTests(): void {
  cardMdCheckedAt.clear();
  clearPendingAccounts.clear();
}

