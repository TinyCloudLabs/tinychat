// The Library's recording calendar: a year of days, like a contribution graph,
// each shaded by how many recordings started that day. Hovering or focusing a
// day shows its recordings; choosing it shows only that day in the list below,
// and choosing it again (or clearing the chip) shows every day again. Only days
// with recordings can be chosen: an empty day is a plain square.
import { useEffect, useMemo, useRef, type KeyboardEvent } from "react";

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

const WEEKDAY_LABELS: Record<number, string> = { 1: "Mon", 3: "Wed", 5: "Fri" };

export function recordingCount(count: number): string {
  return count === 1 ? "1 recording" : `${count} recordings`;
}

export function longDay(date: Date): string {
  return date.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
}

/** A chosen day's chip and its cell's name: "Tue, Dec 9". */
export function shortDay(date: Date): string {
  return date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function dayLine(day: CalendarDay<LibraryItem>): string {
  const count = recordingCount(day.items.length);
  return day.seconds > 0 ? `${count} · ${formatSpokenDuration(day.seconds)}` : count;
}

export function DayPreview(props: { day: CalendarDay<LibraryItem> }) {
  const { day } = props;
  const newestFirst = [...day.items].sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
  const shown = newestFirst.slice(0, DAY_PREVIEW_LIMIT);
  const more = newestFirst.length - shown.length;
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

export function TranscriptCalendarView(props: {
  items: readonly LibraryItem[];
  now: Date;
  /** The chosen day's key, or null for every day. */
  selected: string | null;
  onSelect: (day: CalendarDay<LibraryItem> | null) => void;
}) {
  const { items, now, selected, onSelect } = props;
  const calendar = useMemo(() => buildTranscriptCalendar(items, now), [items, now]);
  const active = useMemo(() => [...calendar.days.keys()].sort(), [calendar]);
  const scroller = useRef<HTMLDivElement>(null);
  const cells = useRef(new Map<string, HTMLButtonElement>());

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
        <div ref={scroller} className="overflow-x-auto pb-1 [scrollbar-width:thin]">
          <div className="inline-flex gap-[3px] text-[10px] leading-none text-muted-foreground">
            <div className="mt-[14px] grid grid-rows-7 gap-[3px] pr-1" aria-hidden="true">
              {Array.from({ length: 7 }, (_, weekday) => (
                <span key={weekday} className="flex h-[11px] items-center">{WEEKDAY_LABELS[weekday] ?? ""}</span>
              ))}
            </div>
            {calendar.weeks.map((week, index) => {
              const month = calendar.months.find((candidate) => candidate.week === index);
              return (
                <div key={index} className="flex flex-col gap-[3px]">
                  <span aria-hidden="true" className="h-[11px] w-[11px] overflow-visible whitespace-nowrap">{month?.label ?? ""}</span>
                  {week.map((day, weekday) => {
                    if (!day) return <span key={weekday} className="size-[11px]" />;
                    if (day.items.length === 0) {
                      return <span key={day.key} aria-hidden="true" className={cn("size-[11px] rounded-[2px]", LEVEL_CLASS[0])} />;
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
                            aria-label={`${shortDay(day.date)}: ${dayLine(day)}`}
                            data-testid="calendar-day"
                            data-day={day.key}
                            data-level={day.level}
                            onClick={() => onSelect(chosen ? null : day)}
                            onKeyDown={(event) => move(event, day.key)}
                            className={cn(
                              "size-[11px] rounded-[2px] outline-none transition-shadow focus-visible:ring-2 focus-visible:ring-ring",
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
      <div aria-hidden="true" className="flex items-center justify-end gap-[3px] text-[10px] text-muted-foreground">
        <span className="pr-1">Fewer</span>
        {([0, 1, 2, 3, 4] as const).map((level) => (
          <span key={level} className={cn("size-[11px] rounded-[2px]", LEVEL_CLASS[level])} />
        ))}
        <span className="pl-1">More</span>
      </div>
    </section>
  );
}
