import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { withDeadline } from "@/lib/abortTimeout";
import { LOCAL_APPLE_SPEECH_MODEL } from "@/lib/localTranscriber";
import {
  getDesktopCaptureExtras,
  type DesktopCaptureExtras,
  type WhisperModelInfo,
} from "@/lib/voiceNotes/desktopCaptureExtras";
import { downloadsReducer } from "./captureSettingsModel";

/** The one model live transcripts run on. A Mac that cannot run it does not list it. */
const LIVE_MODEL = LOCAL_APPLE_SPEECH_MODEL.id;
const LIST_DEADLINE_MS = 15_000;
/** With no progress event for this long, ask the list: the last event may have been missed. */
const QUIET_MS = 15_000;

export type LiveTranscriptSetupState =
  /** Not a Mac that can do it, or not the desktop app. */
  | { kind: "unsupported" }
  | { kind: "loading" }
  | { kind: "list-failed" }
  | { kind: "available" }
  | { kind: "downloading"; fraction: number }
  | { kind: "failed" }
  | { kind: "ready" };

/** The download this app last asked for. It outlives the view, so coming back never starts a second one. */
interface Attempt {
  pending: boolean;
  failed: boolean;
  settled: Promise<void>;
}
const attempts = new WeakMap<DesktopCaptureExtras, Attempt>();

function startDownload(extras: DesktopCaptureExtras): Attempt {
  const attempt: Attempt = { pending: true, failed: false, settled: Promise.resolve() };
  attempt.settled = new Promise<void>((resolve) => resolve(extras.models.download(LIVE_MODEL))).then(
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
}
const LOADING: List = { status: "loading", row: null };

/**
 * Whether live transcripts can run on this Mac, and the download that makes them run. `models.list()` is the truth;
 * progress events only move the bar.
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

  const read = useCallback(
    async (quiet = false) => {
      if (!extras) return;
      const mine = ++request.current;
      try {
        const rows = await withDeadline(LIST_DEADLINE_MS, () => extras.models.list());
        if (mine !== request.current) return;
        const row = rows.find((model) => model.id === LIVE_MODEL) ?? null;
        const attempt = attempts.get(extras);
        const idle = row !== null && !row.downloaded && !row.downloading;
        if (idle && attempt?.failed) dispatch({ type: "fail", id: LIVE_MODEL, message: "" });
        // Our own download has not answered yet: it, not the list, says how it ends.
        else if (idle && attempt?.pending) dispatch({ type: "sync", models: [{ ...row, downloading: true }] });
        else if (row) dispatch({ type: "sync", models: [row] });
        setList({ status: "ready", row });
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
      if (id !== LIVE_MODEL) return;
      if (status !== "error") {
        setList((now) => (now.status === "error" ? LOADING : now));
        dispatch({ type: "progress", id, fraction });
        if (status === "done") void read();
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

  const row = downloads[LIVE_MODEL];
  useEffect(() => {
    if (row?.status !== "downloading") return;
    const timer = setTimeout(() => void read(true), QUIET_MS);
    return () => clearTimeout(timer);
  }, [row, reads, read]);

  const download = () => {
    if (!extras || attempts.get(extras)?.pending) return;
    request.current++;
    dispatch({ type: "start", id: LIVE_MODEL });
    follow(startDownload(extras), () => mounted.current);
  };
  const recheck = () => {
    setList(LOADING);
    void read();
  };

  const state = ((): LiveTranscriptSetupState => {
    if (!extras) return { kind: "unsupported" };
    if (list.status === "error") return { kind: "list-failed" };
    if (list.status === "ready" && !list.row && !attempts.get(extras)?.pending) return { kind: "unsupported" };
    if (row?.status === "downloading") return { kind: "downloading", fraction: row.fraction };
    if (row?.status === "error") return { kind: "failed" };
    if (!list.row) return { kind: "loading" };
    return { kind: list.row.downloaded ? "ready" : "available" };
  })();

  return { state, download, recheck };
}
