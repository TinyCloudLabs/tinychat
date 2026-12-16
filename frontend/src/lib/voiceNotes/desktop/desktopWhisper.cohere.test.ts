import { afterEach, describe, expect, test } from "bun:test";
import type { BatchResponse, TranscriptionEvent } from "@/lib/anarlog/transcription.gen";
import type { LocalTranscript, NoteSttState, VoiceNoteRecording } from "../nativeVoiceNotes";
import type { WebStore } from "../web/webStore";
import type { DesktopBridge } from "./desktopVoiceNotes";
import {
  createDesktopWhisperQueue, loadDesktopWhisperBridge, type DesktopWhisperBridge, type InProcessLocalSttModel,
} from "./desktopWhisper";

// Cohere Transcribe next to Whisper in the after-stop queue: both Cohere models run through recorder_local_stt_start on
// the staged recording, like Parakeet and Apple Speech, and lease no Whisper server.

const NOTE_MS = 120_000;
const COHERE_NANO = "cohere-transcribe-2.0-nano";
const COHERE_2B = "cohere-transcribe-2.0";

/** A Cohere batch response: one channel per audio channel, words without `speaker` or `channel`. */
function response(decodedSeconds: number, channels: string[][] = [["hello", "there."]], model = COHERE_NANO): BatchResponse {
  return {
    metadata: { duration: decodedSeconds, channels: channels.length, model_info: { name: model } },
    results: {
      channels: channels.map((words, channel) => ({
        alternatives: [{
          transcript: words.join(" "),
          confidence: 1,
          words: words.map((word, index) => ({
            word, punctuated_word: word, confidence: 1, start: channel * 5 + index * 0.5, end: channel * 5 + index * 0.5 + 0.4,
          })),
        }],
      })),
    },
  } as unknown as BatchResponse;
}

type Emit = (event: TranscriptionEvent) => void;

/** One real queue job with `model` selected and on disk; `answer` plays the native side's events. */
async function run(model: string, {
  localSttBridge = true, onDisk = true, channels, answer,
}: { localSttBridge?: boolean; onDisk?: boolean; channels?: 1 | 2; answer?: (id: string, emit: Emit) => void } = {}) {
  const calls: string[] = [];
  const started: unknown[] = [];
  const updates: NoteSttState[] = [];
  const progress: number[] = [];
  const saved: LocalTranscript[] = [];
  const note = { id: "note-1", durationMs: NOTE_MS, options: { transcriber: "on-device" }, ...(channels ? { channels } : {}) } as unknown as VoiceNoteRecording;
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
  let listener: Emit = () => {};
  const emit: Emit = (event) => listener(event);
  const play = answer ?? ((id: string) => emit({ type: "completed", session_id: id, mode: "direct", response: response(120) }));
  const whisper: DesktopWhisperBridge = {
    startServer: async (server) => { calls.push(`startServer:${server}`); return "http://127.0.0.1:0"; },
    stopServer: async () => { calls.push("stopServer"); },
    stopTranscription: async () => {},
    onTranscription: async (cb) => { listener = cb; return () => {}; },
    startTranscription: async (params) => { calls.push("startTranscription"); started.push(params); play(params.id, emit); },
    ...(localSttBridge ? {
      startLocalStt: async (params: { id: string; stageId: string; model: InProcessLocalSttModel }) => {
        calls.push("startLocalStt"); started.push(params); play(params.id, emit);
      },
    } : {}),
  };
  const queue = createDesktopWhisperQueue({ store, files, whisper, captureLive: () => false, nameCallSpeakers: async (_note, transcript) => transcript });
  try {
    const settled = Promise.withResolvers<void>();
    const unsubscribe = queue.subscribe(() => {
      const job = queue.snapshot().get("note-1");
      if (job?.state === "transcribing" && job.progress) progress.push(job.progress);
      if (["done", "failed", "waiting_for_model"].includes(job?.state ?? "")) settled.resolve();
    });
    await queue.noteCommitted(note);
    await settled.promise;
    unsubscribe();
    return { job: queue.snapshot().get("note-1"), calls, started, updates, progress, saved };
  } finally {
    queue.dispose();
  }
}

describe("Cohere Transcribe in the after-stop queue", () => {
  for (const model of [COHERE_NANO, COHERE_2B]) {
    test(`${model} starts recorder_local_stt_start on the staged recording and leases no Whisper server`, async () => {
      const { job, calls, started, saved, updates } = await run(model);
      expect(job?.state).toBe("done");
      expect(calls).toContain("recorder_whisper_stage_audio");
      expect(calls).toContain("startLocalStt");
      expect(calls).not.toContain("startTranscription");
      expect(calls.some((call) => call.startsWith("startServer"))).toBe(false);
      expect(calls).not.toContain("stopServer");
      expect(started).toEqual([{ id: "note-1", stageId: expect.stringMatching(/^whisper-[0-9a-f]{32}$/), model }]);
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({ engine: model, model, transcriber: "on-device", outcome: "transcribed" });
      const live = updates.filter((stt) => stt.state === "running" || stt.state === "done");
      expect(live.length).toBeGreaterThan(0);
      expect(live.every((stt) => stt.engine === "cohere")).toBe(true);
    });
  }

  test("progress events show on the job, then the completed response is saved", async () => {
    const { job, progress, saved, updates } = await run(COHERE_NANO, {
      answer: (id, emit) => {
        emit({ type: "started", session_id: id });
        emit({ type: "progress", session_id: id, event: { type: "progress", percentage: 0.25 } });
        emit({ type: "progress", session_id: id, event: { type: "progress", percentage: 0.8 } });
        emit({ type: "completed", session_id: id, mode: "direct", response: response(120) });
      },
    });
    expect(job?.state).toBe("done");
    expect(progress).toEqual([25, 80]);
    expect(updates.filter((stt) => stt.state === "running").every((stt) => stt.engine === "cohere")).toBe(true);
    expect(saved[0]?.segments.map((segment) => segment.text)).toEqual(["hello there."]);
  });

  test("a stereo recording's two-channel response is saved as Me and Them", async () => {
    const { job, saved } = await run(COHERE_2B, {
      channels: 2,
      answer: (id, emit) => emit({ type: "completed", session_id: id, mode: "direct",
        response: response(120, [["Can", "you", "hear?"], ["Yes,", "clear."]], COHERE_2B) }),
    });
    expect(job?.state).toBe("done");
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ engine: COHERE_2B, model: COHERE_2B, diarized: true, outcome: "transcribed" });
    expect(saved[0]!.segments.map(({ speaker, channel, text }) => ({ speaker, channel, text }))).toEqual([
      { speaker: "Me", channel: 0, text: "Can you hear?" },
      { speaker: "Them", channel: 1, text: "Yes, clear." },
    ]);
  });

  test("a shortfall is reported under Cohere Transcribe's name", async () => {
    const { job, saved } = await run(COHERE_NANO, {
      answer: (id, emit) => emit({ type: "completed", session_id: id, mode: "direct", response: response(45) }),
    });
    expect(job?.state).toBe("failed");
    expect(job?.error).toBe("Cohere Transcribe transcribed only 0:45 of this 2:00 recording. Retry transcription.");
    expect(saved).toEqual([]);
  });

  test("a failed event fails the job with the native message", async () => {
    const { job, saved } = await run(COHERE_2B, {
      answer: (id, emit) => emit({ type: "failed", session_id: id, code: "unknown", error: "the helper exited" }),
    });
    expect(job?.state).toBe("failed");
    expect(job?.error).toBe("the helper exited");
    expect(saved).toEqual([]);
  });

  test("a Cohere model that is not downloaded waits for it and starts nothing", async () => {
    const { job, calls } = await run(COHERE_2B, { onDisk: false });
    expect(job?.state).toBe("waiting_for_model");
    expect(job?.error).toBe("unavailable: the selected Cohere Transcribe model is not downloaded");
    expect(job?.model).toBe("missing");
    expect(calls).not.toContain("startLocalStt");
    expect(calls).not.toContain("recorder_whisper_stage_audio");
  });

  test("a bridge without startLocalStt waits for a Whisper model before staging and starts nothing", async () => {
    const { job, calls } = await run(COHERE_NANO, { localSttBridge: false });
    expect(job?.state).toBe("waiting_for_model");
    expect(job?.error).toBe("unavailable: this app cannot run Cohere Transcribe; select a Whisper model in Capture settings");
    expect(calls).not.toContain("recorder_whisper_stage_audio");
    expect(calls).not.toContain("startTranscription");
    expect(calls.some((call) => call.startsWith("startServer"))).toBe(false);
  });
});

describe("loadDesktopWhisperBridge().stopTranscription", () => {
  const hadWindow = Object.hasOwn(globalThis, "window");
  const previousWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    if (hadWindow) (globalThis as { window?: unknown }).window = previousWindow;
    else delete (globalThis as { window?: unknown }).window;
  });

  /** Tauri's `invoke` calls `window.__TAURI_INTERNALS__.invoke`; this one answers per command. */
  function tauri(answer: (command: string, args: unknown) => unknown) {
    const calls: { command: string; args: unknown }[] = [];
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: unknown) => { calls.push({ command, args }); return answer(command, args); },
        transformCallback: () => 0,
      },
    };
    return calls;
  }

  test("stops the note with recorder_local_stt_stop and nothing else", async () => {
    const calls = tauri(() => null);
    await (await loadDesktopWhisperBridge()).stopTranscription("note-1");
    expect(calls).toEqual([{ command: "recorder_local_stt_stop", args: { id: "note-1" } }]);
  });

  test("an app without recorder_local_stt_stop falls back to the transcription plugin's stop", async () => {
    const calls = tauri((command) => {
      if (command === "recorder_local_stt_stop") throw "Command recorder_local_stt_stop not found";
      return null;
    });
    await (await loadDesktopWhisperBridge()).stopTranscription("note-1");
    expect(calls).toEqual([
      { command: "recorder_local_stt_stop", args: { id: "note-1" } },
      { command: "plugin:transcription|stop_transcription", args: { sessionId: "note-1" } },
    ]);
  });

  test("a window not allowed to call recorder_local_stt_stop falls back too", async () => {
    const calls = tauri((command) => {
      if (command === "recorder_local_stt_stop") throw "Command recorder_local_stt_stop not allowed by ACL";
      return null;
    });
    await (await loadDesktopWhisperBridge()).stopTranscription("note-1");
    expect(calls.map((call) => call.command)).toEqual(["recorder_local_stt_stop", "plugin:transcription|stop_transcription"]);
  });

  test("the fallback's own error is reported", async () => {
    tauri((command) => {
      if (command === "recorder_local_stt_stop") throw "Command recorder_local_stt_stop not found";
      throw "no such session";
    });
    await expect((await loadDesktopWhisperBridge()).stopTranscription("note-1")).rejects.toThrow("no such session");
  });

  test("any other recorder_local_stt_stop error is rethrown without the fallback", async () => {
    const calls = tauri(() => { throw "the helper did not stop"; });
    await expect((await loadDesktopWhisperBridge()).stopTranscription("note-1")).rejects.toBe("the helper did not stop");
    expect(calls.map((call) => call.command)).toEqual(["recorder_local_stt_stop"]);
  });
});
