import { describe, expect, test } from "bun:test";

import { assemblyAiSentences } from "../assemblyai";
import type { FirefliesSentence } from "../connectors/firefliesClient";
import { nameChannelSpeakers } from "./channelSpeakers";

describe("channelSpeakers backchannel ghost merging", () => {
  test("merges a remote voice made of short backchannels (<1s avg turn and <12% share) into the main remote speaker", () => {
    const sentences: FirefliesSentence[] = [
      { index: 0, speaker_name: "Speaker 1A", speaker_id: "1A", channel: 0, start_time: 0, end_time: 20, text: "Walking through the deck." },
      { index: 1, speaker_name: "Speaker 2A", speaker_id: "2A", channel: 1, start_time: 20, end_time: 720, text: "Long detailed explanation." },
    ];
    // 100 short 0.5s acknowledgements (50s total, ~6.7% share, 0.5s avg turn) labeled as a separate voice 2B.
    for (let i = 0; i < 100; i++) {
      sentences.push({
        index: 2 + i,
        speaker_name: "Speaker 2B",
        speaker_id: "2B",
        channel: 1,
        start_time: 25 + i * 6,
        end_time: 25.5 + i * 6,
        text: "Okay.",
      });
    }
    const named = nameChannelSpeakers(sentences);
    const remoteLabels = new Set(named.filter((s) => s.channel === 1).map((s) => s.speaker_name));
    expect([...remoteLabels]).toEqual(["Them"]);
  });

  test("preserves genuine multi-speaker remote voices with normal turn lengths", () => {
    const sentences: FirefliesSentence[] = [
      { index: 0, speaker_name: "Speaker 1A", speaker_id: "1A", channel: 0, start_time: 0, end_time: 10, text: "Hello everyone." },
      { index: 1, speaker_name: "Speaker 2A", speaker_id: "2A", channel: 1, start_time: 10, end_time: 40, text: "First remote speaker talking for thirty seconds." },
      { index: 2, speaker_name: "Speaker 2B", speaker_id: "2B", channel: 1, start_time: 40, end_time: 70, text: "Second remote speaker talking for thirty seconds." },
      { index: 3, speaker_name: "Speaker 2C", speaker_id: "2C", channel: 1, start_time: 70, end_time: 90, text: "Third remote speaker talking for twenty seconds." },
    ];
    const named = nameChannelSpeakers(sentences);
    const remoteLabels = [...new Set(named.filter((s) => s.channel === 1).map((s) => s.speaker_name))];
    expect(remoteLabels).toEqual(["Them 1", "Them 2", "Them 3"]);
  });
});

describe("assemblyAiSentences 1-based string channel normalization", () => {
  test("maps direct AssemblyAI 1-based string channels ('1', '2') to 0-based Exo channels (0, 1)", () => {
    const raw = [
      { start: 0, end: 5_000, text: "Hello.", speaker: "1A", channel: "1" as unknown as 0 | 1 },
      { start: 6_000, end: 18_000, text: "Hi back.", speaker: "2A", channel: "2" as unknown as 0 | 1 },
    ];
    const rows = assemblyAiSentences({ id: "t-1", status: "completed", audio_channels: 2 }, raw, { stereo: true });
    expect(rows.map((r) => r.channel)).toEqual([0, 1]);
    const named = nameChannelSpeakers(rows);
    expect(named.map((r) => r.speaker_name)).toEqual(["Me", "Them"]);
  });
});
