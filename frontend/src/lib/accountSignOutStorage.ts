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
  "tinychat:font-size",
  "tinychat:text-size",
  "tinychat:app-lock",
  "xyz.tinycloud.tinychat:native-signout-pending",
  "tinychat:signout-pending",
  "tinychat:revoked-owner:v1",
  "exo.capture.transitionGen",
  "exo.voiceNotes.partialAudio.signed-out.",
];

const HOME_ASK_AGENT_PREFIX = "tinychat:home-ask-agent:v1:";
const LAST_BOT_PREFIX = "tinychat:last-bot:v1:";
const TRUSTBOT_CONFIG_PREFIX = "tinychat:trustbot-config:v1:";
const ADAPTIVE_TIMER_LOGGED_PREFIX = "tinychat:adaptive-timer-logged:v1:";
const CLOSED_SECRETS_KEY = "tinychat:bots:secret-cards-closed";
const FEED_FAILURES_KEY = "tinychat:feed-failures:v1";
const NATIVE_ACTIVATED_KEY = "xyz.tinycloud.tinychat:native-activated";

export type AccountSignOutStorage = Pick<Storage, "length" | "key" | "removeItem">;

/**
 * Remove local metadata that belongs to the account being signed out, plus device-wide
 * account-adjacent keys (projection pointers, native activation markers, dismissed ask/failure caches).
 * `keepUnsentWork` (credential revocation / expired session) retains the account's `exo.*` and `exo-*`
 * upload/transcription/voice-note state keyed by DID for its next sign-in unless another account signs in.
 */
export function clearAccountSignOutStorage(
  did: string,
  address: string,
  storage: AccountSignOutStorage | undefined = browserStorage(),
  options: { keepUnsentWork?: boolean } = {},
): void {
  // First, so a shared-list sync still in flight cannot write the copy back.
  signOutSharedWithMe();
  if (!storage) return;
  const normalizedDid = did.toLowerCase();
  const encodedDid = encodeURIComponent(did).toLowerCase();
  const normalizedAddress = address.toLowerCase();
  const hasDid = normalizedDid.length > 0;
  const hasAddress = normalizedAddress.length > 0;

  const manifestRevisionPrefix = hasAddress ? `xyz.tinycloud.tinychat:manifest-revision:${normalizedAddress}` : "";
  const indexPrefix = hasDid ? `tinychat:index:${normalizedDid}` : "";
  const memoryPrefix = hasDid ? `tinychat:memory:${normalizedDid}` : "";
  const feedPolicyPrefix = hasDid ? `${FEED_POLICY_CACHE_PREFIX}${normalizedDid}\u0000` : "";
  const sharedWithMeKey = hasDid ? sharedWithMeLocalKey(did) : "";
  const homeAskAgentKey = hasDid ? `${HOME_ASK_AGENT_PREFIX}${normalizedDid}` : "";
  const lastBotKey = hasDid ? `${LAST_BOT_PREFIX}${normalizedDid}` : "";
  const trustbotConfigKey = hasAddress ? `${TRUSTBOT_CONFIG_PREFIX}${normalizedAddress}` : "";

  for (let index = storage.length - 1; index >= 0; index--) {
    let key: string | null;
    try { key = storage.key(index); } catch { continue; }
    if (key === null) continue;
    const normalizedKey = key.toLowerCase();

    const deviceScopedRemoval =
      key.startsWith(LAST_PROJECTION_PREFIX)
      || key === NATIVE_ACTIVATED_KEY
      || key.startsWith(ADAPTIVE_TIMER_LOGGED_PREFIX)
      || key === CLOSED_SECRETS_KEY
      || key === FEED_FAILURES_KEY;

    const didScopedRemoval = hasDid && (
      normalizedKey.startsWith(indexPrefix)
      || normalizedKey.startsWith(memoryPrefix)
      || key.startsWith(feedPolicyPrefix)
      || normalizedKey === sharedWithMeKey
      || normalizedKey === homeAskAgentKey
      || normalizedKey === lastBotKey
    );

    const addressScopedRemoval = hasAddress && (
      normalizedKey.startsWith(manifestRevisionPrefix)
      || normalizedKey === trustbotConfigKey
    );

    const accountExoKey = hasDid && !options.keepUnsentWork
      && (normalizedKey.startsWith("exo.") || normalizedKey.startsWith("exo-"))
      && (normalizedKey.includes(normalizedDid) || normalizedKey.includes(encodedDid));

    if (deviceScopedRemoval || didScopedRemoval || addressScopedRemoval || accountExoKey) {
      try { storage.removeItem(key); } catch { /* Keep clearing the remaining account keys. */ }
    }
  }
}

function browserStorage(): AccountSignOutStorage | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; } catch { return undefined; }
}
