// Sam, 23:5xZ: "there can be a undo at the bottom like in sitrep for some of the actions that are not ui
// easy to do (like drop should remove the card)". An action that takes a card away (Drop this card, Acknowledge,
// Ask me later, Show me later) takes it away at once; a pill under the heading says what happened, counts the same
// 5 seconds as every send and offers Undo, which puts the card back where it was. Nothing reaches the agent until
// the count ends. One wait runs at a time: a new one sends the one before it now; a page that closes or hides sends
// it at once, as an answer's count does. A commit is the caller's held send (sendOwnerAction with { hold: true }): it
// lands in the page-close outbox before its first await, so a page that closes mid-write still sends it next launch.
import { useCallback, useEffect, useRef, useState } from "react";
import { UNDO_SECONDS } from "./cardKit";
import type { PillItem } from "./SendPills";
import { useOriginMoveDeferral } from "@/shell/OriginMoveNotice";

export interface UndoItem {
  /** The card it takes away, hidden from the list while the pill counts. */
  key: string;
  /** Every card it takes away, when it takes several ("Acknowledge all"); `key` stands for the item itself. */
  keys?: readonly string[];
  /** What happened: "Dropped", "Acknowledged", "Back at 08:00". */
  text: string;
  /** What a screen reader hears: "Dropping this card in 5 seconds. Undo is available until then." */
  announce: string;
  /** What the count ends with: the write the agent hears about. */
  commit: () => Promise<unknown>;
  /** Anything to put back on Undo beyond showing the card again. */
  undo?: () => void;
  /** Whether the undo pill also offers a "Send now" shortcut to flush immediately. */
  sendNow?: boolean;
  /** Optional per-item countdown override in seconds (defaults to hook option or UNDO_SECONDS = 5). */
  undoSeconds?: number;
}
export interface UndoBarOptions {
  /** Optional countdown length in seconds for this bar (defaults to UNDO_SECONDS = 5). */
  undoSeconds?: number;
}
interface Pending extends UndoItem { id: number; seq: number; endsAt: number; totalSeconds: number }

/** Maximum concurrent undo pills before older items commit immediately. */
const MAX_BARS = 5;
export function useUndoBar(
  onError: (message: string, cause?: unknown) => void,
  nextSeq?: () => number,
  options?: UndoBarOptions,
) {
  const [items, setItems] = useState<Pending[]>([]);
  // A page that is about to move to tinycloud.one waits while an action counts: its flush on the way out would write
  // the held send after the move had cleared this origin's outbox, and leave it behind.
  useOriginMoveDeferral(items.length > 0);
  // Cards whose commit is still being written: hidden until it lands (or fails), not only while the bar counts. A card
  // that came back as an open row in the seconds a slow write took was Clarissa's "Acknowledge" finding (production).
  const [committing, setCommitting] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [now, setNow] = useState(() => Date.now());
  const live = useRef<Pending[]>([]);
  const nextId = useRef(1);
  const seqRef = useRef(nextSeq);
  seqRef.current = nextSeq;
  const errorRef = useRef(onError);
  errorRef.current = onError;
  const defaultSecondsRef = useRef(options?.undoSeconds);
  defaultSecondsRef.current = options?.undoSeconds;
  const commit = useCallback((item: Pending) => {
    live.current = live.current.filter((other) => other.id !== item.id);
    setItems(live.current);
    const taken = item.keys ?? [item.key];
    setCommitting((current) => { const next = new Map(current); for (const key of taken) next.set(key, (current.get(key) ?? 0) + 1); return next; });
    const settled = () => setCommitting((current) => {
      const next = new Map(current);
      for (const key of taken) {
        const count = (current.get(key) ?? 0) - 1;
        if (count > 0) next.set(key, count); else next.delete(key);
      }
      return next;
    });
    // A plain sentence, never the store's own error text; the cause goes along so the caller can tell a held send.
    // A failed write brings the card back (with that sentence); a saved one leaves it with the response it wrote.
    item.commit().then(settled, (cause: unknown) => { settled(); errorRef.current("That didn't reach the agent.", cause); });
  }, []);
  // One tick a second while anything counts; each bar ends on its own time.
  useEffect(() => {
    if (!items.length) return;
    const timer = setInterval(() => {
      const at = Date.now();
      setNow(at);
      for (const item of live.current.filter((pending) => pending.endsAt <= at)) commit(item);
    }, 250);
    return () => clearInterval(timer);
  }, [items.length, commit]);
  // A closed or hidden page may never finish the count, so whatever waits is sent now; so on leaving the feed.
  useEffect(() => {
    const flush = () => { for (const item of [...live.current]) commit(item); };
    const hidden = () => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", hidden);
    return () => { window.removeEventListener("pagehide", flush); document.removeEventListener("visibilitychange", hidden); flush(); };
  }, [commit]);
  const push = useCallback((item: UndoItem) => {
    const id = nextId.current++;
    const seq = seqRef.current ? seqRef.current() : id;
    const rawSeconds = item.undoSeconds ?? defaultSecondsRef.current ?? UNDO_SECONDS;
    const totalSeconds = Number.isFinite(rawSeconds) && rawSeconds > 0 ? rawSeconds : UNDO_SECONDS;
    const pending: Pending = { ...item, id, seq, totalSeconds, endsAt: Date.now() + totalSeconds * 1000 };
    const kept = live.current.filter((other) => other.key !== item.key);
    live.current = [...kept, pending];
    for (const old of live.current.slice(0, Math.max(0, live.current.length - MAX_BARS))) commit(old);
    setNow(Date.now());
    setItems(live.current);
  }, [commit]);
  const undo = useCallback((id: number) => {
    const item = live.current.find((pending) => pending.id === id);
    live.current = live.current.filter((pending) => pending.id !== id);
    setItems(live.current);
    item?.undo?.();
  }, []);
  const latest = useCallback(() => {
    const top = live.current.at(-1);
    return top ? { seq: top.seq, undo: () => undo(top.id) } : null;
  }, [undo]);
  const latestFlushable = useCallback(() => {
    for (let index = live.current.length - 1; index >= 0; index -= 1) {
      const item = live.current[index]!;
      if (item.sendNow) return { seq: item.seq, flush: () => commit(item) };
    }
    return null;
  }, [commit]);
  const hidden = useCallback((key: string) => committing.has(key) || items.some((item) => (item.keys ?? [item.key]).includes(key)), [items, committing]);
  /** Flushes every pending bar item immediately. */
  const flushAll = useCallback(() => { for (const item of [...live.current]) commit(item); }, [commit]);
  const pills: PillItem[] = items.map((item) => ({
    id: `undo:${item.id}`,
    text: item.text,
    seconds: Math.max(1, Math.ceil((item.endsAt - now) / 1000)),
    ...(item.totalSeconds !== UNDO_SECONDS ? { undoSeconds: item.totalSeconds } : {}),
    onUndo: () => undo(item.id),
    ...(item.sendNow ? { onSendNow: () => commit(item) } : {}),
    status: item.announce,
  }));
  return { push, hidden, pills, flushAll, latest, latestFlushable };
}
