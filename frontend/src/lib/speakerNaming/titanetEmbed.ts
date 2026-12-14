import type { TitanetReply } from "./titanetLargeWorker";

// Keep one WASM session warm between speakers, not for the lifetime of the app.
const IDLE_MS = 30_000;
const STALL_MS = 180_000;
let worker: Worker | undefined;
let idleTimer: number | undefined;
let queue = Promise.resolve();

function stopWorker(): void {
  worker?.terminate();
  worker = undefined;
}

async function run(pcm: Float32Array, signal: AbortSignal): Promise<string> {
  clearTimeout(idleTimer);
  let deadline: number | undefined;
  let cancel: (() => void) | undefined;
  try {
    const target = worker ??= new Worker(new URL("./titanetLargeWorker.ts", import.meta.url), { type: "module" });
    // ES2022 webviews don't provide Promise.withResolvers.
    const embedding = await new Promise<string>((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      const resetDeadline = () => {
        clearTimeout(deadline);
        deadline = window.setTimeout(() => reject(new Error("Speaker embedding timed out")), STALL_MS);
      };
      resetDeadline();
      target.onerror = () => reject(new Error("Speaker embedding worker failed"));
      target.onmessageerror = () => reject(new Error("Invalid speaker embedding reply"));
      target.onmessage = ({ data }: MessageEvent<TitanetReply>) => {
        if ("downloaded" in data) return resetDeadline();
        if ("error" in data) reject(new Error(data.error));
        else resolve(data.embedding);
      };

      // The loader owns a whole buffer per track. Never detach or disclose
      // neighboring samples if a caller instead supplied a view into a recording.
      const buffer = pcm.buffer instanceof ArrayBuffer && pcm.byteLength === pcm.buffer.byteLength
        ? pcm.buffer
        : pcm.slice().buffer;
      try {
        target.postMessage(buffer, [buffer]);
      } finally {
        if (buffer.byteLength) new Float32Array(buffer).fill(0);
        if (pcm.byteLength) pcm.fill(0);
      }
    });
    target.onmessage = target.onmessageerror = target.onerror = null;
    idleTimer = window.setTimeout(stopWorker, IDLE_MS);
    return embedding;
  } catch (error) {
    // Termination also interrupts a model download or synchronous WASM run.
    stopWorker();
    if (pcm.byteLength) pcm.fill(0);
    throw error;
  } finally {
    clearTimeout(deadline);
    if (cancel) signal.removeEventListener("abort", cancel);
  }
}

/** Consumes the track (transferred or wiped), returning 192 little-endian float32s in base64. */
export function embedSpeaker(pcm: Float32Array, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const cancelQueued = () => {
      if (pcm.byteLength) pcm.fill(0);
      reject(signal.reason);
    };
    if (signal.aborted) return cancelQueued();
    signal.addEventListener("abort", cancelQueued, { once: true });
    // Serialize even independent naming runs. Aborting one track must not take
    // another's transferred audio with it when we terminate the worker.
    queue = queue.then(() => {
      signal.removeEventListener("abort", cancelQueued);
      if (signal.aborted) return;
      return run(pcm, signal).then(resolve, reject);
    });
  });
}
