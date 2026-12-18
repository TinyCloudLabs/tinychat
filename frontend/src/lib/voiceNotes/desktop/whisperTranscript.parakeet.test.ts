import { expect, test } from "bun:test";
import type { BatchResponse } from "@/lib/anarlog/transcription.gen";
import { whisperLocalTranscript } from "./whisperTranscript";

const WINDOW = 20;

function tsttChannel(channel: number, windows: (string | null)[]) {
  const words = windows.flatMap((text, index) => {
    const parts = text ? text.split(/\s+/) : [];
    const start = index * WINDOW;
    const duration = Math.min(parts.length * 0.4, WINDOW);
    return parts.map((word, i) => ({
      word, punctuated_word: word, confidence: 1, channel, speaker: null,
      start: start + (i / parts.length) * duration, end: start + ((i + 1) / parts.length) * duration,
    }));
  });
  return { alternatives: [{ transcript: windows.filter(Boolean).join(" "), confidence: 1, words }] };
}

function tsttResponse(seconds: number, channels: (string | null)[][]): BatchResponse {
  return {
    metadata: { duration: seconds, channels: channels.length, model_info: { name: "parakeet-tdt-110m-en" } },
    results: { channels: channels.map((windows, channel) => tsttChannel(channel, windows)) },
  } as unknown as BatchResponse;
}

test("a stereo Parakeet 110M recording becomes coarse Me and Them turns", () => {
  const response = tsttResponse(40, [
    ["Can you hear me now?", "Good, let us start."],
    ["Yes, I can hear you.", null],
  ]);
  const transcript = whisperLocalTranscript({ id: "note", durationMs: 40_000, channels: 2 }, "parakeet-tdt-110m-en", response);
  expect(transcript.segments.map(({ speaker, channel, text, timing }) => ({ speaker, channel, text, timing }))).toEqual([
    { speaker: "Me", channel: 0, text: "Can you hear me now?", timing: "coarse" },
    { speaker: "Them", channel: 1, text: "Yes, I can hear you.", timing: "coarse" },
    { speaker: "Me", channel: 0, text: "Good, let us start.", timing: "coarse" },
  ]);
  expect(transcript.segments[0]!.start).toBe(0);
  expect(transcript.segments[1]!.start).toBe(0);
  expect(transcript.segments[2]!.start).toBe(20_000);
  expect(transcript).toMatchObject({ engine: "parakeet-tdt-110m-en", model: "parakeet-tdt-110m-en", outcome: "transcribed", diarized: true });
});

test("a long Parakeet window is split into turns of 30 s at most", () => {
  const long = Array.from({ length: 120 }, (_, i) => `w${i}`).join(" ");
  const response = tsttResponse(20, [[long], [null]]);
  const transcript = whisperLocalTranscript({ id: "note", durationMs: 20_000, channels: 2 }, "parakeet-tdt-110m-en", response);
  expect(transcript.segments.length).toBeGreaterThan(0);
  expect(transcript.segments.every((segment) => segment.end - segment.start <= 30_000 && segment.speaker === "Me")).toBe(true);
  expect(transcript.segments.map((segment) => segment.text).join(" ").split(/\s+/)).toHaveLength(120);
});

test("a mono Parakeet 110M recording is one unnamed coarse span; silence is no speech", () => {
  const mono = whisperLocalTranscript({ id: "note", durationMs: 25_000 }, "parakeet-tdt-110m-en",
    tsttResponse(25, [["One two three.", "Four."]]));
  expect(mono.segments).toEqual([{ start: 0, end: 20_400, text: "One two three. Four.", speaker: null, timing: "coarse" }]);
  expect(mono.diarized).toBe(false);
  const silent = whisperLocalTranscript({ id: "note", durationMs: 40_000, channels: 2 }, "parakeet-tdt-110m-en",
    tsttResponse(40, [[null, null], [null, null]]));
  expect(silent).toMatchObject({ outcome: "no_speech", segments: [], engine: "parakeet-tdt-110m-en" });
});
