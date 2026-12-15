import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import type { NoteSttState } from "./nativeVoiceNotes";

/** Android's model packs (one RAM-tier Parakeet model plus Silero VAD; the pack is chosen natively). */
export type SttModelId = "parakeet-tdt-0.6b-v3-int8" | "parakeet-tdt-110m-en-int8" | "silero-vad" | "diarization";
/** The iPhone's local model choices, in the order native lists them. Only those this iPhone's memory runs are listed. */
export type IosLocalModelId = "apple-speech" | "parakeet-tdt-0.6b-v3-coreml" | "cohere-transcribe-2.0-nano";
export const APPLE_SPEECH_MODEL_ID: IosLocalModelId = "apple-speech";
export type OnDeviceModelState = "absent" | "queued" | "downloading" | "verifying" | "checking" | "ready" | "failed";
/** Why a queued note is not running: the iPhone's foreground-only model waits for TinyCloud One to be open again. */
export type OnDevicePausedReason = "background";

export interface OnDeviceSttModel {
  id: SttModelId | IosLocalModelId;
  state: OnDeviceModelState;
  bytes: number;
  totalBytes: number;
  error: string | null;
  /** iOS only: the name the picker shows. */
  label?: string;
  /** iOS only: part of iOS itself (Apple Speech): never downloaded or removed by the app. */
  builtIn?: boolean;
  /** iOS only: transcribes only while TinyCloud One is open. */
  foregroundOnly?: boolean;
}

export interface OnDeviceSttStatus {
  models: OnDeviceSttModel[];
  pack: "full" | "small"; autoDownload: boolean;
  download: { policy: "wifi" | "cellular_approved" | "system"; state: "idle" | "running" | "waiting_for_network" | "low_data_mode" | "failed" };
  engine: "parakeet" | "apple-speech" | "cohere" | "none";
  appleSpeech: "unsupported" | "locale_unsupported" | "asset_missing" | "ready";
  /** iOS only: the local model new and queued notes are transcribed with. Android never sends it. */
  selectedModel?: IosLocalModelId;
  /** iOS only: set while queued work waits for TinyCloud One to be open again. */
  pausedReason?: OnDevicePausedReason | null;
  queue: { id: string; state: NoteSttState["state"]; percent: number | null; error: string | null; pausedReason?: OnDevicePausedReason | null }[];
}
export interface OnDeviceSttPlugin {
  status(): Promise<OnDeviceSttStatus>;
  /** iOS only (Apple Speech): has the OS install its speech assets for this phone's language. */
  installSpeechAssets(): Promise<void>;
  setAutoDownload(options: { enabled: boolean }): Promise<void>;
  downloadNow(options: { allowCellular: boolean }): Promise<void>;
  /** Android stops its pack download; iOS stops the named model's download (every download without an id). */
  cancelDownload(options?: { id?: IosLocalModelId }): Promise<void>;
  deleteModels(): Promise<void>;
  /** iOS only: transcribe with this local model from now on. Never starts a download. */
  selectModel(options: { id: IosLocalModelId }): Promise<void>;
  /** iOS only: downloads and checks this model; resolves once it is ready. */
  downloadModel(options: { id: IosLocalModelId }): Promise<void>;
  /** iOS only: removes a downloaded model; the selection falls back to Apple Speech when it was the one in use. */
  deleteModel(options: { id: IosLocalModelId }): Promise<void>;
  enqueue(options: { id: string }): Promise<void>;
  /** Explicit confirmed rerun; carries the committed base so sync can preserve it immediately before commit. */
  enqueueAgain(options: { id: string; rev: number; baseRev: number; baseHash: string }): Promise<void>;
  cancel(options: { id: string }): Promise<void>;
  addListener(event: "status", listener: (status: OnDeviceSttStatus) => void): Promise<PluginListenerHandle>;
  addListener(event: "progress", listener: (event: { id: string; percent: number }) => void): Promise<PluginListenerHandle>;
  addListener(event: "transcribed" | "failed", listener: (event: { id: string; outcome?: "transcribed" | "no_speech"; code?: string; message?: string }) => void): Promise<PluginListenerHandle>;
}

/** The model id this phone's RAM tier uses (plan §2.9: full ≥ 6 GB RAM, else small) — the same
 * mapping `ModelManifest.primaryModel`/`primaryModel(physicalMemoryBytes:)` use natively. */
function primaryModelId(status: OnDeviceSttStatus): SttModelId {
  return status.pack === "full" ? "parakeet-tdt-0.6b-v3-int8" : "parakeet-tdt-110m-en-int8";
}

/**
 * True when the status comes from the iPhone. An iPhone that offers a model choice sends `selectedModel`; an
 * iPhone build from before the choice reports only its built-in speech (`engine: "apple-speech"`). Android sends
 * neither, so this is the platform signal, separate from which iPhone model is chosen (`isAppleSpeech`).
 */
export function isIosOnDevice(status: OnDeviceSttStatus): boolean {
  return typeof status.selectedModel === "string" || status.engine === "apple-speech";
}

/** The iPhone's chosen local model; null on Android. */
export function selectedLocalModelId(status: OnDeviceSttStatus): IosLocalModelId | null {
  if (typeof status.selectedModel === "string") return status.selectedModel;
  return status.engine === "apple-speech" ? APPLE_SPEECH_MODEL_ID : null;
}

/** The iPhone's chosen model's row; null on Android, or on an iPhone build that lists no models. */
export function selectedLocalModel(status: OnDeviceSttStatus): OnDeviceSttModel | null {
  const id = selectedLocalModelId(status);
  return id === null ? null : status.models.find((model) => model.id === id) ?? null;
}

/** The iPhone models listed in the picker (built-in Apple Speech first); empty on Android. */
export function iosLocalModels(status: OnDeviceSttStatus): OnDeviceSttModel[] {
  return isIosOnDevice(status) ? status.models.filter((model) => typeof model.builtIn === "boolean") : [];
}

const IOS_MODEL_LABELS: Record<IosLocalModelId, string> = {
  "apple-speech": "Apple Speech",
  "parakeet-tdt-0.6b-v3-coreml": "Parakeet TDT 0.6B v3",
  "cohere-transcribe-2.0-nano": "Cohere Transcribe 2.0 Nano",
};

/** The name of an iPhone model: native's label, else the known name. */
export function localModelName(model: Pick<OnDeviceSttModel, "id" | "label">): string {
  return model.label || (IOS_MODEL_LABELS as Record<string, string>)[model.id] || model.id;
}

/** The iPhone's chosen model's name ("Apple Speech", "Parakeet TDT 0.6B v3", …); null on Android. */
export function selectedLocalModelName(status: OnDeviceSttStatus): string | null {
  const id = selectedLocalModelId(status);
  if (id === null) return null;
  return localModelName(selectedLocalModel(status) ?? { id });
}

/** True when the phone transcribes with iOS's built-in speech: the iPhone with Apple Speech chosen. */
export function isAppleSpeech(status: OnDeviceSttStatus): boolean {
  return selectedLocalModelId(status) === APPLE_SPEECH_MODEL_ID;
}

/** Whether a queued note (or, without an id, any queued work) waits for TinyCloud One to be open again. */
export function isBackgroundPaused(status: OnDeviceSttStatus, id?: string): boolean {
  if (id === undefined) return status.pausedReason === "background" || status.queue.some((job) => job.pausedReason === "background");
  return status.queue.some((job) => job.id === id && job.pausedReason === "background");
}

/**
 * True once native has answered `status()`. iOS reports its own status shape from the first answer, so an empty
 * model list does not mean "not loaded" there; Android lists its models from the first answer.
 */
export function isOnDeviceStatusLoaded(status: OnDeviceSttStatus): boolean {
  return isIosOnDevice(status) || status.models.length > 0;
}

/**
 * True only when native would actually transcribe a note on this phone right now: mirrors
 * `TranscriptionQueue.pump()`'s own gate exactly. Android requires `store.isReady(modelId)` for this
 * device's RAM-tier pack *and* `store.isReady(SILERO_VAD)` before a note ever leaves `waiting_for_model`;
 * on iOS, Apple Speech is ready once the OS has its speech assets for this phone's language, and a downloaded
 * model once it is on the iPhone and checked.
 */
export function isOnDeviceReady(status: OnDeviceSttStatus): boolean {
  if (isAppleSpeech(status)) return status.appleSpeech === "ready";
  if (isIosOnDevice(status)) return selectedLocalModel(status)?.state === "ready";
  if (status.engine !== "parakeet") return false;
  const primaryId = primaryModelId(status);
  const modelReady = status.models.find((model) => model.id === primaryId)?.state === "ready";
  const vadReady = status.models.find((model) => model.id === "silero-vad")?.state === "ready";
  return modelReady && vadReady;
}

export let OnDeviceStt = registerPlugin<OnDeviceSttPlugin>("OnDeviceStt");

/** Replaces the active OnDeviceStt implementation for the current shell and returns a scoped restore function. */
export function installOnDeviceStt(plugin: OnDeviceSttPlugin): () => void {
  const previous = OnDeviceStt;
  OnDeviceStt = plugin;
  return () => {
    if (OnDeviceStt === plugin) OnDeviceStt = previous;
  };
}

export function __setOnDeviceSttForTests(plugin: OnDeviceSttPlugin): void {
  OnDeviceStt = plugin;
}
