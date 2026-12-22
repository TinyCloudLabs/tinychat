import { LOCAL_DESKTOP_MODELS } from "@/lib/localTranscriber";
import { describe, expect, test } from "bun:test";
import type { WhisperModelInfo } from "@/lib/voiceNotes/desktopCaptureExtras";
import {
  adjacentRadio,
  downloadedAnnouncement,
  downloadsReducer,
  focusAfterFail,
  focusAfterGet,
  focusAfterSync,
  formatModelSize,
  newlyDownloaded,
  partitionModels,
  pickerModels,
  progressPercent,
  progressText,
  type Downloads,
} from "./captureSettingsModel";

const APPLE = "apple-speech" as const;
const TWO_B = "cohere-transcribe-2.0" as const;
const NANO = "cohere-transcribe-2.0-nano" as const;
const PARAKEET = "parakeet-tdt-110m-en" as const;

describe("formatModelSize", () => {
  test("quotes decimal megabytes, as the design does", () => {
    expect(formatModelSize(116_518_407)).toBe("117 MB");
    expect(formatModelSize(445_565_308)).toBe("446 MB");
    expect(formatModelSize(81_600_000)).toBe("82 MB");
  });
  test("switches to gigabytes at 1000 MB", () => {
    expect(formatModelSize(999_400_000)).toBe("999 MB");
    expect(formatModelSize(2_146_686_844)).toBe("2.1 GB");
  });
  test("labels 0 bytes as Built-in", () => {
    expect(formatModelSize(0)).toBe("Built-in");
  });
  test("rejects a size that is not a size", () => {
    expect(() => formatModelSize(-1)).toThrow(RangeError);
    expect(() => formatModelSize(Number.NaN)).toThrow(RangeError);
  });
});

describe("downloadsReducer", () => {
  const empty: Downloads = {};

  const info = (
    id: WhisperModelInfo["id"],
    over: Partial<WhisperModelInfo> = {},
  ): WhisperModelInfo => ({
    id,
    label: id,
    sizeBytes: 1,
    downloaded: false,
    selected: false,
    downloading: false,
    progress: null,
    ...over,
  });

  test("start, progress, then sync clears it once the model is on disk", () => {
    let state = downloadsReducer(empty, { type: "start", id: NANO });
    expect(state[NANO]).toEqual({ status: "downloading", fraction: 0 });
    state = downloadsReducer(state, {
      type: "progress",
      id: NANO,
      fraction: 0.4,
    });
    expect(state[NANO]).toEqual({ status: "downloading", fraction: 0.4 });
    state = downloadsReducer(state, {
      type: "sync",
      models: [info(NANO, { downloaded: true })],
    });
    expect(state).toEqual({});
  });

  test("sync shows a download already under way, with its progress, or keeps what was shown when there is none yet", () => {
    let state = downloadsReducer(empty, {
      type: "sync",
      models: [
        info(TWO_B, { downloading: true, progress: 0.3 }),
        info(NANO, { downloading: true, progress: null }),
        info(PARAKEET),
      ],
    });
    expect(state).toEqual({
      [TWO_B]: { status: "downloading", fraction: 0.3 },
      [NANO]: { status: "downloading", fraction: 0 },
    });
    state = downloadsReducer(state, {
      type: "progress",
      id: NANO,
      fraction: 0.5,
    });
    state = downloadsReducer(state, {
      type: "sync",
      models: [info(NANO, { downloading: true, progress: null })],
    });
    expect(state[NANO]).toEqual({ status: "downloading", fraction: 0.5 });
  });

  test("a missed cancellation leaves a retryable row, not a permanent progress bar", () => {
    const running = downloadsReducer(empty, { type: "start", id: NANO });
    const stopped = downloadsReducer(running, { type: "sync", models: [info(NANO)] });
    expect(stopped[NANO]?.status).toBe("error");
    expect(downloadsReducer(stopped, { type: "start", id: NANO })[NANO]?.status).toBe("downloading");
  });

  test("sync leaves a failed row and a model that is neither on disk nor downloading alone", () => {
    const failed = downloadsReducer(empty, {
      type: "fail",
      id: PARAKEET,
      message: "Disk full",
    });
    expect(
      downloadsReducer(failed, { type: "sync", models: [info(PARAKEET)] }),
    ).toEqual(failed);
  });

  test("sync of a model on disk drops a failed row too", () => {
    const failed = downloadsReducer(empty, {
      type: "fail",
      id: PARAKEET,
      message: "Disk full",
    });
    expect(
      downloadsReducer(failed, {
        type: "sync",
        models: [info(PARAKEET, { downloaded: true })],
      }),
    ).toEqual({});
  });

  test("progress for a download started elsewhere shows it", () => {
    const state = downloadsReducer(empty, {
      type: "progress",
      id: TWO_B,
      fraction: 0.1,
    });
    expect(state[TWO_B]).toEqual({ status: "downloading", fraction: 0.1 });
  });

  test("a failure stays on its row until a new attempt shows progress", () => {
    let state = downloadsReducer(empty, { type: "start", id: PARAKEET });
    state = downloadsReducer(state, {
      type: "fail",
      id: PARAKEET,
      message: "Disk full",
    });
    expect(state[PARAKEET]).toEqual({ status: "error", message: "Disk full" });
    expect(
      downloadsReducer(state, { type: "progress", id: PARAKEET, fraction: 0.9 })[PARAKEET],
    ).toEqual({ status: "downloading", fraction: 0.9 });
    state = downloadsReducer(state, { type: "start", id: PARAKEET });
    expect(state[PARAKEET]).toEqual({ status: "downloading", fraction: 0 });
  });

  test("one model's download leaves the others alone", () => {
    let state = downloadsReducer(empty, { type: "start", id: PARAKEET });
    state = downloadsReducer(state, { type: "start", id: TWO_B });
    state = downloadsReducer(state, {
      type: "sync",
      models: [info(PARAKEET, { downloaded: true })],
    });
    expect(Object.keys(state)).toEqual([TWO_B]);
  });

  test("progress is clamped to 0..1", () => {
    const high = downloadsReducer(empty, { type: "progress", id: PARAKEET, fraction: 7 });
    const nan = downloadsReducer(empty, { type: "progress", id: PARAKEET, fraction: Number.NaN });
    expect(high[PARAKEET]).toEqual({ status: "downloading", fraction: 1 });
    expect(nan[PARAKEET]).toEqual({ status: "downloading", fraction: 0 });
  });
});

test("progressPercent rounds to a whole percent", () => {
  expect(progressPercent(0.404)).toBe(40);
  expect(progressPercent(0.996)).toBe(100);
  expect(progressPercent(-1)).toBe(0);
});

describe("the model picker's keyboard model", () => {
  const info = (
    id: WhisperModelInfo["id"],
    downloaded = false,
  ): WhisperModelInfo => ({
    id,
    label: id,
    sizeBytes: 1,
    downloaded,
    selected: false,
    downloading: false,
    progress: null,
  });
  const models = [
    info(APPLE, true),
    info(TWO_B),
    info(NANO, true),
    info(PARAKEET, true),
  ];

  test("partitionModels: radios are the downloaded models in order, the rest are available", () => {
    const { radios, available } = partitionModels(models, null);
    expect(radios.map((m) => m.id)).toEqual([APPLE, NANO, PARAKEET]);
    expect(available.map((m) => m.id)).toEqual([TWO_B]);
  });

  test("the tab stop is the checked radio, else the first radio, else nothing", () => {
    expect(partitionModels(models, NANO).tabStop).toBe(NANO);
    expect(partitionModels(models, null).tabStop).toBe(APPLE);
    // A selection that is not on disk checks nothing, so the first radio holds the tab stop.
    expect(partitionModels(models, TWO_B).tabStop).toBe(APPLE);
    expect(partitionModels(models.map((m) => ({ ...m, downloaded: false })), null).tabStop).toBeNull();
  });

  test("adjacentRadio moves among radios only and wraps both ways", () => {
    const { radios } = partitionModels(models, null);
    expect(adjacentRadio(radios, APPLE, 1)?.id).toBe(NANO);
    expect(adjacentRadio(radios, PARAKEET, 1)?.id).toBe(APPLE);
    expect(adjacentRadio(radios, APPLE, -1)?.id).toBe(PARAKEET);
    expect(adjacentRadio(radios, TWO_B, 1)).toBeNull();
    expect(adjacentRadio(radios, null, 1)).toBeNull();
    expect(adjacentRadio([], APPLE, 1)).toBeNull();
  });

  test("Get puts focus on the row's progress element", () => {
    expect(focusAfterGet(TWO_B)).toEqual({ id: TWO_B, to: "progress" });
  });

  test("a finished download moves focus to its radio only if focus was on its progress element", () => {
    expect(focusAfterSync(PARAKEET, models)).toEqual({ id: PARAKEET, to: "radio" });
    expect(focusAfterSync(null, models)).toBeNull();
    expect(focusAfterSync(TWO_B, models)).toBeNull();
  });

  test("a failed download moves focus to Retry only if focus was on that row's progress element", () => {
    expect(focusAfterFail(TWO_B, TWO_B)).toEqual({ id: TWO_B, to: "retry" });
    expect(focusAfterFail(NANO, TWO_B)).toBeNull();
    expect(focusAfterFail(null, TWO_B)).toBeNull();
  });

  test("newlyDownloaded names models that came onto disk since the last list, and nothing on the first", () => {
    const before = models;
    const after = models.map((m) => (m.id === TWO_B ? { ...m, downloaded: true } : m));
    expect(newlyDownloaded(before, after).map((m) => m.id)).toEqual([TWO_B]);
    expect(newlyDownloaded(null, after)).toEqual([]);
    expect(newlyDownloaded(after, after)).toEqual([]);
  });

  test("the announcement and the progress text", () => {
    expect(downloadedAnnouncement(["Cohere Transcribe 2.0 Nano"])).toBe("Cohere Transcribe 2.0 Nano downloaded");
    expect(downloadedAnnouncement(["A", "B"])).toBe("A and B downloaded");
    expect(progressText(0.4)).toBe("Downloading, 40%");
  });
});

describe("pickerModels", () => {
  const catalog = (): WhisperModelInfo[] =>
    LOCAL_DESKTOP_MODELS.map((m) => ({
      id: m.id,
      label: m.label,
      sizeBytes: m.sizeBytes,
      downloaded: false,
      selected: false,
      downloading: false,
      progress: null,
    }));

  test("returns every eligible model reported by the native catalog in order", () => {
    const offered = pickerModels(catalog(), null).map((m) => m.id);
    expect(offered).toEqual([APPLE, TWO_B, NANO, PARAKEET]);
  });
});
