import type { LocalTranscript } from "../nativeVoiceNotes";
type LocalTranscriptSegment = LocalTranscript["segments"][number];
import { splitSpeechWindows } from "./segmenter";
import { createTsttWasmInstance, type TsttWasmInstance } from "./tsttWasm";
import {
  WEB_COHERE_MODEL_BASE_URL,
  WEB_COHERE_MODEL_TOTAL_BYTES,
  WEB_COHERE_PARTS,
  createWebTsttModelStore,
} from "./webTsttModel";

export type TsttWorkerRequest =
  | {
      type: "transcribe";
      requestId: number;
      noteId: string;
      wasmUrl: string;
      modelBaseUrl?: string;
      language: string;
      samples: Float32Array;
    }
  | { type: "unload"; requestId: number };

export type TsttWorkerResponse =
  | {
      type: "progress";
      requestId: number;
      noteId: string;
      percent: number;
      windowsDone: number;
      segmentsDone: number;
    }
  | {
      type: "result";
      requestId: number;
      noteId: string;
      outcome: "transcribed" | "no_speech";
      segments: LocalTranscriptSegment[];
    }
  | {
      type: "error";
      requestId: number;
      noteId: string;
      code: string;
      message: string;
    }
  | { type: "unloaded"; requestId: number };

let loadedWasmUrl: string | null = null;
let loadedModelBaseUrl: string | null = null;
let wasmInstance: TsttWasmInstance | null = null;
let loadPromise: Promise<TsttWasmInstance> | null = null;

function releaseResources(): void {
  loadPromise = null;
  loadedWasmUrl = null;
  loadedModelBaseUrl = null;
  if (wasmInstance) {
    wasmInstance.dispose();
    wasmInstance = null;
  }
}

async function ensureReadyInstance(wasmUrl: string, modelBaseUrl: string, language: string): Promise<TsttWasmInstance> {
  if (wasmInstance?.isModelLoaded && loadedWasmUrl === wasmUrl && loadedModelBaseUrl === modelBaseUrl) {
    wasmInstance.setLanguage(language);
    return wasmInstance;
  }
  if (loadPromise && loadedWasmUrl === wasmUrl && loadedModelBaseUrl === modelBaseUrl) {
    const inst = await loadPromise;
    inst.setLanguage(language);
    return inst;
  }

  releaseResources();
  loadedWasmUrl = wasmUrl;
  loadedModelBaseUrl = modelBaseUrl;

  loadPromise = (async () => {
    const wasmResp = await fetch(wasmUrl, { credentials: "same-origin" });
    if (!wasmResp.ok) {
      throw Object.assign(new Error(`Failed to fetch WASM runtime (${wasmResp.status})`), { code: "wasm_fetch_failed" });
    }
    const wasmBytes = await wasmResp.arrayBuffer();
    const inst = await createTsttWasmInstance(wasmBytes);
    const modelStore = createWebTsttModelStore({ baseUrl: modelBaseUrl });
    await inst.loadModelFromParts(WEB_COHERE_MODEL_TOTAL_BYTES, WEB_COHERE_PARTS.length, (index) =>
      modelStore.readVerifiedPart(index),
    );
    inst.setLanguage(language);
    wasmInstance = inst;
    return inst;
  })();

  try {
    return await loadPromise;
  } catch (error) {
    releaseResources();
    throw error;
  }
}

function post(message: TsttWorkerResponse): void {
  (self as unknown as { postMessage(msg: TsttWorkerResponse): void }).postMessage(message);
}

self.addEventListener("message", (event: MessageEvent<TsttWorkerRequest>) => {
  const msg = event.data;
  if (msg.type === "unload") {
    releaseResources();
    post({ type: "unloaded", requestId: msg.requestId });
    return;
  }

  void (async () => {
    const { requestId, noteId, wasmUrl, modelBaseUrl = WEB_COHERE_MODEL_BASE_URL, language, samples } = msg;
    try {
      const windows = splitSpeechWindows(samples);
      if (windows.length === 0) {
        post({ type: "result", requestId, noteId, outcome: "no_speech", segments: [] });
        return;
      }

      const inst = await ensureReadyInstance(wasmUrl, modelBaseUrl, language);
      const segments: LocalTranscriptSegment[] = [];
      for (let i = 0; i < windows.length; i += 1) {
        const win = windows[i]!;
        const text = inst.transcribe(samples.subarray(win.startSample, win.endSample));
        if (text) {
          segments.push({
            start: win.startMs,
            end: win.endMs,
            text,
            speaker: null,
            timing: "coarse",
          });
        }
        post({
          type: "progress",
          requestId,
          noteId,
          percent: Math.round(((i + 1) / windows.length) * 100),
          windowsDone: i + 1,
          segmentsDone: segments.length,
        });
      }

      post({
        type: "result",
        requestId,
        noteId,
        outcome: segments.length > 0 ? "transcribed" : "no_speech",
        segments,
      });
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
          ? (error as { code: string }).code
          : "transcribe_failed";
      const message = error instanceof Error ? error.message : String(error);
      post({ type: "error", requestId, noteId, code, message });
    }
  })();
});
