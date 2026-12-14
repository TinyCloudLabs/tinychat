// The device's last copy of the learned order, so "For you" opens in its final order instead of moving cards when the
// `threads` read returns. Same rules as the feed_policy copy (adaptive/policyCache.ts): one per account and space,
// removed at sign-out, and none on native, where the projections live in the encrypted store. The lines of text a first
// look wrote about a card are left out: they stay in the owner's space.
import { RANK_TOPICS } from "@tinyboilerplate/core/feed/ranker";
import { FEED_RANKER_CACHE_PREFIX } from "../../lib/accountSignOutStorage";
import { nativeProjectionStoreFor } from "../../lib/replication/nativeReplicaStore";
import { parseLearnedState } from "./learn";
import type { LearnedOrder } from "./refresh";
import type { StoredFirstLook } from "./store";

type Account = object & { did?: string | null; spaceId?: string | null };

function slot(account: Account): { key: string; store: Storage } | null {
  if (!account.did || !account.spaceId || nativeProjectionStoreFor(account)) return null;
  try {
    const store = globalThis.localStorage;
    return store ? { key: `${FEED_RANKER_CACHE_PREFIX}${account.did.toLowerCase()}\u0000${account.spaceId}`, store } : null;
  } catch {
    return null;
  }
}

/** False on a device that keeps no copy: the Feed could not open in the learned order there. */
export const keepsLearnedOrder = (account: Account): boolean => slot(account) !== null;

/** Whether the owner had "Learn my order" on when this device last looked. */
export function readCachedLearnSetting(account: Account): boolean {
  const at = slot(account);
  try {
    return at?.store.getItem(`${at.key}\u0000on`) === "1";
  } catch {
    return false;
  }
}

/** Turned off, the device's copy of the learned order goes too. */
export function writeCachedLearnSetting(account: Account, on: boolean): void {
  const at = slot(account);
  if (!at) return;
  try {
    if (on) return at.store.setItem(`${at.key}\u0000on`, "1");
    at.store.removeItem(`${at.key}\u0000on`);
    at.store.removeItem(at.key);
  } catch {
    // Best effort: the owner's space has the choice, and every round reads it there first.
  }
}

/** Never throws; a damaged copy reads as none. */
export function readCachedLearnedOrder(account: Account): LearnedOrder | null {
  const at = slot(account);
  if (!at) return null;
  try {
    const value = JSON.parse(at.store.getItem(at.key) ?? "null") as { state?: unknown; firstLooks?: [string, StoredFirstLook][] } | null;
    const state = parseLearnedState(value?.state);
    if (!state || !Array.isArray(value?.firstLooks)) return null;
    const firstLooks = value.firstLooks.filter(([key, look]) => typeof key === "string" && Number.isFinite(look?.score) && RANK_TOPICS.includes(look.topic));
    return { state, firstLooks: new Map(firstLooks) };
  } catch {
    return null;
  }
}

/** Best effort: with storage full or unavailable the next open uses the rules. */
export function writeCachedLearnedOrder(account: Account, learned: LearnedOrder): void {
  const at = slot(account);
  if (!at) return;
  try {
    const firstLooks = [...learned.firstLooks].map(([key, { why: _text, ...look }]) => [key, look]);
    at.store.setItem(at.key, JSON.stringify({ state: learned.state, firstLooks }));
  } catch {
    // See above.
  }
}
