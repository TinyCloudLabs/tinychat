import {
  clearAllFeedSyncChecks,
  clearFeedPolicyClearPendingForDid,
  FEED_POLICY_CLEAR_PENDING_PREFIX,
} from "./feedSyncCheck";
import { sharedWithMeLocalKey, signOutSharedWithMe } from "./sharedWithMe";

/** The device's copy of an account's feed_policy (feed/adaptive/policyCache.ts): `<prefix><did, lowercase>\0<space>`. */
export const FEED_POLICY_CACHE_PREFIX = "tinychat:feed-policy:";

/**
 * Which local copy to read at the next boot, before the session is restored (localCache.ts `prefetchLocalProjections`):
 * `<prefix><kind>` holds the account's cache key. Any sign-out forgets it, so a signed-out device reads nothing early.
 */
export const LAST_PROJECTION_PREFIX = "tinychat:last-projection:";

export type AccountSignOutStorage = Pick<Storage, "length" | "key" | "removeItem">;

/**
 * Remove local metadata that belongs only to the account being signed out. `keepUnsentWork` (an expired or refused
 * session) keeps the account's `exo.*` and `exo-*` keys: upload and transcription job records and voice-note state,
 * each named by the account's DID, so its next sign-in finds them. Caches and the manifest revision go either way.
 */
export function clearAccountSignOutStorage(
  did: string,
  address: string,
  storage: AccountSignOutStorage | undefined = browserStorage(),
  options: { keepUnsentWork?: boolean } = {},
): void {
  // First, so a shared-list sync still in flight cannot write the copy back, and passive
  // Feed sync stamps are cleared even when `did`/`address` or localStorage are unavailable.
  signOutSharedWithMe();
  clearAllFeedSyncChecks();
  if (did) clearFeedPolicyClearPendingForDid(did);
  if (!storage || !did || !address) return;
  const normalizedDid = did.toLowerCase();
  const encodedDid = encodeURIComponent(did).toLowerCase();
  const manifestRevisionPrefix = `xyz.tinycloud.tinychat:manifest-revision:${address.toLowerCase()}`;
  const indexPrefix = `tinychat:index:${normalizedDid}`;
  const memoryPrefix = `tinychat:memory:${normalizedDid}`;
  // The device's copy of the account's feed_policy (every space of the account).
  const feedPolicyPrefix = `${FEED_POLICY_CACHE_PREFIX}${normalizedDid}\u0000`;
  const feedPolicyClearPendingPrefix = `${FEED_POLICY_CLEAR_PENDING_PREFIX}${normalizedDid}\u0000`;
  // This device's copy only; the shared-with-me list itself lives in the account's space.
  const sharedWithMeKey = sharedWithMeLocalKey(did);

  for (let index = storage.length - 1; index >= 0; index--) {
    let key: string | null;
    try { key = storage.key(index); } catch { continue; }
    if (key === null) continue;
    const normalizedKey = key.toLowerCase();
    const accountExoKey = !options.keepUnsentWork && (normalizedKey.startsWith("exo.") || normalizedKey.startsWith("exo-"))
      && (normalizedKey.includes(normalizedDid) || normalizedKey.includes(encodedDid));
    if (normalizedKey.startsWith(indexPrefix) || normalizedKey.startsWith(memoryPrefix) || key.startsWith(feedPolicyPrefix)
      || key.startsWith(feedPolicyClearPendingPrefix) || key.startsWith(LAST_PROJECTION_PREFIX)
      || normalizedKey.startsWith(manifestRevisionPrefix) || normalizedKey === sharedWithMeKey || accountExoKey) {
      try { storage.removeItem(key); } catch { /* Keep clearing the remaining account keys. */ }
    }
  }
}

function browserStorage(): AccountSignOutStorage | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; } catch { return undefined; }
}
