import { createContext, useCallback, useContext, useSyncExternalStore } from "react";
import { SeenIndicator, type SeenIndicatorProps } from "./adaptive/SeenIndicator";
import { entryKey } from "./feedLineage";
import type { HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";

// Reads recorded on this visit do not affect rank. Notify only the indicator and open
// history of the exact issuance, leaving the rest of the stream out of the update.
export function createVisitReads(source: HomeFeedSource) {
  const pending = new Set<string>();
  const saved = new Map<string, string>();
  const listeners = new Map<string, Set<() => void>>();
  return {
    has: (key: string) => pending.has(key) || saved.has(key),
    at: (key: string) => saved.get(key),
    subscribe(key: string, notify: () => void) {
      const group = listeners.get(key) ?? new Set();
      listeners.set(key, group);
      group.add(notify);
      return () => {
        group.delete(notify);
        if (!group.size) listeners.delete(key);
      };
    },
    async mark(entry: HomeFeedEntry) {
      const key = entryKey(entry);
      if (entry.view.seenAt || pending.has(key) || saved.has(key)) return;
      pending.add(key);
      const at = new Date().toISOString();
      try {
        await source.markSeen(entry);
      } catch {
        return; // A later dwell can retry.
      } finally {
        pending.delete(key);
      }
      saved.set(key, at);
      listeners.get(key)?.forEach((notify) => notify());
      return at;
    },
  };
}

export const VisitReads = createContext<ReturnType<typeof createVisitReads> | null>(null);

function useVisitRead(key: string) {
  const reads = useContext(VisitReads);
  const subscribe = useCallback((notify: () => void) => reads?.subscribe(key, notify) ?? (() => {}), [reads, key]);
  const snapshot = () => reads?.at(key);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function withVisitRead(entry: HomeFeedEntry, seenAt?: string): HomeFeedEntry {
  return entry.view.seenAt || !seenAt ? entry : { ...entry, view: { ...entry.view, seenAt } };
}

export function useHistoryEntry(entry: HomeFeedEntry): HomeFeedEntry {
  return withVisitRead(entry, useVisitRead(entryKey(entry)));
}

export function CardSeenIndicator({ cardKey, unmarked, seen, justSeen, ...props }: SeenIndicatorProps & { cardKey: string; unmarked: boolean }) {
  const read = !!useVisitRead(cardKey);
  return <SeenIndicator {...props} seen={!unmarked && (seen || read)} justSeen={justSeen || read} />;
}
