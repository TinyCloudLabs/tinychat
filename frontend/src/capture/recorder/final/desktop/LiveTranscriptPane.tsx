import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { endLiveStart, type LiveStartStage } from "./liveStart";
import { LiveTranscriptSetup } from "./LiveTranscriptSetup";
import {
  finishedRowText,
  formatLiveTranscriptCopy,
  formatTranscriptTimestamp,
  liveTranscriptRows,
  pieceSeparator,
  speakerLabelForChannel,
  type LiveChannel,
  type LiveTranscriptSnapshot,
} from "./useLiveTranscript";

const CONTINUATION_GAP_MS = 30_000;

export function isContinuationLine(
  prevChannel: LiveChannel,
  prevEndMs: number,
  nextChannel: LiveChannel,
  nextStartMs: number,
): boolean {
  return prevChannel === nextChannel && nextStartMs - prevEndMs < CONTINUATION_GAP_MS;
}

function SearchIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-3.5-3.5" />
    </svg>
  );
}

function CopyIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V6a2 2 0 0 1 2-2h9" />
    </svg>
  );
}

function statusLabel(snapshot: LiveTranscriptSnapshot, paused: boolean): {
  tone: string;
  label: string;
} {
  if (paused) return { tone: "paused", label: "Paused" };
  switch (snapshot.status) {
    case "live":
      return { tone: "live", label: "Listening" };
    case "starting":
      return { tone: "starting", label: "Starting…" };
    case "degraded":
      return { tone: "degraded", label: "Live off" };
    case "unavailable":
      return { tone: "unavailable", label: "Off" };
    case "stopped":
      return { tone: "stopped", label: "Finished" };
    default:
      return { tone: "idle", label: "Ready" };
  }
}

export interface LiveTranscriptPaneProps {
  snapshot: LiveTranscriptSnapshot;
  paused: boolean;
  /** The recording is paused, or stands still and can be resumed; `paused` when not given. */
  resumable?: boolean;
  /** Where a live transcript the user started has got to; null when none is starting. */
  startStage?: LiveStartStage | null;
  /** Starts the live transcript in this recording; absent while the recorder cannot. */
  onStart?: () => void;
}

export function LiveTranscriptPane({
  snapshot,
  paused,
  resumable = paused,
  startStage = null,
  onStart,
}: LiveTranscriptPaneProps) {
  const [query, setQuery] = useState("");
  const clipboard = useCopyFeedback();
  const [atBottom, setAtBottom] = useState(true);
  const listRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);

  const trimmedQuery = query.trim().toLowerCase();
  const rows = useMemo(() => {
    const all = liveTranscriptRows(snapshot);
    if (!trimmedQuery) return all;
    // Search the finished text; live words still change.
    return all
      .filter((row) => finishedRowText(row).toLowerCase().includes(trimmedQuery))
      .map((row) => ({ ...row, liveText: null }));
  }, [snapshot, trimmedQuery]);

  const copyableText = useMemo(
    () => formatLiveTranscriptCopy(snapshot),
    [snapshot],
  );

  const scrollToLatest = () => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    atBottomRef.current = true;
    setAtBottom(true);
  };

  useEffect(() => {
    if (!atBottomRef.current || !listRef.current) return;
    listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [snapshot.segments, snapshot.partials]);

  const started = snapshot.status === "starting" || snapshot.status === "live";
  useEffect(() => {
    if (started) endLiveStart();
  }, [started, startStage]);

  const badge = statusLabel(snapshot, paused);
  const showUnavailable =
    snapshot.status === "unavailable" && snapshot.segments.length === 0;
  const hasEntries = rows.length > 0;

  return (
    <section
      className="nv-tr"
      aria-label="Live transcript"
      data-testid="desktop-live-transcript"
    >
      <div className="nv-tr-bar">
        <div className="nv-tr-status-group">
          <span className="nv-tr-badge" data-status={badge.tone}>
            <span className="nv-tr-dot" aria-hidden="true" />
            <span>{badge.label}</span>
          </span>
        </div>

        <div className="nv-tr-actions">
          <div className="nv-tr-search">
            <SearchIcon />
            <input
              type="search"
              aria-label="Search transcript"
              placeholder="Search transcript…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query.length > 0 && (
              <button
                type="button"
                className="nv-tr-clear"
                aria-label="Clear search"
                onClick={() => setQuery("")}
              >
                ×
              </button>
            )}
          </div>
          <button
            type="button"
            className="nv-tr-copy"
            aria-label="Copy transcript"
            disabled={!copyableText || clipboard.pending}
            onClick={() => void clipboard.copy(copyableText)}
          >
            <CopyIcon />
            <span role="status">{clipboard.label ?? "Copy"}</span>
          </button>
        </div>
      </div>

      {clipboard.failed && <p className="nv-tr-banner" role="alert">Couldn’t copy. Select the transcript text and copy it manually.</p>}
      {snapshot.status === "degraded" && snapshot.reason && (
        <p className="nv-tr-banner" role="status">
          {snapshot.reason}
        </p>
      )}

      <div className="nv-tr-stage">
        {showUnavailable ? (
          // Outside the log: a screen reader must not read out every step of the download.
          <div className="nv-tr-list nv-tr-list-setup">
            <LiveTranscriptSetup
              reason={snapshot.reason}
              paused={resumable}
              stage={startStage}
              onStart={onStart}
            />
          </div>
        ) : (
          <div
            ref={listRef}
            className="nv-tr-list"
            role="log"
            aria-live="polite"
            aria-relevant="additions text"
            onScroll={(event) => {
              const el = event.currentTarget;
              const nearBottom =
                Math.abs(el.scrollHeight - el.scrollTop - el.clientHeight) < 36;
              atBottomRef.current = nearBottom;
              setAtBottom((current) =>
                current === nearBottom ? current : nearBottom,
              );
            }}
          >
            {!hasEntries ? (
              <div className="nv-tr-empty">
                <p className="nv-tr-empty-body">
                  {trimmedQuery
                    ? "No matching lines"
                    : paused
                      ? "Recording paused — resume to continue live transcript."
                      : "Listening for speech…"}
                </p>
              </div>
            ) : (
              <div className="nv-tr-feed">
                {rows.map((row, idx) => {
                  const prev = rows[idx - 1];
                  const continuation =
                    prev !== undefined &&
                    isContinuationLine(prev.channel, prev.endMs, row.channel, row.startMs);
                  const liveOnly = row.parts.length === 0;
                  return (
                    // A screen reader hears a line once it is finished, not every live word.
                    <article
                      key={row.key}
                      className="nv-tr-row"
                      data-channel={row.channel}
                      data-partial={liveOnly ? "true" : undefined}
                      data-continuation={continuation ? "true" : undefined}
                      aria-live={liveOnly ? "off" : undefined}
                    >
                      <div className="nv-tr-meta">
                        {!continuation && (
                          <span className="nv-tr-speaker">
                            {speakerLabelForChannel(row.channel)}
                          </span>
                        )}
                        <time className="nv-tr-time">
                          {formatTranscriptTimestamp(row.startMs)}
                        </time>
                      </div>
                      <div className="nv-tr-bubble">
                        {row.parts.map((part, partIdx) => {
                          const before = row.parts[partIdx - 1];
                          return (
                            <Fragment key={part.id}>
                              {before && pieceSeparator(before.text, part.text)}
                              <span>{part.text}</span>
                            </Fragment>
                          );
                        })}
                        {row.liveText !== null && (
                          <span className="nv-tr-live" aria-live="off">
                            {!liveOnly && pieceSeparator(row.parts.at(-1)?.text ?? "", row.liveText)}
                            {row.liveText}
                            <span className="nv-tr-caret" aria-hidden="true" />
                          </span>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {!atBottom && hasEntries && (
          <button
            type="button"
            className="nv-tr-latest"
            onClick={scrollToLatest}
          >
            Jump to latest
          </button>
        )}
      </div>
    </section>
  );
}
