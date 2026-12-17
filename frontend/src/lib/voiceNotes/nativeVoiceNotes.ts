// The native voice-notes plugin, implemented by the Exo mobile shell
// (mobile/android/.../voicenotes/VoiceNotesPlugin.java, mobile/ios/App/App/VoiceNotesPlugin.swift).
// On the web and in the desktop app the plugin does not exist, and
// `nativeVoiceNotesAvailable()` is the one gate every caller checks first.

import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { deviceName } from "@/lib/platform";

import { base64ToBytes } from "./voiceNoteAudio";
import { voiceNoteCallDeadlineMs, withVoiceNoteSaveDeadline } from "./saveDeadline";

/**
 * What the OS says about the microphone right now.
 *  - `recording`: capturing, and the OS reports it is not silencing this app.
 *  - `silenced`: still "recording", but the OS is feeding this app silence
 *    (a call or another app took the mic, the mic privacy toggle is off).
 */
export type MicState = "idle" | "recording" | "silenced" | "paused" | "interrupted" | "needs_user";

/**
 * Why the state is what it is; `no_signal` means live but zero input level,
 * `max_duration` (with `idle`) that the recording was stopped at its length limit.
 */
export type MicStateReason = "os_silenced" | "no_signal" | "input_muted" | "call" | "user" | "interruption"
  | "route_change" | "media_services_reset" | "read_error" | "stalled" | "app_suspended" | "writer_stalled"
  | "resume_blocked" | "resume_not_allowed" | "mic_unavailable" | "pause_timeout"
  | "max_duration" | "disk_full" | "write_failed" | "permission_revoked" | "source_still_running" | "source_unusable"
  | "snapshot_unavailable" | "snapshot_empty" | "status_unknown" | "unsafe_sessions_folder" | "session_exists" | null;

export type TranscriberId = "off" | "on-device" | "private-cloud" | "assemblyai";
export type CaptureSource = "in_app" | "quick_action" | "app_shortcut" | "intent" | "control" | "tile" | "widget" | "notification";
export interface CaptureOptions { transcriber: TranscriberId; identifySpeakers: boolean; uploadAudio?: boolean }
export interface CaptureDefaults extends CaptureOptions { accountDid: string | null; transitionGen: number }
export type AccountStatus = "signed_in" | "transitioning" | "signed_out";
export interface RemoteOpReceipt {
  id: string; did: string; opId: string; provider: "assemblyai" | "ptx"; mode: "hosted" | "own" | null;
  kind: "hosted_create" | "hosted_submit" | "own_upload" | "own_create" | "ptx_create";
  fingerprint: string; startedAt: number;
}
export interface AudioInput { id: string; name: string; kind: "built_in" | "wired" | "bluetooth" | "usb" | "car" | "other" }
export interface MissingAudioSpan {
  kind: "omitted" | "silenced";
  reason: string;
  startedAt: number;
  endedAt: number | null;
  atAudioMs: number;
  audioMs: number;
}
export interface OutboxEntry {
  entryId: string; did: string; provider: "assemblyai" | "ptx"; mode: "hosted" | "own" | null;
  kind: "transcript" | "hosted_upload" | "hosted_submit" | "ptx_job" | "own_upload_lookup" | "unknown";
  /** Original receipt kind; absent on Android until its follow-up, null on standalone legacy cleanup. */
  receiptKind?: RemoteOpReceipt["kind"] | null;
  handle: string | null; handleExpiresAt: number | null;
  state: "pending" | "lookup" | "unknown" | "authority_expired" | "done";
  createdAt: number; attempts: number;
}
export type ClaimOptions =
  | { id: string; did: string; evidence: "signed_out_v2" | "user_choice" }
  | { id: string; did: string; evidence: "space_row"; rowId: string };
export interface NoteLedger {
  spaceId?: string | null;
  /** Local source is durable before the playable file has finished importing. Absent on legacy ready notes. */
  localAudio?: { state: "preparing" | "ready" | "failed"; error: string | null };
  audio: { state: "pending" | "saved"; rowId: string | null; at: number | null;
    verifiedInSpace?: { sha256: string; size: number } };
  transcript: { state: "pending" | "running" | "retrying" | "blocked" | "needs_attention" | "cancelled" | "failed" | "done";
    outcome: "transcribed" | "no_speech" | null; reason: string | null; attempts: number; nextAttemptAt: number | null };
  transcriptSync: { state: "pending" | "saved"; rev: number; at: number | null };
  landed: { state: "none" | "pending" | "emitted"; eventId: string | null };
  remote: { opId?: string; provider: "assemblyai" | "ptx"; mode: "hosted" | "own" | null;
    kind?: RemoteOpReceipt["kind"]; fingerprint?: string; startedAt?: number;
    stage: "create_unknown" | "uploading" | "uploaded" | "submit_unknown" | "submitted" | "done";
    uploadId: string | null; uploadUrl: string | null; jobId: string | null; handleExpiresAt?: number | null;
    cleanup: "none" | "pending" | "done" }[];
  /** Speaker renames made while the note is still on this device (TC-2189); the row takes them at save. */
  speakerNames?: Record<string, string> | null;
  /**
   * Names in the call: the labels whose suggested name the user kept, changed or put back while the note was on
   * this device. The row never gets those suggestions (`saveCallNames`), as a row renamed in the space would not.
   */
  speakerSuggestionsEnded?: string[] | null;
}
export interface NoteSttState {
  state: "waiting_for_model" | "queued" | "running" | "done" | "failed" | "cancelled";
  /** Android's RAM-tier pack; an iPhone's downloaded model id (`runPatch` in the native sessions). */
  pack: "full" | "small" | "parakeet-tdt-0.6b-v3-coreml" | "cohere-transcribe-2.0-nano" | null;
  engine: "parakeet" | "apple-speech" | "cohere" | "whisper" | null;
  segmentsDone: number; windowsDone: number; error: string | null; rerunRev?: number | null;
  rerunBaseRev?: number | null; rerunBaseHash?: string | null;
  /** Set by the native enqueue (`ResumableWork.requested`, TranscriptionCore.swift:44, ResumableWork.kt:20-21) when the user chose Local for this note. */
  requested?: boolean;
}
export interface LocalTranscript {
  version: 1 | 2; noteId: string; transcriber: TranscriberId; rev: number;
  engine: "parakeet-tdt-0.6b-v3" | "parakeet-tdt-110m-en" | "apple-speech" | "cohere-transcribe-2.0-nano" | "cohere-transcribe-2.0"
    | "whispercpp" | "assemblyai" | "tinycloud-private-transcription";
  model: string | null; language: string | null; outcome: "transcribed" | "no_speech"; diarized: boolean;
  /** start/end are milliseconds: the native sidecar's canonical-JSON writer only accepts integers. */
  segments: { start: number; end: number; text: string; speaker: string | null;
    channel?: 0 | 1; speakerId?: string | null; timing?: "engine" | "coarse" | "unknown";
    /** Eval-only lineage. Not included in production transcripts. Times are seconds. */
    words?: { text: string; start: number; end: number; channel: number | undefined;
      timing: "token" | "fallback" | "none" }[] }[]; createdAt: string;
  /** Prior committed version for an explicit rerun; sync records history before the replacement commit. */
  rerunBase?: { rev: number; hash: string };
  provider?: Record<string, unknown>;
}

/**
 * The longest voice note: three hours of recorded time, excluding user pauses.
 * Native capture enforces the same upper bound.
 */
export const VOICE_NOTE_MAX_DURATION_MS = 3 * 60 * 60 * 1000;

/** The silent safety cap: the longest limit the web and desktop engines accept. The limit when automatic stopping is off. */
export const VOICE_NOTE_SAFETY_CAP_MS = 8 * 60 * 60 * 1000;

/** What "Keep going" adds to a running recording's limit. */
export const VOICE_NOTE_EXTENSION_MS = 60 * 60 * 1000;

/** How a running recording's limit changes: milliseconds added to it, or "none" (no limit: the silent safety cap). */
export type LimitExtension = number | "none";

/** The shortest limit the recorder accepts (the shells clamp to the same range). */
export const VOICE_NOTE_MIN_DURATION_LIMIT_MS = 1000;

/**
 * localStorage key that LOWERS the limit for this device, for testing the
 * auto-stop without recording three hours (clamped to [1 s, 3 h]; it can never
 * raise the limit).
 */
export const VOICE_NOTE_MAX_DURATION_OVERRIDE_KEY = "exo.voiceNotes.maxDurationMs";

/** The limit to ask the recorder for: three hours unless a test override lowers it. */
export function voiceNoteMaxDurationMs(storage: Pick<Storage, "getItem"> | null = safeLocalStorage()): number {
  const raw = storage?.getItem(VOICE_NOTE_MAX_DURATION_OVERRIDE_KEY);
  const requested = raw ? Number(raw) : NaN;
  if (!Number.isFinite(requested) || requested <= 0) return VOICE_NOTE_MAX_DURATION_MS;
  return Math.min(VOICE_NOTE_MAX_DURATION_MS, Math.max(VOICE_NOTE_MIN_DURATION_LIMIT_MS, Math.round(requested)));
}

function safeLocalStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export interface MicStateEvent {
  state: MicState;
  reason: MicStateReason;
  detail?: string;
  options?: CaptureOptions;
  input?: AudioInput | null;
  at: number;
  id?: string | null;
  audioMs?: number;
  elapsedMs?: number;
  pausedMs?: number;
  openSpan?: MissingAudioSpan | null;
  captureSourceUnconfirmed?: boolean;
}

export interface LevelEvent {
  level: number;
  peak?: number;
  /** Mac capture reports each source; phones and older engines omit this. */
  sources?: { mic: { level: number; peak: number }; system: { level: number; peak: number } | null };
}

/** iOS emits this retained alert after a successful media-services restart. */
export interface CaptureAlertEvent {
  id: string;
  reason: "media_services_reset";
  message: string;
}

export interface RecoveryFailedEvent {
  /** iOS supplies an ID for a failed session; a scan failure or Android sweep may not. */
  id?: string;
  reason?: string;
  error?: string;
  /** The browser engine names the account the recording belongs to (null: not yet claimed); the controller shows it to that account only. */
  owner?: string | null;
}

export interface WriteFailureEvent {
  id: string;
  error: string;
}

export interface RecoveryCompletedEvent {
  /** iOS emits the committed note fields; Android wraps them in recording. */
  id?: string;
  recording?: VoiceNoteRecording;
}

export interface VoiceNoteRecording {
  id: string;
  /** Mac capture's declared channel layout; older notes are mono. */
  channels?: 1 | 2;
  startedAt: number;
  durationMs: number;
  mimeType: string;
  sizeBytes: number;
  /** Time the OS silenced this capture, and how many separate times. */
  silencedMs: number;
  silencedEvents: number;
  /** Time the input level stayed at zero while the OS said we were live. */
  noSignalMs: number;
  version?: 2; rev?: number; wallMs?: number; pausedMs?: number; spans?: MissingAudioSpan[];
  firstAudioAt?: number | null; captureStoppedAt?: number | null;
  recovered?: boolean; endedUnexpectedly?: boolean; lastHeartbeatAt?: number | null; exitReason?: string | null;
  legacyImport?: boolean; ownerUnknown?: boolean;
  source?: CaptureSource; owner?: string | null; transitionGen?: number;
  options?: CaptureOptions; input?: AudioInput | null; sampleRate?: number; bitrate?: number;
  ledger?: NoteLedger; stt?: NoteSttState;
}

export interface CaptureStatus {
  state: MicState; reason: MicStateReason; id: string | null;
  channels?: 1 | 2;
  detail?: string;
  intent: "recording" | "paused" | "stopped"; availability: "available" | "interrupted" | "blocked";
  startedAt: number | null; elapsedMs: number; audioMs: number; pausedMs: number; maxDurationMs: number;
  spans: MissingAudioSpan[]; openSpan: MissingAudioSpan | null;
  source?: CaptureSource; options?: CaptureOptions; input?: AudioInput | null; owner?: string | null;
  activeId?: string | null;
  transitionGen: number; androidSdkInt?: number;
  /** True after bounded Stop lacks release evidence; CoreAudio clears it only when all inputs Exo used stop running somewhere. */
  captureSourceUnconfirmed?: boolean;
  /** Deferred native source cleanup remains until the input is released or Exo restarts. */
  discardCleanupPending?: boolean;
  /** Android shortcut recovery, queried without consuming a retained event. */
  micDeniedPresentation?: boolean;
  shortcutRecordPending?: boolean;
  microphonePermissionGranted?: boolean;
  /** iOS: a stopped recording is still being saved, so a note not listed yet may still be committed (captureFinalized
   * says when it ends). Absent: none is. */
  finalizing?: boolean;
}

/**
 * The recorder stopped itself at its length limit. `recording` is what stop()
 * would have returned (null when nothing was captured); it is also pending
 * (listPending) until saved, so a missed event loses nothing.
 */
export interface VoiceNoteAutoStopEvent {
  id?: string;
  reason: "max_duration" | "disk_full" | "write_failed" | "permission_revoked";
  maxDurationMs: number;
  at: number;
  recording: VoiceNoteRecording | null;
  /** Native finalization error code when recording is null. */
  error?: string | null;
}

/** One slice of a recording on the device. */
export interface VoiceNoteAudioChunk {
  id: string;
  offset: number;
  base64: string;
  bytesRead: number;
  /** The whole file's size. */
  size: number;
  eof: boolean;
}

export interface VoiceNotesPlugin {
  /** `maxDurationMs`: stop by itself after this much recorded time (clamped to [1 s, 8 h]; 3 h when omitted). */
  start(options?: { maxDurationMs?: number } & Partial<CaptureOptions>): Promise<{
    id: string;
    startedAt: number;
    maxDurationMs?: number;
    options?: CaptureOptions;
    input?: AudioInput | null;
    owner?: string | null;
  }>;
  /**
   * Change the running recording's limit (clamped to [1 s, 8 h]; resolves with the limit now in force). Absent on engines
   * that fix the limit at start (native mobile): callers then keep the limit they started with. Rejects `no_recording` when idle.
   */
  setMaxDuration?(options: { maxDurationMs: number }): Promise<{ maxDurationMs: number }>;
  stop(): Promise<VoiceNoteRecording>;
  /** Desktop finishing gate; absent on platforms whose stop already produces ready audio. */
  awaitAudioReady?(id: string): Promise<void>;
  /**
   * `maxDurationMs`: the current recording's limit (the default when idle).
   * `androidSdkInt`: Android only, the OS API level (Build.VERSION.SDK_INT).
   */
  status(): Promise<CaptureStatus>;
  dismissShortcutRecovery(): Promise<void>;
  consumeShortcutRecord(): Promise<void>;
  /**
   * Up to `length` bytes of a stopped recording from `offset` (the shells cap one
   * call at 4 MiB). The audio crosses the bridge a part at a time, never whole.
   */
  readAudioChunk(options: { id: string; offset: number; length: number }): Promise<VoiceNoteAudioChunk>;
  audioMetadata?(options: { id: string }): Promise<{ size: number; mimeType: string; sha256: string }>;
  uploadAudio?(options: { id: string; uploadId: string; url: string; capability: string; contentType: string; contentLength: number; correlationId: string }): Promise<{ status: number; body: unknown }>;
  cancelAudioUpload?(options: { uploadId: string }): Promise<void>;
  /** Delete after a confirmed save: until then the recording stays on the device. */
  deleteAudio(options: { id: string }): Promise<void>;
  /** Remove bytes only through the shared JS source-pin gate; native eviction must not be initiated directly. */
  evictCachedAudio(options: { id: string }): Promise<void>;
  /** Stopped recordings still on the device, i.e. not yet confirmed saved. */
  listPending(): Promise<{ recordings: VoiceNoteRecording[] }>;
  pause(): Promise<CaptureStatus | void>;
  resume(): Promise<CaptureStatus | void>;
  discard(): Promise<{ id: string | null }>;
  setRecordingOptions(options: Partial<CaptureOptions>): Promise<void>;
  /** Update capture/transcription options on a committed (pending) recording sidecar. */
  setNoteOptions?(options: { id: string } & Partial<CaptureOptions>): Promise<{ options: CaptureOptions }>;
  getCaptureDefaults(): Promise<CaptureDefaults & { status: AccountStatus }>;
  setCaptureDefaults(options: CaptureDefaults): Promise<{ claimed: string[] }>;
  setAccountState(options: { status: AccountStatus; accountDid: string | null; transitionGen: number; revoked?: boolean }): Promise<void>;
  /** Native shells only: tombstones and deletes all local recordings, audio files, and outbox rows for a revoked account. */
  purgeAccount?(options: { did: string }): Promise<{ purged?: number }>;
  retryRecovery(options: { id: string }): Promise<void>;
  /** A healthy id rejects with `not_failed_recording`; a live id with `recording_in_progress`. */
  discardFailedRecording(options: { id: string }): Promise<void>;
  beginRemoteOp(receipt: RemoteOpReceipt): Promise<void>;
  recordRemoteResult(options: { id: string; did: string; opId: string; result: {
    handle?: string; uploadId?: string; uploadUrl?: string; jobId?: string; handleExpiresAt?: number;
    outcome: "created" | "failed" | "unknown";
  } }): Promise<{ destination: "ledger" | "outbox" }>;
  claim(options: ClaimOptions): Promise<{ owner: string | null }>;
  updateLedger(options: { id: string; did: string; rev: number; patch: Partial<NoteLedger> }): Promise<{ rev: number }>;
  localAudioUrl(options: { id: string }): Promise<{ url: string }>;
  localAudioSize(options: { id: string }): Promise<{ size: number }>;
  putTranscript(options: { id: string; transcript: LocalTranscript }): Promise<void>;
  getTranscript(options: { id: string }): Promise<{ transcript: LocalTranscript | null }>;
  listInputs(): Promise<{ inputs: AudioInput[]; selectedId: string | null; activeId: string | null }>;
  selectInput(options: { id: string | null }): Promise<void>;
  listQuarantine(): Promise<{ items: { id: string; reason: string; sizeBytes: number; owner?: string | null }[] }>;
  deleteQuarantined(options: { id: string }): Promise<void>;
  listOutbox(options: { did: string }): Promise<{ entries: OutboxEntry[] }>;
  completeOutbox(options: { entryId: string; result: "done" | "retry" | "lookup" | "unknown" | "authority_expired" }): Promise<void>;
  addListener(event: "micState", listener: (event: MicStateEvent) => void): Promise<PluginListenerHandle>;
  addListener(event: "captureAlert", listener: (event: CaptureAlertEvent) => void): Promise<PluginListenerHandle>;
  addListener(event: "recoveryFailed", listener: (event: RecoveryFailedEvent) => void): Promise<PluginListenerHandle>;
  addListener(event: "writeFailure", listener: (event: WriteFailureEvent) => void): Promise<PluginListenerHandle>;
  addListener(event: "recovered" | "committed", listener: (event: RecoveryCompletedEvent) => void): Promise<PluginListenerHandle>;
  openSettings(): Promise<void>;
  addListener(event: "level", listener: (event: LevelEvent) => void): Promise<PluginListenerHandle>;
  addListener(event: "autoStopped", listener: (event: VoiceNoteAutoStopEvent) => void): Promise<PluginListenerHandle>;
  /** iOS: a stopped recording's save ended (committed or not); `finalizing` is whether another is still being saved. */
  addListener(event: "captureFinalized", listener: (event: { id: string; finalizing: boolean }) => void): Promise<PluginListenerHandle>;
  addListener(event: "presentRecorder", listener: (event: { id: string | null; reason?: "permission_denied" | "permission_granted" | string }) => void): Promise<PluginListenerHandle>;
  addListener(event: "inputs", listener: (event: { inputs: AudioInput[]; selectedId: string | null; activeId: string | null }) => void): Promise<PluginListenerHandle>;
}

const inventoryMutations = new Set<PropertyKey>([
  "start", "stop", "awaitAudioReady", "discard", "deleteAudio", "evictCachedAudio",
  "setNoteOptions", "setCaptureDefaults", "setAccountState", "retryRecovery", "discardFailedRecording",
  "beginRemoteOp", "recordRemoteResult", "claim", "updateLedger", "putTranscript",
]);
const inventoryEvents = ["committed", "recovered", "autoStopped", "captureFinalized"] as const;
const inventoryEventSet = new Set<string>(inventoryEvents);
const inventoryListeners = new Set<() => void>();
let inventoryRead: ReturnType<VoiceNotesPlugin["listPending"]> | undefined;
const observedInventoryEvents = new Map<string, number>();
const nativeInventoryListeners = new Map<string, Promise<PluginListenerHandle>>();

export function invalidateRecordingInventory() {
  inventoryRead = undefined;
  for (const listener of inventoryListeners) listener();
}

function clearNativeInventoryListeners() {
  for (const listener of nativeInventoryListeners.values()) {
    void listener.then((handle) => handle?.remove()).catch(() => {});
  }
  nativeInventoryListeners.clear();
  observedInventoryEvents.clear();
}

const wrappedEngines = new WeakSet<VoiceNotesPlugin>();
const rawEngines = new WeakMap<VoiceNotesPlugin, VoiceNotesPlugin>();
function inventoryAware(plugin: VoiceNotesPlugin): VoiceNotesPlugin {
  if (wrappedEngines.has(plugin)) return plugin;
  const wrapped = new Proxy(plugin, {
    get(target, key) {
      const method = Reflect.get(target, key, target);
      if (typeof method !== "function") return method;
      if (key === "addListener") {
        return (eventName: unknown, callback: unknown, ...rest: unknown[]) => {
          if (typeof eventName !== "string" || !inventoryEventSet.has(eventName) || typeof callback !== "function") {
            return Reflect.apply(method, target, [eventName, callback, ...rest]);
          }
          observedInventoryEvents.set(eventName, (observedInventoryEvents.get(eventName) ?? 0) + 1);
          const fallback = nativeInventoryListeners.get(eventName);
          if (fallback) {
            nativeInventoryListeners.delete(eventName);
            void fallback.then((handle) => handle?.remove()).catch(() => {});
          }
          const wrappedCallback = (...args: unknown[]) => {
            invalidateRecordingInventory();
            return (callback as (...a: unknown[]) => unknown)(...args);
          };
          const handlePromise = Promise.resolve(Reflect.apply(method, target, [eventName, wrappedCallback, ...rest]) as Promise<PluginListenerHandle>);
          return handlePromise.then((handle) => ({
            remove: async () => {
              const next = (observedInventoryEvents.get(eventName) ?? 1) - 1;
              if (next <= 0) observedInventoryEvents.delete(eventName);
              else observedInventoryEvents.set(eventName, next);
              await handle?.remove();
            },
          }));
        };
      }
      if (!inventoryMutations.has(key)) return method.bind(target);
      return async (...args: unknown[]) => {
        try { return await Reflect.apply(method, target, args); }
        finally { invalidateRecordingInventory(); }
      };
    },
  });
  wrappedEngines.add(wrapped);
  rawEngines.set(wrapped, plugin);
  return wrapped;
}

// The Library uses a shared inventory for display. Operations that need a just-read ledger
// (playback, saving and recovery) still call the native listPending method directly.
export async function readRecordingInventory(): ReturnType<VoiceNotesPlugin["listPending"]> {
  const plugin = VoiceNotes;
  const raw = rawEngines.get(plugin) ?? plugin;
  for (const eventName of inventoryEvents) {
    if ((observedInventoryEvents.get(eventName) ?? 0) > 0 || nativeInventoryListeners.has(eventName)) continue;
    const handle = Promise.resolve().then(() => raw.addListener(eventName as "committed", invalidateRecordingInventory));
    void handle.catch(() => {});
    nativeInventoryListeners.set(eventName, handle);
  }
  const read = inventoryRead ??= Promise.resolve().then(() => plugin.listPending());
  try {
    const inventory = await read;
    if (plugin !== VoiceNotes) throw new DOMException("Recording engine changed", "AbortError");
    return read === inventoryRead ? inventory : readRecordingInventory();
  } catch (error) {
    if (read === inventoryRead) inventoryRead = undefined;
    throw error;
  }
}

export function subscribeRecordingInventory(listener: () => void): () => void {
  inventoryListeners.add(listener);
  return () => { inventoryListeners.delete(listener); };
}

// Harnesses can swap the engine. Every caller imports this live binding.
const nativeVoiceNotes = inventoryAware(registerPlugin<VoiceNotesPlugin>("VoiceNotes"));
export let VoiceNotes = nativeVoiceNotes;

/** Boot only (captureEngine.installCaptureEngine): every caller of `VoiceNotes` now talks to `plugin`. */
export function installVoiceNotesEngine(plugin: VoiceNotesPlugin): void {
  VoiceNotes = plugin;
  clearNativeInventoryListeners();
  invalidateRecordingInventory();
}

let availableForTests: boolean | null = null;

export function nativeVoiceNotesAvailable(): boolean {
  if (availableForTests !== null) return availableForTests;
  return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("VoiceNotes");
}

/**
 * Harnesses and tests only: every caller of `VoiceNotes` now talks to `plugin`,
 * and `nativeVoiceNotesAvailable()` answers `available` (null: ask Capacitor
 * again, to undo a swap). No call site changes.
 */
export function __setVoiceNotesForTests(plugin: VoiceNotesPlugin | null, options: { available: boolean | null }): void {
  availableForTests = options.available;
  installVoiceNotesEngine(plugin ? inventoryAware(plugin) : nativeVoiceNotes);
}

export function nativePlatform(): string {
  return Capacitor.getPlatform();
}

/**
 * A stopped recording on the device, read one slice at a time through
 * readAudioChunk. Every read must return exactly the bytes asked for: a short
 * read (the file changed or vanished) rejects, so a note is never stored
 * truncated.
 */
export function nativeRecordingSource(
  recording: Pick<VoiceNoteRecording, "id" | "mimeType" | "sizeBytes">,
  plugin: Pick<VoiceNotesPlugin, "readAudioChunk"> = VoiceNotes,
): { mimeType: string; size: number; readPart(offset: number, length: number): Promise<Uint8Array> } {
  return {
    mimeType: recording.mimeType,
    size: recording.sizeBytes,
    async readPart(offset, length) {
      const chunk = await withVoiceNoteSaveDeadline(`native readAudioChunk id=${recording.id} offset=${offset} length=${length}`,
        () => plugin.readAudioChunk({ id: recording.id, offset, length }), voiceNoteCallDeadlineMs(length));
      const bytes = base64ToBytes(chunk.base64);
      if (bytes.byteLength !== length || chunk.size !== recording.sizeBytes) {
        throw Object.assign(new Error(
          `The recording on ${deviceName()} changed while it was being saved (read ${bytes.byteLength} of ${length} bytes at ${offset}; file ${chunk.size} bytes, expected ${recording.sizeBytes}).`,
        ), { code: "recording_changed" });
      }
      return bytes;
    },
  };
}

/**
 * Android 8.0 (API 26). Below it, Capacitor's native HTTP writes an empty body
 * for a `dataType: "file"` request (CapacitorHttpUrlConnection uses
 * java.util.Base64, which API 24-25 lack), so a voice note cannot be uploaded.
 */
export const MIN_ANDROID_SDK_FOR_FILE_UPLOAD = 26;

export type AudioInputsSnapshot = {
  inputs: AudioInput[];
  selectedId: string | null;
  activeId: string | null;
  selectedMissing?: string | null;
};

const inputSubscribers = new Map<
  (snapshot: AudioInputsSnapshot) => void,
  ((caught: unknown) => void) | undefined
>();
let nativeInputsHandle: PluginListenerHandle | null = null;
let nativeInputsQueue: Promise<void> = Promise.resolve();

const fanOutInputs = (snapshot: AudioInputsSnapshot) => {
  for (const subscriber of [...inputSubscribers.keys()]) subscriber(snapshot);
};

/** Brings the one native listener in line with whether anyone is subscribed. */
async function reconcileNativeInputs(): Promise<void> {
  if (inputSubscribers.size > 0 && !nativeInputsHandle) {
    nativeInputsHandle = await VoiceNotes.addListener("inputs", fanOutInputs);
  } else if (inputSubscribers.size === 0 && nativeInputsHandle) {
    await nativeInputsHandle.remove();
    nativeInputsHandle = null;
  }
}

/**
 * Add and remove run one at a time, so a resubscribe straight after the last
 * unsubscribe (React StrictMode does it) waits for the removal and never
 * leaves two native listeners. A failure is logged and goes to every current
 * subscriber's `onError`; the state is left as the plugin left it, and the next
 * change retries.
 */
function syncNativeInputs(): void {
  nativeInputsQueue = nativeInputsQueue
    .then(reconcileNativeInputs)
    .catch((caught: unknown) => {
      console.error(
        "[VoiceNotes] Could not update the audio input listener",
        caught,
      );
      for (const onError of [...inputSubscribers.values()]) onError?.(caught);
    });
}

/**
 * Subscribe to input-list changes. Capacitor delivers a retained event to the
 * first native listener only, so this keeps one native listener for all
 * subscribers: attached with the first, removed with the last.
 */
export function onInputsChanged(
  listener: (snapshot: AudioInputsSnapshot) => void,
  onError?: (caught: unknown) => void,
): () => void {
  inputSubscribers.set(listener, onError);
  syncNativeInputs();
  return () => {
    inputSubscribers.delete(listener);
    syncNativeInputs();
  };
}

export function listInputs(): Promise<AudioInputsSnapshot> {
  return VoiceNotes.listInputs();
}

export function selectInput(id: string | null): Promise<void> {
  return VoiceNotes.selectInput({ id });
}

export type QuarantinedRecording = { id: string; reason: string; sizeBytes: number; owner?: string | null };

export function listQuarantine(): Promise<{ items: QuarantinedRecording[] }> {
  return VoiceNotes.listQuarantine();
}

export function retryRecovery(id: string): Promise<void> {
  return VoiceNotes.retryRecovery({ id });
}

export function discardFailedRecording(id: string): Promise<void> {
  return VoiceNotes.discardFailedRecording({ id });
}

export function deleteQuarantined(id: string): Promise<void> {
  return VoiceNotes.deleteQuarantined({ id });
}
