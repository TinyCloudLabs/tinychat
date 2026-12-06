import { useEffect, useRef, useState } from "react";

/**
 * A switched-to saved chat reports `regular` and empty for about a frame before its history load starts. After this
 * long with no load and no messages, the chat has no copy to show (its read failed, or nothing is saved here): stop
 * the skeleton and say so, instead of shimmering forever. Details: TC-2766 item 1.6.
 */
export const HISTORY_GAP_MS = 2_000;
/** After the load ran and came back empty, a short wait so messages landing a render later never flash the notice. */
export const HISTORY_EMPTY_AFTER_LOAD_MS = 300;

export interface HistoryView {
  status: string | undefined;
  isLoading: boolean;
  isEmpty: boolean;
}

/**
 * What fills a chat's viewport. `settled` means this chat's history load has run (it went loading → not loading) or
 * the gap above passed without one. A brand-new chat never shows the skeleton: it has no history to load.
 */
export function historyBodyState({ status, isLoading, isEmpty }: HistoryView, settled: boolean): "skeleton" | "missing" | "messages" {
  if (status === "new") return "messages";
  if (isLoading) return "skeleton";
  if (isEmpty && status === "regular") return settled ? "missing" : "skeleton";
  return "messages";
}

/** `historyBodyState` for the chat `threadId`, tracking whether its load has settled. */
export function useHistoryBodyState(threadId: string | undefined, view: HistoryView, gapMs = HISTORY_GAP_MS) {
  const [settled, setSettled] = useState<{ id: string | undefined; done: boolean }>({ id: threadId, done: false });
  const sawLoading = useRef<{ id: string | undefined; seen: boolean }>({ id: threadId, seen: false });
  if (sawLoading.current.id !== threadId) sawLoading.current = { id: threadId, seen: false };
  if (view.isLoading) sawLoading.current.seen = true;
  const done = settled.id === threadId && settled.done;
  const waiting = view.status === "regular" && view.isEmpty && !view.isLoading && !done;

  useEffect(() => {
    if (!waiting) return;
    // The load already ran and came back with nothing: only a moment more to wait.
    const wait = sawLoading.current.seen ? Math.min(gapMs, HISTORY_EMPTY_AFTER_LOAD_MS) : gapMs;
    const timer = setTimeout(() => setSettled({ id: threadId, done: true }), wait);
    return () => clearTimeout(timer);
  }, [waiting, threadId, gapMs]);

  return historyBodyState(view, done);
}
