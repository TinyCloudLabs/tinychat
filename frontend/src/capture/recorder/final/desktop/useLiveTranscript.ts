import { useEffect, useRef, useState } from "react";

export type LiveChannel = "mic" | "remote" | "mixed";

export type LiveStatus =
  | "idle"
  | "starting"
  | "live"
  | "paused"
  | "unavailable"
  | "degraded"
  | "stopped";

export interface LiveSegment {
  id: string;
  /** Counts up with every Resume; the first part of a recording may leave it out. */
  take?: number;
  channel: LiveChannel;
  startMs: number;
  endMs: number;
  text: string;
}

export interface LivePartial {
  take?: number;
  channel: LiveChannel;
  startMs: number;
  endMs: number;
  text: string;
}

export interface LiveTranscriptSnapshot {
  seq?: number;
  recordingId: string | null;
  status: LiveStatus;
  provider: string | null;
  reason: string | null;
  segments: LiveSegment[];
  partials: LivePartial[];
}

export type LiveTranscriptEventPayload =
  | ({ kind: "snapshot" } & LiveTranscriptSnapshot)
  | {
      kind: "segmentDelta";
      seq: number;
      recordingId: string | null;
      status: LiveStatus;
      provider: string | null;
      reason: string | null;
      upserts: LiveSegment[];
      removedIds: string[];
    }
  | {
      kind: "partials";
      seq: number;
      recordingId: string | null;
      status: LiveStatus;
      provider: string | null;
      reason: string | null;
      partials: LivePartial[];
    }
  | LiveTranscriptSnapshot;

export interface LiveTranscriptTransport {
  listen(
    event: string,
    handler: (event: { payload: LiveTranscriptEventPayload }) => void,
  ): Promise<() => void>;
  invoke<T>(cmd: string): Promise<T>;
}

async function loadTauriTransport(): Promise<LiveTranscriptTransport> {
  const [{ invoke }, { listen }] = await Promise.all([
    import("@tauri-apps/api/core"),
    import("@tauri-apps/api/event"),
  ]);
  return {
    listen: (event, handler) =>
      listen<LiveTranscriptEventPayload>(event, handler),
    invoke: <T,>(cmd: string) => invoke<T>(cmd),
  };
}

export const LIVE_TRANSCRIPT_EVENT = "exo://recorder-live-transcript";

export const EMPTY_LIVE_TRANSCRIPT: LiveTranscriptSnapshot = {
  recordingId: null,
  status: "idle",
  provider: null,
  reason: null,
  segments: [],
  partials: [],
};

const UNAVAILABLE_NON_TAURI: LiveTranscriptSnapshot = {
  recordingId: null,
  status: "unavailable",
  provider: null,
  reason: "Live transcription runs in the TinyCloud One desktop app.",
  segments: [],
  partials: [],
};

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function formatTranscriptTimestamp(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const sec = String(seconds).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${sec}`;
  }
  return `${minutes}:${sec}`;
}

export function speakerLabelForChannel(channel: LiveChannel): string {
  if (channel === "mic") return "Me";
  if (channel === "remote") return "Other";
  return "Transcript";
}

function channelRank(channel: LiveChannel): number {
  if (channel === "mic") return 0;
  if (channel === "remote") return 1;
  return 2;
}

function compareSegments(a: LiveSegment, b: LiveSegment): number {
  if (a.startMs !== b.startMs) return a.startMs - b.startMs;
  if (a.endMs !== b.endMs) return a.endMs - b.endMs;
  const rankDiff = channelRank(a.channel) - channelRank(b.channel);
  if (rankDiff !== 0) return rankDiff;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The local models cut a long sentence without a gap; a real pause is at least 450 ms. */
const SAME_LINE_GAP_MS = 100;

/** One line of the transcript: speech without a pause, finished and still live. */
export interface LiveTranscriptRow {
  key: string;
  channel: LiveChannel;
  startMs: number;
  endMs: number;
  /** Finished pieces in the order they were spoken. */
  parts: { id: string; text: string }[];
  /** Words still being heard at the end of the line. */
  liveText: string | null;
}

const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]/u;

/** The space between two pieces of one line; Chinese and Japanese have none. */
export function pieceSeparator(before: string, after: string): string {
  const last = Array.from(before).at(-1) ?? "";
  const first = Array.from(after)[0] ?? "";
  return UNSPACED_SCRIPT.test(last) && UNSPACED_SCRIPT.test(first) ? "" : " ";
}

function joinPieces(pieces: string[]): string {
  return pieces.reduce((line, piece) =>
    line ? `${line}${pieceSeparator(line, piece)}${piece}` : piece, "");
}

/** Finished text of a line. */
export function finishedRowText(row: LiveTranscriptRow): string {
  return joinPieces(row.parts.map((part) => part.text));
}

/** Lines in the order they started. Only a pause, a new speaker or Resume starts a new one. */
export function liveTranscriptRows(
  snapshot: Pick<LiveTranscriptSnapshot, "segments" | "partials">,
): LiveTranscriptRow[] {
  const rows: LiveTranscriptRow[] = [];
  const latest = new Map<string, LiveTranscriptRow>();
  const lane = (item: { channel: LiveChannel; take?: number }) => `${item.channel}:${item.take ?? 0}`;
  const rowFor = (item: { channel: LiveChannel; take?: number; startMs: number; endMs: number }, key: string) => {
    const previous = latest.get(lane(item));
    if (previous && item.startMs - previous.endMs < SAME_LINE_GAP_MS) {
      previous.endMs = Math.max(previous.endMs, item.endMs);
      return previous;
    }
    const row: LiveTranscriptRow = {
      key,
      channel: item.channel,
      startMs: item.startMs,
      endMs: item.endMs,
      parts: [],
      liveText: null,
    };
    latest.set(lane(item), row);
    rows.push(row);
    return row;
  };

  const segments = snapshot.segments
    .filter((seg) => seg.text.trim().length > 0)
    .sort(compareSegments);
  for (const seg of segments) {
    rowFor(seg, seg.id).parts.push({ id: seg.id, text: seg.text.trim() });
  }
  for (const partial of snapshot.partials) {
    const text = partial.text.trim();
    if (!text) continue;
    // The finished text arrives just before its live words are cleared.
    const finished = segments.some(
      (seg) =>
        lane(seg) === lane(partial) &&
        (seg.startMs === partial.startMs ||
          (seg.startMs < partial.startMs && partial.endMs <= seg.endMs)),
    );
    if (finished) continue;
    const row = rowFor(partial, `live:${lane(partial)}:${partial.startMs}`);
    row.liveText = row.liveText ? joinPieces([row.liveText, text]) : text;
  }
  return rows.sort(
    (a, b) =>
      a.startMs - b.startMs ||
      a.endMs - b.endMs ||
      channelRank(a.channel) - channelRank(b.channel),
  );
}

export function formatLiveTranscriptCopy(snapshot: LiveTranscriptSnapshot): string {
  return liveTranscriptRows(snapshot)
    .map((row) => {
      const text = joinPieces([
        ...row.parts.map((part) => part.text),
        ...(row.liveText ? [row.liveText] : []),
      ]);
      return `${formatTranscriptTimestamp(row.startMs)}  ${speakerLabelForChannel(row.channel)}: ${text}`;
    })
    .join("\n");
}

export function applyLiveTranscriptEvent(
  prev: LiveTranscriptSnapshot,
  payload: LiveTranscriptEventPayload,
): LiveTranscriptSnapshot {
  if ("kind" in payload) {
    if (payload.kind === "partials") {
      return {
        seq: payload.seq,
        recordingId: payload.recordingId,
        status: payload.status,
        provider: payload.provider,
        reason: payload.reason,
        segments: prev.segments,
        partials: payload.partials,
      };
    }
    if (payload.kind === "segmentDelta") {
      let segments = prev.segments;
      if (payload.upserts.length > 0 || payload.removedIds.length > 0) {
        const removeSet = new Set(payload.removedIds);
        const upsertMap = new Map(payload.upserts.map((seg) => [seg.id, seg]));
        const nextSegments: LiveSegment[] = [];
        for (const seg of prev.segments) {
          if (removeSet.has(seg.id)) continue;
          const replacement = upsertMap.get(seg.id);
          if (replacement) {
            nextSegments.push(replacement);
            upsertMap.delete(seg.id);
          } else {
            nextSegments.push(seg);
          }
        }
        for (const added of upsertMap.values()) {
          nextSegments.push(added);
        }
        nextSegments.sort(compareSegments);
        segments = nextSegments;
      }
      return {
        seq: payload.seq,
        recordingId: payload.recordingId,
        status: payload.status,
        provider: payload.provider,
        reason: payload.reason,
        segments,
        partials: prev.partials,
      };
    }
    return {
      ...(payload.seq !== undefined ? { seq: payload.seq } : {}),
      recordingId: payload.recordingId,
      status: payload.status,
      provider: payload.provider,
      reason: payload.reason,
      segments: payload.segments,
      partials: payload.partials,
    };
  }
  return payload;
}

function matchesRecording(
  payload: { recordingId: string | null },
  recordingId: string | null,
): boolean {
  if (!recordingId || !payload.recordingId) return true;
  return payload.recordingId === recordingId;
}

export function useLiveTranscript({
  recordingId,
  active,
  seed,
  transport,
}: {
  recordingId: string | null;
  active: boolean;
  seed?: LiveTranscriptSnapshot | null;
  transport?: LiveTranscriptTransport;
}): LiveTranscriptSnapshot {
  const tauri = Boolean(transport) || isTauriRuntime();
  const [live, setLive] = useState<LiveTranscriptSnapshot>(
    seed ?? (tauri ? EMPTY_LIVE_TRANSCRIPT : { ...UNAVAILABLE_NON_TAURI, recordingId }),
  );
  const prevRecordingIdRef = useRef<string | null>(recordingId);

  useEffect(() => {
    if (seed) {
      prevRecordingIdRef.current = recordingId;
      setLive(seed);
      return;
    }
    if (!tauri) {
      prevRecordingIdRef.current = recordingId;
      setLive({ ...UNAVAILABLE_NON_TAURI, recordingId });
      return;
    }
    const recordingChanged = prevRecordingIdRef.current !== recordingId;
    prevRecordingIdRef.current = recordingId;
    if (recordingChanged) {
      setLive(EMPTY_LIVE_TRANSCRIPT);
    }
    if (!active && !recordingId) {
      setLive(EMPTY_LIVE_TRANSCRIPT);
      return;
    }

    let cancelled = false;
    let unlisten: (() => void) | undefined;
    let heardFullSnapshot = false;
    let heardAnyEvent = false;
    let hydrated = false;
    let lastSeq = -1;
    const earlyDeltas: LiveTranscriptEventPayload[] = [];

    void (async () => {
      try {
        const activeTransport = transport ?? (await loadTauriTransport());
        if (cancelled) return;

        const stop = await activeTransport.listen(
          LIVE_TRANSCRIPT_EVENT,
          (event) => {
            if (cancelled || !event.payload) return;
            const payload = event.payload;
            if (!matchesRecording(payload, recordingId)) return;
            const seq = typeof payload.seq === "number" ? payload.seq : undefined;
            if (seq !== undefined) {
              if (seq <= lastSeq) return;
              lastSeq = seq;
            }
            heardAnyEvent = true;
            const isSnapshot =
              ("kind" in payload && payload.kind === "snapshot") ||
              !("kind" in payload);
            if (isSnapshot) {
              heardFullSnapshot = true;
              earlyDeltas.length = 0;
            } else if (!hydrated) {
              earlyDeltas.push(payload);
            }
            setLive((prev) => applyLiveTranscriptEvent(prev, payload));
          },
        );
        if (cancelled) {
          stop();
          return;
        }
        unlisten = stop;

        const current = await activeTransport.invoke<LiveTranscriptSnapshot>(
          "recorder_live_transcript",
        );
        hydrated = true;
        if (cancelled || !current || !matchesRecording(current, recordingId)) {
          return;
        }
        const currentSeq = typeof current.seq === "number" ? current.seq : undefined;
        if (
          heardFullSnapshot &&
          (currentSeq === undefined || currentSeq <= lastSeq)
        ) {
          return;
        }
        if (heardAnyEvent && currentSeq === undefined) {
          return;
        }

        const deltasToReplay = earlyDeltas.splice(0);
        let nextLastSeq = Math.max(lastSeq, currentSeq ?? -1);
        for (const delta of deltasToReplay) {
          if (typeof delta.seq === "number") {
            nextLastSeq = Math.max(nextLastSeq, delta.seq);
          }
        }
        lastSeq = nextLastSeq;

        setLive(() => {
          let next: LiveTranscriptSnapshot = current;
          let appliedSeq = currentSeq ?? -1;
          for (const delta of deltasToReplay) {
            const deltaSeq = typeof delta.seq === "number" ? delta.seq : undefined;
            if (deltaSeq !== undefined && deltaSeq <= appliedSeq) {
              continue;
            }
            if (deltaSeq !== undefined) {
              appliedSeq = deltaSeq;
            }
            next = applyLiveTranscriptEvent(next, delta);
          }
          return next;
        });
      } catch {
        if (!cancelled && !heardAnyEvent) {
          setLive({
            recordingId,
            status: "unavailable",
            provider: null,
            reason: "Live transcript is unavailable for this recording. Full transcript runs when you stop.",
            segments: [],
            partials: [],
          });
        }
      }
    })();

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [active, recordingId, seed, tauri, transport]);

  return seed ?? live;
}
