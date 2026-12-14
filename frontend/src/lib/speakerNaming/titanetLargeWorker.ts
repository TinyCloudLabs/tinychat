import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { env, InferenceSession, Tensor } from "onnxruntime-web/wasm";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";

import { withTitanetMel } from "./titanetMelFrontend";

const MODEL_SHA256 = "d51abcf31717ef28162f26acb9d44dd4127c3d44c9b8624f699f3425daca8e77";
const MODEL_BYTES = 101_405_493;
const CACHE_NAME = "tinychat-titanet-large-v1";
const WINDOW_SAMPLES = 10 * 16_000;
const DIM = 192;

env.wasm.wasmPaths = { wasm: new URL(wasmUrl, self.location.href).href };
env.wasm.numThreads = 1;
let session: InferenceSession | undefined;

async function loadModel() {
  let cache: Cache | undefined;
  try {
    // Native beta assets already live in the signed app. Don't duplicate 100 MB in WebView storage.
    if (import.meta.env.VITE_EXO_CHANNEL !== "beta") cache = await caches.open(CACHE_NAME);
  } catch {
    // Cache Storage can be disabled in private browsing and embedded webviews.
  }

  // Read one part at a time into the final allocation. The missed parts below
  // are views, not another 100 MB copy; never cache bytes before verification.
  const model = new Uint8Array(MODEL_BYTES);
  const missed: { url: string; part: Uint8Array<ArrayBuffer> }[] = [];
  let offset = 0;
  let lastProgress = performance.now();
  for (let i = 0; i < 4; i++) {
    const url = new URL(`/models/titanet-large.onnx.part${i}`, self.location.href).href;
    const cached = await cache?.match(url).catch(() => undefined);
    const response = cached ?? await fetch(url, { credentials: "omit", mode: "same-origin", redirect: "error" });
    if (!response.ok || !response.body) throw new Error(`TitaNet model part ${i}: HTTP ${response.status}`);
    const reader = response.body.getReader();
    const start = offset;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > model.length) {
        await reader.cancel();
        if (cache) await caches.delete(CACHE_NAME).catch(() => false);
        throw new Error("TitaNet model exceeds expected size");
      }
      model.set(value, offset);
      offset += value.length;
      // The first download can take minutes on a slow link. Only time out stalled transfers.
      if (performance.now() - lastProgress > 10_000) {
        self.postMessage({ downloaded: offset } satisfies TitanetReply);
        lastProgress = performance.now();
      }
    }
    if (cache && !cached) missed.push({ url, part: model.subarray(start, offset) });
  }
  if (offset !== model.length || bytesToHex(sha256(model)) !== MODEL_SHA256) {
    if (cache) await caches.delete(CACHE_NAME).catch(() => false);
    throw new Error("TitaNet model checksum mismatch");
  }
  for (const { url, part } of missed) {
    await cache?.put(url, new Response(part)).catch(() => undefined);
  }
  return InferenceSession.create(model, { executionProviders: ["wasm"] });
}

function normalize(vector: Float32Array): void {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum);
  if (!Number.isFinite(norm) || norm === 0) throw new Error("Invalid TitaNet embedding");
  for (let i = 0; i < vector.length; i++) vector[i] /= norm;
}

function addWindow(chunk: Float32Array, pooled: Float32Array, first: boolean): Promise<void> {
  return withTitanetMel(chunk, async ({ features, frames, padded }) => {
    if (!frames) throw new Error("Speaker sample is too short");
    session ??= await loadModel();
    const audio = new Tensor("float32", features, [1, 80, padded]);
    const length = new Tensor("int64", BigInt64Array.of(BigInt(frames)), [1]);
    let embs: Tensor | undefined;
    try {
      ({ embs } = await session.run({ audio_signal: audio, length }, ["embs"]));
      const vector = embs?.data;
      if (!(vector instanceof Float32Array) || vector.length !== DIM) throw new Error("Missing TitaNet embedding");
      normalize(vector);
      if (first) {
        pooled.set(vector);
      } else {
        for (let j = 0; j < DIM; j++) pooled[j] += vector[j];
      }
    } finally {
      if (embs?.data instanceof Float32Array) embs.data.fill(0);
      embs?.dispose();
      audio.dispose();
      length.dispose();
    }
  });
}

async function embedTrack(pcm: Float32Array): Promise<string> {
  const pooled = new Float32Array(DIM);
  try {
    // The loader has already selected and concatenated diarized speech turns.
    // Balance long tracks rather than treating a short tail as a full vote.
    const windows = Math.ceil(pcm.length / WINDOW_SAMPLES);
    if (!windows || windows > 3) throw new Error("Invalid TitaNet track length");
    let used = 0;
    for (let i = 0; i < windows; i++) {
      const start = Math.floor(i * pcm.length / windows);
      const end = Math.floor((i + 1) * pcm.length / windows);
      const chunk = pcm.subarray(start, end);
      if (!chunk.some((sample) => sample !== 0)) continue;
      await addWindow(chunk, pooled, used === 0);
      used++;
    }
    if (!used) throw new Error("Silent TitaNet track");
    // The unit sum has the same direction as the mean. Do NOT re-normalize
    // single windows: that would round the enrollment vector a second time.
    if (used > 1) normalize(pooled);
    const view = new DataView(pooled.buffer);
    for (let i = 0; i < DIM; i++) view.setFloat32(i * 4, pooled[i], true);
    return btoa(String.fromCharCode(...new Uint8Array(pooled.buffer)));
  } finally {
    pooled.fill(0);
    pcm.fill(0);
  }
}

export type TitanetReply = { embedding: string } | { error: string } | { downloaded: number };

// titanetEmbed dispatches one track at a time to this session.
self.onmessage = async ({ data }: MessageEvent<ArrayBuffer>) => {
  try {
    const embedding = await embedTrack(new Float32Array(data));
    self.postMessage({ embedding } satisfies TitanetReply);
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "Speaker embedding failed" } satisfies TitanetReply);
  }
};
