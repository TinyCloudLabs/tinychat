import { expect, test } from "bun:test";
import type { BatchResponse } from "@/lib/anarlog/transcription.gen";
import { whisperLocalTranscript } from "./whisperTranscript";

const COHERE_NANO = "cohere-transcribe-2.0-nano";
const COHERE_2B = "cohere-transcribe-2.0";

type Word = { text: string; start: number; end: number };

/** A Cohere channel as the app sends it: its words carry no `speaker` and no `channel`. */
function cohereChannel(words: Word[]) {
  return {
    alternatives: [{
      transcript: words.map((word) => word.text).join(" "),
      confidence: 1,
      words: words.map((word) => ({
        word: word.text,
        punctuated_word: word.text,
        confidence: 1,
        start: word.start,
        end: word.end,
      })),
    }],
  };
}

function cohereResponse(seconds: number, channels: Word[][], model: string): BatchResponse {
  return {
    metadata: { duration: seconds, channels: channels.length, model_info: { name: model } },
    results: { channels: channels.map(cohereChannel) },
  } as unknown as BatchResponse;
}

test("a stereo Cohere Transcribe recording without word speakers produces coarse Me and Them turns", () => {
  const response = cohereResponse(10, [
    [{ text: "Can", start: 0.1, end: 0.3 }, { text: "you", start: 0.3, end: 0.5 }, { text: "hear?", start: 0.5, end: 0.9 }],
    [{ text: "Yes,", start: 2.6, end: 2.9 }, { text: "clear.", start: 2.9, end: 3.4 }],
  ], COHERE_2B);
  const transcript = whisperLocalTranscript({ id: "note", durationMs: 10_000, channels: 2 }, COHERE_2B, response);
  expect(transcript.segments.map(({ speaker, channel, text, timing }) => ({ speaker, channel, text, timing }))).toEqual([
    { speaker: "Me", channel: 0, text: "Can you hear?", timing: "coarse" },
    { speaker: "Them", channel: 1, text: "Yes, clear.", timing: "coarse" },
  ]);
  expect(transcript).toMatchObject({ engine: COHERE_2B, model: COHERE_2B, outcome: "transcribed", diarized: true });
});

test("a mono Cohere Transcribe 2.0 Nano recording without word speakers records its own engine", () => {
  const mono = whisperLocalTranscript({ id: "note", durationMs: 5_000 }, COHERE_NANO,
    cohereResponse(5, [[{ text: "Hello", start: 0.2, end: 0.5 }, { text: "world.", start: 0.5, end: 1.0 }]], COHERE_NANO));
  expect(mono).toMatchObject({ engine: COHERE_NANO, model: COHERE_NANO, outcome: "transcribed", diarized: false });
  expect(mono.segments).toEqual([{ start: 200, end: 1000, text: "Hello world.", speaker: null, timing: "coarse" }]);
});

test("word detail for words without a channel puts them on channel 0", () => {
  const detailed = whisperLocalTranscript({ id: "note", durationMs: 5_000 }, COHERE_NANO,
    cohereResponse(5, [[{ text: "Hello", start: 0.2, end: 0.5 }, { text: "world.", start: 0.5, end: 1.0 }]], COHERE_NANO),
    { detail: true });
  expect(detailed.segments[0]?.words).toEqual([
    { text: "Hello", start: 0.2, end: 0.5, channel: 0, timing: "fallback" },
    { text: "world.", start: 0.5, end: 1.0, channel: 0, timing: "fallback" },
  ]);
});

test("a silent Cohere Transcribe recording is no_speech", () => {
  const silent = whisperLocalTranscript({ id: "note", durationMs: 5_000, channels: 2 }, COHERE_2B,
    cohereResponse(5, [[], []], COHERE_2B));
  expect(silent).toMatchObject({ engine: COHERE_2B, model: COHERE_2B, outcome: "no_speech", segments: [] });
});
