import { clearPersistedSession, signOutBackend } from "@tinyboilerplate/client";
import { Capacitor } from "@capacitor/core";

import { clearDismissedSuggestions } from "../feed/ruleDismissedStore";
import { clearAllHeldAnswers, clearHeldAnswers } from "../feed/answerOutbox";
import { clearAllPostDrafts, clearPostDrafts } from "../feed/postAnswers";
import { disconnectVoiceprints } from "./speakerNaming/voiceprintSession";
import { clearAccountSignOutStorage } from "./accountSignOutStorage";
import { clearAllFeedSyncChecks } from "./feedSyncCheck";
import { invalidateLocalCacheEpoch, wipeAllLocalCache, wipeLocalCacheForAccount } from "./localFirst/localCache";
import { clearThreadStoreMemoryCaches } from "./threadStore";
import { appPlatform } from "./platform";
import { clearHeldResultsForSignOut, HELD_RESULTS_DB } from "./voiceNotes/heldResults";
import { VoiceNotes, type VoiceNotesPlugin } from "./voiceNotes/nativeVoiceNotes";
import { type IdbEnv } from "./voiceNotes/web/idb";
import { memoryLocks, openWebStore, webLocks } from "./voiceNotes/web/webStore";

/**
 * What a sign-out removes from this device.
 * - "everything": the owner signed out. The account's credentials, caches and unsent work all go.
 * - "credentials": the session expired or the backend refused it. Credentials and read caches go immediately;
 *   the account's unsent work stays sealed for its own next sign-in and is tombstoned & wiped if a different
 *   account signs in on this device.
 */
export type SignOutScope = "everything" | "credentials";

export interface SignedOutAccount {
  /** The account's space; null when a restart finishes a sign-out with no client left to name it. */
  space: string | null;
  did: string | null;
  address: string | null;
}

export const REVOKED_ACCOUNT_MARKER_KEY = "tinychat:revoked-owner:v1";

export interface RevokedAccountMarker {
  did: string;
  space: string | null;
  address: string | null;
  revokedAt: number;
}

type ReadableWritableStorage = Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">;

function browserLocalStorage(): ReadableWritableStorage | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; } catch { return undefined; }
}

export function readRevokedAccountMarker(storage: Pick<Storage, "getItem"> | undefined = browserLocalStorage()): RevokedAccountMarker | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(REVOKED_ACCOUNT_MARKER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RevokedAccountMarker> | null;
    if (!parsed || typeof parsed.did !== "string" || !parsed.did) return null;
    return {
      did: parsed.did,
      space: typeof parsed.space === "string" ? parsed.space : null,
      address: typeof parsed.address === "string" ? parsed.address : null,
      revokedAt: typeof parsed.revokedAt === "number" ? parsed.revokedAt : 0,
    };
  } catch {
    return null;
  }
}

export function setRevokedAccountMarker(
  account: SignedOutAccount,
  storage: Pick<Storage, "setItem"> | undefined = browserLocalStorage(),
): void {
  if (!storage || !account.did) return;
  try {
    storage.setItem(REVOKED_ACCOUNT_MARKER_KEY, JSON.stringify({
      did: account.did,
      space: account.space,
      address: account.address,
      revokedAt: Date.now(),
    } satisfies RevokedAccountMarker));
  } catch {
    // Best effort: localStorage may be unavailable or full.
  }
}

export function clearRevokedAccountMarker(storage: Pick<Storage, "removeItem"> | undefined = browserLocalStorage()): void {
  if (!storage) return;
  try { storage.removeItem(REVOKED_ACCOUNT_MARKER_KEY); } catch { /* Best effort */ }
}

async function hasExistingDatabase(name: string, env?: IdbEnv): Promise<boolean> {
  const factory = env?.factory ?? (typeof indexedDB !== "undefined" ? indexedDB : undefined);
  if (!factory) return false;
  if (typeof factory.databases === "function") {
    try {
      const list = await factory.databases();
      return list.some((info) => info.name === name);
    } catch {
      // Fall through to open/onupgradeneeded abort probe when databases() throws.
    }
  }
  return new Promise<boolean>((resolve) => {
    let created = false;
    try {
      const req = factory.open(name);
      req.onupgradeneeded = () => {
        created = true;
        req.transaction?.abort();
      };
      req.onsuccess = () => {
        req.result.close();
        resolve(!created);
      };
      req.onerror = (event) => {
        if (created) event.preventDefault();
        resolve(false);
      };
      req.onblocked = () => resolve(true);
    } catch {
      resolve(false);
    }
  });
}

function storeLocks() {
  return typeof navigator !== "undefined" && navigator.locks ? webLocks() : memoryLocks();
}

async function markExistingWebVoiceNotesRevoked(did: string, env?: IdbEnv): Promise<void> {
  if (!await hasExistingDatabase("exo-voice-notes", env)) return;
  const store = await openWebStore({ ...(env ? { env } : {}), locks: storeLocks(), decodeCheck: null });
  try {
    await store.markAccountRevoked(did);
  } finally {
    store.close();
  }
}

async function wipeExistingWebVoiceNotesAccount(did: string, env?: IdbEnv): Promise<void> {
  if (!await hasExistingDatabase("exo-voice-notes", env)) return;
  const store = await openWebStore({ ...(env ? { env } : {}), locks: storeLocks(), decodeCheck: null });
  try {
    await store.wipeAccountData(did);
  } finally {
    store.close();
  }
}

/** Clear non-precache browser Cache Storage entries and trigger web `Clear-Site-Data` endpoints on HTTP(S) web origins. */
export async function clearWebSignOutBackstop(options?: {
  backendUrl?: string | null;
  clearStorage?: boolean;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<void> {
  try {
    if (typeof caches !== "undefined" && typeof caches.keys === "function") {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => !name.startsWith("workbox-precache") && name !== "exo-notes-renderer-wasm")
          .map((name) => caches.delete(name)),
      );
    }
  } catch {
    // Cache Storage may be unavailable in private browsing or Node/Bun environments.
  }

  const isWebOrigin = typeof window !== "undefined"
    && appPlatform() === "web"
    && (window.location?.protocol === "https:" || window.location?.protocol === "http:");
  if (!isWebOrigin && !options?.fetchImpl) return;

  const isTestDom = typeof window !== "undefined" && "happyDOM" in window && !options?.fetchImpl;
  if (isTestDom) return;

  const fetchImpl = options?.fetchImpl ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : undefined);
  if (fetchImpl) {
    try {
      await fetchImpl("/sign-out-clear.json", {
        method: "GET",
        cache: "no-store",
        credentials: "same-origin",
      });
    } catch {
      // Offline or local test origin without the static file: local wipes still apply.
    }
  }

  if (options?.backendUrl) {
    try {
      await signOutBackend(options.backendUrl, {
        clearStorage: options.clearStorage,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
    } catch {
      // Best-effort backend Clear-Site-Data backstop.
    }
  }
}

/** The account's local storage at sign-out: its persisted session and caches, and, for "everything", its unsent work. */
export function clearSignedOutAccountStorage(scope: SignOutScope, account: SignedOutAccount): void {
  invalidateLocalCacheEpoch();
  clearThreadStoreMemoryCaches();
  void (account.did ? wipeLocalCacheForAccount(account.did) : wipeAllLocalCache()).catch(() => undefined);

  if (scope === "everything") {
    // The page-close outbox and post drafts hold the owner's words in this device's storage; both go with the account.
    // A sign-out that finds no client and no space (a restart with a sign-out still pending) clears the answers device-wide.
    if (account.space) { clearHeldAnswers(account.space); clearPostDrafts(account.space); } else { clearAllHeldAnswers(); clearAllPostDrafts(); }
    clearRevokedAccountMarker();
  } else if (account.did) {
    setRevokedAccountMarker(account);
    void markExistingWebVoiceNotesRevoked(account.did).catch(() => undefined);
  }
  // Renewal is a credential, never part of the unsent work kept after expiry.
  void disconnectVoiceprints();
  // Not scoped to an account (agent ids and project names): it goes with every sign-out, an expired session included.
  clearDismissedSuggestions();
  clearAllFeedSyncChecks();
  if (account.address) clearPersistedSession(account.address);
  clearAccountSignOutStorage(account.did ?? "", account.address ?? "", undefined, { keepUnsentWork: scope === "credentials" });
}

/** Completed transcripts and sealed read caches: crypto-shreds caches on both scopes, and wipes held results on explicit sign-out. */
export async function clearSignedOutHeldResults(
  scope: SignOutScope,
  did: string | null,
  env?: IdbEnv,
  options?: { backendUrl?: string | null; clearStorage?: boolean; fetchImpl?: typeof globalThis.fetch; runBackstop?: boolean },
): Promise<void> {
  await (did ? wipeLocalCacheForAccount(did) : wipeAllLocalCache()).catch(() => undefined);
  if (scope === "everything") {
    if (did) await clearHeldResultsForSignOut(did, env);
    if (options?.runBackstop !== false) {
      await clearWebSignOutBackstop(options).catch(() => undefined);
    }
  }
}

function clearSpaceAnswerKeysInStorage(storage: ReadableWritableStorage, space: string): void {
  const prefixes = [
    `tinychat.home.answer-outbox.v1:${space}:`,
    `tinychat.home.answer-unsent.v1:${space}:`,
    `tinychat.home.post-draft.v1:${space}:`,
  ];
  for (let i = storage.length - 1; i >= 0; i--) {
    let key: string | null;
    try { key = storage.key(i); } catch { continue; }
    if (key && prefixes.some((p) => key!.startsWith(p))) {
      try { storage.removeItem(key); } catch { /* Best effort */ }
    }
  }
}

/**
 * Enforces the cross-account tombstone rule after credential revocation (`scope === "credentials"`):
 * - Same account returning: keeps its sealed recordings and unsent work intact and clears the revocation marker.
 * - Different account signing in: tombstones and wipes all kept unsent work, held answers/drafts/transcripts,
 *   `exo.*` keys, and local/native recordings belonging to the previously revoked account.
 */
export async function handleAccountSignInAfterRevocation(
  did: string,
  options?: {
    env?: IdbEnv;
    storage?: ReadableWritableStorage;
    voiceNotesPlugin?: Pick<VoiceNotesPlugin, "purgeAccount"> | null;
  },
): Promise<{ purgedDid: string | null }> {
  const storage = options?.storage ?? browserLocalStorage();
  const marker = readRevokedAccountMarker(storage);
  if (!marker || !did) return { purgedDid: null };

  if (marker.did.toLowerCase() === did.toLowerCase()) {
    clearRevokedAccountMarker(storage);
    return { purgedDid: null };
  }

  if (marker.space) {
    clearHeldAnswers(marker.space);
    clearPostDrafts(marker.space);
    if (storage) clearSpaceAnswerKeysInStorage(storage, marker.space);
  }
  clearAccountSignOutStorage(marker.did, marker.address ?? "", storage, { keepUnsentWork: false, targetAccountOnly: true });

  let allSucceeded = true;
  try {
    if (await hasExistingDatabase(HELD_RESULTS_DB, options?.env)) {
      await clearHeldResultsForSignOut(marker.did, options?.env);
    }
  } catch {
    allSucceeded = false;
  }
  try {
    await wipeExistingWebVoiceNotesAccount(marker.did, options?.env);
  } catch {
    allSucceeded = false;
  }

  const plugin = options?.voiceNotesPlugin !== undefined
    ? options.voiceNotesPlugin
    : Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("VoiceNotes") ? VoiceNotes : null;
  if (plugin?.purgeAccount) {
    try {
      await plugin.purgeAccount({ did: marker.did });
    } catch {
      allSucceeded = false;
    }
  }

  if (allSucceeded) {
    clearRevokedAccountMarker(storage);
    return { purgedDid: marker.did };
  }
  return { purgedDid: null };
}
