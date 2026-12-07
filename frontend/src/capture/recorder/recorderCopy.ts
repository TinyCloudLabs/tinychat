// What the recorder says: the status, the limit, the transcription route and
// the receipt (plan §2.10). The mic-state sentences are the ones the Voice
// notes card has always used (`micStatusText`), moved here with it.

import type { MicState, MicStateReason } from "@/lib/voiceNotes/nativeVoiceNotes";
import { deviceName } from "@/lib/platform";
import type { RecorderPhase } from "./recorderReducer";

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total >= 3600) return `${Math.floor(total / 3600)}:${String(Math.floor(total % 3600 / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** How long before the limit the card starts showing it ("Recording 55:00 of 60:00"). */
const LIMIT_WARNING_MS = 5 * 60 * 1000;

/** "60-minute", or "15-second" for a limit that is not whole minutes (a test override). */
export function formatLimit(ms: number): string {
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `${ms / 3_600_000}-hour`;
  return ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000}-minute` : `${Math.round(ms / 1000)}-second`;
}

/** "3 hours", "1 hour", "15 minutes": a limit as a duration in a sentence ("Recordings stop after 3 hours."). */
export function formatLimitDuration(ms: number): string {
  const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return plural(ms / 3_600_000, "hour");
  return ms >= 60_000 && ms % 60_000 === 0 ? plural(ms / 60_000, "minute") : plural(Math.round(ms / 1000), "second");
}

export const AUTO_STOP_SECTION_HEADING = "Automatic stop";
export const AUTO_STOP_SWITCH_LABEL = "Stop after a set time";
export const AUTO_STOP_LABEL = "Stop recordings automatically";
export const autoStopOnHint = (limitMs: number) => `Recordings stop after ${formatLimitDuration(limitMs)}.`;
export const STOP_AFTER_LABEL = "Stop recording after";
/** Stored key "off" keeps the 3-hour limit for backwards compatibility with existing preferences. */
export const STOP_AFTER_OPTIONS: readonly { value: "15" | "30" | "60" | "120" | "off"; label: string }[] = [
  { value: "15", label: "15 min" },
  { value: "30", label: "30 min" },
  { value: "60", label: "1 h" },
  { value: "120", label: "2 h" },
  { value: "off", label: "3 h" },
];
export const STOP_AFTER_HINT = "New recordings stop after this time. You can extend a running recording up to 8 hours.";

/** The time-limit controls under "Stops at …" while recording. */
export const LIMIT_CONTROLS_LABEL = "Recording time limit";
export const ADD_15_MIN = "+15 min";
export const ADD_30_MIN = "+30 min";
export const NO_LIMIT = "Up to 8 h";
export const NO_LIMIT_HINT = "Removes the stop time for this recording. It runs until you stop it, for up to 8 hours.";
export const LIMIT_CHANGE_FAILED = "The time limit could not be changed. The recording still stops at the time shown.";
export const AUTO_STOP_OFF_HINT = "Recordings run until you stop them, for up to 8 hours.";
/** "Stop when a call ends" (Mac): its own switch under Automatic stop, on by default, apart from the call offer. */
export const CALL_END_STOP_LABEL = "Stop when a call ends";
export const CALL_END_STOP_HINT = "Stops recording shortly after your call ends, with a 20-second chance to keep going.";
/** The receipt's status after the Mac stopped a recording because its call ended. Generic: never the call's name. */
export const CALL_ENDED_STOP_NOTICE = "Stopped when the call ended.";

export const KEEP_RECORDING_TITLE = "Keep recording?";
export const keepRecordingBody = (stopAt: string) => `This recording stops at ${stopAt} unless you keep going.`;
export const KEEP_GOING = "Keep going";
export const STOP_NOW = "Stop now";
export const recordingContinuesUntil = (stopAt: string) => `Recording continues until ${stopAt}.`;

export function limitNoticeText(maxDurationMs: number): string {
  return `Stopped at the ${formatLimit(maxDurationMs)} limit.`;
}

/** What stopped an automatic capture; the duration limit is only one of the possible causes. */
export function autoStopNoticeText(reason: "max_duration" | "disk_full" | "write_failed" | "permission_revoked", maxDurationMs: number): string {
  switch (reason) {
    case "max_duration": return limitNoticeText(maxDurationMs);
    case "disk_full": return "Recording stopped because device storage is full.";
    case "write_failed": return "Recording stopped because audio could not be written.";
    case "permission_revoked": return "Recording stopped because microphone access was revoked.";
  }
}

// The card's mic-problem clauses, shared with the recorder's sentence under the timer.
const SILENCED_CLAUSE = "the system is blocking the microphone (a call, another app, or the mic privacy toggle)";
const NO_SIGNAL_CLAUSE = "no sound is reaching the microphone";

function interruptionText(reason: MicStateReason): string {
  switch (reason) {
    case "stalled":
      return "The microphone stopped sending sound. Reconnecting…";
    case "interruption":
      return "Paused by a call or Siri. Resumes when it ends.";
    case "call":
      return "Resumes when the call ends";
    case "resume_blocked":
      return "The microphone could not resume because the audio session is blocked.";
    case "mic_unavailable":
      return "The microphone is unavailable. Choose another input or reconnect it.";
    case "route_change":
      return "The microphone input changed. Waiting for capture to recover.";
    case "media_services_reset":
      return "Audio services restarted. Waiting for capture to recover.";
    case "read_error":
      return "The microphone could not be read. Waiting for capture to recover.";
    case "app_suspended":
      return "Recording was interrupted while the app was inactive.";
    default:
      return "Interrupted";
  }
}

/** Copy for what the OS is telling us about the microphone. */
export function micStatusText(
  phase: RecorderPhase,
  mic: { state: MicState; reason: MicStateReason },
  elapsedMs: number,
  maxDurationMs?: number,
): string {
  if (phase === "starting") return "Starting the microphone…";
  if (phase === "stopping" || phase === "saving") return `Saving on ${deviceName()}…`;
  if (phase !== "recording") return "Not recording. The microphone is off.";
  if (mic.state === "paused") return `Paused at ${formatDuration(elapsedMs)}. The microphone is off.`;
  if (mic.state === "interrupted") return interruptionText(mic.reason);
  if (mic.state === "needs_user") return `Recording needs you at ${formatDuration(elapsedMs)}. Tap to resume.`;
  const time = maxDurationMs !== undefined && elapsedMs >= maxDurationMs - LIMIT_WARNING_MS
    ? `${formatDuration(Math.min(elapsedMs, maxDurationMs))} of ${formatDuration(maxDurationMs)}`
    : formatDuration(elapsedMs);
  if (mic.state === "silenced") {
    return `Recording ${time}, but ${SILENCED_CLAUSE}.`;
  }
  if (mic.reason === "no_signal") {
    return `Recording ${time}, but ${NO_SIGNAL_CLAUSE}.`;
  }
  return `Recording ${time}`;
}

/** The mic is live but the OS or the input says something is wrong. */
export function micWarning(mic: { state: MicState; reason: MicStateReason }): "silenced" | "no-signal" | null {
  if (mic.state === "silenced") return "silenced";
  if (mic.reason === "no_signal") return "no-signal";
  return null;
}

/** The recorder's status line: short, with the timer and the meta line beside it. */
export function recorderStatusText(
  phase: RecorderPhase,
  mic: { state: MicState; reason: MicStateReason },
  _savePercent: number | null,
): string {
  if (phase === "starting") return "Starting the microphone…";
  if (phase === "stopping" || phase === "saving") return `Saving on ${deviceName()}…`;
  if (phase === "discarding") return "Discarding…";
  if (phase !== "recording") return "Not recording";
  if (mic.state === "paused") return "Paused · mic off";
  if (mic.state === "interrupted") return interruptionText(mic.reason);
  if (mic.state === "needs_user") return "Tap to resume";
  const warning = micWarning(mic);
  if (warning === "silenced") return "Mic silenced";
  if (warning === "no-signal") return "No sound from the microphone";
  return "Recording";
}

/** The sentence under the timer while the mic has a problem (the card's own words). */
export function micWarningSentence(mic: { state: MicState; reason: MicStateReason }): string | null {
  if (mic.state === "paused") return "Recording paused. The microphone is off.";
  if (mic.state === "interrupted") return interruptionText(mic.reason);
  if (mic.state === "needs_user") return "Recording needs you to tap Resume.";
  const warning = micWarning(mic);
  if (warning === "silenced") return sentence(SILENCED_CLAUSE);
  if (warning === "no-signal") return sentence(NO_SIGNAL_CLAUSE);
  return null;
}

function sentence(clause: string): string {
  return `${clause.charAt(0).toUpperCase()}${clause.slice(1)}.`;
}

/** "Voice note · started 9:28", or "Stops at 60:00" in the last five minutes. */
export function recorderMetaText(startedAt: number | null, elapsedMs: number, maxDurationMs: number): string {
  if (elapsedMs >= maxDurationMs - LIMIT_WARNING_MS) return `Stops at ${formatDuration(maxDurationMs)}`;
  return startedAt === null ? "Voice note" : `Voice note · started ${clockTime(startedAt)}`;
}

/** "9:41", in the phone's locale. */
export function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

export const RECEIPT_KEPT = `Kept on ${deviceName()}`;
export const FINALIZATION_PENDING =
  `Kept on ${deviceName()}. TinyCloud One will finish it automatically.`;
export const ISLAND_SAVED = `Saved on ${deviceName()}`;
export const ISLAND_KEPT = `Kept on ${deviceName()}`;
export const DISCARD_PROMPT = "Discard?";
/** The question as a screen reader hears it. */
export const DISCARD_PROMPT_SPOKEN = "Discard this recording?";
export const DISCARDED = "Recording discarded";

/** "Voice note · 0:42 · 9:41" */
export function receiptMetaText(durationMs: number, at: number): string {
  return `Voice note · ${formatDuration(durationMs)} · ${clockTime(at)}`;
}
