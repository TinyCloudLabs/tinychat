import { useCallback, useEffect, useState } from "react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { inBackground } from "@/lib/localFirst/requestLanes";
import { adaptiveFeedEnabled } from "./flag";
import {
  clearFeedPolicy,
  feedPolicyDatabase,
  readFeedPolicy,
  saveFeedPolicy,
  syncFeedPolicy,
  type StoredFeedPolicy,
} from "./store";
import type { FeedPolicyV1 } from "./types";

export interface UseFeedPolicyResult {
  stored: StoredFeedPolicy | null;
  loading: boolean;
  save: (policy: FeedPolicyV1, promptText: string) => Promise<StoredFeedPolicy>;
  clear: () => Promise<void>;
  reload: () => void;
}

/**
 * Loads and persists the owner's `feed_policy` from owner-only `threads` SQL,
 * and delivers read-only copies to connected agents in the background.
 */
export function useFeedPolicy(tcw: TinyCloudWeb | null, enabled = adaptiveFeedEnabled()): UseFeedPolicyResult {
  const [stored, setStored] = useState<StoredFeedPolicy | null>(null);
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    if (!enabled || !tcw) {
      setStored(null);
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    void Promise.resolve()
      .then(() => readFeedPolicy(feedPolicyDatabase(tcw)))
      .then((record) => {
        if (!alive) return;
        setStored(record);
        setLoading(false);
        if (record) {
          void inBackground(() => syncFeedPolicy(tcw)).catch(() => {});
        }
      })
      .catch(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [tcw, enabled, nonce]);

  const save = useCallback(
    async (policy: FeedPolicyV1, promptText: string): Promise<StoredFeedPolicy> => {
      if (!tcw) throw new Error("Sign in to save feed preferences");
      const saved = await saveFeedPolicy(feedPolicyDatabase(tcw), policy, promptText);
      setStored(saved);
      void inBackground(() => syncFeedPolicy(tcw)).catch((error: unknown) => {
        console.error("Syncing feed_policy to agents failed", error);
      });
      return saved;
    },
    [tcw],
  );

  const clear = useCallback(async () => {
    if (!tcw) return;
    await clearFeedPolicy(feedPolicyDatabase(tcw));
    setStored(null);
    void inBackground(() => syncFeedPolicy(tcw)).catch((error: unknown) => {
      console.error("Clearing agent feed_policy copies failed", error);
    });
  }, [tcw]);

  return { stored, loading, save, clear, reload };
}
