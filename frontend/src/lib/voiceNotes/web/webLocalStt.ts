import type { PluginListenerHandle } from "@capacitor/core";
import { readableError } from "@/lib/readableError";
import type { LocalTranscript, NoteSttState, VoiceNoteRecording } from "../nativeVoiceNotes";
import type { IosLocalModelId, OnDeviceModelState, OnDeviceSttPlugin, OnDeviceSttStatus } from "../onDeviceStt";
type LocalTranscriptSegment = LocalTranscript["segments"][number];
import { TSTT_SAMPLE_RATE } from "./segmenter";
import type { TsttWorkerRequest, TsttWorkerResponse } from "./tsttWorker";
import {
  WEB_COHERE_MODEL_BASE_URL,
  WEB_COHERE_MODEL_ID,
  WEB_COHERE_MODEL_LABEL,
  WEB_COHERE_MODEL_TOTAL_BYTES,
  createWebTsttModelStore,
  type WebTsttModelStore,
} from "./webTsttModel";
import { selectWebCohereWasmPath } from "./webTsttSupport";
import type { WebStore } from "./webStore";

const WORKER_IDLE_TIMEOUT_MS = 30_000;
const DOWNLOAD_STATUS_THROTTLE_MS = 120;

export interface WebTsttWorkerClient {
  transcribe(args: {
    noteId: string;
    wasmUrl: string;
    modelBaseUrl: string;
    language: string;
    samples: Float32Array;
    onProgress: (update: { percent: number; windowsDone: number; segmentsDone: number }) => void;
  }): Promise<{ outcome: "transcribed" | "no_speech"; segments: LocalTranscriptSegment[] }>;
  terminate(): void;
}

export interface WebLocalSttOptions {
  store: WebStore;
  modelStore?: WebTsttModelStore;
  modelBaseUrl?: string;
  baseUrl?: string;
  decodeAudio?: (bytes: Uint8Array, mimeType: string) => Promise<Float32Array>;
  workerClientFactory?: () => WebTsttWorkerClient;
  idleTimeoutMs?: number;
}

export interface WebLocalSttController {
  plugin: OnDeviceSttPlugin;
  cancelDownload(): void;
  dispose(): void;
}

interface QueuedNoteJob {
  id: string;
  state: NoteSttState["state"];
  percent: number | null;
  error: string | null;
  segmentsDone: number;
  windowsDone: number;
  rerun: { rev: number; baseRev: number; baseHash: string } | null;
}

type ListenerMap = {
  status: Set<(status: OnDeviceSttStatus) => void>;
  progress: Set<(event: { id: string; percent: number }) => void>;
  transcribed: Set<(event: { id: string; outcome?: "transcribed" | "no_speech" }) => void>;
  failed: Set<(event: { id: string; code?: string; message?: string }) => void>;
};

function createBrowserWorkerClient(): WebTsttWorkerClient {
  const worker = new Worker(new URL("./tsttWorker.ts", import.meta.url), { type: "module" });
  let nextRequestId = 1;
  let active:
    | {
        requestId: number;
        onProgress: (update: { percent: number; windowsDone: number; segmentsDone: number }) => void;
        resolve: (value: { outcome: "transcribed" | "no_speech"; segments: LocalTranscriptSegment[] }) => void;
        reject: (error: Error & { code?: string }) => void;
      }
    | null = null;
  let terminated = false;

  const rejectActive = (code: string, message: string) => {
    const current = active;
    if (!current) return;
    active = null;
    current.reject(Object.assign(new Error(message), { code }));
  };

  worker.addEventListener("message", (event: MessageEvent<TsttWorkerResponse>) => {
    const msg = event.data;
    if (!active || !("requestId" in msg) || msg.requestId !== active.requestId) return;
    if (msg.type === "progress") {
      active.onProgress({ percent: msg.percent, windowsDone: msg.windowsDone, segmentsDone: msg.segmentsDone });
      return;
    }
    if (msg.type === "result") {
      const resolve = active.resolve;
      active = null;
      resolve({ outcome: msg.outcome, segments: msg.segments });
      return;
    }
    if (msg.type === "error") {
      rejectActive(msg.code, msg.message);
    }
  });

  worker.addEventListener("error", (event) => {
    rejectActive("worker_error", event.message || "Local transcription worker failed");
  });

  return {
    transcribe({ noteId, wasmUrl, modelBaseUrl, language, samples, onProgress }) {
      if (terminated) return Promise.reject(Object.assign(new Error("Transcription cancelled"), { code: "cancelled" }));
      const requestId = nextRequestId++;
      return new Promise((resolve, reject) => {
        active = { requestId, onProgress, resolve, reject };
        const payload: TsttWorkerRequest = {
          type: "transcribe",
          requestId,
          noteId,
          wasmUrl,
          modelBaseUrl,
          language,
          samples,
        };
        worker.postMessage(payload, [samples.buffer]);
      });
    },
    terminate() {
      if (terminated) return;
      terminated = true;
      rejectActive("cancelled", "Transcription cancelled");
      worker.terminate();
    },
  };
}

/** Decodes recorded browser audio into 16 kHz mono float32 PCM for `tstt`. */
export async function decodeBrowserAudioTo16kMono(bytes: Uint8Array): Promise<Float32Array> {
  const AudioCtx =
    typeof AudioContext !== "undefined"
      ? AudioContext
      : (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw Object.assign(new Error("Web Audio decoding is unavailable in this browser"), { code: "decoder_unavailable" });
  }
  const ctx = new AudioCtx();
  try {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const decoded = await ctx.decodeAudioData(copy.buffer);
    const frameCount = decoded.length;
    if (frameCount === 0) return new Float32Array(0);
    const mono = new Float32Array(frameCount);
    const channels = Math.max(1, decoded.numberOfChannels);
    for (let ch = 0; ch < channels; ch += 1) {
      const data = decoded.getChannelData(ch);
      for (let i = 0; i < frameCount; i += 1) {
        mono[i]! += data[i]! / channels;
      }
    }
    if (decoded.sampleRate === TSTT_SAMPLE_RATE) return mono;

    if (typeof OfflineAudioContext === "undefined") {
      throw Object.assign(new Error("OfflineAudioContext is unavailable for resampling"), { code: "decoder_unavailable" });
    }
    const targetLength = Math.max(1, Math.round((frameCount * TSTT_SAMPLE_RATE) / decoded.sampleRate));
    const offline = new OfflineAudioContext(1, targetLength, TSTT_SAMPLE_RATE);
    const buffer = offline.createBuffer(1, frameCount, decoded.sampleRate);
    buffer.copyToChannel(mono, 0);
    const source = offline.createBufferSource();
    source.buffer = buffer;
    source.connect(offline.destination);
    source.start(0);
    const rendered = await offline.startRendering();
    return rendered.getChannelData(0).slice();
  } finally {
    await ctx.close().catch(() => {});
  }
}

export function createWebLocalStt(options: WebLocalSttOptions): WebLocalSttController {
  const { store } = options;
  const modelBaseUrl = (options.modelBaseUrl ?? WEB_COHERE_MODEL_BASE_URL).replace(/\/+$/, "");
  const modelStore = options.modelStore ?? createWebTsttModelStore({ baseUrl: modelBaseUrl });
  const decodeAudio = options.decodeAudio ?? ((bytes: Uint8Array) => decodeBrowserAudioTo16kMono(bytes));
  const workerClientFactory = options.workerClientFactory ?? createBrowserWorkerClient;
  const idleTimeoutMs = options.idleTimeoutMs ?? WORKER_IDLE_TIMEOUT_MS;

  const listeners: ListenerMap = {
    status: new Set(),
    progress: new Set(),
    transcribed: new Set(),
    failed: new Set(),
  };

  let modelState: OnDeviceModelState = "absent";
  let modelBytes = 0;
  let modelError: string | null = null;
  let downloadState: OnDeviceSttStatus["download"]["state"] = "idle";
  let downloadPromise: Promise<void> | null = null;
  let downloadAbort: AbortController | null = null;
  let initialInspectPromise: Promise<void> | null = null;

  const jobs = new Map<string, QueuedNoteJob>();
  let activeJobId: string | null = null;
  let pumping = false;
  let pumpAgain = false;
  let workerClient: WebTsttWorkerClient | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const dropWorker = () => {
    clearIdleTimer();
    if (workerClient) {
      workerClient.terminate();
      workerClient = null;
    }
  };

  const scheduleWorkerCleanup = () => {
    clearIdleTimer();
    if (!workerClient || activeJobId !== null || disposed) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (activeJobId === null) dropWorker();
    }, idleTimeoutMs);
  };

  const buildStatus = (): OnDeviceSttStatus => ({
    models: [
      {
        id: WEB_COHERE_MODEL_ID,
        label: WEB_COHERE_MODEL_LABEL,
        builtIn: false,
        foregroundOnly: false,
        state: modelState,
        bytes: modelBytes,
        totalBytes: WEB_COHERE_MODEL_TOTAL_BYTES,
        error: modelError,
      },
    ],
    pack: "full",
    autoDownload: true,
    download: { policy: "wifi", state: downloadState },
    engine: "cohere",
    appleSpeech: "unsupported",
    selectedModel: WEB_COHERE_MODEL_ID,
    pausedReason: null,
    queue: [...jobs.values()].map((job) => ({
      id: job.id,
      state: job.state,
      percent: job.percent,
      error: job.error,
      pausedReason: null,
    })),
  });

  const emitStatus = () => {
    const snapshot = buildStatus();
    for (const listener of listeners.status) {
      try {
        listener(snapshot);
      } catch (error) {
        console.error("[webLocalStt] status listener failed", error);
      }
    }
  };

  const sttRecord = (job: QueuedNoteJob, state: NoteSttState["state"], error: string | null = null): NoteSttState => ({
    state,
    pack: null,
    engine: "cohere",
    segmentsDone: job.segmentsDone,
    windowsDone: job.windowsDone,
    error,
    rerunRev: state === "done" ? null : job.rerun?.rev ?? null,
    rerunBaseRev: state === "done" ? null : job.rerun?.baseRev ?? null,
    rerunBaseHash: state === "done" ? null : job.rerun?.baseHash ?? null,
  });

  async function syncCacheState(): Promise<void> {
    if (downloadPromise) return;
    if (initialInspectPromise) {
      await initialInspectPromise;
      return;
    }
    initialInspectPromise = (async () => {
      try {
        const info = await modelStore.inspect();
        if (downloadPromise || disposed) return;
        modelBytes = info.cachedBytes;
        modelError = null;
        modelState = info.ready ? "ready" : "absent";
        downloadState = "idle";
      } catch (error) {
        if (downloadPromise || disposed) return;
        modelState = "absent";
        modelBytes = 0;
        modelError = readableError(error);
      } finally {
        initialInspectPromise = null;
      }
    })();
    await initialInspectPromise;
  }

  async function findRecording(id: string): Promise<VoiceNoteRecording | null> {
    const { recordings } = await store.listPending();
    return recordings.find((rec) => rec.id === id) ?? null;
  }

  async function loadAudioBytes(id: string): Promise<Uint8Array> {
    await store.assertAccess(id);
    const totalSize = await store.audio.size(id);
    if (totalSize <= 0) {
      throw Object.assign(new Error(`No audio stored for recording ${id}`), { code: "not_found" });
    }
    return store.audio.read(id, 0, totalSize);
  }

  async function processOne(job: QueuedNoteJob): Promise<void> {
    activeJobId = job.id;
    clearIdleTimer();
    let sttSync: Promise<void> = Promise.resolve();

    const updateProgress = (percent: number, windowsDone: number, segmentsDone: number) => {
      if (job.state === "cancelled" || disposed) return;
      job.percent = percent;
      job.windowsDone = windowsDone;
      job.segmentsDone = segmentsDone;
      emitStatus();
      for (const listener of listeners.progress) {
        try {
          listener({ id: job.id, percent });
        } catch (error) {
          console.error("[webLocalStt] progress listener failed", error);
        }
      }
      sttSync = sttSync.then(() => store.updateStt(job.id, sttRecord(job, "running")).catch(() => {}));
    };

    try {
      const note = await findRecording(job.id);
      if (!note) {
        throw Object.assign(new Error(`Recording ${job.id} no longer exists`), { code: "not_found" });
      }
      job.state = "running";
      job.percent = 0;
      job.error = null;
      await store.updateStt(job.id, sttRecord(job, "running"));
      emitStatus();

      const audioBytes = await loadAudioBytes(job.id);
      if (job.state !== "running" || disposed) return;
      const samples = await decodeAudio(audioBytes, note.mimeType);
      if (job.state !== "running" || disposed) return;

      const resolvedBase =
        options.baseUrl ??
        (typeof document !== "undefined" && document.baseURI
          ? new URL("./", document.baseURI).toString()
          : typeof location !== "undefined"
            ? `${location.origin}/`
            : "https://localhost/");
      const wasmRel = selectWebCohereWasmPath("/");
      if (!wasmRel) {
        throw Object.assign(new Error("Browser does not support WebAssembly SIMD"), { code: "unsupported" });
      }
      const wasmUrl = new URL(wasmRel.replace(/^\//, ""), resolvedBase).toString();

      if (!workerClient) workerClient = workerClientFactory();
      const result = await workerClient.transcribe({
        noteId: job.id,
        wasmUrl,
        modelBaseUrl,
        language: "en",
        samples,
        onProgress: ({ percent, windowsDone, segmentsDone }) => updateProgress(percent, windowsDone, segmentsDone),
      });

      await sttSync;
      if (job.state !== "running" || disposed) return;

      const latest = (await findRecording(job.id)) ?? note;
      const transcript: LocalTranscript = {
        version: 2,
        noteId: job.id,
        transcriber: "on-device",
        rev: job.rerun?.rev ?? 1,
        ...(job.rerun ? { rerunBase: { rev: job.rerun.baseRev, hash: job.rerun.baseHash } } : {}),
        engine: WEB_COHERE_MODEL_ID,
        model: WEB_COHERE_MODEL_ID,
        language: "en",
        outcome: result.outcome,
        diarized: false,
        segments: result.segments,
        createdAt: new Date().toISOString(),
      };
      await store.putTranscriptForOwner({ id: job.id, owner: latest.owner ?? null, transcript });
      await store.updateStt(job.id, sttRecord(job, "done"));
      jobs.delete(job.id);
      emitStatus();
      for (const listener of listeners.transcribed) {
        try {
          listener({ id: job.id, outcome: result.outcome });
        } catch (error) {
          console.error("[webLocalStt] transcribed listener failed", error);
        }
      }
    } catch (error) {
      await sttSync.catch(() => {});
      if (disposed || job.state === "cancelled") return;
      const code =
        error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
          ? (error as { code: string }).code
          : "transcribe_failed";
      const message = readableError(error);
      if (code === "model_missing" || code === "model_corrupt") {
        dropWorker();
        modelState = "absent";
        modelBytes = 0;
        modelError = null;
        job.state = "waiting_for_model";
        job.percent = null;
        job.error = null;
        await store.updateStt(job.id, sttRecord(job, "waiting_for_model")).catch(() => {});
        emitStatus();
        return;
      }
      job.state = "failed";
      job.percent = null;
      job.error = message;
      await store.updateStt(job.id, sttRecord(job, "failed", message)).catch(() => {});
      emitStatus();
      for (const listener of listeners.failed) {
        try {
          listener({ id: job.id, code, message });
        } catch (listenerError) {
          console.error("[webLocalStt] failed listener failed", listenerError);
        }
      }
    } finally {
      if (activeJobId === job.id) activeJobId = null;
    }
  }

  async function pump(): Promise<void> {
    if (disposed) return;
    if (pumping) {
      pumpAgain = true;
      return;
    }
    pumping = true;
    try {
      // Drain every waiting note, not just the first: notes queued while the model downloads all wait here.
      while (!disposed) {
        pumpAgain = false;
        await syncCacheState();
        if (disposed || modelState !== "ready") break;
        const next = [...jobs.values()].find((job) => job.state === "waiting_for_model" || job.state === "queued");
        if (!next) break;
        if (next.state === "waiting_for_model") {
          next.state = "queued";
          await store.updateStt(next.id, sttRecord(next, "queued")).catch(() => {});
          emitStatus();
        }
        await processOne(next);
      }
    } finally {
      pumping = false;
      scheduleWorkerCleanup();
    }
    // A pump asked for while this one was checking the model (e.g. the download just finished) runs now.
    if (pumpAgain && !disposed) void pump();
  }

  async function downloadSelectedModel(): Promise<void> {
    if (disposed) return;
    if (downloadPromise) return downloadPromise;
    await syncCacheState();
    if (modelState === "ready") return;

    const controller = new AbortController();
    downloadAbort = controller;
    modelState = "downloading";
    modelError = null;
    downloadState = "running";
    emitStatus();

    let lastNotifyAt = 0;
    let lastPercent = -1;

    downloadPromise = (async () => {
      try {
        await modelStore.download({
          signal: controller.signal,
          onProgress: (downloadedBytes, totalBytes) => {
            if (disposed || controller.signal.aborted) return;
            modelBytes = downloadedBytes;
            const percent = totalBytes > 0 ? Math.floor((downloadedBytes * 100) / totalBytes) : 0;
            const now = Date.now();
            if (percent !== lastPercent || now - lastNotifyAt >= DOWNLOAD_STATUS_THROTTLE_MS || downloadedBytes >= totalBytes) {
              lastPercent = percent;
              lastNotifyAt = now;
              emitStatus();
            }
          },
        });
        if (disposed || controller.signal.aborted) return;
        modelState = "ready";
        modelBytes = WEB_COHERE_MODEL_TOTAL_BYTES;
        modelError = null;
        downloadState = "idle";
        for (const job of jobs.values()) {
          if (job.state === "waiting_for_model") {
            job.state = "queued";
            await store.updateStt(job.id, sttRecord(job, "queued")).catch(() => {});
          }
        }
        emitStatus();
        void pump();
      } catch (error) {
        if (disposed || controller.signal.aborted) {
          modelState = "absent";
          modelBytes = 0;
          modelError = null;
          downloadState = "idle";
          emitStatus();
          throw Object.assign(new Error("Download cancelled"), { code: "download_cancelled" });
        }
        modelState = "failed";
        modelError = readableError(error);
        downloadState = "failed";
        emitStatus();
        throw error;
      } finally {
        if (downloadAbort === controller) downloadAbort = null;
        downloadPromise = null;
      }
    })();

    return downloadPromise;
  }

  function validateModelId(id: IosLocalModelId): void {
    if (id !== WEB_COHERE_MODEL_ID) {
      throw Object.assign(new Error(`Browser local transcription uses ${WEB_COHERE_MODEL_LABEL}`), { code: "unsupported" });
    }
  }

  const enqueueInternal = async (
    id: string,
    rerun: { rev: number; baseRev: number; baseHash: string } | null,
  ): Promise<void> => {
    if (disposed) return;
    await syncCacheState();
    const initialState: NoteSttState["state"] = modelState === "ready" ? "queued" : "waiting_for_model";
    const job: QueuedNoteJob = {
      id,
      state: initialState,
      percent: null,
      error: null,
      segmentsDone: 0,
      windowsDone: 0,
      rerun,
    };
    jobs.set(id, job);
    await store.updateStt(id, sttRecord(job, initialState));
    emitStatus();
    if (modelState === "ready") {
      void pump();
    } else if (modelState === "absent" && !downloadPromise) {
      void downloadSelectedModel().catch(() => {});
    }
  };

  const plugin: OnDeviceSttPlugin = {
    async status(): Promise<OnDeviceSttStatus> {
      await syncCacheState();
      return buildStatus();
    },

    async installSpeechAssets(): Promise<void> {
      throw Object.assign(new Error("Apple Speech is not available in this browser"), { code: "unsupported" });
    },

    async setAutoDownload(): Promise<void> {},

    async downloadNow(): Promise<void> {
      await downloadSelectedModel();
    },

    async cancelDownload(opts?: { id?: IosLocalModelId }): Promise<void> {
      if (opts?.id !== undefined && opts.id !== WEB_COHERE_MODEL_ID) return;
      downloadAbort?.abort();
    },

    async deleteModels(): Promise<void> {
      await plugin.deleteModel({ id: WEB_COHERE_MODEL_ID });
    },

    async selectModel({ id }): Promise<void> {
      validateModelId(id);
    },

    async downloadModel({ id }): Promise<void> {
      validateModelId(id);
      await downloadSelectedModel();
    },

    async deleteModel({ id }): Promise<void> {
      validateModelId(id);
      const pendingDownload = downloadPromise;
      downloadAbort?.abort();
      dropWorker();
      // Let a cancelled download finish writing before the cache is removed, so no parts are left behind.
      await pendingDownload?.catch(() => {});
      await modelStore.remove();
      modelState = "absent";
      modelBytes = 0;
      modelError = null;
      downloadState = "idle";
      for (const job of jobs.values()) {
        if (job.state === "queued" || job.state === "running") {
          job.state = "waiting_for_model";
          job.percent = null;
          await store.updateStt(job.id, sttRecord(job, "waiting_for_model")).catch(() => {});
        }
      }
      emitStatus();
    },

    async enqueue({ id }): Promise<void> {
      await enqueueInternal(id, null);
    },

    async enqueueAgain({ id, rev, baseRev, baseHash }): Promise<void> {
      await enqueueInternal(id, { rev, baseRev, baseHash });
    },

    async cancel({ id }): Promise<void> {
      const existing = jobs.get(id);
      if (!existing) return;
      existing.state = "cancelled";
      jobs.delete(id);
      if (activeJobId === id) {
        activeJobId = null;
        dropWorker();
      }
      await store.updateStt(id, sttRecord(existing, "cancelled")).catch(() => {});
      emitStatus();
    },

    async addListener(event, listener): Promise<PluginListenerHandle> {
      const set = listeners[event] as Set<typeof listener>;
      set.add(listener);
      return {
        remove: async () => {
          set.delete(listener);
        },
      };
    },
  };

  return {
    plugin,
    cancelDownload() {
      downloadAbort?.abort();
    },
    dispose() {
      disposed = true;
      downloadAbort?.abort();
      dropWorker();
      listeners.status.clear();
      listeners.progress.clear();
      listeners.transcribed.clear();
      listeners.failed.clear();
      jobs.clear();
    },
  };
}
