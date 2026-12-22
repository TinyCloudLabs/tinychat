import type { CallParticipants } from "@/capture/library/callParticipants";
import type { LocalTranscript } from "../voiceNotes/nativeVoiceNotes";

// Deliberately reverse roster order. The first remote voice is the last person in the window.
export const people: CallParticipants = { v: 1, source: "call_window", app: "google-meet", truncated: false, people: [
  { id: "me", name: "Sam Sample", self: true }, { id: "a", name: "Alex Example" }, { id: "d", name: "Dana Lee" },
] };
export const turns = [
  { speaker: "2", start: 5, end: 9 }, { speaker: "1", start: 12, end: 16 },
  { speaker: "2", start: 22, end: 26 }, { speaker: "1", start: 30, end: 34 },
];
export const timeline = { v: 1, app: "google-meet", mode: "rules", rules_version: 3, sample_ms: 200, self: "me",
  people: { d: { speaking: [[5700, 9700], [22700, 26700]], seen: [[0, 60000]] },
    a: { speaking: [[12700, 16700], [30700, 34700]], seen: [[0, 60000]] } },
  self_speaking: [], hidden: [], breaks: [], truncated: false };
export const recording: LocalTranscript = {
  version: 2, transcriber: "on-device", noteId: "rec-1", rev: 1, engine: "cohere-transcribe-2.0", model: "cohere-transcribe-2.0",
  language: "en", outcome: "transcribed", diarized: true, createdAt: "2026-01-01T10:00:00Z",
  segments: turns.map(({ start, end, speaker }, i) => ({ start: start * 1000 - 750, end: end * 1000 + 500,
    speaker: speaker === "2" ? "Them 1" : "Them 2", speakerId: `local:${speaker}`, timing: "coarse", channel: 1,
    text: ["Hi, I’m Dana Lee.", "My name is Alex Example.", "The press kit is ready.", "I will send the link."][i]!,
  })),
};
