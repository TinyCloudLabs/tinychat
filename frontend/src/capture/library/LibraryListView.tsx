// The Library's list (TC-761), a pure function of its props: the kind filter
// (or a named filter in its place), then the rows under their day, newest
// first. Loading shows skeleton rows; a list that did not load says so and
// offers Try again (never "nothing here"); an empty filter says what it holds.
import * as ToggleGroup from "@radix-ui/react-toggle-group";
import { CheckIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef } from "react";

import { Button } from "@/components/ui/button";
import { Empty } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { VOICE_NOTE_SOURCE } from "@/lib/voiceNotes/voiceNoteStore";
import { orphanIssues } from "../home/captureIssues";
import { SoftIssueRow } from "../home/SoftIssueRow";
import { useSoftHome } from "../home/softHome";
import { groupByDay } from "./formatters";
import { LIBRARY_FILTERS, SHARED_FILTER, emptyFilterText, matchesFilter, type LibraryFilter } from "./libraryKinds";
import { LibraryRow, type LibraryItem } from "./LibraryRow";
import { dayKeyOf, localDayKey, type CalendarDay } from "./transcriptCalendar";
import { TranscriptCalendarView, shortDay } from "./TranscriptCalendarView";
import type { ReceivedRecordingShare } from "@/lib/nativeShares/receivedShares";
import type { RecordStoreSnapshot } from "@/lib/nativeShares/spaceRecords";
import { SharedLibraryRows } from "../share/SharedLibraryRows";
import type { NotePipeline } from "@/lib/voiceNotes/notePipeline";
import type { NotePipelineView } from "@/lib/voiceNotes/useNotePipeline";
import type { AppPlatform } from "@/lib/platform";

export type LibraryStatus = "loading" | "ready" | "failed";

export interface LibraryListViewProps {
  status: LibraryStatus;
  items: readonly LibraryItem[];
  filter: LibraryFilter;
  onFilterChange: (filter: LibraryFilter) => void;
  onRetry: () => void;
  now: Date;
  /** The note open beside the list (wide screens). */
  selectedId?: string | null;
  /** Whether a sticky PageHeader sits above the list (true on its own screen; false in the wide two-pane column). */
  pushed?: boolean;
  pipelines?: ReadonlyMap<string, NotePipeline>;
  activityViews?: ReadonlyMap<string, NotePipelineView>;
  platform?: AppPlatform;
  /**
   * A named filter shown in place of the kind filter: only the voice notes whose recording id is in `ids` (null while
   * those are being read). Clearing it brings the kind filter back.
   */
  only?: { label: string; empty: string; ids: ReadonlySet<string> | null; onClear: () => void };
  /** The signed-in Library: recordings shared with this account, behind the "Shared with me" filter (TC-3195). */
  shared?: RecordStoreSnapshot<ReceivedRecordingShare>;
  /**
   * The day chosen on the recording calendar ("2026-12-09", local), or null for every day. With `onDayChange`, the
   * calendar shows above the list; without it, there is none.
   */
  day?: { key: string; date: Date } | null;
  onDayChange?: (day: { key: string; date: Date } | null) => void;
}

/**
 * The kind filter: one choice of four (a Radix ToggleGroup, type "single", so a
 * radio group). Unlike the equal-width SegmentedControl, each option is as wide
 * as its label, so all four sit on one row in a phone's width and in the
 * narrow list pane, and wrap rather than cut a label with large text. The
 * selected one has the selected tint, a primary edge, a check and a heavier
 * label, so selection never rests on colour alone.
 */
export function LibraryFilterControl(props: { value: LibraryFilter; onValueChange: (value: LibraryFilter) => void; withShared?: boolean }) {
  return (
    <ToggleGroup.Root
      type="single"
      value={props.value}
      // Pressing the selected option again would clear it; a filter always has one.
      onValueChange={(next) => {
        if (next) props.onValueChange(next as LibraryFilter);
      }}
      aria-label="Show"
      className="flex flex-wrap gap-1.5"
    >
      {(props.withShared ? [...LIBRARY_FILTERS, SHARED_FILTER] : LIBRARY_FILTERS).map((option) => {
        const selected = option.value === props.value;
        return (
          <ToggleGroup.Item
            key={option.value}
            value={option.value}
            className={cn(
              "tap-transparent flex min-h-11 min-w-11 items-center gap-1.5 rounded-full border px-3 text-callout font-medium transition-colors fine:min-h-8",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:opacity-60",
              selected ? "border-primary bg-selected font-semibold text-foreground" : "border-border text-muted-foreground hover:text-foreground",
            )}
          >
            {selected && <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />}
            {option.label}
          </ToggleGroup.Item>
        );
      })}
    </ToggleGroup.Root>
  );
}

/** A named filter that is on, with its name and a way to clear it. */
function OnlyFilterChip(props: { label: string; onClear: () => void; testId?: string }) {
  return (
    <div className="flex flex-wrap gap-1.5" data-testid={props.testId ?? "library-only-filter"}>
      <span className="flex min-h-11 items-center gap-1.5 rounded-full border border-primary bg-selected pl-3 text-callout font-semibold text-foreground fine:min-h-8">
        <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
        {props.label}
        <button
          type="button"
          onClick={props.onClear}
          aria-label={`Clear filter: ${props.label}`}
          className="tap-transparent flex size-11 items-center justify-center rounded-full text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:size-8"
        >
          <XIcon aria-hidden="true" className="size-4" />
        </button>
      </span>
    </div>
  );
}

export function LibraryListView(props: LibraryListViewProps) {
  const { status, items, filter, now, only, onDayChange } = props;
  // `only` is rebuilt by its owner on every render; what it filters by is whether it is on and its ids.
  const onlyOn = only !== undefined;
  const onlyIds = only?.ids;
  const ofKind = useMemo(
    () => onlyOn
      ? items.filter((item) => item.source === VOICE_NOTE_SOURCE && onlyIds?.has(item.sourceId) === true)
      : items.filter((item) => matchesFilter(item.source, filter)),
    [items, filter, onlyOn, onlyIds],
  );
  const calendarOn = onDayChange !== undefined && !only && filter !== "shared";
  const chosenKey = calendarOn ? props.day?.key ?? null : null;
  const ofDay = useMemo(
    () => (chosenKey ? ofKind.filter((item) => dayKeyOf(item.startedAt) === chosenKey) : null),
    [ofKind, chosenKey],
  );
  // A chosen day counts only while it still has recordings of this kind; otherwise it is let go (never an empty day).
  const day = ofDay && ofDay.length > 0 ? props.day! : null;
  // Let go of it for good, unless the list is still loading its first rows (they may hold it).
  const stale = props.day != null && day === null && !(status === "loading" && items.length === 0);
  useEffect(() => {
    if (stale) onDayChange?.(null);
  }, [stale, onDayChange]);
  const shown = day && ofDay ? ofDay : ofKind;
  // After the chip clears its day, focus goes back to that day on the calendar rather than to the page.
  const refocus = useRef<string | null>(null);
  useEffect(() => {
    const key = refocus.current;
    if (!key || props.day) return;
    refocus.current = null;
    document.querySelector<HTMLElement>(`[data-testid="calendar-day"][data-day="${key}"]`)?.focus();
  });
  const select = useCallback(
    (next: CalendarDay<LibraryItem> | null) => onDayChange?.(next ? { key: next.key, date: next.date } : null),
    [onDayChange],
  );
  // Soft skin only: recordings with a capture issue and no row yet, under the voice-note filters, and not on a chosen
  // day (they have none yet).
  const soft = useSoftHome();
  const orphans = soft && !only && !day && matchesFilter(VOICE_NOTE_SOURCE, filter) ? orphanIssues(items, soft.issues) : [];
  return (
    <div
      className={cn("flex flex-col gap-3", soft && "focus:outline-none")}
      data-testid="library-list"
      data-state={status}
      {...(soft ? { role: "region", "aria-label": "Library", tabIndex: -1, "data-return-focus": "" } : {})}
    >
      {only ? <OnlyFilterChip label={only.label} onClear={only.onClear} /> : <LibraryFilterControl value={filter} onValueChange={props.onFilterChange} withShared={props.shared !== undefined} />}
      {calendarOn && (
        <TranscriptCalendarView
          items={ofKind}
          today={localDayKey(now)}
          selected={day?.key ?? null}
          onSelect={select}
        />
      )}
      {day && (
        <OnlyFilterChip
          label={shortDay(day.date, now)}
          onClear={() => {
            refocus.current = day.key;
            onDayChange?.(null);
          }}
          testId="library-day-filter"
        />
      )}
      {!only && filter === "shared" && props.shared ? (
        <SharedLibraryRows shared={props.shared} now={now} selectedId={props.selectedId} />
      ) : (status === "loading" && items.length === 0 && orphans.length === 0) || only?.ids === null ? (
        <div role="status">
          <span className="sr-only">Loading your Library…</span>
          {Array.from({ length: 5 }, (_, i) => (
            <Skeleton key={i} shape="row" />
          ))}
        </div>
      ) : status === "failed" && items.length === 0 && orphans.length === 0 ? (
        <Empty
          data-testid="library-failed"
          title="Couldn’t load your Library."
          description="Check your connection, then try again."
          action={
            <Button type="button" variant="outline" onClick={props.onRetry}>
              <RefreshCwIcon aria-hidden="true" /> Try again
            </Button>
          }
        />
      ) : shown.length === 0 && orphans.length === 0 ? (
        <Empty
          data-testid="library-empty"
          title={only ? only.empty : items.length === 0 ? "Nothing here yet." : emptyFilterText(filter)}
          description={!only && items.length === 0 ? "Voice notes, uploads and meetings land here once they’re in your space." : undefined}
        />
      ) : (
        <>
          {status === "failed" && (
            <p role="alert" className="flex flex-wrap items-center gap-x-2 text-meta text-muted-foreground">
              Couldn’t refresh the Library.
              <Button type="button" variant="link" size="sm" className="h-11 px-0 fine:h-8" onClick={props.onRetry}>
                Try again
              </Button>
            </p>
          )}
          {orphans.length > 0 && (
            <ul className="flex flex-col">
              {orphans.map((orphan) => (
                <SoftIssueRow key={`issue-${orphan.id}`} {...orphan} testId="voice-note-item" />
              ))}
            </ul>
          )}
          {groupByDay(shown, now).map((group) => (
            <section key={group.label} aria-label={group.label}>
              <h3 className={cn("sticky z-[5] bg-background py-1.5 text-meta font-semibold text-muted-foreground", (props.pushed ?? true) ? "top-[calc(3.25rem+1px)]" : "top-0")}>{group.label}</h3>
              <ul className="flex flex-col">
                {group.items.map((item) => (
                  <LibraryRow key={item.id} item={item} now={now} grouped selected={props.selectedId === item.id} pipeline={props.pipelines?.get(item.sourceId)} activityView={props.activityViews?.get(item.sourceId)} platform={props.platform} />
                ))}
              </ul>
            </section>
          ))}
        </>
      )}
    </div>
  );
}
