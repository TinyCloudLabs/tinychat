// Shared transcript normalization and saving for desktop notes and uploads.
// Local recording capture runs through the shared recorder engine.
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { upsertMeeting, type NormalizedMeeting, type StoreResult, type UpsertMeetingOutcome } from "./connectors/connectorStore";
import type { FirefliesSentence } from "./connectors/firefliesClient";
import { localTranscriptSentences } from "./localTranscriptTurns";
import type { BatchResponse } from "./anarlog/transcription.gen";

/** Source of local transcripts saved in the Meetings store. */
export const LOCAL_MEETING_SOURCE = "exo-local";
export const LOCAL_MEETING_SOURCE_LABEL = "TinyCloud One Local";

/** Built-in macOS 26+ on-device SpeechAnalyzer engine: zero download from TinyCloud. */
export const APPLE_SPEECH_MODEL_ID = "apple-speech";

/** Cohere Transcribe 2.0 (2B), run on desktop via the in-process `tstt` C engine (`>= 12 GiB` RAM). */
export const COHERE_2B_MODEL_ID = "cohere-transcribe-2.0";

/** Cohere Transcribe 2.0 Nano, run on desktop via the in-process `tstt` C engine. */
export const COHERE_NANO_MODEL_ID = "cohere-transcribe-2.0-nano";

/** Parakeet TDT 110M (English), run on desktop via the in-process `tstt` C engine. */
export const PARAKEET_110M_MODEL_ID = "parakeet-tdt-110m-en";

/** A model the desktop recorder can transcribe with after a recording stops. */
export type LocalSttModel =
  | typeof APPLE_SPEECH_MODEL_ID
  | typeof COHERE_2B_MODEL_ID
  | typeof COHERE_NANO_MODEL_ID
  | typeof PARAKEET_110M_MODEL_ID;

export interface LocalDesktopModel {
  readonly id: LocalSttModel;
  readonly label: string;
  readonly sizeBytes: number;
}

/** The Apple Speech row as the app lists it (desktop/src-tauri/src/recorder/extras.rs). */
export const LOCAL_APPLE_SPEECH_MODEL: LocalDesktopModel = { id: APPLE_SPEECH_MODEL_ID, label: "Apple Speech", sizeBytes: 0 };

/** The Cohere Transcribe 2.0 row as the app lists it (desktop/src-tauri/src/tstt_models.rs). */
export const LOCAL_COHERE_2B_MODEL: LocalDesktopModel = { id: COHERE_2B_MODEL_ID, label: "Cohere Transcribe 2.0", sizeBytes: 2_146_686_844 };

/** The Cohere Transcribe 2.0 Nano row as the app lists it (desktop/src-tauri/src/tstt_models.rs). */
export const LOCAL_COHERE_NANO_MODEL: LocalDesktopModel = { id: COHERE_NANO_MODEL_ID, label: "Cohere Transcribe 2.0 Nano", sizeBytes: 445_565_308 };

/** The Parakeet TDT 110M row as the app lists it (desktop/src-tauri/src/tstt_models.rs). */
export const LOCAL_PARAKEET_110M_MODEL: LocalDesktopModel = { id: PARAKEET_110M_MODEL_ID, label: "Parakeet TDT 110M (English)", sizeBytes: 116_518_407 };

/** Ordered desktop local transcription catalog (`tstt` + OS-native Apple Speech). */
export const LOCAL_DESKTOP_MODELS: readonly LocalDesktopModel[] = [
  LOCAL_APPLE_SPEECH_MODEL,
  LOCAL_COHERE_2B_MODEL,
  LOCAL_COHERE_NANO_MODEL,
  LOCAL_PARAKEET_110M_MODEL,
];

/** A transcript made locally on desktop. */
export interface OnDeviceTranscriptResult {
  engine?: "on-device";
  sessionId: string;
  /** ISO timestamp captured at start(), used for the meeting's startedAt. */
  startedAt: string;
  model: LocalSttModel;
  language: string;
  /** Batch response (channels → alternatives → words). */
  response: BatchResponse;
}

export type LocalTranscriptResult = OnDeviceTranscriptResult;

/** A bounded transcript save timed out. */
class LocalTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalTimeoutError";
  }
}

const ignore = () => {};

function withTimeout<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LocalTimeoutError(`Timed out waiting for ${label}`)), timeoutMs);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

// ── Normalization → Meetings store ─────────────────────────────────────

export function normalizeLocalTranscript(
  r: LocalTranscriptResult,
): { meeting: NormalizedMeeting; sentences: FirefliesSentence[] } {
  const sentences = localTranscriptSentences(r.response);
  // Turns are ordered by start, so the last one need not end last.
  const lastEnd = sentences.reduce((end, s) => Math.max(end, s.end_time), 0);
  const transcriptText = sentences.map((s) => s.text).join("\n");
  const speakerNames = [...new Set(sentences.map((s) => s.speaker_name).filter((n): n is string => n !== null))];
  const started = r.startedAt;

  return {
    meeting: {
      id: crypto.randomUUID(),
      source: LOCAL_MEETING_SOURCE,
      sourceId: `local:${r.sessionId}`,
      title: `Local recording ${new Date(started).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })}`,
      startedAt: started,
      durationSecs: lastEnd > 0 ? Math.round(lastEnd) : null,
      organizerEmail: null,
      participants: speakerNames.map((name) => ({ name, email: null })),
      summaryOverview: null,
      summaryActionItems: null,
      keywords: null,
      meetingType: null,
      metadata: {
        capture: "local",
        transcript_provider: "whispercpp",
        model: r.model,
        language: r.language,
        transcript_text: transcriptText || null,
        // Deliberately no audio_path: the recording stays on this Mac and the
        // space must not learn a local filesystem path.
        speaker_labels: "channel-you-others",
      },
    },
    sentences,
  };
}

/** A normalized transcript with speech, ready to save (and to re-save verbatim on retry). */
export type PreparedLocalTranscript = ReturnType<typeof normalizeLocalTranscript>;

export const NO_SPEECH_MESSAGE = "No speech was transcribed — nothing was saved.";

/** Normalize once for the save and every retry of it. Throws when there is no
 *  speech, so silence never becomes an empty meeting. */
export function prepareLocalTranscript(r: LocalTranscriptResult): PreparedLocalTranscript {
  const prepared = normalizeLocalTranscript(r);
  if (prepared.sentences.length === 0) throw new Error(NO_SPEECH_MESSAGE);
  return prepared;
}

/** Write the local transcript into the user's space. upsertMeeting is keyed on
 *  (source, sourceId) and rewrites the transcript KV body, so re-running it
 *  with the same prepared value repairs a partial earlier write. */
export async function saveLocalTranscript(
  tcw: TinyCloudWeb,
  prepared: PreparedLocalTranscript,
): Promise<StoreResult<UpsertMeetingOutcome>> {
  return upsertMeeting(tcw, prepared.meeting, prepared.sentences);
}

/** How long one TinyCloud save (meeting row + transcript body) may take. */
const LOCAL_SAVE_TIMEOUT_MS = 60_000;

export type LocalTranscriptSaver = (
  prepared: PreparedLocalTranscript,
) => Promise<StoreResult<UpsertMeetingOutcome>>;

/**
 * Saves one prepared transcript at a time, each bounded by `timeoutMs`. A save
 * that timed out may still be writing, so the next one first waits (also
 * bounded) for it to settle instead of writing beside it.
 */
export function createLocalTranscriptSaver(
  tcw: TinyCloudWeb,
  options: { timeoutMs?: number; save?: typeof saveLocalTranscript } = {},
): LocalTranscriptSaver {
  const timeoutMs = options.timeoutMs ?? LOCAL_SAVE_TIMEOUT_MS;
  const save = options.save ?? saveLocalTranscript;
  /** The last save started, until it settles — even after its caller timed out. */
  let writing: Promise<unknown> | null = null;
  let busy = false;
  return async (prepared) => {
    if (busy) throw new Error("The transcript is already being saved");
    busy = true;
    try {
      if (writing !== null) {
        await withTimeout(writing.then(ignore, ignore), timeoutMs, "the previous save to finish");
      }
      const attempt = save(tcw, prepared);
      writing = attempt;
      const settled = () => {
        if (writing === attempt) writing = null;
      };
      attempt.then(settled, settled);
      return await withTimeout(attempt, timeoutMs, "TinyCloud to save the transcript");
    } finally {
      busy = false;
    }
  };
}
