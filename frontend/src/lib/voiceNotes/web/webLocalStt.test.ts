import { afterEach, describe, expect, test } from "bun:test";
import type { LocalTranscript, NoteSttState, VoiceNoteRecording } from "../nativeVoiceNotes";
import { OnDeviceStt } from "../onDeviceStt";
import { createFakeEnv } from "./webTestKit";
import { openWebStore, memoryLocks } from "./webStore";
import { newIdbEnv } from "./testing/idb";
import { createWebVoiceNotes } from "./webVoiceNotes";
import { createWebLocalStt, type WebTsttWorkerClient } from "./webLocalStt";
import type { WebStore } from "./webStore";
import { WEB_COHERE_MODEL_ID, WEB_COHERE_MODEL_TOTAL_BYTES, type WebTsttModelStore } from "./webTsttModel";

function createTestHarnesses() {
  const recordings = new Map<string, VoiceNoteRecording>();
  const audioBuffers = new Map<string, Uint8Array>();
  const sttUpdates: Array<{ id: string; stt: NoteSttState }> = [];
  const savedTranscripts: Array<{ id: string; owner: string | null; transcript: LocalTranscript }> = [];

  const addNote = (id: string, bytes = new Uint8Array([1, 2, 3, 4]), owner: string | null = "did:key:z1") => {
    recordings.set(id, {
      id,
      durationMs: 4_000,
      mimeType: "audio/webm",
      owner,
      options: { transcriber: "on-device", identifySpeakers: false },
    } as unknown as VoiceNoteRecording);
    audioBuffers.set(id, bytes);
  };

  const store = {
    async listPending() {
      return { recordings: [...recordings.values()] };
    },
    async assertAccess(id: string) {
      if (!recordings.has(id)) throw Object.assign(new Error("missing"), { code: "not_found" });
    },
    audio: {
      async size(id: string) {
        return audioBuffers.get(id)?.byteLength ?? 0;
      },
      async read(id: string, offset: number, length: number) {
        return audioBuffers.get(id)!.slice(offset, offset + length);
      },
    },
    async updateStt(id: string, stt: NoteSttState) {
      sttUpdates.push({ id, stt });
    },
    async putTranscriptForOwner(entry: { id: string; owner: string | null; transcript: LocalTranscript }) {
      savedTranscripts.push(entry);
      const rec = recordings.get(entry.id);
      if (rec) (rec as unknown as { transcript?: LocalTranscript }).transcript = entry.transcript;
      return { transcript: entry.transcript };
    },
  } as unknown as WebStore;

  let cached = false;
  let removed = 0;
  let resolveDownloadGate: (() => void) | null = null;
  let rejectDownloadGate: ((e: unknown) => void) | null = null;

  const modelStore: WebTsttModelStore = {
    totalBytes: WEB_COHERE_MODEL_TOTAL_BYTES,
    parts: [],
    async inspect() {
      return {
        ready: cached,
        cachedBytes: cached ? WEB_COHERE_MODEL_TOTAL_BYTES : 0,
        totalBytes: WEB_COHERE_MODEL_TOTAL_BYTES,
      };
    },
    async download({ signal, onProgress } = {}) {
      onProgress?.(WEB_COHERE_MODEL_TOTAL_BYTES / 2, WEB_COHERE_MODEL_TOTAL_BYTES);
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(Object.assign(new Error("aborted"), { code: "aborted" }));
          return;
        }
        const onAbort = () => reject(Object.assign(new Error("aborted"), { code: "aborted" }));
        signal?.addEventListener("abort", onAbort, { once: true });
        resolveDownloadGate = () => {
          signal?.removeEventListener("abort", onAbort);
          cached = true;
          onProgress?.(WEB_COHERE_MODEL_TOTAL_BYTES, WEB_COHERE_MODEL_TOTAL_BYTES);
          resolve();
        };
        rejectDownloadGate = (e) => {
          signal?.removeEventListener("abort", onAbort);
          reject(e);
        };
      });
    },
    async readVerifiedPart() {
      return new Uint8Array(0);
    },
    async remove() {
      cached = false;
      removed += 1;
    },
  };

  let spawnedWorkers = 0;
  let terminatedWorkers = 0;
  let holdTranscribe = false;
  let releaseTranscribe: (() => void) | null = null;

  const workerClientFactory = (): WebTsttWorkerClient => {
    spawnedWorkers += 1;
    let alive = true;
    return {
      async transcribe({ onProgress }) {
        onProgress({ percent: 50, windowsDone: 1, segmentsDone: 1 });
        if (holdTranscribe) {
          await new Promise<void>((resolve) => {
            releaseTranscribe = resolve;
          });
        }
        if (!alive) throw Object.assign(new Error("cancelled"), { code: "cancelled" });
        onProgress({ percent: 100, windowsDone: 2, segmentsDone: 1 });
        return {
          outcome: "transcribed",
          segments: [{ start: 0, end: 4000, text: "Hello Cohere Web.", speaker: null, timing: "coarse" }],
        };
      },
      terminate() {
        if (!alive) return;
        alive = false;
        terminatedWorkers += 1;
        releaseTranscribe?.();
      },
    };
  };

  return {
    addNote,
    store,
    modelStore,
    workerClientFactory,
    sttUpdates,
    savedTranscripts,
    setCached: (val: boolean) => {
      cached = val;
    },
    getMetrics: () => ({ spawnedWorkers, terminatedWorkers, removed }),
    finishDownload: () => resolveDownloadGate?.(),
    failDownload: (err: Error) => rejectDownloadGate?.(err),
    setHoldTranscribe: (val: boolean) => {
      holdTranscribe = val;
    },
  };
}

let controller: ReturnType<typeof createWebLocalStt> | null = null;

afterEach(() => {
  controller?.dispose();
  controller = null;
});

const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));

describe("webLocalStt", () => {
  test("downloads Cohere Nano, auto-queues committed note, and saves LocalTranscript", async () => {
    const h = createTestHarnesses();
    h.addNote("n1");
    controller = createWebLocalStt({
      store: h.store,
      modelStore: h.modelStore,
      workerClientFactory: h.workerClientFactory,
      decodeAudio: async () => new Float32Array(16_000),
      idleTimeoutMs: 5_000,
    });

    const transcribed: string[] = [];
    const progresses: number[] = [];
    await controller.plugin.addListener("transcribed", (e) => transcribed.push(e.id));
    await controller.plugin.addListener("progress", (e) => progresses.push(e.percent));

    const initial = await controller.plugin.status();
    expect(initial.engine).toBe("cohere");
    expect(initial.selectedModel).toBe(WEB_COHERE_MODEL_ID);
    expect(initial.models[0]?.state).toBe("absent");
    expect(initial.models[0]?.totalBytes).toBe(WEB_COHERE_MODEL_TOTAL_BYTES);

    await controller.plugin.enqueue({ id: "n1" });
    await tick();
    expect(h.sttUpdates[0]?.stt.state).toBe("waiting_for_model");
    expect((await controller.plugin.status()).models[0]?.state).toBe("downloading");

    h.finishDownload();
    await tick(60);

    expect(progresses).toEqual([50, 100]);
    expect(transcribed).toEqual(["n1"]);
    expect(h.savedTranscripts).toHaveLength(1);
    expect(h.savedTranscripts[0]!.transcript).toMatchObject({
      noteId: "n1",
      engine: WEB_COHERE_MODEL_ID,
      model: WEB_COHERE_MODEL_ID,
      outcome: "transcribed",
      segments: [{ start: 0, end: 4000, text: "Hello Cohere Web.", speaker: null, timing: "coarse" }],
    });
    expect(h.sttUpdates.at(-1)?.stt.state).toBe("done");
  });

  test("transcribes every note queued while the model downloads", async () => {
    const h = createTestHarnesses();
    h.addNote("n1");
    h.addNote("n2");
    h.addNote("n3");
    controller = createWebLocalStt({
      store: h.store,
      modelStore: h.modelStore,
      workerClientFactory: h.workerClientFactory,
      decodeAudio: async () => new Float32Array(16_000),
      idleTimeoutMs: 5_000,
    });

    const transcribed: string[] = [];
    await controller.plugin.addListener("transcribed", (e) => transcribed.push(e.id));

    await controller.plugin.enqueue({ id: "n1" });
    await controller.plugin.enqueue({ id: "n2" });
    await controller.plugin.enqueue({ id: "n3" });
    await tick();
    expect((await controller.plugin.status()).models[0]?.state).toBe("downloading");
    expect(transcribed).toEqual([]);

    h.finishDownload();
    await tick(120);

    expect(transcribed).toEqual(["n1", "n2", "n3"]);
    expect(h.savedTranscripts.map((entry) => entry.id)).toEqual(["n1", "n2", "n3"]);
  });

  test("deleteModel waits for an in-flight download to settle before removing the cache", async () => {
    const h = createTestHarnesses();
    const order: string[] = [];
    const modelStore: WebTsttModelStore = {
      ...h.modelStore,
      async download(opts) {
        try {
          await h.modelStore.download(opts);
        } finally {
          order.push("download-settled");
        }
      },
      async remove() {
        order.push("remove");
        await h.modelStore.remove();
      },
    };
    controller = createWebLocalStt({
      store: h.store,
      modelStore,
      workerClientFactory: h.workerClientFactory,
      decodeAudio: async () => new Float32Array(16_000),
      idleTimeoutMs: 5_000,
    });

    const dl = controller.plugin.downloadModel({ id: WEB_COHERE_MODEL_ID });
    await tick();
    expect((await controller.plugin.status()).models[0]?.state).toBe("downloading");

    await controller.plugin.deleteModel({ id: WEB_COHERE_MODEL_ID });
    await expect(dl).rejects.toMatchObject({ code: "download_cancelled" });

    expect(order).toEqual(["download-settled", "remove"]);
    expect(h.getMetrics().removed).toBe(1);
    expect((await controller.plugin.status()).models[0]?.state).toBe("absent");
  });

  test("cancelDownload resets state to absent; deleteModel drops cache and terminates worker", async () => {
    const h = createTestHarnesses();
    controller = createWebLocalStt({
      store: h.store,
      modelStore: h.modelStore,
      workerClientFactory: h.workerClientFactory,
      decodeAudio: async () => new Float32Array(16_000),
      idleTimeoutMs: 5_000,
    });

    const dl = controller.plugin.downloadModel({ id: WEB_COHERE_MODEL_ID });
    await tick();
    expect((await controller.plugin.status()).models[0]?.state).toBe("downloading");

    await controller.plugin.cancelDownload({ id: WEB_COHERE_MODEL_ID });
    await expect(dl).rejects.toMatchObject({ code: "download_cancelled" });
    expect((await controller.plugin.status()).models[0]?.state).toBe("absent");

    h.setCached(true);
    h.addNote("n2");
    await controller.plugin.enqueue({ id: "n2" });
    await tick(50);
    expect(h.getMetrics().spawnedWorkers).toBe(1);

    await controller.plugin.deleteModel({ id: WEB_COHERE_MODEL_ID });
    expect(h.getMetrics().removed).toBe(1);
    expect(h.getMetrics().terminatedWorkers).toBe(1);
    expect((await controller.plugin.status()).models[0]?.state).toBe("absent");
  });

  test("cancels in-flight transcription and releases idle worker after timeout", async () => {
    const h = createTestHarnesses();
    h.setCached(true);
    h.setHoldTranscribe(true);
    h.addNote("n3");

    controller = createWebLocalStt({
      store: h.store,
      modelStore: h.modelStore,
      workerClientFactory: h.workerClientFactory,
      decodeAudio: async () => new Float32Array(16_000),
      idleTimeoutMs: 40,
    });

    await controller.plugin.enqueue({ id: "n3" });
    await tick();
    expect((await controller.plugin.status()).queue[0]?.state).toBe("running");

    await controller.plugin.cancel({ id: "n3" });
    expect(h.getMetrics().terminatedWorkers).toBe(1);
    expect(h.savedTranscripts).toHaveLength(0);
    expect(h.sttUpdates.at(-1)?.stt.state).toBe("cancelled");

    // Non-held job should auto-terminate worker after idleTimeoutMs.
    h.setHoldTranscribe(false);
    h.addNote("n4");
    await controller.plugin.enqueue({ id: "n4" });
    await tick(100);
    expect(h.savedTranscripts).toHaveLength(1);
    expect(h.getMetrics().terminatedWorkers).toBe(2);
  });

  test("createWebVoiceNotes installs OnDeviceStt, auto-enqueues committed on-device recordings, and restores on dispose", async () => {
    const h = createTestHarnesses();
    h.setCached(true);
    const fakeEnv = createFakeEnv({ t: 1_000_000, now: () => 1_000_000, advance() {} } as never);
    const store = await openWebStore({ env: newIdbEnv(), locks: memoryLocks(), now: () => 1_000_000, decodeCheck: null });
    const prevOnDevice = OnDeviceStt;

    const web = createWebVoiceNotes({
      store,
      captureEnv: () => fakeEnv.env,
      now: () => 1_000_000,
      newId: () => "00000000-0000-4000-8000-000000000099",
      localTranscription: true,
      localStt: {
        modelStore: h.modelStore,
        workerClientFactory: h.workerClientFactory,
        decodeAudio: async () => new Float32Array(16_000),
      },
    });

    try {
      expect(web.capabilities.localTranscription).toBe(true);
      expect(OnDeviceStt).not.toBe(prevOnDevice);

      const { id } = await web.plugin.start({ transcriber: "on-device" });
      fakeEnv.recorder().encode([1, 2, 3, 4]);
      fakeEnv.recorder().deliver();
      await tick(40);
      const stopped = await web.plugin.stop();
      expect(stopped.id).toBe(id);

      await tick(120);
      const saved = await store.getTranscript({ id });
      expect(saved.transcript).toMatchObject({
        noteId: id,
        engine: WEB_COHERE_MODEL_ID,
        model: WEB_COHERE_MODEL_ID,
        outcome: "transcribed",
      });
    } finally {
      web.dispose();
      expect(OnDeviceStt).toBe(prevOnDevice);
      store.close();
    }
  });
});
