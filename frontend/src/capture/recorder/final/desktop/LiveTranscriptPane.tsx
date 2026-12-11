import { useEffect, useMemo, useRef, useState } from "react";
import {
  formatLiveTranscriptCopy,
  formatTranscriptTimestamp,
  speakerLabelForChannel,
  type LiveTranscriptSnapshot,
} from "./useLiveTranscript";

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
      return { tone: "degraded", label: "Paused" };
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
  onOpenSettings?: () => void;
}

export function LiveTranscriptPane({
  snapshot,
  paused,
  onOpenSettings,
}: LiveTranscriptPaneProps) {
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const listRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const trimmedQuery = query.trim().toLowerCase();
  const filteredSegments = useMemo(() => {
    if (!trimmedQuery) return snapshot.segments;
    return snapshot.segments.filter((seg) =>
      seg.text.toLowerCase().includes(trimmedQuery),
    );
  }, [snapshot.segments, trimmedQuery]);

  const activePartials = useMemo(
    () => (trimmedQuery ? [] : snapshot.partials.filter((p) => p.text.trim().length > 0)),
    [snapshot.partials, trimmedQuery],
  );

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

  const handleCopy = async () => {
    if (!copyableText || typeof navigator === "undefined" || !navigator.clipboard) {
      return;
    }
    try {
      await navigator.clipboard.writeText(copyableText);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard write may fail without focus in headless runs.
    }
  };

  const badge = statusLabel(snapshot, paused);
  const showUnavailable =
    snapshot.status === "unavailable" && snapshot.segments.length === 0;
  const hasEntries = filteredSegments.length > 0 || activePartials.length > 0;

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
          {snapshot.provider && (
            <span className="nv-tr-provider">{snapshot.provider}</span>
          )}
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
            disabled={!copyableText}
            onClick={() => void handleCopy()}
          >
            <CopyIcon />
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
        </div>
      </div>

      {snapshot.status === "degraded" && snapshot.reason && (
        <p className="nv-tr-banner" role="status">
          {snapshot.reason}
        </p>
      )}

      <div className="nv-tr-stage">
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
          {showUnavailable ? (
            <div className="nv-tr-empty">
              <p className="nv-tr-empty-title">Live transcript unavailable</p>
              <p className="nv-tr-empty-body">
                {snapshot.reason ?? "Full transcript runs automatically when you stop."}
              </p>
              {onOpenSettings && (
                <button
                  type="button"
                  className="nv-tr-settings-btn"
                  onClick={onOpenSettings}
                >
                  Sound &amp; capture settings
                </button>
              )}
            </div>
          ) : !hasEntries ? (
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
              {filteredSegments.map((seg) => (
                <article
                  key={seg.id}
                  className="nv-tr-row"
                  data-channel={seg.channel}
                >
                  <div className="nv-tr-meta">
                    <span className="nv-tr-speaker">
                      {speakerLabelForChannel(seg.channel)}
                    </span>
                    <time className="nv-tr-time">
                      {formatTranscriptTimestamp(seg.startMs)}
                    </time>
                  </div>
                  <div className="nv-tr-bubble">{seg.text}</div>
                </article>
              ))}

              {activePartials.map((partial, idx) => (
                <article
                  key={`partial-${partial.channel}-${idx}`}
                  className="nv-tr-row"
                  data-channel={partial.channel}
                  data-partial="true"
                >
                  <div className="nv-tr-meta">
                    <span className="nv-tr-speaker">
                      {speakerLabelForChannel(partial.channel)}
                    </span>
                    <time className="nv-tr-time">
                      {formatTranscriptTimestamp(partial.startMs)}
                    </time>
                    <span className="nv-tr-dots" aria-hidden="true">
                      •••
                    </span>
                  </div>
                  <div className="nv-tr-bubble">{partial.text}</div>
                </article>
              ))}
            </div>
          )}
        </div>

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
