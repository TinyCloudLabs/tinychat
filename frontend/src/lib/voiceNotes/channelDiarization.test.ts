import { describe, expect, test } from "bun:test";
import { linkedCalendarLink, parseCalendarLink, type GoogleCalendarAttendee, type GoogleCalendarEvent } from "@tinyboilerplate/core";

import type { FirefliesSentence } from "@/lib/connectors/firefliesClient";
import { inviteeSuggestion } from "@/lib/speakerNaming/inviteeSuggestion";
import { suggestibleLabels } from "@/lib/speakerNaming/namingPrompt";

import {
  attachChannelDiarization,
  attachLocalTranscriptDiarization,
  cleanDiarizationTurns,
  finalizeStereoPrivateTranscript,
  parseDiarizationTurns,
  type DiarizationTurn,
} from "./channelDiarization";
import { registerDesktopCaptureExtras, type DesktopCaptureExtras } from "./desktopCaptureExtras";
import type { LocalTranscript } from "./nativeVoiceNotes";
import { prepareVoiceNoteTranscript } from "./voiceNoteTranscription";

const ME: GoogleCalendarAttendee = { self: true, displayName: "Robin Sample", responseStatus: "accepted", organizer: true };
const KIM: GoogleCalendarAttendee = { displayName: "Kim Lee", responseStatus: "accepted" };
const ONE_ON_ONE_EVENT: GoogleCalendarEvent = {
  id: "evt-1",
  status: "confirmed",
  summary: "Call with Kim",
  start: { dateTime: "2026-11-20T10:00:00Z" },
  end: { dateTime: "2026-11-20T10:30:00Z" },
  attendees: [ME, KIM],
};
const ONE_ON_ONE_LINK = parseCalendarLink(JSON.parse(JSON.stringify(
  linkedCalendarLink(ONE_ON_ONE_EVENT, { method: "time_overlap", confidence: "medium", overlap: 1 }, "2026-11-20T11:00:00.000Z"),
)));

const sentence = (index: number, channel: 0 | 1, start: number, end: number, text = "Hello there."): FirefliesSentence => ({
  index,
  channel,
  speaker_name: channel === 0 ? "Me" : "Them",
  start_time: start,
  end_time: end,
  text,
});

describe("parseDiarizationTurns", () => {
  test("parses valid turns sorted by start time and rejects malformed inputs", () => {
    expect(parseDiarizationTurns([
      { start: 10, end: 15, speaker: "2" },
      { start: 1, end: 5, speaker: "1" },
    ])).toEqual([
      { start: 1, end: 5, speaker: "1" },
      { start: 10, end: 15, speaker: "2" },
    ]);
    expect(parseDiarizationTurns([])).toBeNull();
    expect(parseDiarizationTurns(null)).toBeNull();
    expect(parseDiarizationTurns([{ start: 5, end: 5, speaker: "1" }])).toBeNull();
    expect(parseDiarizationTurns([{ start: 0, end: 5, speaker: "bad speaker!" }])).toBeNull();
  });
});

describe("cleanDiarizationTurns", () => {
  test("collapses single-window short-turn ghosts on a 1:1 while preserving a quiet multi-window real speaker on a group call", () => {
    // 1:1 call: dominant voice (500s across 0..1500s) + single-window short-turn ghost (40 turns * 0.9s = 36s in 0..500s)
    const oneOnOne: DiarizationTurn[] = [];
    for (let i = 0; i < 50; i++) oneOnOne.push({ start: i * 30, end: i * 30 + 10, speaker: "2" });
    for (let i = 0; i < 40; i++) oneOnOne.push({ start: i * 12 + 11, end: i * 12 + 11.9, speaker: "1" });
    const cleanedOneOnOne = cleanDiarizationTurns(oneOnOne);
    expect([...new Set(cleanedOneOnOne.map((t) => t.speaker))]).toEqual(["2"]);

    // 4-person call: 2 dominant remote speakers (600s, 400s) + 1 quieter real speaker (80s, maxTurn 6.5s, spans 0..1200s)
    const group: DiarizationTurn[] = [];
    for (let i = 0; i < 60; i++) group.push({ start: i * 20, end: i * 20 + 10, speaker: "1" });
    for (let i = 0; i < 40; i++) group.push({ start: i * 30 + 10, end: i * 30 + 20, speaker: "2" });
    // Quiet speaker across the whole call with one 6.5s turn + short replies totalling 80s
    group.push({ start: 20, end: 26.5, speaker: "3" });
    for (let i = 1; i < 82; i++) group.push({ start: i * 14 + 5, end: i * 14 + 5.9, speaker: "3" });
    const cleanedGroup = cleanDiarizationTurns(group);
    expect([...new Set(cleanedGroup.map((t) => t.speaker))].sort()).toEqual(["1", "2", "3"]);
  });
});

describe("attachChannelDiarization and parity with Calendar + speaker naming", () => {
  test("turns a channel-only 1:1 private-cloud note into a diarized Them with speaker_id so suggestibleLabels and inviteeSuggestion succeed", () => {
    const raw: FirefliesSentence[] = [
      sentence(0, 0, 0, 12, "Hi Kim."),
      sentence(1, 1, 13, 30, "Hey Robin, good to catch up."),
      sentence(2, 1, 32, 48, "Let us go over the plan."),
    ];
    // Before diarization: channel-only Them has no speaker_id
    expect([...suggestibleLabels(raw)]).toEqual([]);
    expect(inviteeSuggestion(ONE_ON_ONE_LINK, null, raw)).toBeNull();

    const turns: DiarizationTurn[] = [
      { start: 12.8, end: 30.2, speaker: "1" },
      { start: 31.8, end: 48.2, speaker: "1" },
    ];
    const aligned = attachChannelDiarization(raw, turns);
    expect(aligned.map((s) => [s.speaker_name, s.speaker_id ?? null])).toEqual([
      ["Me", null],
      ["Them", "local:1"],
      ["Them", "local:1"],
    ]);
    expect([...suggestibleLabels(aligned)]).toEqual(["Them"]);
    expect(inviteeSuggestion(ONE_ON_ONE_LINK, null, aligned)).toEqual({ label: "Them", name: "Kim Lee" });
  });

  test("splits multi-speaker remote channel into Them 1 and Them 2 with speaker_id", () => {
    const raw: FirefliesSentence[] = [
      sentence(0, 0, 0, 5, "Welcome everyone."),
      sentence(1, 1, 6, 36, "Speaker one talks for thirty seconds."),
      sentence(2, 1, 38, 68, "Speaker two talks for thirty seconds."),
      sentence(3, 1, 70, 95, "Speaker one replies."),
    ];
    const turns: DiarizationTurn[] = [
      { start: 6, end: 36, speaker: "1" },
      { start: 38, end: 68, speaker: "2" },
      { start: 70, end: 95, speaker: "1" },
    ];
    const aligned = attachChannelDiarization(raw, turns);
    expect(aligned.map((s) => [s.speaker_name, s.speaker_id ?? null])).toEqual([
      ["Me", null],
      ["Them 1", "local:1"],
      ["Them 2", "local:2"],
      ["Them 1", "local:1"],
    ]);
    expect([...suggestibleLabels(aligned)].sort()).toEqual(["Them 1", "Them 2"]);
  });

  test("attachLocalTranscriptDiarization enriches desktop stereo local transcripts while preserving call: speakers", () => {
    const local: LocalTranscript = {
      version: 2,
      noteId: "note-1",
      transcriber: "on-device",
      rev: 1,
      engine: "parakeet-tdt-0.6b-v3",
      model: "soniqo-parakeet-batch",
      language: "en",
      outcome: "transcribed",
      diarized: true,
      createdAt: "2026-12-03T00:00:00.000Z",
      segments: [
        { start: 0, end: 5000, text: "Hey.", speaker: "Me", channel: 0, timing: "engine" },
        { start: 6000, end: 30000, text: "First speaker.", speaker: "Them", channel: 1, timing: "engine" },
        { start: 31000, end: 55000, text: "Second speaker.", speaker: "Them", channel: 1, timing: "engine" },
      ],
    };
    const out = attachLocalTranscriptDiarization(local, [
      { start: 6, end: 30, speaker: "1" },
      { start: 31, end: 55, speaker: "2" },
    ]);
    expect(out.segments.map((s) => [s.speaker, s.speakerId ?? null])).toEqual([
      ["Me", null],
      ["Them 1", "local:1"],
      ["Them 2", "local:2"],
    ]);
  });

  test("finalizeStereoPrivateTranscript handles both PTX stereo-diarized results and local Mac fallback", async () => {
    // 1. PTX already returned stereo diarized transcript (channels=2, diarized=true)
    const ptxStereo = prepareVoiceNoteTranscript({
      channels: 2,
      diarized: true,
      speakers: [
        { id: "channel_0", name: "Me", channel: 0 },
        { id: "speaker_0", name: "Speaker 1", channel: 1 },
        { id: "speaker_1", name: "Speaker 2", channel: 1 },
      ],
      segments: [
        { channel: 0, speaker_id: "channel_0", start: 0, end: 5, text: "Hi team." },
        { channel: 1, speaker_id: "speaker_0", start: 6, end: 35, text: "Hello from one." },
        { channel: 1, speaker_id: "speaker_1", start: 36, end: 65, text: "Hello from two." },
      ],
      text: "Hi team. Hello from one. Hello from two.",
    }, "2026-12-03T00:00:00Z", 1);
    const finalizedPtx = await finalizeStereoPrivateTranscript("note-ptx", ptxStereo);
    expect(finalizedPtx.metadata.speaker_labels).toBe("diarized");
    expect(finalizedPtx.sentences.map((s) => [s.speaker_name, s.speaker_id ?? null])).toEqual([
      ["Me", null],
      ["Them 1", "speaker_0"],
      ["Them 2", "speaker_1"],
    ]);

    // 2. PTX returned channel-only stereo transcript -> Mac local diarizer enriches it
    const ptxChannels = prepareVoiceNoteTranscript({
      channels: 2,
      diarized: false,
      speakers: [
        { id: "channel_0", name: "Me", channel: 0 },
        { id: "channel_1", name: "Them", channel: 1 },
      ],
      segments: [
        { channel: 0, speaker_id: "channel_0", start: 0, end: 5, text: "Hi." },
        { channel: 1, speaker_id: "channel_1", start: 6, end: 25, text: "Hey there." },
      ],
      text: "Hi. Hey there.",
    }, "2026-12-03T00:00:00Z", 1);
    registerDesktopCaptureExtras({
      channelDiarizer: {
        diarizeChannel: async () => [{ start: 6, end: 25, speaker: "1" }],
      },
    } as unknown as DesktopCaptureExtras);
    try {
      const finalizedLocal = await finalizeStereoPrivateTranscript("note-mac", ptxChannels);
      expect(finalizedLocal.metadata.speaker_labels).toBe("diarized");
      expect(finalizedLocal.sentences.map((s) => [s.speaker_name, s.speaker_id ?? null])).toEqual([
        ["Me", null],
        ["Them", "local:1"],
      ]);
    } finally {
      registerDesktopCaptureExtras(null);
    }
  });
});
