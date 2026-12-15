import { mountedVoiceNoteDid } from "../accountContext";
import type { BatchResponse, TranscriptionEvent } from "@/lib/anarlog/transcription.gen";
import { logPipeline, logPipelineError } from "@/lib/debugLog";
import { APPLE_SPEECH_MODEL_ID, COHERE_2B_MODEL_ID, COHERE_NANO_MODEL_ID, PARAKEET_MODEL_ID, type LocalSttModel,
  type WhisperModel } from "@/lib/localTranscriber";
import { leaseWhisperServer, SHARED_WHISPER_SERVER_SCOPE, type WhisperServerLease } from "@/lib/whisperServerLease";
import type { LocalTranscript, NoteSttState, VoiceNoteRecording } from "../nativeVoiceNotes";
import type { WebStore } from "../web/webStore";
import type { DesktopBridge } from "./desktopVoiceNotes";
import { commandAbsent } from "./tauriDesktopCaptureExtras";
import { whisperLocalTranscript } from "./whisperTranscript";

const MODEL_IDS = new Set<LocalSttModel>(["QuantizedTinyEn", "QuantizedTiny", "QuantizedBaseEn", "QuantizedBase",
  "QuantizedSmallEn", "QuantizedSmall", "QuantizedLargeTurbo", PARAKEET_MODEL_ID, APPLE_SPEECH_MODEL_ID, COHERE_NANO_MODEL_ID, COHERE_2B_MODEL_ID]);
type WhisperEvent = TranscriptionEvent;

export type InProcessLocalSttModel = typeof PARAKEET_MODEL_ID | typeof APPLE_SPEECH_MODEL_ID
  | typeof COHERE_NANO_MODEL_ID | typeof COHERE_2B_MODEL_ID;

const isCohereModel = (model: LocalSttModel): model is typeof COHERE_NANO_MODEL_ID | typeof COHERE_2B_MODEL_ID =>
  model === COHERE_NANO_MODEL_ID || model === COHERE_2B_MODEL_ID;

const isInProcessLocalModel = (model: LocalSttModel): model is InProcessLocalSttModel =>
  model === PARAKEET_MODEL_ID || model === APPLE_SPEECH_MODEL_ID || isCohereModel(model);

const engineForModel = (model: LocalSttModel): Exclude<NoteSttState["engine"], null> =>
  model === PARAKEET_MODEL_ID ? "parakeet"
    : model === APPLE_SPEECH_MODEL_ID ? "apple-speech"
    : isCohereModel(model) ? "cohere"
    : "whisper";

const engineLabel = (model: LocalSttModel): string =>
  model === PARAKEET_MODEL_ID ? "Parakeet"
    : model === APPLE_SPEECH_MODEL_ID ? "Apple Speech"
    : isCohereModel(model) ? "Cohere Transcribe"
    : "Whisper";

/** Local STT commands and Exo's session-id-only recorder transcription command. */
export interface DesktopWhisperBridge {
  serverScope?: object;
  startServer(model: WhisperModel): Promise<string>;
  stopServer(): Promise<void>;
  startTranscription(params: { id: string; stageId: string; model: WhisperModel }): Promise<void>;
  /** Parakeet, Apple Speech or Cohere Transcribe on the same staged recording: no Whisper server. Absent where unsupported. */
  startLocalStt?(params: { id: string; stageId: string; model: InProcessLocalSttModel }): Promise<void>;
  stopTranscription(id: string): Promise<void>;
  onTranscription(cb: (event: WhisperEvent) => void): Promise<() => void>;
}

export async function loadDesktopWhisperBridge(): Promise<DesktopWhisperBridge> {
  const [localStt, transcription, { invoke }] = await Promise.all([
    import("@/lib/anarlog/localStt.gen"), import("@/lib/anarlog/transcription.gen"),
    import("@tauri-apps/api/core"),
  ]);
  const unwrap = <T>(result: { status: "ok"; data: T } | { status: "error"; error: string }): T => {
    if (result.status === "error") throw new Error(String(result.error));
    return result.data;
  };
  return {
    serverScope: SHARED_WHISPER_SERVER_SCOPE,
    startServer: async (model) => unwrap(await localStt.commands.startServer(model)),
    stopServer: async () => { unwrap(await localStt.commands.stopServer("internal")); },
    startTranscription: async (params) => { await invoke("recorder_whisper_start", params); },
    startLocalStt: async (params) => { await invoke("recorder_local_stt_start", params); },
    // `recorder_local_stt_stop` stops the note's Cohere helper and any plugin transcription; older apps lack it.
    stopTranscription: async (id) => {
      try { await invoke("recorder_local_stt_stop", { id }); }
      catch (error) {
        if (!commandAbsent("recorder_local_stt_stop", error)) throw error;
        unwrap(await transcription.commands.stopTranscription(id));
      }
    },
    onTranscription: async (cb) => {
      const stop = await transcription.events.transcriptionEvent.listen(({ payload }) => cb(payload));
      return () => stop();
    },
  };
}

export type DesktopWhisperJob = { id: string; state: "queued" | "transcribing" | "done" | "failed" | "waiting_for_model";
  error: string | null; progress: number | null; explicitRerun?: boolean; position?: number | null; inLine?: number;
  /** Queued while the recording's audio is still being finished on this Mac: the job starts once it is ready. */
  audio?: "preparing";
  /** Stopped because no Whisper model is selected or downloaded: it waits for a model (`modelAvailable` requeues it). */
  model?: "missing" };

/**
 * A job that waits for a local model: it did not fail, and Get model is its action. `waiting_for_model` is its own
 * state (TC-1441), never `failed`: the note stays Local and transcribes on this Mac once a model is ready, never in
 * the cloud. A note stored as failed for want of a model by an older build reads the same.
 */
export function whisperJobNeedsModel(job: Pick<DesktopWhisperJob, "state" | "model"> | null | undefined): boolean {
  return job?.state === "waiting_for_model" || (job?.state === "failed" && job.model === "missing");
}

/** The queue's own refusal when no downloaded Whisper model is selected (`selectedModel`), as stored in the note's stt error. */
const modelMissing = (error: string | null | undefined): boolean =>
  error?.startsWith("unavailable:") === true && /\bmodel\b/i.test(error);

/** States `drain` never starts: finished, failed, cancelled, or waiting for a model (`modelAvailable` requeues those). */
const NOT_STARTABLE: readonly string[] = ["done", "failed", "cancelled", "waiting_for_model"];

/** A first (not rerun) Local note that waits for a model, or one an older build stored as failed for that reason. */
const waitsForModel = (note: VoiceNoteRecording): boolean =>
  note.options?.transcriber === "on-device" && note.stt?.rerunRev == null
  && (note.stt?.state === "waiting_for_model" || (note.stt?.state === "failed" && modelMissing(note.stt.error)));

export interface DesktopWhisperRerun { id: string; rev: number; baseRev: number; baseHash: string }

/** D7b can subscribe to per-note status and call retry(id) after a failure. */
export interface DesktopWhisperQueue {
  snapshot(): ReadonlyMap<string, DesktopWhisperJob>;
  subscribe(listener: () => void): () => void;
  onDone(listener: (id: string) => void): () => void;
  onFailed(listener: (id: string) => void): () => void;
  noteCommitted(recording: VoiceNoteRecording): Promise<void>;
  /** A stopped note whose audio is still being finished: shown as waiting for it; finishing calls noteCommitted. */
  notePreparing(recording: VoiceNoteRecording): void;
  rerun(request: DesktopWhisperRerun): Promise<void>;
  retry(id: string): Promise<void>;
  modelAvailable(): Promise<void>;
  /** Shows each pending note's stored state at once, before `resume` restarts any work (a reload's first paint). */
  restore(): Promise<void>;
  resume(): Promise<void>;
  beforeCapture(): Promise<void>;
  captureEnded(): void;
  dispose(): void;
}

let registered: DesktopWhisperQueue | null = null;
let queueReads = 0;
export function getDesktopWhisperQueue(): DesktopWhisperQueue | null { queueReads += 1; return registered; }
/** How many times the queue has been looked up; tests prove the classic paths never do. */
export const __desktopWhisperQueueReadsForTests = () => queueReads;
export function registerDesktopWhisperQueue(queue: DesktopWhisperQueue | null): void { registered = queue; }

const stt = (state: NoteSttState["state"], error: string | null = null,
  rerun: DesktopWhisperRerun | null = null, engine: NoteSttState["engine"] = "whisper"): NoteSttState => ({
  state, pack: null, engine, segmentsDone: 0, windowsDone: 0, error,
  rerunRev: rerun?.rev ?? null, rerunBaseRev: rerun?.baseRev ?? null, rerunBaseHash: rerun?.baseHash ?? null,
});

const WHISPER_REJECTION_HELP: Record<string, string> = {
  unsafe_sessions_folder: "The sessions folder is unsafe. Check the vault sessions folder for unexpected entries before retrying.",
  session_exists: "A recording session already exists. Resolve the conflicting session before retrying.",
  recording_unavailable: "The recording audio is unavailable. Check that the note audio still exists, then retry.",
  recording_busy: "The recording is still being saved. Wait for it to finish, then retry.",
  server_unavailable: "The Whisper server is unavailable. Restart local transcription and retry.",
};

function whisperFailure(error: unknown, engineName = "Whisper"): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const { code, message } = error as { code?: unknown; message?: unknown };
    const detail = typeof message === "string" ? message.trim() : "";
    if (typeof code === "string" && code) {
      const help = Object.hasOwn(WHISPER_REJECTION_HELP, code) ? WHISPER_REJECTION_HELP[code] : undefined;
      return help ? `${code}: ${help}${detail ? ` Details: ${detail}` : ""}`
        : `${code}: ${detail || `${engineName} transcription failed`}`;
    }
    if (detail) return detail;
  }
  return `${engineName} transcription failed`;
}

async function stageId(id: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)));
  return `whisper-${Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

const clock = (ms: number): string => {
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

/**
 * The batch response reports how much audio the engine decoded (`metadata.duration`, seconds). A transcript of
 * less than the saved recording is incomplete, whatever its text says, so it is reported instead of saved.
 * Encoder padding and rounding get max(3 s, 3%); a response without a duration is not judged.
 */
function decodedShortfall(recordingMs: number, response: BatchResponse, engineName = "Whisper"): string | null {
  const metadata = response.metadata;
  const seconds = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata.duration : null;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || !(recordingMs > 0)) return null;
  const decodedMs = seconds * 1000;
  if (recordingMs - decodedMs <= Math.max(3_000, recordingMs * 0.03)) return null;
  return `${engineName} transcribed only ${clock(decodedMs)} of this ${clock(recordingMs)} recording. Retry transcription.`;
}

/**
 * Who spoke when (`nameCallSpeakersOnThisMac`), loaded with the first transcript: the web app's entry chunk carries
 * this queue but never runs it (TC-2882). A chunk that does not load rejects, and the job stores the transcript as it
 * was, as when the naming fails.
 */
const nameCallSpeakersLater = (note: VoiceNoteRecording, transcript: LocalTranscript): Promise<LocalTranscript> =>
  import("../callSpeakersOnThisMac").then((module) => module.nameCallSpeakersOnThisMac(note, transcript));

export function createDesktopWhisperQueue(args: {
  store: WebStore; files: DesktopBridge; whisper: DesktopWhisperBridge;
  captureLive: () => boolean;
  currentAccountDid?: () => string | null;
  /** Who spoke when: names the remote lines of a call recording before the transcript is stored. Never throws. */
  nameCallSpeakers?: (note: VoiceNoteRecording, transcript: LocalTranscript) => Promise<LocalTranscript>;
}): DesktopWhisperQueue {
  const { store, files, whisper, captureLive } = args;
  const nameCallSpeakers = args.nameCallSpeakers ?? nameCallSpeakersLater;
  const jobs = new Map<string, DesktopWhisperJob>();
  const owners = new Map<string, string | null>();
  const currentAccountDid = args.currentAccountDid ?? mountedVoiceNoteDid;
  const visible = (id: string) => !owners.get(id) || owners.get(id) === currentAccountDid();
  let snapshotOwner: string | null = null;
  const reruns = new Map<string, DesktopWhisperRerun>();
  const failedReruns = new Map<string, DesktopWhisperRerun>();
  let derivedSnapshot: ReadonlyMap<string, DesktopWhisperJob> | null = null;
  const listeners = new Set<() => void>();
  const doneListeners = new Set<(id: string) => void>();
  const failedListeners = new Set<(id: string) => void>();
  const emitFailed = (id: string) => {
    if (!visible(id)) return;
    for (const listener of failedListeners) {
      try { listener(id); } catch (error) { console.error("[desktopWhisper] Failure listener failed", error); }
    }
  };
  let active: string | null = null;
  let activeRun: Promise<void> | null = null;
  let transcribing = false;
  let serverLease: WhisperServerLease | null = null;
  /** Notes whose current job runs without a Whisper server (`parakeet`, `apple-speech` or `cohere`). */
  const jobEngines = new Map<string, NoteSttState["engine"]>();
  let disposed = false;
  let stopping = false;

  const publish = (id: string, state: DesktopWhisperJob["state"], error: string | null = null,
    progress: number | null = null, audio?: "preparing") => {
    jobs.set(id, { id, state, error, progress, explicitRerun: reruns.has(id) || failedReruns.has(id), ...(audio ? { audio } : {}),
      ...(state === "waiting_for_model" || (state === "failed" && !reruns.has(id) && !failedReruns.has(id) && modelMissing(error))
        ? { model: "missing" as const } : {}) });
    derivedSnapshot = null;
    for (const listener of listeners) {
      try { listener(); } catch (error) { console.error("[desktopWhisper] Status listener failed", error); }
    }
  };
  const emitDone = (id: string) => {
    if (!visible(id)) return;
    for (const listener of doneListeners) {
      try { listener(id); } catch (error) { console.error("[desktopWhisper] Completion listener failed", error); }
    }
  };
  const mark = async (id: string, state: NoteSttState["state"], error: string | null = null, progress = 0,
    rerun: DesktopWhisperRerun | null = reruns.get(id) ?? failedReruns.get(id) ?? null) => {
    await store.updateStt(id, stt(state, error, rerun, jobEngines.get(id) ?? "whisper"));
    publish(id, state === "running" ? "transcribing" : state === "cancelled" ? "queued" : state, error,
      state === "running" ? progress : null);
  };
  const selectedModel = async (): Promise<LocalSttModel> => {
    const id = await files.invoke<string | null>("recorder_models_get");
    if (!id || !MODEL_IDS.has(id as LocalSttModel)) throw new Error("unavailable: select a downloaded local model in Capture settings");
    const models = await files.invoke<{ id: string; downloaded: boolean }[]>("recorder_models_list");
    if (!models.some((row) => row.id === id && row.downloaded))
      throw new Error(`unavailable: the selected ${engineLabel(id as LocalSttModel)} model is not downloaded`);
    return id as LocalSttModel;
  };
  const stageAudio = async (id: string, stagedId: string): Promise<void> => {
    await files.invoke<void>("recorder_whisper_stage_audio", { id, stageId: stagedId });
  };
  const one = async (note: VoiceNoteRecording): Promise<void> => {
    owners.set(note.id, note.owner ?? null);
    const id = note.id;
    const rerun = reruns.get(id) ?? null;
    let stagedId: string | null = null;
    let yieldedForCapture = false;
    let engineName = "Whisper";
    try {
      const existing = (await store.getTranscript({ id })).transcript;
      if (!rerun && existing?.noteId === id && (existing.outcome === "no_speech" || existing.segments.some((segment) => segment.text.trim()))) {
        await mark(id, "done", null, 0, null);
        emitDone(id);
        return;
      }
      const model = await selectedModel();
      // Parakeet, Apple Speech and Cohere Transcribe run without a Whisper server: none is leased or started.
      const engine = engineForModel(model);
      if (isInProcessLocalModel(model)) {
        engineName = engineLabel(model);
        if (!whisper.startLocalStt) throw new Error(`unavailable: this app cannot run ${engineName}; select a Whisper model in Capture settings`);
        jobEngines.set(id, engine);
      }
      logPipeline("transcription", id, "start", { engine });
      await mark(id, "running");
      stagedId = await stageId(id);
      await stageAudio(id, stagedId);
      if (disposed || stopping || captureLive()) throw new Error("capture_has_priority");
      if (!isInProcessLocalModel(model)) {
        const lease = leaseWhisperServer(model, () => whisper.startServer(model), () => whisper.stopServer(),
          whisper.serverScope ?? whisper);
        serverLease = lease;
        await lease.ready;
        if (disposed || stopping || captureLive()) throw new Error("capture_has_priority");
      }
      const chunks: Extract<import("@/lib/anarlog/transcription.gen").StreamResponse, { type: "Results" }>[] = [];
      const response = await new Promise<BatchResponse>((resolve, reject) => {
        let settled = false;
        let stop = () => {};
        let progressUpdates = Promise.resolve();
        const timeoutMs = Math.max(30 * 60_000, Math.ceil(note.durationMs * 6));
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true; stop();
            void (async () => {
              let stopDeadline: ReturnType<typeof setTimeout> | undefined;
              try {
                await Promise.race([
                  whisper.stopTranscription(id),
                  new Promise<void>((resolve) => { stopDeadline = setTimeout(resolve, 5_000); }),
                ]);
              }
              catch { /* The task may have already stopped. */ }
              finally { if (stopDeadline !== undefined) clearTimeout(stopDeadline); }
              reject(new Error(`${engineName} transcription timed out`));
            })();
          }
        }, timeoutMs);
        const finish = (event: WhisperEvent) => {
          if (event.session_id !== id || settled) return;
          if (event.type === "progress") {
            if (event.event.type === "segment" && event.event.response.type === "Results")
              chunks.push(event.event.response);
            if (event.event.type === "progress") {
              const progress = Math.round(event.event.percentage * 100);
              logPipeline("transcription", id, "progress", { engine });
              progressUpdates = progressUpdates.then(() => mark(id, "running", null, progress));
            }
            return;
          }
          if (event.type !== "completed" && event.type !== "failed" && event.type !== "stopped") return;
          settled = true; clearTimeout(timer); stop();
          void progressUpdates.then(() => {
            if (event.type === "completed") resolve(event.response);
            else reject(new Error(event.type === "failed" ? event.error : "capture_has_priority"));
          }).catch(reject);
        };
        void (async () => {
          try {
            stop = await whisper.onTranscription(finish);
            if (settled) { stop(); return; }
            transcribing = true;
            if (isInProcessLocalModel(model)) await whisper.startLocalStt!({ id, stageId: stagedId!, model });
            else await whisper.startTranscription({ id, stageId: stagedId!, model });
          } catch (error) { if (!settled) { settled = true; clearTimeout(timer); stop(); reject(error); } }
        })();
      });
      if (disposed || stopping || captureLive()) throw new Error("capture_has_priority");
      const shortfall = decodedShortfall(note.durationMs, response, engineName);
      if (shortfall) throw new Error(shortfall);
      // Who spoke when: in a call recording, each remote line gets the person the call window showed speaking. Read
      // on this Mac with a bounded wait; whatever fails or is late leaves "Them" and never fails the transcript.
      const built = whisperLocalTranscript(note, model, response, {
        rev: rerun?.rev ?? 1,
        ...(rerun ? { rerunBase: { rev: rerun.baseRev, hash: rerun.baseHash } } : {}),
        chunks,
      });
      const transcript = await nameCallSpeakers(note, built).catch(() => built);
      const persisted = (await store.putTranscriptForOwner({ id, owner: note.owner ?? null, transcript })).transcript;
      if (!persisted || persisted.noteId !== id || persisted.outcome !== transcript.outcome
        || persisted.rev !== transcript.rev || (persisted.outcome === "transcribed" && !persisted.segments.some((segment) => segment.text.trim()))) {
        throw new Error("The local transcript could not be verified after saving");
      }
      logPipeline("transcription", id, "done", { engine });
      await mark(id, "done", null, 0, null);
      emitDone(id);
    } catch (error) {
      logPipelineError("transcription", error, id);
      if (disposed) return;
      const message = whisperFailure(error, engineName);
      if (stopping || captureLive() || message.includes("capture_has_priority")) {
        yieldedForCapture = rerun !== null;
        await mark(id, "queued");
      } else if (!rerun && modelMissing(message)) {
        // No local model yet (a first-run Mac): the note waits for one, Local, and is never sent to the cloud.
        await mark(id, "waiting_for_model", message);
      } else {
        if (rerun) failedReruns.set(id, rerun);
        await mark(id, "failed", message);
        if (rerun || !message.startsWith("unavailable:")) emitFailed(id);
      }
    } finally {
      transcribing = false;
      jobEngines.delete(id);
      serverLease?.release();
      serverLease = null;
      if (stagedId) {
        try { await files.invoke("delete_audio_file", { id: stagedId }); }
        catch (error) { console.warn("[desktopWhisper] Could not remove staged audio", error); }
      }
      if (rerun && !yieldedForCapture && reruns.get(id) === rerun) reruns.delete(id);
    }
  };
  const drain = async () => {
    if (disposed || activeRun || captureLive() || stopping) return;
    const notes = (await store.listPending()).recordings;
    // Two drains can overlap (a resume and a model change): only one may start a job.
    if (disposed || activeRun || captureLive() || stopping) return;
    // A note waiting for a model is skipped: starting it would only stop again, and the next drain would spin on it.
    const next = notes.find((note) => (!note.ledger?.localAudio || note.ledger.localAudio.state === "ready")
      && (reruns.has(note.id) || note.options?.transcriber === "on-device"
        && !NOT_STARTABLE.includes(note.stt?.state ?? "queued")));
    if (!next) { serverLease?.release(); return; }
    active = next.id;
    activeRun = one(next).catch((error: unknown) => {
      console.error("[desktopWhisper] Could not update note status", error);
    }).finally(() => {
      active = null; activeRun = null;
      if (!disposed && !captureLive() && !stopping)
        void drain().catch((error: unknown) => console.error("[desktopWhisper] Could not drain queue", error));
    });
  };
  const rerun = async (request: DesktopWhisperRerun): Promise<void> => {
    if (![request.rev, request.baseRev].every((value) => Number.isSafeInteger(value) && value > 0) || !request.baseHash)
      throw new Error("unavailable: the committed transcript revision is invalid");
    const note = (await store.listPending()).recordings.find((item) => item.id === request.id);
    if (!note)
      throw new Error("unavailable: this note's recording is unavailable on this Mac");
    owners.set(note.id, note.owner ?? null);
    if (active === request.id || reruns.has(request.id)) throw new Error("This note is already being transcribed");
    failedReruns.delete(request.id);
    reruns.set(request.id, request);
    try {
      await mark(request.id, "queued", null, 0, request);
      await drain();
    } catch (error) {
      reruns.delete(request.id);
      throw error;
    }
  };
  return {
    snapshot: () => {
      const owner = currentAccountDid();
      if (owner !== snapshotOwner) { derivedSnapshot = null; snapshotOwner = owner; }
      if (derivedSnapshot !== null) return derivedSnapshot;
      const visibleJobs = [...jobs].filter(([id]) => visible(id));
      const line = visibleJobs.map(([, job]) => job).filter((job) => job.state === "queued" || job.state === "transcribing");
      const positions = new Map(line.map((job, index) => [job.id, index + 1]));
      derivedSnapshot = new Map(visibleJobs.map(([id, job]) => [id, { ...job, position: positions.get(id) ?? null, inLine: line.length }]));
      return derivedSnapshot;
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    onDone(listener) {
      doneListeners.add(listener);
      queueMicrotask(() => {
        if (doneListeners.has(listener)) for (const job of jobs.values()) if (job.state === "done" && visible(job.id)) {
          try { listener(job.id); } catch (error) { console.error("[desktopWhisper] Completion listener failed", error); }
        }
      });
      return () => { doneListeners.delete(listener); };
    },
    onFailed(listener) {
      failedListeners.add(listener);
      queueMicrotask(() => {
        if (failedListeners.has(listener)) for (const job of jobs.values()) {
          if (visible(job.id) && job.state === "failed" && !job.error?.startsWith("unavailable:")) {
            try { listener(job.id); } catch (error) { console.error("[desktopWhisper] Failure listener failed", error); }
          }
        }
      });
      return () => { failedListeners.delete(listener); };
    },

    async resume() {
      const notes = (await store.listPending()).recordings;
      for (const note of notes) {
        owners.set(note.id, note.owner ?? null);
        if (note.stt?.rerunRev != null && ["queued", "running", "waiting_for_model"].includes(note.stt.state)) {
          if (reruns.has(note.id)) continue;
          if (note.stt.state === "running") {
            try { await whisper.stopTranscription(note.id); } catch { /* No native task survived. */ }
          }
          await mark(note.id, "cancelled", "The interrupted rerun was cancelled. Start it again from this note.", 0, null);
          publish(note.id, "failed", "The interrupted rerun was cancelled. Start it again from this note.");
          continue;
        }
        if (note.stt?.state === "failed" && note.stt.rerunRev != null
          && note.stt.rerunBaseRev != null && note.stt.rerunBaseHash) {
          failedReruns.set(note.id, { id: note.id, rev: note.stt.rerunRev,
            baseRev: note.stt.rerunBaseRev, baseHash: note.stt.rerunBaseHash });
          publish(note.id, "failed", note.stt.error ?? "The rerun failed. Try again.");
          continue;
        }
        if (note.options?.transcriber !== "on-device") continue;
        if (note.ledger?.localAudio && note.ledger.localAudio.state !== "ready") {
          // Still being finished on this Mac: it waits for its audio, and starts when finishing calls noteCommitted.
          if (note.ledger.localAudio.state === "preparing" && !["done", "failed", "cancelled"].includes(note.stt?.state ?? "queued"))
            publish(note.id, "queued", null, null, "preparing");
          continue;
        }
        if (note.stt?.state === "running") {
          // The Rust task can outlive a WebView reload. Stop that instance before
          // replacing its staged path and starting the durable queued attempt.
          try { await whisper.stopTranscription(note.id); } catch { /* No native task survived. */ }
          await mark(note.id, "queued");
        }
        else if (waitsForModel(note)) {
          // One attempt per launch: a model may have finished downloading while the app was closed. Still missing,
          // the attempt puts it back to waiting_for_model, which drain skips.
          await mark(note.id, "queued");
        }
        else if (note.stt?.state === "done") {
          let transcript;
          try { transcript = (await store.getTranscript({ id: note.id })).transcript; }
          catch {
            // A transient IndexedDB read failure cannot prove the durable write is absent.
            // The next resume checks it again without destroying the completed job.
            publish(note.id, "done");
            continue;
          }
          if (transcript?.noteId === note.id && (transcript.outcome === "no_speech" || transcript.segments.some((segment) => segment.text.trim())))
            publish(note.id, "done");
          else await mark(note.id, "failed", "The local transcript is missing. Retry transcription.");
        }
        else publish(note.id, note.stt?.state === "failed" ? "failed" : "queued",
          note.stt?.error ?? null);
      }
      // Native tasks from the previous renderer are stopped above. Sweep any
      // sealed or partial stage they left before a new attempt can start.
      await files.invoke("recorder_whisper_cleanup_stages");
      await drain();
    },
    async noteCommitted(note) {
      owners.set(note.id, note.owner ?? null);
      if (note.options?.transcriber !== "on-device") return;
      await mark(note.id, "queued");
      if (note.ledger?.localAudio?.state === "preparing") publish(note.id, "queued", null, null, "preparing");
      await drain();
    },
    notePreparing(note) {
      owners.set(note.id, note.owner ?? null);
      if (note.options?.transcriber !== "on-device" || note.ledger?.localAudio?.state !== "preparing" || jobs.has(note.id)) return;
      publish(note.id, "queued", null, null, "preparing");
    },
    async restore() {
      const notes = (await store.listPending()).recordings;
      for (const note of notes) {
        // Work this queue already reported is newer than the store; reruns are settled by resume.
        if (jobs.has(note.id) || note.options?.transcriber !== "on-device" || note.stt?.rerunRev != null) continue;
        owners.set(note.id, note.owner ?? null);
        const audio = note.ledger?.localAudio?.state;
        if (audio === "failed") continue;
        const state = note.stt?.state ?? "queued";
        if (state === "done") publish(note.id, "done");
        else if (state === "waiting_for_model" && note.stt?.error) publish(note.id, "waiting_for_model", note.stt.error);
        else if (state === "failed") publish(note.id, "failed", note.stt?.error ?? null);
        else publish(note.id, "queued", null, null, audio === "preparing" ? "preparing" : undefined);
      }
    },
    rerun,
    async retry(id) {
      const note = (await store.listPending()).recordings.find((item) => item.id === id);
      if (!note) throw new Error("unavailable: this note's recording is missing");
      if (active === id || note.stt?.state === "running") throw new Error("This note is already being transcribed");
      if (note.stt?.rerunRev != null && note.stt.rerunBaseRev != null && note.stt.rerunBaseHash) {
        failedReruns.delete(id);
        return rerun({ id, rev: note.stt.rerunRev, baseRev: note.stt.rerunBaseRev, baseHash: note.stt.rerunBaseHash });
      }
      if (note.options?.transcriber !== "on-device") throw new Error("unavailable: this note is not a local transcription");
      if (note.stt?.state !== "failed" && note.stt?.state !== "waiting_for_model")
        throw new Error("Only failed local transcriptions can be retried");
      await mark(id, "queued");
      await drain();
    },
    async beforeCapture() {
      stopping = true;
      if (active && transcribing) {
        try { void whisper.stopTranscription(active).catch(() => { /* A terminal event may already be in flight. */ }); }
        catch { /* A failed cancellation must never fail Record. */ }
      }
      if (serverLease) await serverLease.releaseAndWait(150);
      // Neither model loading nor a late native terminal event may block Record.
    },
    async modelAvailable() {
      const notes = (await store.listPending()).recordings;
      // Every Local note waiting for a model goes back in line, so it transcribes on this Mac now.
      for (const note of notes) if (waitsForModel(note)) await mark(note.id, "queued");
      await drain();
    },
    captureEnded() {
      stopping = false;
      void drain().catch((error: unknown) => console.error("[desktopWhisper] Could not drain queue", error));
    },
    dispose() {
      disposed = true;
      stopping = true;
      serverLease?.release();
      if (active && transcribing) {
        try { void whisper.stopTranscription(active).catch(() => {}); } catch { /* WebView teardown continues. */ }
      }
      listeners.clear(); doneListeners.clear(); failedListeners.clear();
    },
  };
}
