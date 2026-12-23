import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { withDeadline } from "@/lib/abortTimeout";
import {
  APPLE_SPEECH_MODEL_ID,
  COHERE_2B_MODEL_ID,
  COHERE_NANO_MODEL_ID,
  PARAKEET_110M_MODEL_ID,
} from "@/lib/localTranscriber";
import {
  getDesktopCaptureExtras,
  type DesktopCaptureExtras,
  type WhisperModelId,
  type WhisperModelInfo,
} from "@/lib/voiceNotes/desktopCaptureExtras";
import { downloadsReducer } from "./captureSettingsModel";

/** Preferred downloadable `tstt` live models before OS-native Apple Speech fallback. */
const TSTT_LIVE_PRIORITY: readonly WhisperModelId[] = [
  COHERE_NANO_MODEL_ID,
  PARAKEET_110M_MODEL_ID,
  COHERE_2B_MODEL_ID,
];
const LIVE_MODEL_IDS = new Set<string>([...TSTT_LIVE_PRIORITY, APPLE_SPEECH_MODEL_ID]);
const LIST_DEADLINE_MS = 15_000;
/** With no progress event for this long, ask the list: the last event may have been missed. */
const QUIET_MS = 15_000;

export type LiveTranscriptSetupState =
  /** No live model eligible on this device, or not the desktop app. */
  | { kind: "unsupported" }
  | { kind: "loading" }
  | { kind: "list-failed" }
  | { kind: "available" }
  | { kind: "downloading"; fraction: number }
  | { kind: "failed" }
  | { kind: "ready" };

/** The download this app last asked for. It outlives the view, so coming back never starts a second one. */
interface Attempt {
  id: WhisperModelId;
  pending: boolean;
  failed: boolean;
  settled: Promise<void>;
}
const attempts = new WeakMap<DesktopCaptureExtras, Attempt>();

function pickLiveSetupRow(rows: readonly WhisperModelInfo[]): {
  row: WhisperModelInfo | null;
  ready: boolean;
} {
  const tsttRows = TSTT_LIVE_PRIORITY.map((id) => rows.find((model) => model.id === id)).filter(
    (model): model is WhisperModelInfo => model !== undefined,
  );
  if (tsttRows.length > 0) {
    const downloaded = tsttRows.find((model) => model.downloaded);
    if (downloaded) return { row: downloaded, ready: true };
    return { row: tsttRows[0] ?? null, ready: false };
  }
  const apple = rows.find((model) => model.id === APPLE_SPEECH_MODEL_ID) ?? null;
  return { row: apple, ready: apple?.downloaded === true };
}

function startDownload(extras: DesktopCaptureExtras, id: WhisperModelId): Attempt {
  const attempt: Attempt = { id, pending: true, failed: false, settled: Promise.resolve() };
  attempt.settled = new Promise<void>((resolve) => resolve(extras.models.download(id))).then(
    () => {
      attempt.pending = false;
    },
    (error: unknown) => {
      console.error("[LiveTranscript] The download did not finish", error);
      attempt.pending = false;
      attempt.failed = true;
    },
  );
  attempts.set(extras, attempt);
  return attempt;
}

interface List {
  status: "loading" | "ready" | "error";
  row: WhisperModelInfo | null;
  ready: boolean;
}
const LOADING: List = { status: "loading", row: null, ready: false };

/**
 * Whether live transcripts can run on this device, and the download that makes them run.
 * Prefers local `tstt` models (`Cohere Transcribe 2.0 Nano`, `Parakeet TDT 110M (English)`,
 * `Cohere Transcribe 2.0`) and falls back to `Apple Speech` only when no `tstt` model is listed.
 * `models.list()` is the truth; progress events only move the bar.
 */
export function useLiveTranscriptSetup(): {
  state: LiveTranscriptSetupState;
  /** Downloads it, or tries again. Does nothing while a download is under way. */
  download(): void;
  /** Reads the list again after it failed. */
  recheck(): void;
} {
  const extras = getDesktopCaptureExtras();
  const [list, setList] = useState<List>(LOADING);
  const [downloads, dispatch] = useReducer(downloadsReducer, {});
  const [reads, countRead] = useReducer((count: number) => count + 1, 0);
  // The newest read; an older answer is dropped. Unmounting and starting a download also make reads stale.
  const request = useRef(0);
  const targetIdRef = useRef<WhisperModelId | null>(null);

  const read = useCallback(
    async (quiet = false) => {
      if (!extras) return;
      const mine = ++request.current;
      try {
        const rows = await withDeadline(LIST_DEADLINE_MS, () => extras.models.list());
        if (mine !== request.current) return;
        const { row, ready } = pickLiveSetupRow(rows);
        targetIdRef.current = row?.id ?? null;
        const attempt = attempts.get(extras);
        const targetId = row?.id ?? null;
        const matchingAttempt = attempt && targetId === attempt.id ? attempt : null;
        const idle = row !== null && !row.downloaded && !row.downloading;
        if (idle && matchingAttempt?.failed) {
          dispatch({ type: "fail", id: row.id, message: "" });
        } else if (idle && matchingAttempt?.pending) {
          // Our own download has not answered yet: it, not the list, says how it ends.
          dispatch({ type: "sync", models: [{ ...row, downloading: true }] });
        } else if (row) {
          dispatch({ type: "sync", models: [row] });
        }
        setList({ status: "ready", row, ready });
      } catch (error) {
        if (mine !== request.current) return;
        console.error("[LiveTranscript] Could not read what is downloaded", error);
        if (!quiet) setList((now) => ({ ...now, status: "error" }));
      }
      countRead();
    },
    [extras],
  );

  const follow = useCallback(
    (attempt: Attempt, isMounted: () => boolean) => {
      void attempt.settled.then(() => {
        if (isMounted()) void read();
      });
    },
    [read],
  );

  const mounted = useRef(false);
  useEffect(() => {
    if (!extras) return;
    let here = true;
    mounted.current = true;
    void read();
    const attempt = attempts.get(extras);
    if (attempt?.pending) follow(attempt, () => here);
    const stop = extras.models.onProgress(({ id, fraction, status }) => {
      if (status === "done" && LIVE_MODEL_IDS.has(id)) {
        if (id === targetIdRef.current) {
          setList((now) => (now.status === "error" ? LOADING : now));
          dispatch({ type: "progress", id, fraction });
        }
        void read();
        return;
      }
      if (id !== targetIdRef.current) return;
      if (status !== "error") {
        setList((now) => (now.status === "error" ? LOADING : now));
        dispatch({ type: "progress", id, fraction });
      } else if (!attempts.get(extras)?.pending) {
        dispatch({ type: "fail", id, message: "" });
        void read();
      }
    });
    return () => {
      here = false;
      mounted.current = false;
      request.current++;
      stop();
    };
  }, [extras, read, follow]);

  const activeId = list.row?.id ?? null;
  const row = activeId ? downloads[activeId] : undefined;
  useEffect(() => {
    if (row?.status !== "downloading") return;
    const timer = setTimeout(() => void read(true), QUIET_MS);
    return () => clearTimeout(timer);
  }, [row, reads, read]);

  const download = () => {
    if (!extras) return;
    const id = list.row?.id ?? attempts.get(extras)?.id;
    if (!id || attempts.get(extras)?.pending) return;
    request.current++;
    targetIdRef.current = id;
    dispatch({ type: "start", id });
    follow(startDownload(extras, id), () => mounted.current);
  };
  const recheck = () => {
    setList(LOADING);
    void read();
  };

  const state = ((): LiveTranscriptSetupState => {
    if (!extras) return { kind: "unsupported" };
    if (list.status === "error") return { kind: "list-failed" };
    if (list.status === "ready" && !list.row && !attempts.get(extras)?.pending) return { kind: "unsupported" };
    if (list.ready) return { kind: "ready" };
    if (row?.status === "downloading") return { kind: "downloading", fraction: row.fraction };
    if (row?.status === "error") return { kind: "failed" };
    if (!list.row) return { kind: "loading" };
    return { kind: list.row.downloaded ? "ready" : "available" };
  })();

  return { state, download, recheck };
}
