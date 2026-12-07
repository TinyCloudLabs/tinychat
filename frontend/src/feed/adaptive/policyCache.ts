// The device's last-known copy of the owner's `feed_policy`, so a warm reload applies Quiet hours and window rules on
// its first render instead of showing every card un-quieted until the `threads` SQL read returns.
//
// - Keyed by account and space: two accounts (or spaces) on one device never see each other's policy.
// - Read synchronously (localStorage), re-validated with `parseFeedPolicy`: a damaged or older copy reads as none.
// - The master copy stays in owner-only `threads` SQL (store.ts); the network read always revalidates and rewrites this.
// - Sign-out removes it (accountSignOutStorage.ts, `FEED_POLICY_CACHE_PREFIX`).
// - Native sessions keep their projections in the encrypted native store, so no plaintext copy is written there.
import { FEED_POLICY_CACHE_PREFIX } from "../../lib/accountSignOutStorage";
import { nativeProjectionStoreFor } from "../../lib/replication/nativeReplicaStore";
import { parseFeedPolicy } from "./parse";
import type { StoredFeedPolicy } from "./store";

export { FEED_POLICY_CACHE_PREFIX };

type Account = object & { did?: string | null; spaceId?: string | null };

function keyOf(account: Account): string | null {
  if (!account.did || !account.spaceId) return null;
  return `${FEED_POLICY_CACHE_PREFIX}${account.did.toLowerCase()}\u0000${account.spaceId}`;
}

function storage(account: Account): Storage | null {
  if (nativeProjectionStoreFor(account)) return null;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** The policy this device last read or saved for the account, or null. Never throws. */
export function readCachedFeedPolicy(account: Account): StoredFeedPolicy | null {
  const key = keyOf(account);
  const store = key ? storage(account) : null;
  if (!key || !store) return null;
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<Record<keyof Omit<StoredFeedPolicy, "policy">, unknown>>;
    if (typeof value.policyJson !== "string" || typeof value.promptText !== "string" || typeof value.version !== "string" || typeof value.updatedAt !== "string") return null;
    const policy = parseFeedPolicy(value.policyJson);
    return policy ? { policy, policyJson: value.policyJson, promptText: value.promptText, version: value.version, updatedAt: value.updatedAt } : null;
  } catch {
    return null;
  }
}

/** Records (or with null, forgets) the account's policy on this device. Best effort. */
export function writeCachedFeedPolicy(account: Account, record: StoredFeedPolicy | null): void {
  const key = keyOf(account);
  const store = key ? storage(account) : null;
  if (!key || !store) return;
  try {
    if (!record) store.removeItem(key);
    else store.setItem(key, JSON.stringify({ policyJson: record.policyJson, promptText: record.promptText, version: record.version, updatedAt: record.updatedAt }));
  } catch {
    // Storage full or unavailable: the next boot reads the network as before.
  }
}

/** Two records that would render the same feed: keeps the shown object (and the memos keyed on it) across a revalidation. */
export function sameFeedPolicy(a: StoredFeedPolicy | null, b: StoredFeedPolicy | null): boolean {
  if (a === b) return true;
  return !!a && !!b && a.policyJson === b.policyJson && a.promptText === b.promptText && a.version === b.version;
}
