import { readableError } from "@/lib/readableError";
import { deviceName } from "@/lib/platform";
// "Use Private instead" for a note committed to Local: private cloud has to be on offer, and the
// note short enough for it. The on-device job is stopped first, and Private starts only once the
// phone's own record of the note says that job has ended, so the two never both transcribe it.
import { VoiceNotes } from "@/lib/voiceNotes/nativeVoiceNotes";
import { cancelOnDeviceNote } from "@/lib/voiceNotes/onDeviceSttStore";
import { pendingStore } from "@/lib/voiceNotes/recorderSaves";
import { privateRefusal, type PrivateAudioSource, type PrivateEligibilityRefusal, type VoiceNoteTranscriptionProps } from "./transcriptionProps";
import { formatExactDuration } from "@/capture/library/formatters";
import { PRIVATE_DURATION_MARGIN_SECONDS, type PrivateStartRefusal, type TranscriptionAdmissionRefusal } from "@/lib/voiceNotes/voiceNoteTranscription";

const PRIVATE_REFUSAL_COPY: Record<TranscriptionAdmissionRefusal, string> = {
  checking: "Private transcription is still checking. Try again in a moment.",
  unavailable: "Private transcription is unavailable right now. Try again later.",
  "limits-unknown": "Private's limits aren't available right now. Try again later.",
  "limits-exceeded": "This recording is larger than the advertised Private upload limit.",
  "check-failed": "Couldn’t check Private transcription. Try again in a moment.",
  "no-consent": "Enable Private transcription before trying again.",
  "account-changed": "Your account changed. Try again after signing in.",
  "choice-persistence-failed": "Could not save this Private choice on this device. Check storage and retry.",
};

/** The copy for a Private start refused by service state, duration, bytes, or the browser's WAV payload ceiling. */
export function privateRefusalCopy(refusal: PrivateStartRefusal | PrivateEligibilityRefusal): string {
  if (typeof refusal === "string") return PRIVATE_REFUSAL_COPY[refusal];
  if (refusal.kind === "browser-wav-too-large") {
    return "This recording is too long for Private transcription in the browser. Use the desktop or phone app to transcribe it privately.";
  }
  if (refusal.kind === "bytes") return PRIVATE_REFUSAL_COPY["limits-exceeded"];
  if (refusal.kind === "unknown") return PRIVATE_REFUSAL_COPY["limits-unknown"];
  return `Private Transcription accepts notes up to ${formatExactDuration(refusal.limitSeconds - PRIVATE_DURATION_MARGIN_SECONDS, "floor")}. This note is ${formatExactDuration(refusal.durationSeconds, "ceil")}.`;
}

export function privateInsteadOffered(
  transcription: VoiceNoteTranscriptionProps | undefined,
  noteId: string,
  durationSecs: number | null,
  source?: PrivateAudioSource,
): boolean {
  if (!transcription || transcription.availability !== "available" || !transcription.consented) return false;
  if (privateRefusal(transcription, durationSecs, null, source) !== null) return false;
  const job = transcription.jobs.get(noteId);
  return job?.kind !== "active" && job?.kind !== "done";
}


export interface StopWait {
  intervalMs: number;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
}

export const DEFAULT_STOP_WAIT: StopWait = { intervalMs: 250, timeoutMs: 20_000, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

const FINISHED = `This note finished transcribing on ${deviceName()} just now.`;

export async function readOnDeviceState(noteId: string): Promise<{ state: string | undefined; found: boolean } | { failure: string }> {
  try {
    const { recordings } = await VoiceNotes.listPending();
    const recording = recordings.find((candidate) => candidate.id === noteId);
    if (!recording) return { state: undefined, found: false };
    return { state: recording.stt?.state, found: true };
  } catch (caught) {
    console.error("[OnDeviceStt] reading the note around cancel failed", noteId, caught);
    return { failure: `Could not confirm the on-device transcription stopped: ${readableError(caught)}` };
  }
}

/**
 * `cancel` only says the request was accepted; the worker stops at its next audio window and can
 * still finish the note. So wait for the note's own state to end. `cancelled` or `failed` mean it
 * stopped, but a cancel that arrives after the worker finished can overwrite `done` with
 * `cancelled`, so a stopped note is only handed over when it has no transcript.
 */
export async function waitForOnDeviceToEnd(noteId: string, wait: StopWait): Promise<string | null> {
  const deadline = Date.now() + wait.timeoutMs;
  for (;;) {
    const read = await readOnDeviceState(noteId);
    if ("failure" in read) return read.failure;
    if (!read.found) return `Could not confirm the on-device transcription stopped: the note was not found on ${deviceName()}.`;
    if (read.state === "done") return FINISHED;
    if (read.state === "cancelled" || read.state === "failed" || read.state === undefined) {
      try {
        const { transcript } = await VoiceNotes.getTranscript({ id: noteId });
        return transcript ? FINISHED : null;
      } catch (caught) {
        console.error("[OnDeviceStt] reading the transcript after cancel failed", noteId, caught);
        return `Could not confirm the on-device transcription stopped: ${readableError(caught)}`;
      }
    }
    if (Date.now() >= deadline) return "The on-device transcription is still stopping. Try again in a moment.";
    await wait.sleep(wait.intervalMs);
  }
}

export async function switchToPrivate(
  transcription: VoiceNoteTranscriptionProps,
  noteId: string,
  durationSecs: number | null,
  wait: StopWait = DEFAULT_STOP_WAIT,
  source?: PrivateAudioSource,
  sizeBytes?: number | null,
): Promise<string | null> {
  // Refused before the on-device job is stopped, so a note Private cannot take stays on Local.
  const limit = privateRefusal(transcription, durationSecs, sizeBytes, source);
  if (limit?.kind === "duration" || limit?.kind === "bytes" || limit?.kind === "browser-wav-too-large") return privateRefusalCopy(limit);
  const before = await readOnDeviceState(noteId);
  if ("failure" in before) return before.failure;
  if (!before.found) return `Could not confirm the on-device transcription stopped: the note was not found on ${deviceName()}.`;
  if (before.state === "done") return FINISHED;
  const failure = await cancelOnDeviceNote(noteId);
  if (failure !== null) return failure;
  const unconfirmed = await waitForOnDeviceToEnd(noteId, wait);
  if (unconfirmed !== null) return unconfirmed;
  if (VoiceNotes.setNoteOptions) {
    try {
      await VoiceNotes.setNoteOptions({ id: noteId, transcriber: "private-cloud" });
      pendingStore.recordRowCreated();
    } catch { /* Best-effort sidecar update. */ }
  }
  const refusal = transcription.onTranscribePrivately(noteId, durationSecs, sizeBytes ?? source?.sizeBytes);
  return refusal ? privateRefusalCopy(refusal) : null;
}
