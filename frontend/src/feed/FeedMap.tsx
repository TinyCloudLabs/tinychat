// The Feed's top row: one quiet, theme-matched segmented bar over the stream. It is the
// stream's map: Needs you, Updates and History, each a tap that scrolls to that section; scrolling moves the
// highlight. The columns lean 42 / 34 / 24 %, because "Needs you 3" is the longest label, but no column shrinks below
// its own label and count, so a 320 px phone with two-digit counts never runs one label into the next. The
// indicator follows the selected button's measured box with the app's ease.
import { useLayoutEffect, useRef, useState } from "react";

import { cn } from "@/lib/utils";

import type { StreamSection } from "./feedStream";

const OPTIONS: readonly { value: StreamSection; label: string; weight: number }[] = [
  { value: "needs", label: "Needs you", weight: 42 },
  { value: "updates", label: "Updates", weight: 34 },
  { value: "history", label: "History", weight: 24 },
];

export function FeedMap({ value, needs, updates, present, onSelect, className }: {
  value: StreamSection; needs: number; updates: number;
  /** The sections that have rows; a map button for one with none is off. */
  present: Readonly<Record<StreamSection, boolean>>;
  onSelect: (section: StreamSection) => void; className?: string;
}) {
  const index = OPTIONS.findIndex((option) => option.value === value);
  const before = OPTIONS.slice(0, Math.max(0, index)).reduce((sum, option) => sum + option.weight, 0);
  const counts: Record<StreamSection, number> = { needs, updates, history: 0 };
  const navRef = useRef<HTMLElement>(null);
  const [box, setBox] = useState<{ left: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const nav = navRef.current;
    const button = nav?.querySelector<HTMLElement>(`[data-feed-map-section="${value}"]`);
    if (!nav || !button) { setBox(null); return; }
    const measure = () => setBox((prev) => prev?.left === button.offsetLeft && prev.width === button.offsetWidth
      ? prev : { left: button.offsetLeft, width: button.offsetWidth });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(nav);
    nav.querySelectorAll("button").forEach((node) => observer.observe(node));
    return () => observer.disconnect();
  }, [value]);
  return <nav ref={navRef} aria-label="Feed sections"
    className={cn("relative flex rounded-full bg-[var(--af-bg-track,#f1f1f4)] p-[3px] dark:bg-[var(--af-bg-track,#1c1c21)]", className)}>
    {index >= 0 && <span aria-hidden className="pointer-events-none absolute bottom-[3px] top-[3px] rounded-full bg-[var(--af-bg-seg-active,#ffffff)] shadow-[var(--af-seg-active-shadow,0_1px_3px_rgba(29,29,31,0.06),0_1px_1px_rgba(29,29,31,0.04))] transition-[left,width] duration-[250ms] ease-[cubic-bezier(.2,0,0,1)] motion-reduce:transition-none dark:bg-[var(--af-bg-seg-active,#2c2c34)]"
      style={box
        ? { left: `${box.left}px`, width: `${box.width}px` }
        : { left: `calc(3px + (100% - 6px) * ${before / 100})`, width: `calc((100% - 6px) * ${OPTIONS[index]!.weight / 100})` }} />}
    {OPTIONS.map((option) => {
      const checked = option.value === value;
      const count = counts[option.value];
      return <button key={option.value} type="button" data-feed-map-section={option.value} style={{ flex: `${option.weight} 1 0px` }} disabled={!present[option.value]} aria-current={checked ? "true" : undefined} onClick={() => onSelect(option.value)}
        className={cn("relative z-10 flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-1 text-[13px] leading-[18px] transition-[color,transform] duration-300 fine:min-h-8 active:scale-[0.96] max-[359px]:gap-1 max-[359px]:text-[12px]",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--af-accent,#4a4de7)] focus-visible:ring-offset-1 disabled:opacity-45 disabled:active:scale-100",
          "xl:text-[15px]",
          checked
            ? "font-medium text-[var(--af-ink-primary,#1d1d1f)] dark:text-[var(--af-ink-primary,#f5f5f7)]"
            : "font-normal text-[var(--af-ink-secondary,#6e6e73)] enabled:hover:text-[var(--af-ink-primary,#1d1d1f)] dark:text-[var(--af-ink-secondary,#a1a1aa)] dark:enabled:hover:text-[var(--af-ink-primary,#f5f5f7)]")}>
        {option.label}
        {count > 0 && <span aria-label={`, ${count}`} className={cn("text-[11px] xl:text-[13px] font-medium leading-[14px] tabular-nums",
          checked
            ? "text-[var(--af-accent,#4a4de7)]"
            : "text-[var(--af-ink-meta,#96969b)]")}>{count}</span>}
      </button>;
    })}
  </nav>;
}
