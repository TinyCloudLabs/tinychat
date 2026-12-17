import { useEffect, useMemo, useState } from "react";
import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { inBackground } from "@/lib/localFirst/requestLanes";
import { feedPolicyDatabase, type StoredFeedPolicy } from "../adaptive/store";
import type { HomeFeedSource } from "../feedStoreTypes";
import { chatFirstLooks } from "./firstLook";
import { historyOf } from "./history";
import { readCachedLearnedOrder, writeCachedLearnSetting, writeCachedLearnedOrder } from "./learnedCache";
import { learnInWorker } from "./learnRunner";
import { refreshLearnedOrder, type LearnedOrder } from "./refresh";
import { readFirstLooks, readLearnSetting } from "./store";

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

/** The same looks, scores and topics, with the line of text the owner's space holds for each. */
export function withFirstLookText(order: LearnedOrder, stored: LearnedOrder["firstLooks"]): LearnedOrder {
  return {
    ...order,
    firstLooks: new Map([...order.firstLooks].map(([key, look]) => {
      const why = stored.get(key)?.why;
      return [key, why ? { ...look, why } : look];
    })),
  };
}

/**
 * The learned order for this visit, or null while the rules decide alone: the owner has not turned it on, or a replay
 * of their own visits has not shown it to be better than the rules.
 *
 * It is read once when the Feed opens and stays: what the background round finds is used the next time the Feed opens,
 * so cards never move under the owner's hand. Only the lines of text a first look wrote arrive a moment later, because the
 * device copy leaves them out: they change what a card says, never its place.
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
        // The owner's space decides, before any card is read: they may have turned this off on another device. Then this
        // device's copy of the learned order goes at once, not when the Feed next opens.
        if (!(await readLearnSetting(db))) {
          if (sameAccount()) writeCachedLearnSetting(tcw, false);
          return;
        }
        if (controller.signal.aborted || !sameAccount()) return;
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

  const order = learned?.state?.verdict.passes ? learned : null;
  const [texts, setTexts] = useState<{ of: LearnedOrder; withText: LearnedOrder } | null>(null);
  useEffect(() => {
    if (!order?.firstLooks.size || !tcw) return;
    let live = true;
    void inBackground(async () => {
      if (!live || tcw.did !== did || tcw.spaceId !== spaceId) return;
      const stored = await readFirstLooks(feedPolicyDatabase(tcw));
      if (live) setTexts({ of: order, withText: withFirstLookText(order, stored) });
    }).catch((error: unknown) => {
      // The cards keep their plain reasons.
      if (live) console.warn("Reading the Feed's first looks stopped", error instanceof Error ? error.message : "error");
    });
    return () => { live = false; };
  }, [order, tcw, did, spaceId]);

  return order && texts?.of === order ? texts.withText : order;
}
