import { useEffect, useRef, useState } from "react";
import { CheckIcon } from "lucide-react";

import { UNDO_SECONDS } from "./cardKit";

/** One line of the pill stack: a wait with Undo and its count, a write in flight, or a send that landed. */
export interface PillItem {
  id: string;
  text: string;
  /** Present while the count runs; the pill then has Undo. */
  seconds?: number;
  /** Total countdown length in seconds for the progress ring (defaults to UNDO_SECONDS = 5). */
  undoSeconds?: number;
  onUndo?: () => void;
  /** Optional flush callback to send immediately instead of waiting out the countdown. */
  onSendNow?: () => void;
  /** What a screen reader hears when the pill appears. */
  status: string;
  /** An answer's pill takes focus when it appears, since its card is gone. */
  focus?: boolean;
  /** A send that landed: marked with a tick. */
  done?: boolean;
}

const RING = 2 * Math.PI * 10;

function Pill({ item, onUndo }: { item: PillItem; onUndo: (item: PillItem) => void }) {
  const undo = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (item.focus) undo.current?.focus(); }, [item.focus]);
  const counting = item.seconds !== undefined && item.onUndo;
  const totalSeconds = item.undoSeconds !== undefined && item.undoSeconds > 0 ? item.undoSeconds : UNDO_SECONDS;
  const progress = counting ? Math.min(1, Math.max(0, item.seconds! / totalSeconds)) : 0;
  // Once its card folds away the pill is the only visible copy of the selected answer.
  const stacked = counting && item.onSendNow;
  // Escape undoes the wait that has focus; Enter on the pill (outside Undo) flushes when Send now is available.
  return <div onKeyDown={counting ? (event) => {
    if (event.key === "Escape") { event.preventDefault(); onUndo(item); return; }
    if (event.key === "Enter" && item.onSendNow && event.target !== undo.current) { event.preventDefault(); item.onSendNow(); }
  } : undefined}
    className={`pointer-events-auto flex min-h-11 min-w-[15rem] max-w-[calc(100%-1.5rem)] items-center justify-between gap-2 rounded-full bg-foreground py-1 pl-4 pr-2 text-[13.5px] font-semibold text-background shadow-[0_10px_24px_-8px_rgb(0_0_0/0.5)] ${stacked ? "max-sm:w-full max-sm:flex-wrap max-sm:gap-y-1 max-sm:rounded-2xl max-sm:pt-3" : ""}`}>
    <span className={`flex min-w-0 items-center gap-1.5 break-words ${stacked ? "max-sm:basis-full max-sm:pr-2" : ""}`}>{item.done && <CheckIcon aria-hidden className="size-4 shrink-0" />}<span className={stacked ? "min-w-0 max-sm:line-clamp-2 sm:truncate" : "min-w-0 truncate"}>{item.text}</span></span>
    {counting && <>
      <span aria-hidden className={stacked ? "max-sm:hidden" : undefined}>·</span>
      {item.onSendNow && <>
        <button type="button" data-send-now="" onClick={() => item.onSendNow?.()} className="min-h-11 shrink-0 rounded-full px-2.5 text-inherit hover:bg-background/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-foreground fine:min-h-8">Send now</button>
        <span aria-hidden>·</span>
      </>}
      <button ref={undo} type="button" onClick={() => onUndo(item)} className="min-h-11 shrink-0 rounded-full bg-background/20 px-3 text-inherit hover:bg-background/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-foreground fine:min-h-8">Undo</button>
      <span aria-hidden>·</span>
      <span aria-hidden className="relative mr-1 inline-flex size-6 shrink-0 items-center justify-center text-[12px] font-semibold tabular-nums">
        <svg viewBox="0 0 24 24" className="absolute inset-0 -rotate-90"><circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeOpacity=".25" strokeWidth="2" />
          <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray={RING} strokeDashoffset={RING * (1 - progress)}
            className="transition-[stroke-dashoffset] duration-1000 ease-linear motion-reduce:transition-none" /></svg>
        {item.seconds}
      </span>
    </>}
  </div>;
}

/**
 * Non-blocking bottom pill stack: shows independent pending countdowns with Undo (and optional Send now),
 * in-flight sends, and brief confirmation ticks without blocking the next decision.
 */
export function SendPills({ items }: { items: readonly PillItem[] }) {
  const [undone, setUndone] = useState(false);
  const counting = items.some((item) => item.seconds !== undefined);
  useEffect(() => { if (counting) setUndone(false); }, [counting]);
  const undo = (item: PillItem) => { item.onUndo?.(); setUndone(true); };
  return <>
    {!!items.length && <div data-send-pills="" className="pointer-events-none fixed inset-x-0 bottom-[calc(var(--tc-bottom-chrome,0px)+1rem)] z-50 flex flex-col items-center gap-2">
      {items.map((item) => <Pill key={item.id} item={item} onUndo={undo} />)}
    </div>}
    <div role="status" className="sr-only">{items.map((item) => <p key={item.id}>{item.status}</p>)}{!counting && undone && <p>Undone. Nothing was sent.</p>}</div>
  </>;
}
