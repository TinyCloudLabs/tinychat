import { useCallback, useEffect, useState } from "react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { inBackground } from "@/lib/localFirst/requestLanes";
import { clearAccountFeedSyncCheck } from "@/lib/feedSyncCheck";
import { adaptiveFeedEnabled } from "./flag";
import { readCachedFeedPolicy, sameFeedPolicy, writeCachedFeedPolicy } from "./policyCache";
import {
  clearFeedPolicy,
  feedPolicyDatabase,
  markFeedPolicyClearPending,
  readFeedPolicy,
  saveFeedPolicy,
  syncFeedPolicy,
  type StoredFeedPolicy,
} from "./store";
import type { FeedPolicyV1 } from "./types";

export interface UseFeedPolicyResult {
  stored: StoredFeedPolicy | null;
  loading: boolean;
  /** True once the live `threads.feed_policy` read has resolved for this account/space. */
  loaded: boolean;
  save: (policy: FeedPolicyV1, promptText: string) => Promise<StoredFeedPolicy>;
  clear: () => Promise<void>;
  reload: () => void;
}

/**
 * Loads and persists the owner's `feed_policy` from owner-only `threads` SQL,
 * and delivers read-only copies to connected agents in the background.
 *
 * The device's last copy (policyCache.ts) is the first value, so a warm reload renders with the owner's windows and
 * Quiet hours at once; the `threads` read then revalidates it and keeps the same object when nothing changed.
 */
export function useFeedPolicy(tcw: TinyCloudWeb | null, enabled = adaptiveFeedEnabled()): UseFeedPolicyResult {
  const [stored, setStoredState] = useState<StoredFeedPolicy | null>(() => (enabled && tcw ? readCachedFeedPolicy(tcw) : null));
  const setStored = useCallback((next: StoredFeedPolicy | null) => {
    setStoredState((current) => (sameFeedPolicy(current, next) ? current : next));
  }, []);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [nonce, setNonce] = useState(0);

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  const did = tcw?.did;
  const spaceId = tcw?.spaceId;

  useEffect(() => {
    if (!enabled || !tcw || !spaceId) {
      setStored(null);
      setLoading(false);
      setLoaded(false);
      return;
    }
    // Another account or space: its own device copy (or none) until its read returns.
    setStored(readCachedFeedPolicy(tcw));
    setLoaded(false);
    let alive = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    setLoading(true);
    const load = (attempt: number) => {
      void Promise.resolve()
        .then(() => readFeedPolicy(feedPolicyDatabase(tcw)))
        .then((record) => {
          if (!alive) return;
          setStored(record);
          writeCachedFeedPolicy(tcw, record);
          setLoading(false);
          setLoaded(true);
        })
        .catch(() => {
          if (!alive) return;
          if (attempt === 0) {
            retryTimer = setTimeout(() => {
              if (alive) load(1);
            }, 1_500);
          } else {
            setLoading(false);
          }
        });
    };
    load(0);
    return () => {
      alive = false;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [tcw, did, spaceId, enabled, nonce, setStored]);

  const save = useCallback(
    async (policy: FeedPolicyV1, promptText: string): Promise<StoredFeedPolicy> => {
      if (!tcw) throw new Error("Sign in to save feed preferences");
      const saved = await saveFeedPolicy(feedPolicyDatabase(tcw), policy, promptText);
      setStored(saved);
      writeCachedFeedPolicy(tcw, saved);
      void inBackground(() => syncFeedPolicy(tcw, { record: saved })).catch((error: unknown) => {
        console.error("Syncing feed_policy to agents failed", error);
      });
      return saved;
    },
    [tcw, setStored],
  );

  const clear = useCallback(async () => {
    if (!tcw) return;
    await clearFeedPolicy(feedPolicyDatabase(tcw));
    setStored(null);
    writeCachedFeedPolicy(tcw, null);
    markFeedPolicyClearPending(tcw);
    clearAccountFeedSyncCheck(tcw.did, tcw.spaceId);
    void inBackground(() => syncFeedPolicy(tcw, { record: null })).catch((error: unknown) => {
      console.error("Clearing agent feed_policy copies failed", error);
    });
  }, [tcw, setStored]);

  return { stored, loading, loaded, save, clear, reload };
}
