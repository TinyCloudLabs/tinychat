import { readableError } from "@/lib/readableError";
import { logPipeline } from "@/lib/debugLog";
// A subscribable snapshot of `OnDeviceStt.status()` (useSyncExternalStore-friendly), the same
// pattern as `pendingStore` in recorderSaves.ts. Used by the recorder's transcription route
// control and by the Settings "Voice notes" card, so both show the same model state live.
import { captureCapabilities, captureEngineKind, localTranscriptionUnavailable } from "./captureEngine";
import {
  isAppleSpeech, isIosOnDevice, isOnDeviceReady, isOnDeviceStatusLoaded, localModelName, OnDeviceStt, selectedLocalModel,
  selectedLocalModelId, type IosLocalModelId, type OnDeviceSttStatus,
} from "./onDeviceStt";

const EMPTY_STATUS: OnDeviceSttStatus = {
  models: [],
  pack: "full",
  autoDownload: false,
  download: { policy: "wifi", state: "idle" },
  engine: "none",
  appleSpeech: "unsupported",
  queue: [],
};

let snapshot: OnDeviceSttStatus = EMPTY_STATUS;
const listeners = new Set<() => void>();
let started = false;
let downloadInFlight: Promise<string | null> | null = null;
let downloadError: string | null = null;
// Android moves between downloading and waiting for Wi-Fi without publishing a status, so a pending download is re-read.
let downloadPollMs = 2000;
let downloadPoll: ReturnType<typeof setInterval> | null = null;
let downloadGeneration = 0;
// Set once Local was chosen or recorded on: the download then follows the status until the model is ready.
let modelWanted = false;
// iPhone model downloads the user started, one per model, and why the last one of each failed. `modelErrors` is
// replaced (never mutated) on every change so `useSyncExternalStore` sees it move.
const modelDownloads = new Map<IosLocalModelId, Promise<string | null>>();
const modelDownloadPolls = new Set<ReturnType<typeof setInterval>>();
let modelErrors: Readonly<Partial<Record<IosLocalModelId, string>>> = {};

export function __setDownloadPollMsForTests(ms: number): void {
  downloadPollMs = ms;
}

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

function publish(status: OnDeviceSttStatus): void {
  for (const job of status.queue) {
    const before = snapshot.queue.find((item) => item.id === job.id);
    if (!before || before.state !== job.state || before.percent !== job.percent) {
      logPipeline("transcription", job.id,
        job.state === "running" && job.percent != null ? "progress" : job.state,
        { engine: status.engine });
    }
  }
  snapshot = status;
  notifyListeners();
  if (isOnDeviceReady(status)) modelWanted = false;
  // A note already waiting for the model (queued before a relaunch, or recorded on Local mid-download) restarts the download.
  if (modelWanted || status.queue.some((job) => job.state === "waiting_for_model")) ensureOnDeviceModel();
}

/**
 * iOS reports a running job's decode percent on its own `progress` event, which carries no status (the queue's
 * state does not change), so the snapshot's queue entry is updated here. A percent is applied only when its whole
 * number moves, as native already throttles them: nothing re-renders for a repeat.
 */
function applyProgress({ id, percent }: { id: string; percent: number }): void {
  const entry = snapshot.queue.find((job) => job.id === id);
  if (!entry || entry.state !== "running") return;
  if (entry.percent !== null && Math.floor(entry.percent) === Math.floor(percent)) return;
  publish({ ...snapshot, queue: snapshot.queue.map((job) => (job === entry ? { ...job, percent } : job)) });
}

// An engine without on-device speech never reaches OnDeviceStt; the store stays on its empty snapshot.
function start(): void {
  if (started || localTranscriptionUnavailable()) return;
  started = true;
  // A harness or test that never swaps in a fake OnDeviceStt (it has no availability gate like
  // `nativeVoiceNotesAvailable()`) can throw synchronously from Capacitor's plugin proxy; this
  // view then just keeps showing the empty snapshot.
  try {
    OnDeviceStt.status().then(publish).catch((err: unknown) => console.warn("[OnDeviceStt] status() failed", err));
    OnDeviceStt.addListener("status", publish).catch((err: unknown) => console.warn("[OnDeviceStt] addListener failed", err));
    OnDeviceStt.addListener("progress", applyProgress).catch((err: unknown) => console.warn("[OnDeviceStt] progress addListener failed", err));
  } catch (err) {
    console.warn("[OnDeviceStt] not available", err);
  }
}

export const onDeviceSttStore = {
  snapshot(): OnDeviceSttStatus {
    start();
    return snapshot;
  },
  subscribe(listener: () => void): () => void {
    start();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  refresh(): Promise<void> {
    if (localTranscriptionUnavailable()) return Promise.resolve();
    return OnDeviceStt.status().then(publish);
  },
  /** Why the last attempt to start or finish the download failed; null once a download is running or done. */
  downloadError(): string | null {
    return downloadError;
  },
  /** iPhone only: why each model's last download failed, by model id. */
  localModelErrors(): Readonly<Partial<Record<IosLocalModelId, string>>> {
    return modelErrors;
  },
};

/** Tests only: forgets the plugin the store followed, so the next subscriber follows the current one from an empty snapshot. */
export function __resetOnDeviceSttStoreForTests(): void {
  started = false;
  listeners.clear();
  snapshot = EMPTY_STATUS;
  downloadInFlight = null;
  downloadError = null;
  downloadGeneration += 1;
  modelWanted = false;
  modelDownloads.clear();
  for (const poll of modelDownloadPolls) clearInterval(poll);
  modelDownloadPolls.clear();
  modelErrors = {};
  if (downloadPoll) clearInterval(downloadPoll);
  downloadPoll = null;
}

/**
 * The primary model this phone's RAM tier uses (plan §2.9: full ≥ 6 GB RAM, else small). On the iPhone, the chosen
 * downloadable model; null while Apple Speech (nothing to download) is chosen.
 */
export function primaryOnDeviceModel(status: OnDeviceSttStatus): OnDeviceSttStatus["models"][number] | null {
  if (isIosOnDevice(status)) return isAppleSpeech(status) ? null : selectedLocalModel(status);
  const id = status.pack === "full" ? "parakeet-tdt-0.6b-v3-int8" : "parakeet-tdt-110m-en-int8";
  return status.models.find((model) => model.id === id) ?? null;
}

/** Bytes for the primary model plus Silero VAD (what "Download" actually fetches). */
export function onDeviceDownloadTotalBytes(status: OnDeviceSttStatus): number {
  const primary = primaryOnDeviceModel(status);
  if (isIosOnDevice(status)) return primary?.totalBytes ?? 0;
  const vad = status.models.find((model) => model.id === "silero-vad");
  return (primary?.totalBytes ?? 0) + (vad?.totalBytes ?? 0);
}

/** One line for iOS's built-in speech: iOS installs its own assets, so there is no size and no percent to show. */
function appleSpeechLine(status: OnDeviceSttStatus): string {
  switch (status.appleSpeech) {
    case "ready": return "Ready";
    case "unsupported": return "Not available on this iPhone";
    case "locale_unsupported": return "Not available in this language";
    case "asset_missing":
      if (status.download.state === "failed") return "Couldn't get speech from iOS";
      return status.download.state === "running" ? "Getting speech from iOS…" : "Speech from iOS isn't on this iPhone yet";
  }
}

/** Megabytes as iOS counts them (1,000,000 bytes), for the iPhone's model sizes. */
export function iosMegabytes(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1_000_000))} MB`;
}

/** One line for the iPhone's chosen downloadable model (Parakeet, Cohere): its download, check and readiness. */
function iosModelLine(status: OnDeviceSttStatus): { text: string; percent: number | null } {
  const model = selectedLocalModel(status);
  if (!model) return { text: "Not on this iPhone", percent: null };
  const size = iosMegabytes(model.totalBytes);
  switch (model.state) {
    case "ready": return { text: "Ready", percent: null };
    case "failed": return { text: model.error ? `Couldn't download: ${model.error}` : `Couldn't download ${localModelName(model)}`, percent: null };
    case "verifying":
    case "checking": return { text: "Checking the downloaded model…", percent: null };
    case "queued":
    case "downloading": {
      const percent = model.totalBytes > 0 ? Math.min(100, Math.round((model.bytes / model.totalBytes) * 100)) : null;
      return { text: `Downloading… ${size}`, percent };
    }
    case "absent": return { text: `Not downloaded (${size})`, percent: null };
  }
}

/** One line describing the primary model's state, for the recorder and Settings. */
export function onDeviceModelLine(status: OnDeviceSttStatus): { text: string; percent: number | null } {
  if (isAppleSpeech(status)) return { text: appleSpeechLine(status), percent: null };
  if (isIosOnDevice(status)) return iosModelLine(status);
  const primary = primaryOnDeviceModel(status);
  const totalMb = Math.round(onDeviceDownloadTotalBytes(status) / (1024 * 1024));
  if (!primary || primary.state === "absent") return { text: `Not downloaded (${totalMb} MB)`, percent: null };
  if (primary.state === "failed") return { text: primary.error ? `Couldn't download: ${primary.error}` : "Couldn't download the model", percent: null };
  if (primary.state === "ready") return { text: "Ready", percent: null };
  if (primary.state === "checking") return { text: "Checking the downloaded model…", percent: null };
  if (status.download.state === "waiting_for_network") return { text: "Waiting for Wi-Fi…", percent: null };
  const totalBytes = onDeviceDownloadTotalBytes(status);
  const percent = totalBytes > 0 ? Math.min(100, Math.round((primary.bytes / totalBytes) * 100)) : null;
  return { text: `Downloading… ${totalMb} MB`, percent };
}

/**
 * Starts the model download (Wi-Fi only) and resolves when it ends: the reason it failed, or null once the model is
 * on the phone. A download already running in this process is joined, never started twice. The model's own states
 * arrive through the status. On iOS the same call has the OS install its speech assets for this phone's language.
 */
export function downloadOnDeviceModel(): Promise<string | null> {
  // An iPhone with a downloadable model chosen fetches that model; only Apple Speech goes through the OS install below.
  const chosen = selectedLocalModelId(snapshot);
  if (chosen !== null && !isAppleSpeech(snapshot)) return downloadLocalModel(chosen);
  if (downloadInFlight) return downloadInFlight;
  downloadError = null;
  const poll = downloadPoll = setInterval(() => {
    onDeviceSttStore.refresh().catch((caught: unknown) => console.warn("[OnDeviceStt] status() failed while downloading", caught));
  }, downloadPollMs);
  const generation = downloadGeneration;
  const run = finishDownload().then((error) => {
    clearInterval(poll);
    if (generation !== downloadGeneration) return error;
    if (downloadPoll === poll) downloadPoll = null;
    downloadInFlight = null;
    downloadError = error;
    notifyListeners();
    return error;
  });
  downloadInFlight = run;
  notifyListeners();
  return run;
}

async function finishAppleSpeechInstall(): Promise<string | null> {
  try {
    await OnDeviceStt.installSpeechAssets();
    await onDeviceSttStore.refresh();
  } catch (caught) {
    console.error("[OnDeviceStt] installSpeechAssets failed", caught);
    await onDeviceSttStore.refresh().catch((refreshCaught: unknown) => console.warn("[OnDeviceStt] status() failed after a failed speech install", refreshCaught));
    return "Couldn't get speech from iOS";
  }
  if (isOnDeviceReady(snapshot)) return null;
  console.error("[OnDeviceStt] The speech install finished but speech is not ready", snapshot);
  return "Couldn't get speech from iOS";
}

async function finishDownload(): Promise<string | null> {
  if (!isOnDeviceStatusLoaded(snapshot)) await onDeviceSttStore.refresh();
  if (isAppleSpeech(snapshot)) return finishAppleSpeechInstall();
  try {
    await OnDeviceStt.downloadNow({ allowCellular: false });
    await onDeviceSttStore.refresh();
  } catch (caught) {
    console.error("[OnDeviceStt] downloadNow failed", caught);
    await onDeviceSttStore.refresh().catch((refreshCaught: unknown) => console.warn("[OnDeviceStt] status() failed after a failed download", refreshCaught));
    return `Couldn't download the on-device model: ${readableError(caught)}`;
  }
  if (isOnDeviceReady(snapshot)) return null;
  console.error("[OnDeviceStt] The download finished but the model is not ready", snapshot);
  return "Couldn't download the on-device model: it finished downloading but is not ready";
}

/**
 * Makes sure the on-device model (on iOS, the OS's speech assets) is on its way, without anyone asking for a "Get model" step: a no-op once it is
 * ready or already moving. A download that failed is left showing its error (no silent retry loop) unless `retry`
 * says the user just asked again. Unknown status (not read yet) does nothing yet; the status that arrives tries again.
 * Only a Local choice, a recording on Local or a note waiting for the model may call this: a preference write that
 * merely keeps or restores Local is not a request.
 */
export function ensureOnDeviceModel({ retry = false }: { retry?: boolean } = {}): void {
  if (localTranscriptionUnavailable()) return;
  modelWanted = true;
  start();
  if (downloadInFlight) return;
  const status = snapshot;
  if (!isOnDeviceStatusLoaded(status) || isOnDeviceReady(status)) return;
  const webLocal = captureEngineKind() === "web" && captureCapabilities().localTranscription;
  // An iPhone model the user chose to download is fetched only from its own Download control: a choice, a recording
  // or a waiting note never starts a download of hundreds of megabytes by itself.
  if (isIosOnDevice(status) && !isAppleSpeech(status) && !webLocal) return;
  if (webLocal) {
    const chosen = selectedLocalModel(status);
    if (!chosen || chosen.builtIn) return;
    if (["queued", "downloading", "verifying", "checking"].includes(chosen.state)) return;
    if (status.download.state === "running") return;
    if (!retry && (chosen.state === "failed" || status.download.state === "failed")) return;
    void downloadLocalModel(chosen.id as IosLocalModelId);
    return;
  }
  if (isAppleSpeech(status)) {
    // Only missing assets are fetched; "unsupported" and "locale_unsupported" have nothing to install.
    if (status.appleSpeech !== "asset_missing" || status.download.state === "running") return;
    if (!retry && (downloadError !== null || status.download.state === "failed")) return;
    void downloadOnDeviceModel();
    return;
  }
  const needed = [primaryOnDeviceModel(status), status.models.find((model) => model.id === "silero-vad")];
  if (needed.some((model) => model && ["queued", "downloading", "verifying", "checking"].includes(model.state))) return;
  if (["running", "waiting_for_network", "low_data_mode"].includes(status.download.state)) return;
  if (!retry && (downloadError !== null || status.download.state === "failed" || needed.some((model) => model?.state === "failed"))) return;
  void downloadOnDeviceModel();
}

/**
 * iOS's speech assets are OS-managed and free, so a phone whose default is Local fetches them at launch instead of at
 * the first recording, but only while Apple Speech is the iPhone's chosen model: a downloadable model is fetched only
 * when the user asks. Android's model download is never started by a default: it waits for a choice or a note.
 */
export async function ensureAppleSpeechAssets(): Promise<void> {
  if (localTranscriptionUnavailable()) return;
  await onDeviceSttStore.refresh();
  if (isAppleSpeech(snapshot)) ensureOnDeviceModel();
}

/** Starts transcribing a note on this phone again. The reason it could not, or null. */
export async function retryOnDeviceNote(id: string): Promise<string | null> {
  try {
    await OnDeviceStt.enqueue({ id });
    return null;
  } catch (caught) {
    console.error("[OnDeviceStt] enqueue failed", id, caught);
    return `Could not retry: ${readableError(caught)}`;
  }
}

/** Stops transcribing a note on this phone. The reason it could not, or null. */
export async function cancelOnDeviceNote(id: string): Promise<string | null> {
  try {
    await OnDeviceStt.cancel({ id });
    return null;
  } catch (caught) {
    console.error("[OnDeviceStt] cancel failed", id, caught);
    return `Could not stop the on-device transcription: ${readableError(caught)}`;
  }
}

function setModelError(id: IosLocalModelId, error: string | null): void {
  const next = { ...modelErrors };
  if (error === null) delete next[id];
  else next[id] = error;
  modelErrors = next;
}

/** iPhone only: whether this model's download was started here and has not finished. */
export function localModelDownloadInFlight(id: IosLocalModelId): boolean {
  return modelDownloads.has(id);
}

/** iPhone only: transcribe with this model from now on. The reason it could not, or null. Never starts a download. */
export async function selectLocalModel(id: IosLocalModelId): Promise<string | null> {
  try {
    await OnDeviceStt.selectModel({ id });
  } catch (caught) {
    console.error("[OnDeviceStt] selectModel failed", id, caught);
    await onDeviceSttStore.refresh().catch(() => undefined);
    return `Couldn't switch the local model: ${readableError(caught)}`;
  }
  await onDeviceSttStore.refresh().catch((caught: unknown) => console.warn("[OnDeviceStt] status() failed after a model switch", caught));
  return null;
}

/**
 * iPhone only: downloads and checks this model, resolving with why it could not, or null once it is ready (also null
 * when the user stopped it). A download already running is joined. Bytes and states arrive through the status.
 */
export function downloadLocalModel(id: IosLocalModelId): Promise<string | null> {
  const running = modelDownloads.get(id);
  if (running) return running;
  setModelError(id, null);
  const poll = setInterval(() => {
    onDeviceSttStore.refresh().catch((caught: unknown) => console.warn("[OnDeviceStt] status() failed while downloading", caught));
  }, downloadPollMs);
  modelDownloadPolls.add(poll);
  const generation = downloadGeneration;
  const run = (async (): Promise<string | null> => {
    try {
      await OnDeviceStt.downloadModel({ id });
      return null;
    } catch (caught) {
      if ((caught as { code?: unknown } | null)?.code === "download_cancelled") return null;
      console.error("[OnDeviceStt] downloadModel failed", id, caught);
      return `Couldn't download: ${readableError(caught)}`;
    }
  })().then(async (error) => {
    clearInterval(poll);
    modelDownloadPolls.delete(poll);
    if (generation !== downloadGeneration) return error;
    await onDeviceSttStore.refresh().catch((caught: unknown) => console.warn("[OnDeviceStt] status() failed after a download", caught));
    modelDownloads.delete(id);
    setModelError(id, error);
    notifyListeners();
    return error;
  });
  modelDownloads.set(id, run);
  notifyListeners();
  return run;
}

/** iPhone only: stops this model's download. The reason it could not, or null. */
export async function cancelLocalModelDownload(id: IosLocalModelId): Promise<string | null> {
  try {
    await OnDeviceStt.cancelDownload({ id });
  } catch (caught) {
    console.error("[OnDeviceStt] cancelDownload failed", id, caught);
    return `Couldn't stop the download: ${readableError(caught)}`;
  }
  await onDeviceSttStore.refresh().catch((caught: unknown) => console.warn("[OnDeviceStt] status() failed after stopping a download", caught));
  return null;
}

/** iPhone only: removes a downloaded model (never Apple Speech). The reason it could not, or null. */
export async function removeLocalModel(id: IosLocalModelId): Promise<string | null> {
  try {
    await OnDeviceStt.deleteModel({ id });
  } catch (caught) {
    console.error("[OnDeviceStt] deleteModel failed", id, caught);
    await onDeviceSttStore.refresh().catch(() => undefined);
    return `Couldn't remove the model: ${readableError(caught)}`;
  }
  setModelError(id, null);
  await onDeviceSttStore.refresh().catch((caught: unknown) => console.warn("[OnDeviceStt] status() failed after removing a model", caught));
  notifyListeners();
  return null;
}
