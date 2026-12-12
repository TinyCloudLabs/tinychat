import { expect, test } from "bun:test";
import type { BatchResponse, TranscriptionEvent } from "@/lib/anarlog/transcription.gen";
import type { LocalTranscript, NoteSttState, VoiceNoteRecording } from "../nativeVoiceNotes";
import type { WebStore } from "../web/webStore";
import type { DesktopBridge } from "./desktopVoiceNotes";
import { createDesktopWhisperQueue, type DesktopWhisperBridge, type InProcessLocalSttModel } from "./desktopWhisper";

const NOTE_MS = 120_000;
const APPLE_SPEECH = "apple-speech";

function response(decodedSeconds: number): BatchResponse {
  const words = [{ word: "hello", punctuated_word: "hello", start: 0, end: 0.4, confidence: 1, speaker: null, channel: 0 }];
  return {
    metadata: { duration: decodedSeconds, channels: 1, timing_source: "native" },
    results: { channels: [{ alternatives: [{ transcript: "hello", confidence: 1, words }] }] },
  } as unknown as BatchResponse;
}

async function run(model: string, { decodedSeconds = 120, localSttBridge = true, onDisk = true } = {}) {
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
    startServer: async (server) => { calls.push(`startServer:${server}`); return "http://127.0.0.1:0"; },
    stopServer: async () => { calls.push("stopServer"); },
    stopTranscription: async () => {},
    onTranscription: async (cb) => { listener = cb; return () => {}; },
    startTranscription: async (params) => { calls.push("startTranscription"); started.push(params); complete(params.id); },
    ...(localSttBridge ? {
      startLocalStt: async (params: { id: string; stageId: string; model: InProcessLocalSttModel }) => {
        calls.push("startLocalStt"); started.push(params); complete(params.id);
      },
    } : {}),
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

test("an Apple Speech job starts recorder_local_stt_start on the staged recording and leases no Whisper server", async () => {
  const { job, calls, started, saved, updates } = await run(APPLE_SPEECH);
  expect(job?.state).toBe("done");
  expect(calls).toContain("recorder_whisper_stage_audio");
  expect(calls).toContain("startLocalStt");
  expect(calls).not.toContain("startTranscription");
  expect(calls.some((call) => call.startsWith("startServer"))).toBe(false);
  expect(calls).not.toContain("stopServer");
  expect(started).toEqual([{ id: "note-1", stageId: expect.stringMatching(/^whisper-[0-9a-f]{32}$/), model: APPLE_SPEECH }]);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ engine: "apple-speech", model: APPLE_SPEECH, transcriber: "on-device" });
  expect(updates.filter((stt) => stt.state === "running" || stt.state === "done").every((stt) => stt.engine === "apple-speech")).toBe(true);
});

test("an Apple Speech shortfall is reported under Apple Speech's name", async () => {
  const { job, saved } = await run(APPLE_SPEECH, { decodedSeconds: 45 });
  expect(job?.state).toBe("failed");
  expect(job?.error).toBe("Apple Speech transcribed only 0:45 of this 2:00 recording. Retry transcription.");
  expect(saved).toEqual([]);
});

test("Apple Speech selected but assets not installed waits for installation and starts nothing", async () => {
  const { job, calls } = await run(APPLE_SPEECH, { onDisk: false });
  expect(job?.state).toBe("waiting_for_model");
  expect(job?.error).toBe("unavailable: the selected Apple Speech model is not downloaded");
  expect(calls).not.toContain("startLocalStt");
  expect(calls).not.toContain("recorder_whisper_stage_audio");
});

test("a bridge without startLocalStt waits for a Whisper model before staging and starts nothing", async () => {
  const { job, calls } = await run(APPLE_SPEECH, { localSttBridge: false });
  expect(job?.state).toBe("waiting_for_model");
  expect(job?.error).toStartWith("unavailable:");
  expect(calls).not.toContain("recorder_whisper_stage_audio");
  expect(calls).not.toContain("startTranscription");
  expect(calls.some((call) => call.startsWith("startServer"))).toBe(false);
});
