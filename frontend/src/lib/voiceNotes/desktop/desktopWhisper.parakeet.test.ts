import { expect, test } from "bun:test";
import type { BatchResponse, TranscriptionEvent } from "@/lib/anarlog/transcription.gen";
import type { LocalTranscript, NoteSttState, VoiceNoteRecording } from "../nativeVoiceNotes";
import type { WebStore } from "../web/webStore";
import type { DesktopBridge } from "./desktopVoiceNotes";
import { createDesktopWhisperQueue, type DesktopWhisperBridge } from "./desktopWhisper";

const NOTE_MS = 240_000;
const PARAKEET = "parakeet-tdt-110m-en" as const;

function response(decodedSeconds: number): BatchResponse {
  const words = [{ word: "hello", punctuated_word: "hello", start: 0, end: 0.4, confidence: 1, speaker: null, channel: 0 }];
  return {
    metadata: { duration: decodedSeconds, channels: 1, model_info: { name: PARAKEET } },
    results: { channels: [{ alternatives: [{ transcript: "hello", confidence: 1, words }] }] },
  } as unknown as BatchResponse;
}

async function run(model: string, { decodedSeconds = 240, onDisk = true } = {}) {
  const calls: string[] = [];
  const started: unknown[] = [];
  const updates: NoteSttState[] = [];
  const saved: LocalTranscript[] = [];
  const note = { id: "note-1", durationMs: NOTE_MS, options: { transcriber: "on-device" } } as unknown as VoiceNoteRecording;
  const store = {
    updateStt: async (_id: string, stt: NoteSttState) => { updates.push(stt); },
    listPending: async () => ({ recordings: [note] }),
    getTranscript: async () => ({ transcript: saved[0] ?? null }),
    putTranscriptForOwner: async ({ transcript }: { transcript: LocalTranscript }) => { saved.push(transcript); return { transcript }; },
  } as unknown as WebStore;
  const files = {
    invoke: async (command: string) => {
      calls.push(command);
      return command === "recorder_models_get" ? model
        : command === "recorder_models_list" ? [{ id: model, downloaded: onDisk }] : undefined;
    },
  } as unknown as DesktopBridge;
  let listener: (event: TranscriptionEvent) => void = () => {};
  const complete = (id: string) =>
    listener({ type: "completed", session_id: id, mode: "direct", response: response(decodedSeconds) });
  const whisper: DesktopWhisperBridge = {
    stopTranscription: async () => {},
    onTranscription: async (cb) => { listener = cb; return () => {}; },
    startLocalStt: async (params) => {
      calls.push("startLocalStt"); started.push(params); complete(params.id);
    },
  };
  const queue = createDesktopWhisperQueue({ store, files, whisper, captureLive: () => false });
  try {
    const settled = Promise.withResolvers<void>();
    const unsubscribe = queue.subscribe(() => {
      if (["done", "failed", "waiting_for_model"].includes(queue.snapshot().get("note-1")?.state ?? "")) settled.resolve();
    });
    await queue.noteCommitted(note);
    await settled.promise;
    unsubscribe();
    return { job: queue.snapshot().get("note-1"), calls, started, updates, saved };
  } finally {
    queue.dispose();
  }
}

test("a Parakeet 110M job starts recorder_local_stt_start on the staged recording", async () => {
  const { job, calls, started, saved, updates } = await run(PARAKEET);
  expect(job?.state).toBe("done");
  expect(calls).toContain("recorder_whisper_stage_audio");
  expect(calls).toContain("startLocalStt");
  expect(started).toEqual([{ id: "note-1", stageId: expect.stringMatching(/^whisper-[0-9a-f]{32}$/), model: PARAKEET }]);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ engine: "parakeet-tdt-110m-en", model: PARAKEET, transcriber: "on-device" });
  expect(updates.filter((stt) => stt.state === "running" || stt.state === "done").every((stt) => stt.engine === "parakeet")).toBe(true);
});

test("a Parakeet shortfall is reported under Parakeet's name", async () => {
  const { job, saved } = await run(PARAKEET, { decodedSeconds: 102 });
  expect(job?.state).toBe("failed");
  expect(job?.error).toBe("Parakeet transcribed only 1:42 of this 4:00 recording. Retry transcription.");
  expect(saved).toEqual([]);
});

test("Parakeet selected but not on disk waits for the model and starts nothing", async () => {
  const { job, calls } = await run(PARAKEET, { onDisk: false });
  // TC-1441: waiting for a model is its own state, never a failure.
  expect(job?.state).toBe("waiting_for_model");
  expect(job?.error).toBe("unavailable: the selected Parakeet model is not downloaded");
  expect(calls).not.toContain("startLocalStt");
  expect(calls).not.toContain("recorder_whisper_stage_audio");
});

test("a retired legacy Whisper model id waits for a local model before staging and starts nothing", async () => {
  const { job, calls } = await run("QuantizedSmall");
  // TC-1441: a missing/retired local model waits for a local model, never fails to the cloud.
  expect(job?.state).toBe("waiting_for_model");
  expect(job?.model).toBe("missing");
  expect(job?.error).toBe("unavailable: select a downloaded local model in Capture settings");
  expect(calls).not.toContain("startLocalStt");
  expect(calls).not.toContain("recorder_whisper_stage_audio");
});
