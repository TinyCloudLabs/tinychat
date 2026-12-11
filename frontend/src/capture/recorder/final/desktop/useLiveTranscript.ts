import { useEffect, useState } from "react";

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
  channel: LiveChannel;
  startMs: number;
  endMs: number;
  text: string;
}

export interface LivePartial {
  channel: LiveChannel;
  startMs: number;
  endMs: number;
  text: string;
}

export interface LiveTranscriptSnapshot {
  recordingId: string | null;
  status: LiveStatus;
  provider: string | null;
  reason: string | null;
  segments: LiveSegment[];
  partials: LivePartial[];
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

export function formatLiveTranscriptCopy(snapshot: LiveTranscriptSnapshot): string {
  const lines: string[] = [];
  for (const seg of snapshot.segments) {
    const text = seg.text.trim();
    if (!text) continue;
    lines.push(
      `${formatTranscriptTimestamp(seg.startMs)}  ${speakerLabelForChannel(seg.channel)}: ${text}`,
    );
  }
  for (const partial of snapshot.partials) {
    const text = partial.text.trim();
    if (!text) continue;
    lines.push(
      `${formatTranscriptTimestamp(partial.startMs)}  ${speakerLabelForChannel(partial.channel)}: ${text}`,
    );
  }
  return lines.join("\n");
}

function matchesRecording(
  snapshot: LiveTranscriptSnapshot,
  recordingId: string | null,
): boolean {
  if (!recordingId || !snapshot.recordingId) return true;
  return snapshot.recordingId === recordingId;
}

export function useLiveTranscript({
  recordingId,
  active,
  seed,
}: {
  recordingId: string | null;
  active: boolean;
  seed?: LiveTranscriptSnapshot | null;
}): LiveTranscriptSnapshot {
  const tauri = isTauriRuntime();
  const [live, setLive] = useState<LiveTranscriptSnapshot>(
    seed ?? (tauri ? EMPTY_LIVE_TRANSCRIPT : { ...UNAVAILABLE_NON_TAURI, recordingId }),
  );

  useEffect(() => {
    if (seed) {
      setLive(seed);
      return;
    }
    if (!tauri) {
      setLive({ ...UNAVAILABLE_NON_TAURI, recordingId });
      return;
    }
    if (!active && !recordingId) {
      setLive(EMPTY_LIVE_TRANSCRIPT);
      return;
    }

    let cancelled = false;
    let unlisten: (() => void) | undefined;

    void (async () => {
      try {
        const [{ invoke }, { listen }] = await Promise.all([
          import("@tauri-apps/api/core"),
          import("@tauri-apps/api/event"),
        ]);
        if (cancelled) return;

        const stop = await listen<LiveTranscriptSnapshot>(
          LIVE_TRANSCRIPT_EVENT,
          (event) => {
            if (cancelled || !event.payload) return;
            if (!matchesRecording(event.payload, recordingId)) return;
            setLive(event.payload);
          },
        );
        if (cancelled) {
          stop();
          return;
        }
        unlisten = stop;

        const current = await invoke<LiveTranscriptSnapshot>("recorder_live_transcript");
        if (!cancelled && current && matchesRecording(current, recordingId)) {
          setLive(current);
        }
      } catch {
        if (!cancelled) {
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
  }, [active, recordingId, seed, tauri]);

  return seed ?? live;
}
