import {
  clearAllFeedPolicyClearPending,
  clearAllFeedSyncChecks,
  clearFeedPolicyClearPendingForDid,
  clearFeedSyncChecksForDid,
} from "./feedSyncCheck";
import { sharedWithMeLocalKey, signOutSharedWithMe } from "./sharedWithMe";

/** The device's copy of an account's feed_policy (feed/adaptive/policyCache.ts): `<prefix><did, lowercase>\0<space>`. */
export const FEED_POLICY_CACHE_PREFIX = "tinychat:feed-policy:";

/**
 * Which local copy to read at the next boot, before the session is restored (localCache.ts `prefetchLocalProjections`):
 * `<prefix><kind>` holds the account's cache key. Any sign-out forgets it, so a signed-out device reads nothing early.
 */
export const LAST_PROJECTION_PREFIX = "tinychat:last-projection:";

/** Device-level keys intentionally preserved across explicit sign-out (UI preferences and active sign-out fences). */
export const SIGN_OUT_STORAGE_ALLOWLIST: readonly string[] = [
  "theme",
  "tinychat:theme",
  "xyz.tinycloud.tinychat:theme",
  "xyz.tinycloud.tinychat:theme-choice",
  "tinychat:font-size",
  "tinychat:text-size",
  "tinychat:feed-decide:v1",
  "tinychat:feed-view-mode:v1",
  "tinychat:feed-sort-by:v1",
  "tinychat:app-lock",
  "xyz.tinycloud.home:app-lock",
  "xyz.tinycloud.tinychat:pwa-install-dismissed",
  "xyz.tinycloud.tinychat:native-signout-pending",
  "xyz.tinycloud.tinychat:signout-pending",
  "xyz.tinycloud.tinychat:signout-pending-keeps-work",
  "tinychat:signout-pending",
  "tinychat:revoked-owner:v1",
  "tinychat:replication:enabled",
  "tinychat:replication:copy",
  "tinychat:replication:wipe-pending",
  "exo.capture.transitionGen",
  "exo.voiceNotes.partialAudio.signed-out.",
];

const APP_OWNED_PREFIXES = ["tinychat:", "tinychat.", "exo.", "exo-", "xyz.tinycloud."] as const;

const UNSENT_WORK_PREFIXES = [
  "tinychat.home.answer-outbox.v1:",
  "tinychat.home.answer-unsent.v1:",
  "tinychat.home.post-draft.v1:",
  "exo.",
  "exo-",
] as const;

function isAppOwnedKey(lowerKey: string): boolean {
  return lowerKey === "theme" || APP_OWNED_PREFIXES.some((prefix) => lowerKey.startsWith(prefix));
}

function isAllowlistedKey(lowerKey: string): boolean {
  return SIGN_OUT_STORAGE_ALLOWLIST.some((entry) => {
    const norm = entry.toLowerCase();
    return norm.endsWith(":") || norm.endsWith(".") ? lowerKey.startsWith(norm) : lowerKey === norm;
  });
}

function isPreservedUnsentWorkKey(lowerKey: string): boolean {
  return UNSENT_WORK_PREFIXES.some((prefix) => lowerKey.startsWith(prefix));
}

export type AccountSignOutStorage = Pick<Storage, "length" | "key" | "removeItem">;

/**
 * Enforce an allowlist wipe across app-owned `localStorage` keys (`tinychat:`, `tinychat.`,
 * `exo.`, `exo-`, `xyz.tinycloud.`) so no account-scoped or device-adjacent metadata remains outside
 * `SIGN_OUT_STORAGE_ALLOWLIST`.
 *
 * - `keepUnsentWork` (credential revocation / expired session): retains the account's outbox/draft
 *   and `exo.*` / `exo-*` upload/transcription/voice-note state for its own next sign-in unless
 *   another account signs in.
 * - `targetAccountOnly` (cross-account revocation cleanup when another account is already active):
 *   removes only non-allowlisted app-owned keys scoped to the revoked `did` or `address` so the
 *   active account's session and keys stay untouched.
 */
export function clearAccountSignOutStorage(
  did: string,
  address: string,
  storage: AccountSignOutStorage | undefined = browserStorage(),
  options: { keepUnsentWork?: boolean; targetAccountOnly?: boolean } = {},
): void {
  // First, so a shared-list sync still in flight cannot write the copy back, and passive
  // Feed sync stamps / clear-pending state are cleared even when `did`/`address` or localStorage are unavailable.
  signOutSharedWithMe();
  if (options.targetAccountOnly) {
    if (did) {
      clearFeedSyncChecksForDid(did);
      clearFeedPolicyClearPendingForDid(did);
    }
  } else {
    clearAllFeedSyncChecks();
    clearAllFeedPolicyClearPending();
  }
  if (!storage) return;
  const normalizedDid = did.toLowerCase();
  const encodedDid = encodeURIComponent(did).toLowerCase();
  const normalizedAddress = address.toLowerCase();
  const hasDid = normalizedDid.length > 0;
  const hasAddress = normalizedAddress.length > 0;
  const sharedWithMeKey = hasDid ? sharedWithMeLocalKey(did).toLowerCase() : "";

  for (let index = storage.length - 1; index >= 0; index--) {
    let key: string | null;
    try { key = storage.key(index); } catch { continue; }
    if (key === null) continue;
    const normalizedKey = key.toLowerCase();

    if (!isAppOwnedKey(normalizedKey)) continue;
    if (isAllowlistedKey(normalizedKey)) continue;
    if (options.keepUnsentWork && isPreservedUnsentWorkKey(normalizedKey)) continue;

    if (options.targetAccountOnly) {
      const belongsToDid = hasDid && (
        normalizedKey.includes(normalizedDid)
        || normalizedKey.includes(encodedDid)
        || normalizedKey === sharedWithMeKey
      );
      const belongsToAddress = hasAddress && normalizedKey.includes(normalizedAddress);
      if (!belongsToDid && !belongsToAddress) continue;
    }

    try { storage.removeItem(key); } catch { /* Keep clearing the remaining account keys. */ }
  }
}

function browserStorage(): AccountSignOutStorage | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; } catch { return undefined; }
}
