import { describe, expect, test } from "bun:test";
import { parseCapabilities, parseResult } from "../services/private-cloud-transcription-dto.js";

const ID = "trn_01J00000000000000000000001";

describe("private-cloud stereo channel diarization DTOs", () => {
  test("parseCapabilities relays stereo_diarization only when true and keeps legacy shape intact when absent", () => {
    const base = {
      max_bytes: 1000,
      max_duration_seconds: 600,
      max_channels: 2,
      content_types: ["audio/mpeg"],
      transcript_ttl_seconds: 3600,
      admission: "open",
      diarization: true,
    };
    const withoutStereo = parseCapabilities(base);
    expect(withoutStereo).not.toBeNull();
    expect("stereo_diarization" in withoutStereo!).toBe(false);

    const withStereo = parseCapabilities({ ...base, stereo_diarization: true });
    expect(withStereo?.stereo_diarization).toBe(true);
  });

  test("parseResult accepts stereo diarized results (channel_0 on ch 0, speaker_<n> on ch 1) and rejects channel-only claims of diarized:true", () => {
    const ok = parseResult({
      id: ID,
      status: "completed",
      language: "en",
      duration_seconds: 120,
      provider: "tinfoil",
      model: "whisper-large-v3-turbo",
      channels: 2,
      diarized: true,
      speakers: [
        { id: "channel_0", name: "Me", channel: 0 },
        { id: "speaker_0", name: "Speaker 1", channel: 1 },
        { id: "speaker_1", name: "Speaker 2", channel: 1 },
      ],
      segments: [
        { id: "seg_0001", speaker_id: "channel_0", channel: 0, start: 0, end: 5, text: "Hello." },
        { id: "seg_0002", speaker_id: "speaker_0", channel: 1, start: 6, end: 15, text: "Hi there." },
        { id: "seg_0003", speaker_id: "speaker_1", channel: 1, start: 16, end: 25, text: "Good morning." },
      ],
      text: "Hello. Hi there. Good morning.",
      stats: { tinfoil_calls: 2, tinfoil_audio_seconds: 25 },
    }, ID);
    expect(ok).not.toBeNull();
    expect(ok?.status).toBe("completed");
    if (ok?.status === "completed") {
      expect(ok.channels).toBe(2);
      expect(ok.diarized).toBe(true);
      expect(ok.speakers.map((s) => `${s.id}:${s.channel}`)).toEqual(["channel_0:0", "speaker_0:1", "speaker_1:1"]);
    }

    // Channel-only speakers cannot claim diarized: true on stereo
    const bad = parseResult({
      id: ID,
      status: "completed",
      language: "en",
      duration_seconds: 120,
      provider: "tinfoil",
      model: "whisper-large-v3-turbo",
      channels: 2,
      diarized: true,
      speakers: [
        { id: "channel_0", name: "Me", channel: 0 },
        { id: "channel_1", name: "Them", channel: 1 },
      ],
      segments: [],
      text: "",
      stats: { tinfoil_calls: 0, tinfoil_audio_seconds: 0 },
    }, ID);
    expect(bad).toBeNull();
  });
});
