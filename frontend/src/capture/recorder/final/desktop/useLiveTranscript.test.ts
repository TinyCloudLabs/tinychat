import { describe, expect, test } from "bun:test";
import {
  EMPTY_LIVE_TRANSCRIPT,
  formatLiveTranscriptCopy,
  formatTranscriptTimestamp,
  isTauriRuntime,
  speakerLabelForChannel,
  type LiveTranscriptSnapshot,
} from "./useLiveTranscript";

describe("useLiveTranscript helpers", () => {
  test("formatTranscriptTimestamp formats seconds, minutes, and hours", () => {
    expect(formatTranscriptTimestamp(0)).toBe("0:00");
    expect(formatTranscriptTimestamp(42_900)).toBe("0:42");
    expect(formatTranscriptTimestamp(12 * 60_000 + 5_000)).toBe("12:05");
    expect(formatTranscriptTimestamp(3_723_000)).toBe("1:02:03");
    expect(formatTranscriptTimestamp(-500)).toBe("0:00");
  });

  test("speakerLabelForChannel maps channels to human labels", () => {
    expect(speakerLabelForChannel("mic")).toBe("Me");
    expect(speakerLabelForChannel("remote")).toBe("Other");
    expect(speakerLabelForChannel("mixed")).toBe("Transcript");
  });

  test("formatLiveTranscriptCopy formats finalized segments and non-empty partials", () => {
    expect(formatLiveTranscriptCopy(EMPTY_LIVE_TRANSCRIPT)).toBe("");

    const snapshot: LiveTranscriptSnapshot = {
      recordingId: "rec-1",
      status: "live",
      provider: "Apple Speech",
      reason: null,
      segments: [
        {
          id: "seg-1:a",
          channel: "remote",
          startMs: 8_000,
          endMs: 11_000,
          text: "Can you hear me cleanly?  ",
        },
        {
          id: "seg-1:empty",
          channel: "mic",
          startMs: 12_000,
          endMs: 12_500,
          text: "   ",
        },
        {
          id: "seg-1:b",
          channel: "mic",
          startMs: 14_000,
          endMs: 17_000,
          text: "Loud and clear.",
        },
      ],
      partials: [
        {
          channel: "mic",
          startMs: 19_000,
          endMs: 20_000,
          text: "Let me open the notes",
        },
      ],
    };

    expect(formatLiveTranscriptCopy(snapshot)).toBe(
      [
        "0:08  Other: Can you hear me cleanly?",
        "0:14  Me: Loud and clear.",
        "0:19  Me: Let me open the notes",
      ].join("\n"),
    );
  });

  test("isTauriRuntime returns false when __TAURI_INTERNALS__ is absent", () => {
    expect(isTauriRuntime()).toBe(false);
  });
});
