import { useEffect, useMemo } from "react";
import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { inBackground } from "@/lib/localFirst/requestLanes";
import { feedPolicyDatabase, type StoredFeedPolicy } from "../adaptive/store";
import type { HomeFeedSource } from "../feedStoreTypes";
import { chatFirstLooks } from "./firstLook";
import { historyOf } from "./history";
import { readCachedLearnedOrder, writeCachedLearnedOrder } from "./learnedCache";
import { learnInWorker } from "./learnRunner";
import { refreshLearnedOrder, type LearnedOrder } from "./refresh";
import { readLearnSetting } from "./store";

/** At most one round per account in this time, however often the Feed changes. */
export const REFRESH_EVERY_MS = 15 * 60_000;
const refreshedAt = new Map<string, number>();

export interface UseLearnedOrderInput {
  tcw: TinyCloudWeb | null | undefined;
  source: HomeFeedSource | null | undefined;
  policy: StoredFeedPolicy | null;
  backendUrl: string | undefined;
  sessionStore: SessionStore | undefined;
  /** The owner's "Learn my order" (useLearnSetting.ts): off means no visit kept, no model call and no learned order. */
  on: boolean;
}

/**
 * The learned order for this visit, or null while the rules decide alone: the owner has not turned it on, or a replay
 * of their own visits has not shown it to be better than the rules.
 *
 * It is read once when the Feed opens and stays: what the background round finds is used the next time the Feed opens,
 * so cards never move under the owner's hand.
 */
export function useLearnedOrder({ tcw, source, policy, backendUrl, sessionStore, on }: UseLearnedOrderInput): LearnedOrder | null {
  const did = tcw?.did;
  const spaceId = tcw?.spaceId;
  const learned = useMemo(
    () => (on && did && spaceId ? readCachedLearnedOrder({ did, spaceId }) : null),
    [on, did, spaceId],
  );

  useEffect(() => {
    if (!on || !tcw || !did || !spaceId || !source || !policy || !backendUrl || !sessionStore) return;
    const account = JSON.stringify([did, spaceId]);
    const controller = new AbortController();
    let running = false;
    const sameAccount = () => tcw.did === did && tcw.spaceId === spaceId;
    const refresh = () => {
      const snapshot = source.currentSnapshot?.();
      // Half a history would look like cards nobody posted and visits that never happened.
      if (!snapshot || snapshot.historyPending || snapshot.connectionError) return;
      const now = Date.now();
      if (now - (refreshedAt.get(account) ?? Number.NEGATIVE_INFINITY) < REFRESH_EVERY_MS) return;
      refreshedAt.set(account, now);
      running = true;
      void inBackground(async () => {
        if (controller.signal.aborted || !sameAccount()) return;
        const db = feedPolicyDatabase(tcw);
        // The owner's space decides, before any card is read: they may have turned this off on another device.
        if (!(await readLearnSetting(db)) || controller.signal.aborted || !sameAccount()) return;
        const next = await refreshLearnedOrder({
          db,
          history: historyOf(snapshot),
          policy: policy.policy,
          feedRules: policy.promptText,
          nowMs: now,
          look: chatFirstLooks(backendUrl, sessionStore),
          learn: learnInWorker,
          signal: controller.signal,
        });
        if (sameAccount() && !controller.signal.aborted) writeCachedLearnedOrder(tcw, next);
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) console.warn("Learning the For you order stopped", error instanceof Error ? error.message : "error");
      }).finally(() => { running = false; });
    };
    refresh();
    const unsubscribe = source.subscribe(refresh);
    return () => {
      controller.abort();
      // A round cut short does not count: the next Feed to open starts over.
      if (running) refreshedAt.delete(account);
      unsubscribe();
    };
  }, [on, tcw, did, spaceId, source, policy, backendUrl, sessionStore]);

  return learned?.state?.verdict.passes ? learned : null;
}
