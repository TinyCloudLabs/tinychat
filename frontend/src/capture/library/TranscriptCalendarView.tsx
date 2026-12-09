// The Library's recording calendar: a year of days, like a contribution graph,
// each shaded by how many recordings started that day. Hovering or focusing a
// day shows its recordings; choosing it shows only that day in the list below,
// and choosing it again (or clearing the chip) shows every day again. Only days
// with recordings can be chosen: an empty day is a plain square. Under a touch
// pointer the year is a picture of density only: a day square is far below a
// 44 pt target, and a year of 44 pt squares is no longer a glance.
import { memo, useEffect, useMemo, useRef, useSyncExternalStore, type KeyboardEvent } from "react";

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { formatSpokenDuration, timeOfDay } from "./formatters";
import { libraryRowTitle, type LibraryItem } from "./LibraryRow";
import { buildTranscriptCalendar, type CalendarDay, type DensityLevel } from "./transcriptCalendar";

/** Titles a day's preview lists before "and N more". */
export const DAY_PREVIEW_LIMIT = 3;

const LEVEL_CLASS: Record<DensityLevel, string> = {
  0: "bg-surface-2",
  1: "bg-primary/25",
  2: "bg-primary/45",
  3: "bg-primary/70",
  4: "bg-primary",
};

const COARSE = "(pointer: coarse)";

function subscribeCoarse(onChange: () => void): () => void {
  if (typeof window === "undefined" || !window.matchMedia) return () => {};
  const query = window.matchMedia(COARSE);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/** True under a touch pointer, where a day square is too small to tap. */
function useCoarsePointer(): boolean {
  return useSyncExternalStore(subscribeCoarse, () => typeof window !== "undefined" && !!window.matchMedia?.(COARSE).matches, () => false);
}

const WEEKDAY_LABELS: Record<number, string> = { 1: "Mon", 3: "Wed", 5: "Fri" };

/** A day square: larger under a coarse pointer (touch), GitHub-sized under a mouse. */
const CELL = "size-3.5 fine:size-[11px]";

// Built once: a year of names, every render, would otherwise build a formatter per day.
const LONG_DAY = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
const SHORT_DAY = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });
const SHORT_DAY_YEAR = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });

export function recordingCount(count: number): string {
  return count === 1 ? "1 recording" : `${count} recordings`;
}

export function longDay(date: Date): string {
  return LONG_DAY.format(date);
}

/**
 * A chosen day's chip and its cell's name: "Tue, Dec 9", with the year when it is not this year's (a year of weeks
 * shows the same date twice).
 */
export function shortDay(date: Date, now: Date): string {
  return (date.getFullYear() === now.getFullYear() ? SHORT_DAY : SHORT_DAY_YEAR).format(date);
}

/** Epoch milliseconds, oldest for a missing or unreadable time. */
function startedMs(item: { startedAt: string | null }): number {
  const ms = item.startedAt ? Date.parse(item.startedAt) : Number.NaN;
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

/** Newest first, by the moment each started (not its text: offsets and fractions differ). */
export function newestFirst<T extends { startedAt: string | null }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const left = startedMs(a);
    const right = startedMs(b);
    return left === right ? 0 : right > left ? 1 : -1;
  });
}

/** Local midnight of a "2026-12-09" key. */
export function dateOfKey(key: string): Date {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(year!, month! - 1, day!);
}

function dayLine(day: CalendarDay<LibraryItem>): string {
  const count = recordingCount(day.items.length);
  return day.seconds > 0 ? `${count} · ${formatSpokenDuration(day.seconds)}` : count;
}

export function DayPreview(props: { day: CalendarDay<LibraryItem> }) {
  const { day } = props;
  const ordered = newestFirst(day.items);
  const shown = ordered.slice(0, DAY_PREVIEW_LIMIT);
  const more = ordered.length - shown.length;
  return (
    <div className="flex max-w-64 flex-col gap-1" data-testid="calendar-day-preview">
      <p className="font-semibold">{longDay(day.date)}</p>
      <p className="text-muted-foreground">{dayLine(day)}</p>
      <ul className="flex flex-col gap-0.5">
        {shown.map((item) => (
          <li key={item.id} className="flex gap-2">
            <span className="shrink-0 tabular-nums text-muted-foreground">{item.startedAt ? timeOfDay(new Date(item.startedAt)) : ""}</span>
            <span className="truncate">{libraryRowTitle(item)}</span>
          </li>
        ))}
      </ul>
      {more > 0 && <p className="text-muted-foreground">and {more} more</p>}
    </div>
  );
}

export const TranscriptCalendarView = memo(function TranscriptCalendarView(props: {
  items: readonly LibraryItem[];
  /** Today's local day key ("2026-12-09"): a string, so a new clock reading that is still today re-renders nothing. */
  today: string;
  /** The chosen day's key, or null for every day. */
  selected: string | null;
  onSelect: (day: CalendarDay<LibraryItem> | null) => void;
}) {
  const { items, today, selected, onSelect } = props;
  const now = useMemo(() => dateOfKey(today), [today]);
  const calendar = useMemo(() => buildTranscriptCalendar(items, now), [items, now]);
  const active = useMemo(() => [...calendar.days.keys()].sort(), [calendar]);
  const monthAt = useMemo(() => new Map(calendar.months.map((month) => [month.week, month.label])), [calendar]);
  const scroller = useRef<HTMLDivElement>(null);
  const cells = useRef(new Map<string, HTMLButtonElement>());
  const touch = useCoarsePointer();

  // The newest weeks are on the right: start there when the year is wider than the column.
  const shown = calendar.total > 0;
  useEffect(() => {
    const element = scroller.current;
    if (element) element.scrollLeft = element.scrollWidth;
  }, [shown]);

  if (!shown) return null;
  // The one day in the tab order: the chosen one, else the latest with recordings.
  const focusable = selected && calendar.days.has(selected) ? selected : active[active.length - 1];

  const move = (event: KeyboardEvent<HTMLButtonElement>, key: string) => {
    const index = active.indexOf(key);
    const next =
      event.key === "ArrowLeft" || event.key === "ArrowUp" ? active[index - 1]
      : event.key === "ArrowRight" || event.key === "ArrowDown" ? active[index + 1]
      : event.key === "Home" ? active[0]
      : event.key === "End" ? active[active.length - 1]
      : undefined;
    if (event.key === "Escape" && selected) {
      event.preventDefault();
      onSelect(null);
      return;
    }
    if (next === undefined) return;
    event.preventDefault();
    cells.current.get(next)?.focus();
  };

  return (
    <section aria-label="Recordings by day" data-testid="transcript-calendar" className="flex flex-col gap-1.5">
      <p className="text-meta text-muted-foreground">
        {recordingCount(calendar.total)} in the last year
      </p>
      <TooltipProvider delayDuration={150} skipDelayDuration={600} disableHoverableContent>
        <div ref={scroller} className="overflow-x-auto px-1 pb-1.5 pt-1 [scrollbar-width:thin]">
          <div className="inline-flex gap-[3px] text-[11px] leading-none text-muted-foreground">
            <div className="mt-[17px] fine:mt-[14px] grid grid-rows-7 gap-[3px] pr-1" aria-hidden="true">
              {Array.from({ length: 7 }, (_, weekday) => (
                <span key={weekday} className="flex h-3.5 items-center fine:h-[11px]">{WEEKDAY_LABELS[weekday] ?? ""}</span>
              ))}
            </div>
            {calendar.weeks.map((week, index) => {
              const month = monthAt.get(index);
              return (
                <div key={index} className="flex flex-col gap-[3px]">
                  <span aria-hidden="true" className={cn(CELL, "overflow-visible whitespace-nowrap")}>{month ?? ""}</span>
                  {week.map((day, weekday) => {
                    if (!day) return <span key={weekday} className={CELL} />;
                    if (day.items.length === 0 || touch) {
                      return <span key={day.key} aria-hidden="true" data-testid={touch && day.items.length > 0 ? "calendar-day-shade" : undefined} data-level={day.level} className={cn(CELL, "rounded-[2px]", LEVEL_CLASS[day.level])} />;
                    }
                    const chosen = day.key === selected;
                    return (
                      <Tooltip key={day.key}>
                        <TooltipTrigger asChild>
                          <button
                            ref={(element) => {
                              if (element) cells.current.set(day.key, element);
                              else cells.current.delete(day.key);
                            }}
                            type="button"
                            tabIndex={day.key === focusable ? 0 : -1}
                            aria-pressed={chosen}
                            aria-label={`${shortDay(day.date, now)}: ${dayLine(day)}`}
                            data-testid="calendar-day"
                            data-day={day.key}
                            data-level={day.level}
                            onClick={() => onSelect(chosen ? null : day)}
                            onKeyDown={(event) => move(event, day.key)}
                            className={cn(
                              CELL, "rounded-[2px] outline-none transition-shadow focus-visible:ring-2 focus-visible:ring-ring",
                              LEVEL_CLASS[day.level],
                              chosen && "ring-2 ring-foreground ring-offset-1 ring-offset-background",
                            )}
                          />
                        </TooltipTrigger>
                        <TooltipContent side="top" className="pointer-events-none text-callout">
                          <DayPreview day={day} />
                        </TooltipContent>
                      </Tooltip>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      </TooltipProvider>
      <div aria-hidden="true" className="flex items-center justify-end gap-[3px] text-[11px] text-muted-foreground">
        <span className="pr-1">Fewer</span>
        {([0, 1, 2, 3, 4] as const).map((level) => (
          <span key={level} className={cn("size-[11px] rounded-[2px]", LEVEL_CLASS[level])} />
        ))}
        <span className="pl-1">More</span>
      </div>
    </section>
  );
});
