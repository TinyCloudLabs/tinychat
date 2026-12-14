import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { inBackground } from "@/lib/localFirst/requestLanes";
import { feedPolicyDatabase } from "../adaptive/store";
import { keepsLearnedOrder, readCachedLearnSetting, writeCachedLearnSetting } from "./learnedCache";
import { readLearnSetting, saveLearnSetting } from "./store";

/** "Learn my order": the owner's own choice, off until they turn it on. */
export interface LearnSetting {
  on: boolean;
  /** Saves the choice in the owner's space first, then uses it here. Rejects, and changes nothing, when it cannot save. */
  set: (on: boolean) => Promise<void>;
}

/**
 * Whether "For you" may learn this owner's order. The choice lives in the owner's space (`feed_ml_settings`), so it is
 * the same on every device; the device's copy only lets the Feed open in its final order. Null where there is nothing
 * to choose: signed out, or on a device that keeps no copy of the learned order.
 */
export function useLearnSetting(tcw: TinyCloudWeb | null | undefined, enabled: boolean): LearnSetting | null {
  const did = tcw?.did;
  const spaceId = tcw?.spaceId;
  const account = enabled && tcw && did && spaceId && keepsLearnedOrder(tcw) ? JSON.stringify([did, spaceId]) : null;
  const cached = useMemo(() => Boolean(account) && readCachedLearnSetting({ did, spaceId }), [account, did, spaceId]);
  const [known, setKnown] = useState<{ account: string; on: boolean } | null>(null);
  const saves = useRef(0);

  useEffect(() => {
    if (!account || !tcw) return;
    const before = saves.current;
    let live = true;
    void inBackground(async () => {
      if (!live || tcw.did !== did || tcw.spaceId !== spaceId) return;
      const on = await readLearnSetting(feedPolicyDatabase(tcw));
      // A choice made while this was on its way is the newer one.
      if (!live || saves.current !== before) return;
      writeCachedLearnSetting({ did, spaceId }, on);
      setKnown({ account, on });
    }).catch((error: unknown) => {
      if (live) console.warn("Reading whether For you may learn stopped", error instanceof Error ? error.message : "error");
    });
    return () => { live = false; };
  }, [account, tcw, did, spaceId]);

  const set = useCallback(async (on: boolean) => {
    if (!account || !tcw) return;
    saves.current += 1;
    await saveLearnSetting(feedPolicyDatabase(tcw), on, Date.now());
    writeCachedLearnSetting({ did, spaceId }, on);
    setKnown({ account, on });
  }, [account, tcw, did, spaceId]);

  const on = known?.account === account && known ? known.on : cached;
  return useMemo(() => (account ? { on, set } : null), [account, on, set]);
}
