import { expect, test } from "bun:test";
import type { BatchResponse } from "@/lib/anarlog/transcription.gen";
import { whisperLocalTranscript } from "./whisperTranscript";

function appleSpeechChannel(channel: number, words: { text: string; start: number; end: number }[]) {
  return {
    alternatives: [{
      transcript: words.map((word) => word.text).join(" "),
      confidence: 1,
      words: words.map((word) => ({
        word: word.text,
        punctuated_word: word.text,
        confidence: 1,
        channel,
        speaker: null,
        start: word.start,
        end: word.end,
      })),
    }],
  };
}

function appleSpeechResponse(seconds: number, channels: { text: string; start: number; end: number }[][]): BatchResponse {
  return {
    metadata: { duration: seconds, channels: channels.length, timing_source: "native" },
    results: { channels: channels.map((words, channel) => appleSpeechChannel(channel, words)) },
  } as unknown as BatchResponse;
}

test("a stereo Apple Speech recording produces coarse Me and Them turns under apple-speech engine", () => {
  const response = appleSpeechResponse(10, [
    [{ text: "Can", start: 0.1, end: 0.3 }, { text: "you", start: 0.3, end: 0.5 }, { text: "hear?", start: 0.5, end: 0.9 }],
    [{ text: "Yes,", start: 2.6, end: 2.9 }, { text: "clear.", start: 2.9, end: 3.4 }],
  ]);
  const transcript = whisperLocalTranscript({ id: "note", durationMs: 10_000, channels: 2 }, "apple-speech", response);
  expect(transcript.segments.map(({ speaker, channel, text, timing }) => ({ speaker, channel, text, timing }))).toEqual([
    { speaker: "Me", channel: 0, text: "Can you hear?", timing: "coarse" },
    { speaker: "Them", channel: 1, text: "Yes, clear.", timing: "coarse" },
  ]);
  expect(transcript).toMatchObject({ engine: "apple-speech", model: "apple-speech", outcome: "transcribed", diarized: true });
});

test("a mono or silent Apple Speech recording records apple-speech engine and handles no_speech", () => {
  const mono = whisperLocalTranscript({ id: "note", durationMs: 5_000 }, "apple-speech",
    appleSpeechResponse(5, [[{ text: "Hello", start: 0.2, end: 0.5 }, { text: "world.", start: 0.5, end: 1.0 }]]));
  expect(mono).toMatchObject({ engine: "apple-speech", model: "apple-speech", outcome: "transcribed", diarized: false });
  expect(mono.segments).toEqual([{ start: 200, end: 1000, text: "Hello world.", speaker: null, timing: "coarse" }]);

  const silent = whisperLocalTranscript({ id: "note", durationMs: 5_000, channels: 2 }, "apple-speech",
    appleSpeechResponse(5, [[], []]));
  expect(silent).toMatchObject({ engine: "apple-speech", model: "apple-speech", outcome: "no_speech", segments: [] });
});
