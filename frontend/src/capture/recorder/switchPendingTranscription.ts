import { readableError } from "@/lib/readableError";
import { deviceName } from "@/lib/platform";
import { captureCapabilities } from "@/lib/voiceNotes/captureEngine";
import { getDesktopWhisperQueue } from "@/lib/voiceNotes/desktop/desktopWhisper";
import { VoiceNotes, type TranscriberId } from "@/lib/voiceNotes/nativeVoiceNotes";
import { onDeviceQueuePlace } from "@/lib/voiceNotes/onDeviceQueue";
import { cancelOnDeviceNote, ensureOnDeviceModel, onDeviceSttStore, retryOnDeviceNote } from "@/lib/voiceNotes/onDeviceSttStore";
import { pendingStore } from "@/lib/voiceNotes/recorderSaves";
import {
  DEFAULT_STOP_WAIT,
  privateRefusalCopy,
  readOnDeviceState,
  waitForOnDeviceToEnd,
  type StopWait,
} from "./privateInstead";
import { privateRefusal, type PrivateAudioSource, type VoiceNoteTranscriptionProps } from "./transcriptionProps";

export interface PendingSwitchContext {
  noteId: string;
  /** True when the note is still waiting to finish saving to the user's space. */
  onPhone: boolean;
  /** True when the local audio file is present on this device (either uploading or retained). */
  hasLocalAudio: boolean;
  /** True when signed into an account (cloud transcription methods require a signed-in account). */
  signedIn: boolean;
  durationSecs: number | null;
  sizeBytes?: number | null;
  source?: PrivateAudioSource;
  transcription?: VoiceNoteTranscriptionProps;
}

const ON_DEVICE_ACTIVE_STATES = new Set(["waiting_for_model", "queued", "running"]);

/** Returns the transcription methods eligible for this pending recording, in display order. */
export function availablePendingMethods(ctx: PendingSwitchContext): TranscriberId[] {
  const caps = captureCapabilities();
  // Desktop Whisper has no per-note cancel API, so only offer switching when cloud alternatives exist or on-device STT can cancel.
  if (!ctx.signedIn && !caps.localTranscription) return [];
  const methods: TranscriberId[] = [];
  if (ctx.hasLocalAudio && (caps.localTranscription || caps.desktopWhisper)) {
    methods.push("on-device");
  }
  if (
    ctx.signedIn
    && ctx.transcription?.availability === "available"
    && privateRefusal(ctx.transcription, ctx.durationSecs, ctx.sizeBytes ?? ctx.source?.sizeBytes ?? null, ctx.source) === null
  ) {
    methods.push("private-cloud");
  }
  if (ctx.signedIn && ctx.transcription?.powerfulAvailable === true) {
    methods.push("assemblyai");
  }
  methods.push("off");
  return methods;
}

/** Whether switching to `target` requires the user's one-time cloud disclosure first. */
export function pendingMethodNeedsConsent(
  target: TranscriberId,
  transcription?: VoiceNoteTranscriptionProps,
): boolean {
  if (target === "private-cloud") return transcription?.consented !== true;
  if (target === "assemblyai") return transcription?.powerfulConsented !== true;
  return false;
}

function validateTarget(target: TranscriberId, ctx: PendingSwitchContext): string | null {
  if (target === "off") return null;
  const caps = captureCapabilities();
  if (target === "on-device") {
    if (!ctx.hasLocalAudio || (!caps.localTranscription && !caps.desktopWhisper)) {
      return `On-device transcription isn’t available on ${deviceName()} for this recording.`;
    }
    return null;
  }
  if (!ctx.signedIn || !ctx.transcription) {
    return target === "private-cloud"
      ? "Private transcription isn’t available here."
      : "Powerful transcription isn’t available here.";
  }
  if (target === "private-cloud") {
    if (ctx.transcription.availability !== "available") {
      return "Private transcription is unavailable right now. Try again later.";
    }
    if (!ctx.transcription.consented) {
      return "Enable Private transcription before trying again.";
    }
    const refusal = privateRefusal(
      ctx.transcription,
      ctx.durationSecs,
      ctx.sizeBytes ?? ctx.source?.sizeBytes ?? null,
      ctx.source,
    );
    if (refusal !== null) return privateRefusalCopy(refusal);
    return null;
  }
  if (!ctx.transcription.powerfulAvailable) {
    return "Powerful transcription isn’t available right now. Try again later.";
  }
  if (!ctx.transcription.powerfulConsented) {
    return "Enable Powerful transcription before trying again.";
  }
  if (!ctx.onPhone && !ctx.transcription.onTranscribePowerful) {
    return "Powerful transcription isn’t available here.";
  }
  return null;
}

/**
 * Switches a pending recording to `target`.
 * Validates target eligibility first, stops any running/queued job on the prior engine before
 * starting the next one, updates the native sidecar options when local audio exists, and
 * starts the new engine (or defers to upload completion when still pending upload).
 * Returns null on success or a user-facing reason if the switch could not be completed.
 */
export async function switchPendingTranscription(
  target: TranscriberId,
  ctx: PendingSwitchContext,
  wait: StopWait = DEFAULT_STOP_WAIT,
): Promise<string | null> {
  const invalid = validateTarget(target, ctx);
  if (invalid !== null) return invalid;

  // 1. Stop any active/pending cloud job before changing the sidecar or starting another engine.
  const cloudJob = ctx.transcription?.jobs.get(ctx.noteId);
  if (cloudJob && cloudJob.kind !== "done" && ctx.transcription?.onCancelNote) {
    const cancelErr = await ctx.transcription.onCancelNote(ctx.noteId);
    if (cancelErr !== null) return cancelErr;
  }

  // 2. When moving away from Local, stop any active/queued on-device job and confirm it ended.
  let hasLocalSidecar = ctx.hasLocalAudio;
  let audioAlreadySaved = !ctx.onPhone;
  if (ctx.hasLocalAudio) {
    const before = await readOnDeviceState(ctx.noteId);
    if ("failure" in before) {
      if (ctx.onPhone || target !== "on-device") return before.failure;
    } else if (!before.found) {
      hasLocalSidecar = false;
      if (target === "on-device") {
        return `This recording is no longer on ${deviceName()}.`;
      }
    } else if (target !== "on-device") {
      if (before.state === "done") {
        return `This note finished transcribing on ${deviceName()} just now.`;
      }
      const queued = onDeviceQueuePlace(onDeviceSttStore.snapshot(), ctx.noteId)?.position != null;
      if ((before.state !== undefined && ON_DEVICE_ACTIVE_STATES.has(before.state)) || queued) {
        const cancelErr = await cancelOnDeviceNote(ctx.noteId);
        if (cancelErr !== null) return cancelErr;
        const waitErr = await waitForOnDeviceToEnd(ctx.noteId, wait);
        if (waitErr !== null) return waitErr;
      }
    }
  }

  // 3. Persist the new method onto the local sidecar so relaunches and pending uploads honor it.
  if (hasLocalSidecar && VoiceNotes.setNoteOptions) {
    try {
      await VoiceNotes.setNoteOptions({ id: ctx.noteId, transcriber: target });
    } catch (caught) {
      const code = caught && typeof caught === "object" && "code" in caught ? String(caught.code) : "";
      if (code !== "not_found" || ctx.onPhone) {
        return `Could not update this recording’s transcription method: ${readableError(caught)}`;
      }
    }
    pendingStore.recordRowCreated();
    try {
      await pendingStore.refresh();
    } catch {
      // Best-effort refresh; native sidecar is already durable.
    }
    if (ctx.onPhone) {
      // Re-check whether upload completed concurrently while we updated options.
      try {
        const latest = (await VoiceNotes.listPending()).recordings.find((note) => note.id === ctx.noteId);
        if (!latest || latest.ledger?.audio.state === "saved") {
          audioAlreadySaved = true;
        }
      } catch {
        // Keep ctx.onPhone assumption if listing fails.
      }
    }
  }

  // 4. Start the new engine (or leave idle for "off" / still-uploading cloud targets).
  if (target === "off") {
    if (captureCapabilities().localTranscription) void onDeviceSttStore.refresh();
    return null;
  }

  if (target === "on-device") {
    const caps = captureCapabilities();
    if (caps.localTranscription) {
      ensureOnDeviceModel();
      const err = await retryOnDeviceNote(ctx.noteId);
      if (err !== null) return err;
      void onDeviceSttStore.refresh();
      return null;
    }
    if (caps.desktopWhisper) {
      const queue = getDesktopWhisperQueue();
      if (!queue) return "Local transcription is unavailable on this computer. Try again after opening Capture settings.";
      try {
        await queue.retry(ctx.noteId);
        return null;
      } catch (caught) {
        return `Could not start local transcription: ${readableError(caught)}`;
      }
    }
    return `On-device transcription isn’t available on ${deviceName()}.`;
  }

  if (target === "private-cloud") {
    if (!audioAlreadySaved) return null;
    const refusal = ctx.transcription!.onTranscribePrivately(
      ctx.noteId,
      ctx.durationSecs,
      ctx.sizeBytes ?? ctx.source?.sizeBytes,
    );
    return refusal ? privateRefusalCopy(refusal) : null;
  }

  if (!audioAlreadySaved) return null;
  return (await ctx.transcription!.onTranscribePowerful?.(ctx.noteId)) ?? null;
}
