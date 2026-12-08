import type { IosLocalModelId, OnDeviceSttModel, OnDeviceSttPlugin, OnDeviceSttStatus, SttModelId } from "./onDeviceStt";

type Listener = (value: never) => void;
const modelIds: SttModelId[] = ["parakeet-tdt-0.6b-v3-int8", "parakeet-tdt-110m-en-int8", "silero-vad", "diarization"];

/** The iPhone catalog as native lists it (`OnDeviceModelCatalog.swift`): order, sizes and the memory each needs. */
export const IOS_MODEL_CATALOG: readonly { id: IosLocalModelId; label: string; builtIn: boolean; foregroundOnly: boolean; totalBytes: number; minRamBytes: number }[] = [
  { id: "apple-speech", label: "Apple Speech", builtIn: true, foregroundOnly: false, totalBytes: 0, minRamBytes: 0 },
  { id: "parakeet-tdt-0.6b-v3-coreml", label: "Parakeet TDT 0.6B v3", builtIn: false, foregroundOnly: false, totalBytes: 632_169_729, minRamBytes: 5_500_000_000 },
  { id: "cohere-transcribe-2.0-nano", label: "Cohere Transcribe 2.0 Nano", builtIn: false, foregroundOnly: true, totalBytes: 566_580_888, minRamBytes: 7_500_000_000 },
];
const ENGINE: Record<IosLocalModelId, OnDeviceSttStatus["engine"]> = {
  "apple-speech": "apple-speech", "parakeet-tdt-0.6b-v3-coreml": "parakeet", "cohere-transcribe-2.0-nano": "cohere",
};
const cancelled = () => Object.assign(new Error("Download cancelled"), { code: "download_cancelled" });

export interface FakeOnDeviceStt {
  plugin: OnDeviceSttPlugin;
  controls: {
    setModel(id: SttModelId, state: OnDeviceSttStatus["models"][number]["state"], bytes?: number, totalBytes?: number): void;
    progress(id: string, percent: number): void;
    finish(id: string, outcome: "transcribed" | "no_speech"): void;
    fail(id: string, code: string, message: string): void;
    /** Makes this an iPhone build from before the model choice: iOS's own speech, no model list, nothing to download. */
    useAppleSpeech(state: OnDeviceSttStatus["appleSpeech"]): void;
    setAppleSpeech(state: OnDeviceSttStatus["appleSpeech"]): void;
    /** Makes this an iPhone with the local model choice: the models its memory runs, Apple Speech chosen. */
    useIosModels(options?: { ramBytes?: number; appleSpeech?: OnDeviceSttStatus["appleSpeech"]; selected?: IosLocalModelId; ready?: IosLocalModelId[] }): void;
    /** Moves an iPhone model's download on (bytes so far). */
    downloadProgress(id: IosLocalModelId, bytes: number): void;
    /** Ends an iPhone model's download: checked and ready, or failed with `message`. */
    completeDownload(id: IosLocalModelId): void;
    failDownload(id: IosLocalModelId, message: string): void;
    /** The foreground-only model stopped because TinyCloud One left the screen: the note stays queued, paused. */
    pauseInBackground(id: string): void;
    resumeInForeground(): void;
  };
}

export function createFakeOnDeviceStt(pack: "full" | "small" = "full", isTombstoned: (id: string) => boolean = () => false): FakeOnDeviceStt {
  const status: OnDeviceSttStatus = {
    models: modelIds.map((id) => ({ id, state: "absent", bytes: 0, totalBytes: 0, error: null })),
    pack, autoDownload: true, download: { policy: "wifi", state: "idle" },
    engine: "none", appleSpeech: "unsupported", queue: [],
  };
  let apple = false;
  let picker = false;
  const pendingDownloads = new Map<IosLocalModelId, { resolve(): void; reject(error: Error): void }>();
  const iosModel = (id: string): OnDeviceSttModel | undefined => (picker ? status.models.find((model) => model.id === id) : undefined);
  const listeners = new Map<string, Set<Listener>>();
  const retained = new Map<string, unknown>();
  const emit = (event: string, value: unknown) => {
    if (event === "status" || event === "transcribed" || event === "failed") retained.set(event, value);
    for (const listener of listeners.get(event) ?? []) (listener as (value: unknown) => void)(value);
  };
  const snapshot = (): OnDeviceSttStatus => structuredClone(status);
  const emitStatus = () => emit("status", snapshot());
  const mainModel = () => status.models.find((m) => m.id === (pack === "full" ? modelIds[0] : modelIds[1]));
  const refreshEngine = () => {
    if (picker) {
      const selected = status.selectedModel ?? "apple-speech";
      status.engine = ENGINE[selected];
      const appleRow = iosModel("apple-speech");
      if (appleRow) appleRow.state = status.appleSpeech === "ready" ? "ready" : status.download.state === "running" ? "downloading" : status.download.state === "failed" ? "failed" : "absent";
      return;
    }
    if (apple) { status.engine = "apple-speech"; return; }
    status.engine = mainModel()?.state === "ready" ? "parakeet" : "none";
  };
  const ready = () => {
    if (picker && status.selectedModel && status.selectedModel !== "apple-speech") return iosModel(status.selectedModel)?.state === "ready";
    return apple ? status.appleSpeech === "ready" : status.engine !== "none";
  };
  const wake = () => { if (ready()) for (const item of status.queue) if (item.state === "waiting_for_model") item.state = "queued"; };
  const settleWaiting = () => { for (const item of status.queue) if (item.state === "queued" && !ready()) item.state = "waiting_for_model"; };
  const queueEntry = (id: string) => {
    const item = status.queue.find((entry) => entry.id === id);
    if (!item) throw Object.assign(new Error("not_found"), { code: "not_found" });
    return item;
  };
  const checkTombstone = (id: string) => {
    if (isTombstoned(id)) throw Object.assign(new Error("tombstoned"), { code: "tombstoned" });
  };

  const plugin: OnDeviceSttPlugin = {
    async status() { return snapshot(); },
    async setAutoDownload({ enabled }) { status.autoDownload = enabled; emitStatus(); },
    async installSpeechAssets() {
      if (!apple) throw new Error("installSpeechAssets is iOS only");
      if (status.appleSpeech === "asset_missing") status.appleSpeech = "ready";
      refreshEngine();
      wake();
      emitStatus();
    },
    async downloadNow({ allowCellular }) {
      status.download = { policy: allowCellular ? "cellular_approved" : "wifi", state: "running" };
      for (const model of status.models) if (model.state === "absent" || model.state === "failed") model.state = "queued";
      emitStatus();
    },
    async cancelDownload(options) {
      if (picker) {
        for (const [id, pending] of pendingDownloads) {
          if (options?.id !== undefined && options.id !== id) continue;
          const model = iosModel(id);
          if (model) Object.assign(model, { state: "absent", bytes: 0, error: null });
          pendingDownloads.delete(id);
          pending.reject(cancelled());
        }
        emitStatus();
        return;
      }
      status.download.state = "idle"; for (const model of status.models) if (model.state === "queued" || model.state === "downloading") model.state = "absent"; emitStatus();
    },
    async deleteModels() {
      if (picker) {
        for (const model of status.models) if (!model.builtIn) Object.assign(model, { state: "absent", bytes: 0, error: null });
        status.selectedModel = "apple-speech";
        refreshEngine(); settleWaiting(); emitStatus();
        return;
      }
      for (const model of status.models) { model.state = "absent"; model.bytes = 0; } refreshEngine(); emitStatus();
    },
    async selectModel({ id }) {
      if (!iosModel(id)) throw Object.assign(new Error("This model isn't available on this iPhone"), { code: "model_unavailable" });
      status.selectedModel = id;
      refreshEngine(); settleWaiting(); wake(); emitStatus();
    },
    async downloadModel({ id }) {
      const model = iosModel(id);
      if (!model || model.builtIn) throw Object.assign(new Error("This model isn't available on this iPhone"), { code: "model_unavailable" });
      if (model.state === "ready") return;
      Object.assign(model, { state: "downloading", bytes: 0, error: null });
      emitStatus();
      await new Promise<void>((resolve, reject) => pendingDownloads.set(id, { resolve, reject }));
    },
    async deleteModel({ id }) {
      const model = iosModel(id);
      if (!model) throw Object.assign(new Error("This model isn't available on this iPhone"), { code: "model_unavailable" });
      if (model.builtIn) throw Object.assign(new Error("Apple Speech is part of iOS"), { code: "builtin_model" });
      Object.assign(model, { state: "absent", bytes: 0, error: null });
      if (status.selectedModel === id) status.selectedModel = "apple-speech";
      refreshEngine(); settleWaiting(); wake(); emitStatus();
    },
    async enqueue({ id }) {
      checkTombstone(id);
      if (!status.queue.some((entry) => entry.id === id)) status.queue.push({ id, state: ready() ? "queued" : "waiting_for_model", percent: null, error: null, ...(picker ? { pausedReason: null } : {}) });
      emitStatus();
    },
    async enqueueAgain({ id }) {
      checkTombstone(id);
      const item = status.queue.find((entry) => entry.id === id);
      if (item) { item.state = ready() ? "queued" : "waiting_for_model"; item.percent = null; item.error = null; }
      else status.queue.push({ id, state: ready() ? "queued" : "waiting_for_model", percent: null, error: null });
      emitStatus();
    },
    async cancel({ id }) { const item = queueEntry(id); item.state = "cancelled"; emitStatus(); },
    addListener(event: string, listener: Listener) {
      let set = listeners.get(event); if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(listener);
      if (retained.has(event)) queueMicrotask(() => { if (set?.has(listener)) (listener as (value: unknown) => void)(retained.get(event)); });
      return Promise.resolve({ remove: async () => { set?.delete(listener); } });
    },
  } as OnDeviceSttPlugin;

  return { plugin, controls: {
    setModel(id, state, bytes = 0, totalBytes = 0) {
      const model = status.models.find((entry) => entry.id === id);
      if (!model) throw new Error("Unknown model");
      Object.assign(model, { state, bytes, totalBytes, error: null });
      refreshEngine();
      if (ready()) for (const item of status.queue) if (item.state === "waiting_for_model") item.state = "queued";
      emitStatus();
    },
    progress(id, percent) { checkTombstone(id); const item = queueEntry(id); item.state = "running"; item.percent = percent; emit("progress", { id, percent }); emitStatus(); },
    finish(id, outcome) { checkTombstone(id); const item = queueEntry(id); item.state = "done"; item.percent = 100; emit("transcribed", { id, outcome }); emitStatus(); },
    fail(id, code, message) { checkTombstone(id); const item = queueEntry(id); item.state = "failed"; item.error = code; emit("failed", { id, code, message }); emitStatus(); },
    useIosModels({ ramBytes = 8_000_000_000, appleSpeech = "ready", selected = "apple-speech", ready: readyIds = [] } = {}) {
      apple = true;
      picker = true;
      status.models = IOS_MODEL_CATALOG.filter((entry) => ramBytes >= entry.minRamBytes).map((entry) => ({
        id: entry.id, label: entry.label, state: readyIds.includes(entry.id) ? "ready" : "absent",
        bytes: readyIds.includes(entry.id) ? entry.totalBytes : 0, totalBytes: entry.totalBytes,
        builtIn: entry.builtIn, foregroundOnly: entry.foregroundOnly, error: null,
      }));
      status.autoDownload = false;
      status.download = { policy: "system", state: "idle" };
      status.appleSpeech = appleSpeech;
      status.selectedModel = iosModel(selected) ? selected : "apple-speech";
      status.pausedReason = null;
      refreshEngine();
      emitStatus();
    },
    downloadProgress(id, bytes) {
      const model = iosModel(id);
      if (!model) throw new Error("Unknown model");
      Object.assign(model, { state: "downloading", bytes });
      emitStatus();
    },
    completeDownload(id) {
      const model = iosModel(id);
      if (!model) throw new Error("Unknown model");
      Object.assign(model, { state: "ready", bytes: model.totalBytes, error: null });
      refreshEngine(); wake(); emitStatus();
      pendingDownloads.get(id)?.resolve();
      pendingDownloads.delete(id);
    },
    failDownload(id, message) {
      const model = iosModel(id);
      if (!model) throw new Error("Unknown model");
      Object.assign(model, { state: "failed", bytes: 0, error: message });
      emitStatus();
      pendingDownloads.get(id)?.reject(Object.assign(new Error(message), { code: "download_failed" }));
      pendingDownloads.delete(id);
    },
    pauseInBackground(id) {
      const item = queueEntry(id);
      Object.assign(item, { state: "queued", percent: null, pausedReason: "background" });
      status.pausedReason = "background";
      emitStatus();
    },
    resumeInForeground() {
      for (const item of status.queue) if (item.pausedReason) item.pausedReason = null;
      status.pausedReason = null;
      emitStatus();
    },
    useAppleSpeech(state) {
      apple = true;
      status.models = [];
      status.autoDownload = false;
      status.download = { policy: "system", state: "idle" };
      status.appleSpeech = state;
      refreshEngine();
      emitStatus();
    },
    setAppleSpeech(state) {
      status.appleSpeech = state;
      refreshEngine();
      wake();
      emitStatus();
    },
  } };
}
