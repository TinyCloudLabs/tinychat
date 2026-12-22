// TC-1441: a first-run Mac with no local model keeps its Local note waiting_for_model (never failed, never the
// cloud), drain() never spins on it, and modelAvailable()/resume() transcribe it on this Mac once a model is ready.
import { expect, test } from "bun:test";
import type { BatchResponse, TranscriptionEvent } from "@/lib/anarlog/transcription.gen";
import type { LocalTranscript, NoteSttState, VoiceNoteRecording } from "../nativeVoiceNotes";
import type { WebStore } from "../web/webStore";
import type { DesktopBridge } from "./desktopVoiceNotes";
import { createDesktopWhisperQueue, whisperJobNeedsModel, type DesktopWhisperBridge } from "./desktopWhisper";
import { whisperJobMeta } from "@/capture/library/DesktopWhisperStatus";

const MODEL = "cohere-transcribe-2.0-nano";
const response = {
  metadata: { duration: 60, channels: 1, timing_source: "synthetic_text" },
  results: { channels: [{ alternatives: [{ transcript: "hello", confidence: 1,
    words: [{ word: "hello", punctuated_word: "hello", start: 0, end: 0.4, confidence: 1, speaker: null, channel: 0 }] }] }] },
} as unknown as BatchResponse;

function world(initial: Partial<NoteSttState> | null = null, beforeModelReply?: () => Promise<void>) {
  const commands: string[] = [];
  const updates: NoteSttState[] = [];
  const saved: LocalTranscript[] = [];
  const model = { selected: null as string | null, downloaded: false };
  const note = { id: "note-1", durationMs: 60_000, options: { transcriber: "on-device" },
    stt: initial ? { state: "queued", pack: null, engine: "whisper", segmentsDone: 0, windowsDone: 0, error: null,
      rerunRev: null, rerunBaseRev: null, rerunBaseHash: null, ...initial } : undefined } as unknown as VoiceNoteRecording;
  const store = {
    updateStt: async (_id: string, stt: NoteSttState) => { updates.push(stt); (note as { stt?: NoteSttState }).stt = stt; },
    listPending: async () => ({ recordings: [note] }),
    getTranscript: async () => ({ transcript: saved[0] ?? null }),
    putTranscriptForOwner: async ({ transcript }: { transcript: LocalTranscript }) => { saved.push(transcript); return { transcript }; },
  } as unknown as WebStore;
  const files = {
    invoke: async (command: string) => {
      commands.push(command);
      if (command === "recorder_models_get") {
        const selected = model.selected;
        if (beforeModelReply) await beforeModelReply();
        return selected;
      }
      if (command === "recorder_models_list") return model.selected ? [{ id: model.selected, downloaded: model.downloaded }] : [];
      return undefined;
    },
  } as unknown as DesktopBridge;
  let listener: (event: TranscriptionEvent) => void = () => {};
  const starts: string[] = [];
  const whisper: DesktopWhisperBridge = {
    stopTranscription: async () => {},
    onTranscription: async (cb) => { listener = cb; return () => {}; },
    startLocalStt: async (params) => {
      starts.push(params.id);
      listener({ type: "completed", session_id: params.id, mode: "direct", response });
    },
  };
  const queue = createDesktopWhisperQueue({ store, files, whisper, captureLive: () => false });
  const failed: string[] = [];
  queue.onFailed((id) => failed.push(id));
  const settle = (states: string[]) => new Promise<void>((resolve) => {
    const check = () => { if (states.includes(queue.snapshot().get("note-1")?.state ?? "")) { unsubscribe(); resolve(); } };
    const unsubscribe = queue.subscribe(check);
    check();
  });
  const modelChecks = () => commands.filter((c) => c === "recorder_models_get").length;
  return { queue, note, model, updates, saved, starts, failed, settle, modelChecks };
}

test("no model: the note waits for one, stays Local, never fails and never starts", async () => {
  const w = world();
  const waiting = w.settle(["waiting_for_model", "failed", "done"]);
  await w.queue.noteCommitted(w.note);
  await waiting;
  const job = w.queue.snapshot().get("note-1")!;
  expect(job.state).toBe("waiting_for_model");
  expect(job.model).toBe("missing");
  expect(whisperJobNeedsModel(job)).toBe(true);
  expect(whisperJobMeta(job)).not.toBeNull();
  expect(w.updates.at(-1)?.state).toBe("waiting_for_model");
  expect(w.updates.some((stt) => stt.state === "failed")).toBe(false);
  expect(w.starts).toEqual([]);
  await Bun.sleep(1);
  expect(w.failed).toEqual([]);
  w.queue.dispose();
});

test("selection during an older missing-model probe recovers the same recording exactly once", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const w = world(null, () => { started.resolve(); return release.promise; });
  try {
    await w.queue.noteCommitted(w.note);
    await started.promise;
    w.model.selected = MODEL;
    w.model.downloaded = true;
    await Promise.all([w.queue.modelAvailable(), w.queue.modelAvailable()]);
    release.resolve();
    await w.settle(["done", "failed"]);
    expect(w.starts).toEqual(["note-1"]);
    expect(w.saved.map((entry) => entry.noteId)).toEqual(["note-1"]);
    expect(w.failed).toEqual([]);
  } finally {
    release.resolve();
    w.queue.dispose();
  }
});

test("drain() does not spin on a waiting note", async () => {
  const w = world();
  const waiting = w.settle(["waiting_for_model"]);
  await w.queue.noteCommitted(w.note);
  await waiting;
  await Bun.sleep(20);
  const checks = w.modelChecks();
  // Another drain trigger (capture ended) must not try the waiting note again.
  w.queue.captureEnded();
  await Bun.sleep(20);
  expect(w.modelChecks()).toBe(checks);
  expect(checks).toBe(1);
  w.queue.dispose();
});

test("modelAvailable() requeues the waiting note and transcribes it on this Mac", async () => {
  const w = world();
  const waiting = w.settle(["waiting_for_model"]);
  await w.queue.noteCommitted(w.note);
  await waiting;
  w.model.selected = MODEL;
  w.model.downloaded = true;
  const done = w.settle(["done", "failed"]);
  await w.queue.modelAvailable();
  await done;
  expect(w.queue.snapshot().get("note-1")?.state).toBe("done");
  expect(w.starts).toEqual(["note-1"]);
  expect(w.saved).toHaveLength(1);
  expect(w.saved[0]).toMatchObject({ transcriber: "on-device" });
  w.queue.dispose();
});

test("a model selected but still downloading keeps the note waiting until it is on disk", async () => {
  const w = world();
  w.model.selected = MODEL;
  const waiting = w.settle(["waiting_for_model"]);
  await w.queue.noteCommitted(w.note);
  await waiting;
  w.model.downloaded = true;
  const done = w.settle(["done"]);
  await w.queue.modelAvailable();
  await done;
  expect(w.starts).toEqual(["note-1"]);
  w.queue.dispose();
});

test("resume() gives a waiting note one attempt per launch: transcribed if the model arrived meanwhile", async () => {
  const w = world({ state: "waiting_for_model", error: "unavailable: select a downloaded Whisper model in Capture settings" });
  w.model.selected = MODEL;
  w.model.downloaded = true;
  const done = w.settle(["done"]);
  await w.queue.resume();
  await done;
  expect(w.starts).toEqual(["note-1"]);
  w.queue.dispose();
});

test("resume() with the model still missing settles back to waiting without looping", async () => {
  const w = world({ state: "waiting_for_model", error: null });
  await w.queue.resume();
  await w.settle(["waiting_for_model"]);
  await Bun.sleep(20);
  expect(w.modelChecks()).toBe(1);
  expect(w.queue.snapshot().get("note-1")?.state).toBe("waiting_for_model");
  w.queue.dispose();
});

test("a note an older build stored as failed for want of a model is treated as waiting and recovers", async () => {
  const w = world({ state: "failed", error: "unavailable: select a downloaded Whisper model in Capture settings" });
  await w.queue.restore();
  expect(whisperJobNeedsModel(w.queue.snapshot().get("note-1"))).toBe(true);
  w.model.selected = MODEL;
  w.model.downloaded = true;
  const done = w.settle(["done"]);
  await w.queue.modelAvailable();
  await done;
  expect(w.starts).toEqual(["note-1"]);
  w.queue.dispose();
});

test("restore() shows a stored waiting note as waiting, not queued", async () => {
  const w = world({ state: "waiting_for_model", error: "unavailable: the selected Whisper model is not downloaded" });
  await w.queue.restore();
  expect(w.queue.snapshot().get("note-1")?.state).toBe("waiting_for_model");
  w.queue.dispose();
});

test("a real failure is still failed and reported", async () => {
  const w = world({ state: "failed", error: "server_unavailable: boom" });
  await w.queue.restore();
  expect(w.queue.snapshot().get("note-1")?.state).toBe("failed");
  expect(whisperJobNeedsModel(w.queue.snapshot().get("note-1"))).toBe(false);
  w.model.selected = MODEL;
  w.model.downloaded = true;
  await w.queue.modelAvailable();
  await Bun.sleep(20);
  // modelAvailable does not retry real failures: that is the user's Retry.
  expect(w.starts).toEqual([]);
  w.queue.dispose();
});
