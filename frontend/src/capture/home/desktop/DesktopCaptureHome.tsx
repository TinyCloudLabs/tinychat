// Capture's home on the desktop layout (a rail or the sidebar, medium width
// and up; flag on): the Soft skin as one centred column. A quiet ring and
// Start recording (Back to recording · m:ss while the recorder is docked),
// Upload and Meeting, Connect existing meetings, what is still unsaved here,
// In progress, then Recent with its filters. The phone's home is
// ../SoftCaptureHome; this one shares its CSS and nothing else.
import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import {
  CheckIcon,
  ChevronRightIcon,
  MicIcon,
  XIcon,
  UploadIcon,
  VideoIcon,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

import { Skeleton } from "@/components/ui/skeleton";
import { PlatformContext } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { ONE_NAV_ENABLED } from "@/shell/navPins";
import { PATHS, notePath } from "@/shell/routes";
import { PAGE_COLUMN, PageHeader } from "@/shell/PageHeader";
import {
  InProgressRowsView,
  inProgressShown,
  type InProgressRowsViewProps,
} from "../../InProgressRows";
import type { LibraryStatus } from "../../library/LibraryListView";
import {
  formatClockDuration,
  formatSpokenDuration,
  groupByDay,
} from "../../library/formatters";
import type { LibraryItem } from "../../library/LibraryRow";
import { dayKeyOf, localDayKey } from "../../library/transcriptCalendar";
import { TranscriptCalendarView, shortDay } from "../../library/TranscriptCalendarView";
import {
  libraryRowAsideDuration,
  libraryRowBadge,
  libraryRowMeta,
  libraryRowTitle,
} from "../../library/LibraryRow";
import type { NotePipeline } from "@/lib/voiceNotes/notePipeline";
import { pipelineTranscriptStatus } from "@/capture/pipeline/PipelineTrackSummary";

import { RowBadge } from "../../library/RowBadge";
import { RecordingTitleEditField, RenameRecordingButton, useRecordingTitleEdit, useUserTitle } from "../../library/rename/RecordingRename";
import { KIND_ICON, libraryKind } from "../../library/libraryKinds";
import { CaptureSettings } from "../../recorder/final/desktop/CaptureSettings";
import { Toasts } from "../../recorder/final/desktop/Toasts";
import { HaloRing } from "../../recorder/final/halo";
import type { RecorderLayout } from "../../recorder/final/shellCapabilities";
import { shellAudioInputs } from "../../recorder/final/useAudioInputs";
import { recorderActive, useRecorder } from "../../recorder/RecorderProvider";
import { useRecordedElapsed } from "../../recorder/useRecordedElapsed";
import {
  dismissNotice,
  issueHasSheet,
  type CaptureIssues,
  type HomeIssue,
} from "../captureIssues";
import { HOME_COPY } from "../homeCopy";
import { IssueSheet } from "../IssueSheet";
import { useSoftTheme } from "../softTheme";
import { useIssueController } from "../useIssueController";
import { desktopHomeCapabilities } from "./captureHomeKind";
import { ConnectMeetingsLink } from "./ConnectMeetingsLink";
import { SystemAudioStart } from "./SystemAudioStart";
import {
  DESKTOP_HOME_COPY as COPY,
  forPlace,
  homePlace,
  placeWhere,
  type HomePlace,
} from "./desktopCopy";
import {
  getWhisperModel,
  retryWhisperJob,
  whisperJobMeta,
  WHISPER_JOB_COPY,
} from "@/capture/library/DesktopWhisperStatus";
import { whisperJobNeedsModel } from "@/lib/voiceNotes/desktop/desktopWhisper";
import { useDesktopWhisperJob } from "@/lib/voiceNotes/desktop/useDesktopWhisperJob";
import { ACTION_LABEL } from "@/lib/voiceNotes/notePipelineCopy";
import { GET_WHISPER_NO_SETTINGS } from "@/capture/recorder/final/desktop/openCaptureSettings";
import {
  desktopIssueMeta,
  desktopRecent,
  issueNeedsAttention,
  matchesRecentFilter,
  pendingNote,
  pendingTitle,
  RECENT_FILTERS,
  type DesktopEntry,
  type RecentFilter,
} from "./desktopRecent";
import "../../recorder/final/desktop/desktop.css";
import "./desktopHome.css";

export interface DesktopCaptureHomeProps {
  tcw: TinyCloudWeb;
  backendUrl: string;
  sessionStore: SessionStore;
  layout: Exclude<RecorderLayout, "phone">;
  inProgress: InProgressRowsViewProps;
  recent: { status: LibraryStatus; items: readonly LibraryItem[] };
  pipelines?: ReadonlyMap<string, NotePipeline>;
  onRetryRecent: () => void;
  onUpload: () => void;
  /** Absent while the notetaker is not available. */
  onMeeting?: () => void;
  now: Date;
  activityControl?: ReactNode;
}

function IdleHero(props: { theme: "night" | "day" }) {
  return (
    <div className="dch-hero" data-state="idle">
      <div className="dch-ring" aria-hidden="true">
        <HaloRing size={118} ticks={40} theme={props.theme} still />
      </div>
      <SystemAudioStart />
    </div>
  );
}

function DockedHero() {
  const recorder = useRecorder();
  const elapsedMs = useRecordedElapsed(recorder.elapsedMs, recorder);
  return (
    <div className="dch-hero" data-state="docked">
      <button
        type="button"
        className="dch-start"
        onClick={recorder.openSheet}
        aria-label={COPY.back}
        data-testid="capture-open-recorder"
      >
        <i className="dch-dot" aria-hidden="true" />
        <span>
          {COPY.back} ·{" "}
          <span className="tnum">
            {formatClockDuration(Math.floor(elapsedMs / 1000))}
          </span>
        </span>
      </button>
    </div>
  );
}

export function Hero(props: { theme: "night" | "day" }) {
  const recorder = useRecorder();
  return recorderActive(recorder) ? (
    <DockedHero />
  ) : (
    <IdleHero theme={props.theme} />
  );
}

function ActionPill(props: {
  icon: LucideIcon;
  label: string;
  ariaLabel: string;
  testId: string;
  onClick: () => void;
}) {
  const Icon = props.icon;
  return (
    <button
      type="button"
      className="dch-act"
      onClick={props.onClick}
      aria-label={props.ariaLabel}
      data-testid={props.testId}
    >
      <Icon className="soft-ico" aria-hidden="true" />
      {props.label}
    </button>
  );
}

export function PendingVoiceCard(props: {
  place: HomePlace;
  count: number;
  saving: boolean;
  note: string;
  onSaveNow: () => void;
  storageFull?: boolean;
}) {
  return (
    <div className="soft-card dch-mac" data-testid="voice-note-pending">
      <MicIcon className="soft-ico soft-card-icon" aria-hidden="true" />
      <div className="soft-card-text">
        <b>{pendingTitle(props.count, props.place)}</b>
        <span data-testid="voice-note-pending-note">{props.note}</span>
      </div>
      <span className="soft-pill-hit" data-hit-area="">
        <button
          type="button"
          className="soft-pill"
          onClick={props.onSaveNow}
          disabled={props.saving}
          data-testid="voice-note-retry"
        >
          {props.storageFull ? COPY.manageStorage : COPY.saveNow}
        </button>
      </span>
    </div>
  );
}

/** The pending-note listing could not be read: say so (the cause is logged where it failed) and offer Try again. */
export function ListFailedCard(props: {
  place: HomePlace;
  saving: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="soft-card dch-mac" data-testid="voice-note-list-failed">
      <MicIcon className="soft-ico soft-card-icon" aria-hidden="true" />
      <div className="soft-card-text">
        <b>
          {forPlace(props.place)("Couldn't check this phone for unsaved notes")}
        </b>
      </div>
      <span className="soft-pill-hit" data-hit-area="">
        <button
          type="button"
          className="soft-pill"
          onClick={props.onRetry}
          disabled={props.saving}
          data-testid="voice-note-list-retry"
        >
          Try again
        </button>
      </span>
    </div>
  );
}

function InProgress(props: {
  inProgress: InProgressRowsViewProps;
  place: HomePlace;
  issues: CaptureIssues;
}) {
  const { voice } = props.inProgress;
  const count = voice?.listing.state === "ok" ? voice.listing.count : 0;
  const card = voice !== undefined && count > 0;
  // The voice-note row is the card's (the generic row says "on this phone"); the rest show as they are.
  const rest: InProgressRowsViewProps = voice
    ? {
        ...props.inProgress,
        voice: { ...voice, listing: { state: "unknown" } },
      }
    : props.inProgress;
  const restShown = inProgressShown(rest);
  // A listing that failed is never shown as "nothing pending" (the generic row it replaces did the same).
  const listFailed = voice !== undefined && voice.listing.state === "error";
  if (!card && !listFailed && !restShown) return null;
  return (
    <section
      aria-labelledby="dch-in-progress-title"
      className="dch-in-progress"
      data-testid="soft-in-progress"
    >
      {(card || listFailed) && (
        <h2 id="dch-in-progress-title" className="soft-sect">
          {COPY.inProgress}
        </h2>
      )}
      {card && (
        <PendingVoiceCard
          place={props.place}
          count={count}
          saving={voice.saving}
          note={pendingNote(props.issues, voice.lastError, props.place, voice.saving)}
          onSaveNow={voice.onSaveNow}
          storageFull={voice.storageFull}
        />
      )}
      {listFailed && (
        <ListFailedCard
          place={props.place}
          saving={voice.saving}
          onRetry={voice.onSaveNow}
        />
      )}
      {restShown && (
        <div className="soft-legacy" data-with-card={card ? "true" : undefined}>
          <InProgressRowsView {...rest} />
        </div>
      )}
    </section>
  );
}

function rowLabel(parts: {
  title: string;
  badge: string | null;
  meta: string;
  durationSecs: number | null;
  attention: boolean;
  opensDetails: boolean;
}): string {
  const label = [parts.title, parts.badge, parts.meta];
  if (parts.durationSecs !== null)
    label.push(formatSpokenDuration(parts.durationSecs));
  if (parts.attention) label.push(HOME_COPY.needsAttention);
  if (parts.opensDetails) label.push(HOME_COPY.opensDetails);
  return label.filter(Boolean).join(". ");
}

/** Retry for a failed Whisper job, beside its row (Get model for one that waits for a model). A retry that could not start says so beside the row, with generic copy. */
export function WhisperRetryControl(props: {
  label: string;
  pending?: boolean;
  error: boolean;
  onRetry: () => void;
  text?: string;
  errorText?: string;
  testId?: string;
}) {
  const errorId = useId();
  return (
    <>
      <button
        type="button"
        className="dch-dismiss"
        aria-label={props.label}
        aria-describedby={props.error ? errorId : undefined}
        disabled={props.pending}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          props.onRetry();
        }}
        data-testid={props.testId ?? "recent-whisper-retry"}
      >
        {props.pending ? "Retrying…" : props.text ?? COPY.retry}
      </button>
      {props.error && (
        <p
          id={errorId}
          role="alert"
          className="soft-sheet-error dch-dismiss-error"
          data-testid="recent-whisper-retry-error"
        >
          {props.errorText ?? WHISPER_JOB_COPY.retryFailed}
        </p>
      )}
    </>
  );
}

/** Dismiss for a partial-audio notice. A dismissal that is not saved leaves the notice up, says so beside it, and keeps focus on the button. */
export function DismissControl(props: {
  label: string;
  error: string | null;
  onDismiss: () => void;
}) {
  const errorId = useId();
  return (
    <>
      <button
        type="button"
        className="dch-dismiss"
        aria-label={props.label}
        aria-describedby={props.error !== null ? errorId : undefined}
        onClick={props.onDismiss}
        data-testid="capture-issue-dismiss"
      >
        {COPY.dismiss}
      </button>
      {props.error !== null && (
        <p
          id={errorId}
          role="alert"
          className="soft-sheet-error dch-dismiss-error"
          data-testid="capture-issue-error"
        >
          {props.error}
        </p>
      )}
    </>
  );
}

export function RecentRow(props: {
  entry: DesktopEntry;
  now: Date;
  grouped: boolean;
  pipeline?: NotePipeline;
  /** The recorder's `dismissCaptureIssue`: whether the notice is dismissed (false: it could not be saved, and still shows). */
  onDismiss: (id: string) => boolean;
  /** A tap on a row whose failure has a sheet: the recording's id, and the row to return focus to. */
  onOpenIssue: (id: string, row: HTMLElement) => void;
}) {
  const { entry } = props;
  const place = homePlace(useContext(PlatformContext));
  const [dismissError, setDismissError] = useState<string | null>(null);
  const [retryError, setRetryError] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const whisperJob = useDesktopWhisperJob(
    entry.type === "item" && libraryKind(entry.item.source) === "note"
      ? entry.item.sourceId
      : null,
  );
  const userTitle = useUserTitle(entry.type === "item" ? entry.item : { id: "", title: null });
  const edit = useRecordingTitleEdit(entry.type === "item" ? entry.item : null, entry.type === "item" ? userTitle ?? libraryRowTitle(entry.item) : "");
  let icon: LucideIcon = MicIcon;
  let title: string = COPY.voiceNoteTitle;
  let meta: string;
  let durationSecs: number | null = null;
  let badge: string | null = null;
  let href: string | undefined;
  let attention = false;
  let dismissId: string | undefined;
  let retryId: string | undefined;
  let needsModel = false;
  let sourceId: string | undefined;
  let issueKind: HomeIssue["kind"] | undefined;
  let sheetId: string | undefined;
  if (entry.type === "item") {
    const { item } = entry;
    icon = KIND_ICON[libraryKind(item.source)];
    title = userTitle ?? libraryRowTitle(item);
    badge = libraryRowBadge(item, placeWhere(place));
    href = notePath(item.id);
    if (libraryKind(item.source) === "note") sourceId = item.sourceId;
    meta = libraryRowMeta(item, props.now, props.grouped);
    durationSecs = libraryRowAsideDuration(item, false);
    if (entry.partialId !== undefined) {
      meta = COPY.partialAudio;
      badge = null;
      durationSecs = item.durationSecs;
      dismissId = entry.partialId;
      issueKind = "partial_audio";
    } else if (entry.issue) {
      badge = null;
      durationSecs = item.durationSecs;
      meta = desktopIssueMeta(entry.issue, place);
      attention = issueNeedsAttention(entry.issue);
      issueKind = entry.issue.kind;
      if (issueHasSheet(entry.issue)) sheetId = item.sourceId;
    } else if (whisperJob && whisperJobMeta(whisperJob) !== null) {
      badge = null;
      durationSecs = item.durationSecs;
      meta = whisperJobMeta(whisperJob)!;
      // A note that waits for a Whisper model has not failed: it offers Get model, not Retry.
      needsModel = whisperJobNeedsModel(whisperJob);
      attention = whisperJob.state === "failed" && !needsModel;
      // A note waiting for a model (TC-1441: its own state, not failed) still carries its Get model action.
      if (whisperJob.state === "failed" || needsModel) retryId = item.sourceId;
    }
    if (entry.partialId === undefined && !entry.issue && props.pipeline) {
      const transcriptStatus = pipelineTranscriptStatus(props.pipeline);
      if (transcriptStatus !== null) meta = `${meta} · ${transcriptStatus}`;
    }
  } else if (entry.type === "partial") {
    meta = COPY.partialAudio;
    dismissId = entry.id;
    sourceId = entry.id;
    issueKind = "partial_audio";
  } else {
    meta = desktopIssueMeta(entry.issue, place);
    attention = issueNeedsAttention(entry.issue);
    sourceId = entry.id;
    issueKind = entry.issue.kind;
    if (issueHasSheet(entry.issue)) sheetId = entry.id;
  }
  const Icon = icon;
  const body = (
    <>
      <span
        className="soft-tile"
        aria-hidden="true"
        data-failed={attention ? "true" : undefined}
      >
        {attention ? (
          <span className="soft-tile-bang">!</span>
        ) : (
          <Icon className="soft-ico" />
        )}
      </span>
      <span className="soft-row-text">
        <b className="soft-row-title">{title}</b>
        <span
          className="soft-row-meta"
          data-failed={attention ? "true" : undefined}
        >
          {issueKind === "finalization_timed_out" && (
            <span className="soft-spinner" aria-hidden="true" />
          )}
          {badge && <RowBadge>{badge}</RowBadge>}
          {meta}
        </span>
      </span>
      {(durationSecs !== null ||
        href !== undefined ||
        sheetId !== undefined) && (
        <span className="soft-row-aside" aria-hidden="true">
          {durationSecs !== null && (
            <span className="tnum">{formatClockDuration(durationSecs)}</span>
          )}
          {(href !== undefined || sheetId !== undefined) && (
            <ChevronRightIcon className="soft-chev" />
          )}
        </span>
      )}
    </>
  );
  const label = rowLabel({
    title,
    badge,
    meta,
    durationSecs,
    attention,
    opensDetails: sheetId !== undefined,
  });
  if (edit?.editing) {
    return <li className="soft-row-item dch-row-item" data-testid="recent-item" data-source-id={sourceId}><RecordingTitleEditField edit={edit} /></li>;
  }
  return (
    <li
      className="soft-row-item dch-row-item"
      data-testid="recent-item"
      data-source-id={sourceId}
      data-issue={issueKind}
    >
      {sheetId !== undefined ? (
        <button
          type="button"
          className="soft-row"
          aria-label={label}
          onClick={(event) => props.onOpenIssue(sheetId, event.currentTarget)}
        >
          {body}
        </button>
      ) : href !== undefined ? (
        <Link to={href} className="soft-row" aria-label={label}>
          {body}
        </Link>
      ) : (
        <div role="group" className="soft-row" aria-label={label}>
          {body}
        </div>
      )}
      {edit && href !== undefined && <RenameRecordingButton edit={edit} />}
      {dismissId !== undefined && (
        <DismissControl
          label={COPY.dismissLabel(title)}
          error={dismissError}
          onDismiss={() =>
            setDismissError(dismissNotice(dismissId, props.onDismiss))
          }
        />
      )}
      {retryId !== undefined && (needsModel ? (
        <WhisperRetryControl
          label={ACTION_LABEL["get-model"]}
          text={ACTION_LABEL["get-model"]}
          testId="recent-whisper-get-model"
          error={retryError}
          errorText={GET_WHISPER_NO_SETTINGS}
          onRetry={() => setRetryError(!getWhisperModel())}
        />
      ) : (
        <WhisperRetryControl
          label={COPY.retryLabel(title)}
          error={retryError}
          pending={retrying}
          onRetry={() => {
            setRetryError(false);
            setRetrying(true);
            void retryWhisperJob(retryId, () => setRetryError(true)).finally(() => setRetrying(false));
          }}
        />
      ))}
    </li>
  );
}

export function FilterChips(props: {
  value: RecentFilter;
  onChange: (value: RecentFilter) => void;
}) {
  return (
    <div role="group" aria-label={COPY.filters} className="dch-chips">
      {RECENT_FILTERS.map((chip) => {
        const on = props.value === chip.value;
        return (
          <button
            key={chip.value}
            type="button"
            className="dch-chip"
            aria-pressed={on}
            onClick={() => props.onChange(chip.value)}
            data-testid={`recent-filter-${chip.value}`}
          >
            {on && <CheckIcon className="dch-chip-check" aria-hidden="true" />}
            {chip.label}
          </button>
        );
      })}
    </div>
  );
}

export interface RecentDay { key: string; date: Date }

export function RecentView(props: {
  status: LibraryStatus;
  items: readonly LibraryItem[];
  issues: CaptureIssues;
  filter: RecentFilter;
  pipelines?: ReadonlyMap<string, NotePipeline>;
  onFilter: (value: RecentFilter) => void;
  onRetry: () => void;
  onDismiss: (id: string) => boolean;
  onOpenIssue: (id: string, row: HTMLElement) => void;
  now: Date;
  /** The calendar's chosen day; without `onDay` there is no calendar. */
  day?: RecentDay | null;
  onDay?: (day: RecentDay | null) => void;
}) {
  const { items: all, filter, onDay } = props;
  const ofKind = useMemo(
    () => all.filter((item) => matchesRecentFilter(item.source, filter)),
    [all, filter],
  );
  // A chosen day counts only while it still has recordings of this kind; the list never shows an empty day.
  const chosen = props.day && ofKind.some((item) => dayKeyOf(item.startedAt) === props.day!.key) ? props.day : null;
  const ofDay = useMemo(
    () => (chosen ? all.filter((item) => dayKeyOf(item.startedAt) === chosen.key) : null),
    [all, chosen],
  );
  // Let a day this kind empties go for good, unless the first rows are still loading (they may hold it).
  const stale = props.day != null && chosen === null && !(props.status === "loading" && all.length === 0);
  useEffect(() => {
    if (stale) onDay?.(null);
  }, [stale, onDay]);
  // After the chip clears its day, focus goes back to that day on the calendar rather than to the page.
  const refocus = useRef<string | null>(null);
  useEffect(() => {
    const key = refocus.current;
    if (!key || props.day) return;
    refocus.current = null;
    document.querySelector<HTMLElement>(`[data-testid="capture-recent"] [data-testid="calendar-day"][data-day="${key}"]`)?.focus();
  });
  const select = useCallback(
    (next: { key: string; date: Date } | null) => onDay?.(next ? { key: next.key, date: next.date } : null),
    [onDay],
  );
  // A chosen day keeps its recordings' own failure and partial-audio notices, but not the rows with no recording yet
  // (they have no day).
  const recent = desktopRecent(
    ofDay ?? all,
    props.issues,
    filter,
    ofDay ? Number.POSITIVE_INFINITY : undefined,
  );
  const attention = ofDay ? [] : recent.attention;
  const { items } = recent;
  const none = attention.length === 0 && items.length === 0;
  const groups = groupByDay(items, props.now);
  return (
    <section
      aria-labelledby="dch-recent-title"
      className="dch-recent"
      data-return-focus=""
      data-testid="capture-recent"
    >
      <div className="dch-recent-head">
        <h2
          id="dch-recent-title"
          className="dch-recent-title soft-title"
          tabIndex={-1}
          data-return-focus-target=""
        >
          {COPY.recent}
        </h2>
        <FilterChips value={props.filter} onChange={props.onFilter} />
      </div>
      {onDay && (
        <TranscriptCalendarView
          items={ofKind}
          today={localDayKey(props.now)}
          selected={chosen?.key ?? null}
          onSelect={select}
        />
      )}
      {chosen && (
        <div className="dch-chips" data-testid="recent-day-filter">
          <span className="dch-chip" data-on="">
            <CheckIcon className="dch-chip-check" aria-hidden="true" />
            {shortDay(chosen.date, props.now)}
            <button
              type="button"
              className="dch-chip-clear"
              aria-label={`Clear filter: ${shortDay(chosen.date, props.now)}`}
              onClick={() => {
                refocus.current = chosen.key;
                onDay?.(null);
              }}
            >
              <XIcon aria-hidden="true" />
            </button>
          </span>
        </div>
      )}
      {props.status === "loading" && none ? (
        <div role="status">
          <span className="sr-only">{COPY.loadingRecent}</span>
          {Array.from({ length: 3 }, (_, i) => (
            <Skeleton key={i} shape="row" />
          ))}
        </div>
      ) : props.status === "failed" && none ? (
        <div className="soft-failed">
          <p>{COPY.recentFailed}</p>
          <button type="button" className="soft-link" onClick={props.onRetry}>
            {COPY.retryRecent}
          </button>
        </div>
      ) : none ? (
        <p className="soft-empty" data-testid="capture-recent-empty">
          {props.filter === "all" || props.items.length === 0
            ? COPY.recentEmpty
            : COPY.filterEmpty[props.filter]}
        </p>
      ) : (
        <>
          {attention.length > 0 && (
            <ul className="soft-list">
              {attention.map((entry) => (
                <RecentRow
                  key={`issue-${entry.type === "item" ? entry.item.id : entry.id}`}
                  entry={entry}
                  now={props.now}
                  grouped={false}
                  pipeline={entry.type === "item" ? props.pipelines?.get(entry.item.sourceId) : undefined}
                  onDismiss={props.onDismiss}
                  onOpenIssue={props.onOpenIssue}
                />
              ))}
            </ul>
          )}
          {groups.map((group) => (
            <div key={group.label} className="dch-day">
              <h3 className="dch-day-label">{group.label}</h3>
              <ul className="soft-list">
                {group.items.map((entry) => (
                  <RecentRow
                    key={entry.item.id}
                    entry={entry}
                    pipeline={props.pipelines?.get(entry.item.sourceId)}
                    now={props.now}
                    grouped
                    onDismiss={props.onDismiss}
                    onOpenIssue={props.onOpenIssue}
                  />
                ))}
              </ul>
            </div>
          ))}
        </>
      )}
    </section>
  );
}

export function DesktopCaptureHome(props: DesktopCaptureHomeProps) {
  const recorder = useRecorder();
  const platform = useContext(PlatformContext);
  const softTheme = useSoftTheme();
  const theme = softTheme === "soft-night" ? "night" : "day";
  const caps = desktopHomeCapabilities(platform, props.layout);
  const place = homePlace(platform);
  const [filter, setFilter] = useState<RecentFilter>("all");
  const [day, setDay] = useState<RecentDay | null>(null);
  // The same issue state and sheet as the phone home, over the recorder's issues and what native parked.
  const issues = useIssueController(
    true,
    recorder.captureIssues,
    recorder.dismissCaptureIssue,
  );
  const headActions = (
    <div className="dch-head-actions">
      {props.activityControl}
      <Link
        to={PATHS.library}
        className="soft-header-link"
        data-testid="capture-library-link"
      >
        {COPY.library}
      </Link>
      {caps.settings !== null && (
        <CaptureSettings
          variant={caps.settings}
          inputs={shellAudioInputs()}
        />
      )}
    </div>
  );
  return (
    <div
      className={`soft-skin soft-home ${softTheme} dch`}
      data-layout={props.layout}
      data-testid="desktop-capture-home"
    >
      {!recorder.sheetOpen && <Toasts />}
      <div className="dch-scroll" data-scroll-root="">
        {ONE_NAV_ENABLED ? (
          <div className={cn(PAGE_COLUMN, "flex items-center justify-end pt-3")}>
            {headActions}
          </div>
        ) : (
          <PageHeader
            title={COPY.heading}
            className={PAGE_COLUMN}
            trailing={headActions}
          />
        )}
        <div className="dch-col">
          <Hero theme={theme} />
          <div className="dch-actions" data-testid="capture-actions">
            <ActionPill
              icon={UploadIcon}
              label={COPY.upload}
              ariaLabel={COPY.uploadLabel}
              testId="capture-upload"
              onClick={props.onUpload}
            />
            {props.onMeeting && (
              <ActionPill
                icon={VideoIcon}
                label={COPY.meeting}
                ariaLabel={COPY.meetingLabel}
                testId="capture-meeting"
                onClick={props.onMeeting}
              />
            )}
          </div>
          {caps.connectMeetings && (
            <ConnectMeetingsLink
              tcw={props.tcw}
              backendUrl={props.backendUrl}
              sessionStore={props.sessionStore}
            />
          )}
          <InProgress
            inProgress={props.inProgress}
            place={place}
            issues={issues.issues}
          />
          {issues.quarantineFailed && (
            <p
              role="alert"
              className="soft-quiet"
              data-testid="quarantine-failure"
            >
              {HOME_COPY.quarantineFailure}
            </p>
          )}
          {recorder.recoveryScanFailure !== null && (
            <p className="soft-quiet" data-testid="recovery-scan-failure">
              {COPY.scanFailure}
            </p>
          )}
          <RecentView
            status={props.recent.status}
            pipelines={props.pipelines}
            items={props.recent.items}
            issues={issues.issues}
            filter={filter}
            onFilter={setFilter}
            day={day}
            onDay={setDay}
            onRetry={props.onRetryRecent}
            onDismiss={recorder.dismissCaptureIssue}
            onOpenIssue={issues.openIssue}
            now={props.now}
          />
        </div>
      </div>
      <IssueSheet {...issues.sheet} layout="desktop" text={forPlace(place)} />
    </div>
  );
}
