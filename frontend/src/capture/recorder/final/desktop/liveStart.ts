import { useEffect, useSyncExternalStore } from "react";
import { useRecorder, type RecorderValue } from "../../RecorderProvider";
import { recordingKey } from "../notes/recordingKey";

/**
 * Starting the live transcript in the recording in progress. The app chooses it only when recording starts or
 * resumes, so the user's click pauses and then resumes. The state lives above the view: a long recording can take a
 * while to pause, and leaving the view meanwhile must not leave the recording paused.
 *
 * `failed`: recording went on, but the live transcript did not start.
 */
export type LiveStartStage = "pausing" | "resuming" | "waiting" | "failed";

interface LiveStart {
  key: string;
  stage: LiveStartStage;
}

/** How long an answered pause or resume may take to show in the microphone's state. */
const SETTLE_MS = 500;
/** How long the live transcript may take to report itself once recording has resumed. */
const LIVE_WAIT_MS = 5000;

let current: LiveStart | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const snapshot = () => current;
const set = (next: LiveStart | null) => {
  if (current === next) return;
  current = next;
  for (const listener of [...listeners]) listener();
};

const micLive = (mic: RecorderValue["mic"]) => mic.state === "recording" || mic.state === "silenced";

/** Only for the user's own click. Pauses then resumes a running recording, or resumes a paused one. */
export function beginLiveStart(recorder: RecorderValue): void {
  const key = recordingKey(recorder);
  if (key === null || recorder.phase !== "recording" || recorder.controlPending !== null) return;
  if (current?.key === key && current.stage !== "failed") return;
  if (micLive(recorder.mic)) {
    set({ key, stage: "pausing" });
    recorder.pause();
  } else {
    set({ key, stage: "resuming" });
    recorder.resume();
  }
}

/** The live transcript reported itself, so there is nothing left to wait for. */
export function endLiveStart(): void {
  if (current?.stage === "waiting" || current?.stage === "failed") set(null);
}

/** Forgets the start in progress (tests). */
export function clearLiveStart(): void {
  set(null);
}

export function useLiveStartStage(key: string | null): LiveStartStage | null {
  const start = useSyncExternalStore(subscribe, snapshot, snapshot);
  return start !== null && start.key === key ? start.stage : null;
}

/**
 * Carries a start from the pause to the resume. Mount it once, in an owner that stays mounted across minimise
 * (RecorderShell). It gives up, without touching the recording, when the recording stops, is discarded or changes,
 * or when the pause or the resume does not go through.
 */
export function useLiveStartDriver(): void {
  const recorder = useRecorder();
  const start = useSyncExternalStore(subscribe, snapshot, snapshot);
  const key = recordingKey(recorder);
  const { phase, mic, controlPending, resume } = recorder;
  const live = micLive(mic);
  const paused = mic.state === "paused" && mic.reason === "user";

  useEffect(() => {
    if (start === null || start !== current) return;
    if (start.key !== key || phase !== "recording") return set(null);
    if (controlPending !== null) return;
    const later = (ms: number, next: LiveStart | null) => {
      const timer = setTimeout(() => {
        if (current === start) set(next);
      }, ms);
      return () => clearTimeout(timer);
    };
    switch (start.stage) {
      case "pausing":
        if (paused) {
          set({ key, stage: "resuming" });
          resume();
          return;
        }
        return live ? later(SETTLE_MS, null) : set(null);
      case "resuming":
        return live ? set({ key, stage: "waiting" }) : later(SETTLE_MS, null);
      case "waiting":
        return live ? later(LIVE_WAIT_MS, { key, stage: "failed" }) : set(null);
      case "failed":
        return;
    }
  }, [start, key, phase, controlPending, live, paused, resume]);
}
