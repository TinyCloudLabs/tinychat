import { describe, expect, spyOn, test } from "bun:test";
import type {
  MicState,
  MicStateReason,
} from "@/lib/voiceNotes/nativeVoiceNotes";
import { clockTime } from "../recorderCopy";
import { initialRecorderState, type RecorderState } from "../recorderReducer";
import { FINAL_COPY } from "./finalCopy";
import { selectRecorderView, type RecorderViewInput } from "./recorderView";

const input: RecorderViewInput = {
  nowMs: 20_000,
  elapsedMs: 30_000,
  inputName: null,
  silencedSinceMs: null,
  isDevelopmentOrTest: true,
};
const base: RecorderState = {
  ...initialRecorderState,
  phase: "recording",
  recordingId: "recording-id",
};

function recordingView(
  state: MicState,
  reason: MicStateReason,
  overrides: Partial<RecorderViewInput> = {},
) {
  return selectRecorderView(
    { ...base, mic: { state, reason } },
    { ...input, ...overrides },
  );
}

describe("selectRecorderView: native interrupted reasons", () => {
  test.each([
    ["call", "Resumes when the call ends"],
    ["stalled", "The microphone stopped sending sound. Reconnecting…"],
    ["interruption", "Paused by a call or Siri. Resumes when it ends."],
    [
      "route_change",
      "The microphone input changed. Waiting for capture to recover.",
    ],
    [
      "media_services_reset",
      "Audio services restarted. Waiting for capture to recover.",
    ],
    [
      "read_error",
      "The microphone could not be read. Waiting for capture to recover.",
    ],
    ["app_suspended", "Recording was interrupted while the app was inactive."],
  ] as const)("interrupted/%s", (reason, statusLine) => {
    expect(recordingView("interrupted", reason)).toMatchObject({
      ring: "still",
      flat: false,
      pill: { label: "Interrupted", dot: "hollow" },
      statusLine,
      tapRingAction: null,
      controls: {
        pause: false,
        resume: false,
        stop: true,
        discard: true,
        busy: false,
        openSettings: false,
      },
    });
  });

  test.each([
    "os_silenced",
    "no_signal",
    "input_muted",
    "user",
    "writer_stalled",
    "resume_blocked",
    "mic_unavailable",
    "resume_not_allowed",
    "pause_timeout",
    "max_duration",
    "disk_full",
    "write_failed",
    "permission_revoked",
  ] as const)(
    "throws for interrupted/%s, which native does not emit",
    (reason) => {
      expect(() => recordingView("interrupted", reason)).toThrow(
        `Unexpected recorder mic combination: interrupted/${reason}`,
      );
    },
  );
});

describe("selectRecorderView: needs_user reason decisions", () => {
  test.each([
    [
      "resume_blocked",
      "The microphone could not resume because the audio session is blocked.",
      "still-resumable",
      "Tap to try again",
      true,
      true,
      false,
    ],
    [
      "mic_unavailable",
      "The microphone is unavailable. Choose another input or reconnect it.",
      "still-resumable",
      "Tap to try again",
      true,
      true,
      false,
    ],
    [
      "stalled",
      "The microphone stopped sending sound.",
      "still-resumable",
      "Tap to resume",
      true,
      true,
      false,
    ],
    [
      "resume_not_allowed",
      null,
      "still-resumable",
      "Tap to resume",
      true,
      true,
      false,
    ],
    [
      "write_failed",
      "Stop and save what's recorded.",
      "still",
      "Interrupted",
      false,
      true,
      false,
    ],
    [
      "permission_revoked",
      "Microphone permission was revoked. Open Settings to allow access.",
      "still",
      "Microphone off",
      false,
      true,
      true,
    ],
    [
      "unsafe_sessions_folder",
      "Recording is blocked by an unsafe entry in the vault sessions folder. Remove unexpected links or files there, then try again.",
      "still",
      "Interrupted",
      false,
      true,
      false,
    ],
    [
      "session_exists",
      "This recording session already exists. Discard this attempt and start a new recording.",
      "still",
      "Interrupted",
      false,
      true,
      false,
    ],
  ] as const)(
    "needs_user/%s",
    (reason, statusLine, ring, label, resume, stop, openSettings) => {
      expect(recordingView("needs_user", reason)).toMatchObject({
        ring,
        flat: false,
        pill: { label, dot: "hollow" },
        statusLine,
        tapRingAction: resume ? "resume" : null,
        controls: {
          pause: false,
          resume,
          stop,
          discard: true,
          busy: false,
          openSettings,
        },
        micDenied: openSettings,
      });
    },
  );

  test.each([
    null,
    "os_silenced",
    "no_signal",
    "input_muted",
    "call",
    "interruption",
    "route_change",
    "media_services_reset",
    "read_error",
    "app_suspended",
    "pause_timeout",
    "max_duration",
    "disk_full",
  ] as const)("throws for unsupported needs_user/%s", (reason) => {
    expect(() => recordingView("needs_user", reason)).toThrow(
      `Unexpected recorder mic combination: needs_user/${String(reason)}`,
    );
  });

  test.each([
    ["writer_stalled", FINAL_COPY.writerStalled("Stop")],
    ["source_still_running", FINAL_COPY.sourceStillRunning("Stop")],
    ["source_unusable", FINAL_COPY.sourceUnusable("Stop")],
  ] as const)("needs_user/%s offers retry and Stop", (reason, statusLine) => {
    expect(recordingView("needs_user", reason)).toMatchObject({
      ring: "still-resumable",
      statusLine,
      tapRingAction: "resume",
      emphasis: "stop",
      controls: { stop: true, resume: true },
    });
  });

  test("desktop stalled recovery names the Done action", () => {
    expect(recordingView("needs_user", "writer_stalled", { device: "mac" })).toMatchObject({
      statusLine: FINAL_COPY.writerStalled("Done"),
      emphasis: "stop",
      controls: { stop: true, resume: true },
    });
  });

  test("needs_user/status_unknown offers a retry", () => {
    expect(recordingView("needs_user", "status_unknown")).toMatchObject({
      ring: "still-resumable",
      statusLine: FINAL_COPY.statusUnknown,
      tapRingAction: "resume",
      controls: { resume: true },
    });
  });
  test.each([
    ["snapshot_unavailable", FINAL_COPY.snapshotUnavailable("Done")],
    ["snapshot_empty", FINAL_COPY.snapshotEmpty("Done")],
  ] as const)("needs_user/%s offers snapshot retry and Stop without Resume", (reason, statusLine) => {
    expect(recordingView("needs_user", reason, { device: "mac" })).toMatchObject({
      ring: "still",
      statusLine,
      tapRingAction: "stop",
      emphasis: "stop",
      controls: { stop: true, resume: false },
    });
  });
  test("snapshot_empty maps Done to a terminal discard", () => {
    expect(recordingView("needs_user", "snapshot_empty", { device: "mac" })).toMatchObject({
      statusLine: "Nothing was recorded. Try again to check, or use Done to close without saving.",
      doneAction: "discard",
      tapRingAction: "stop",
    });
  });

});

describe("selectRecorderView: idle reason decisions", () => {
  test.each([
    ["max_duration", "Saving at the limit…", "Finishing…", true, false, false],
    [null, null, "Finishing…", true, false, false],
    [
      "disk_full",
      "Saving the audio captured before storage ran out…",
      "Finishing…",
      true,
      false,
      false,
    ],
    [
      "write_failed",
      "The recording could not be saved.",
      "Interrupted",
      false,
      false,
      true,
    ],
    [
      "permission_revoked",
      "Microphone permission was revoked. Open Settings to allow access.",
      "Microphone off",
      false,
      true,
      true,
    ],
  ] as const)(
    "idle/%s while phase is recording",
    (reason, statusLine, label, busy, openSettings, stop) => {
      expect(recordingView("idle", reason)).toMatchObject({
        ring: "idle",
        flat: false,
        pill: { label, dot: "hollow" },
        statusLine,
        tapRingAction: null,
        controls: {
          pause: false,
          resume: false,
          stop,
          discard: !busy,
          busy,
          openSettings,
        },
        micDenied: openSettings,
      });
    },
  );

  test.each([
    "os_silenced",
    "no_signal",
    "input_muted",
    "call",
    "interruption",
    "route_change",
    "media_services_reset",
    "read_error",
    "stalled",
    "app_suspended",
    "writer_stalled",
    "resume_blocked",
    "resume_not_allowed",
    "mic_unavailable",
    "pause_timeout",
  ] as const)("logs/throws for unsupported idle/%s", (reason) => {
    expect(() => recordingView("idle", reason)).toThrow(
      `Unexpected recorder mic combination: idle/${reason}`,
    );
  });
});

describe("selectRecorderView: live, paused and transient phases", () => {
  test("recording read_error uses the interrupted read-error presentation", () => {
    expect(recordingView("recording", "read_error")).toMatchObject({
      ring: "still",
      flat: false,
      pill: { label: "Interrupted", dot: "hollow" },
      statusLine:
        "The microphone could not be read. Waiting for capture to recover.",
      emphasis: null,
    });
  });

  test("recording write_failed uses the stop-and-save presentation", () => {
    expect(recordingView("recording", "write_failed")).toMatchObject({
      ring: "still",
      statusLine: "Stop and save what's recorded.",
      controls: { resume: false, stop: true },
      emphasis: "stop",
    });
  });

  test("raw Android reasons throw as contract violations in dev", () => {
    const consoleError = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const reason of [
        "read_failed:9",
        "write_failed: disk unavailable",
      ]) {
        expect(() =>
          recordingView("recording", reason as MicStateReason, {
            isDevelopmentOrTest: true,
          }),
        ).toThrow(`Unexpected recorder mic combination: recording/${reason}`);
      }
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  test("production logs impossible combinations and returns generic copy", () => {
    const consoleError = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        recordingView("recording", "call", {
          isDevelopmentOrTest: false,
        }),
      ).toMatchObject({
        ring: "still",
        statusLine: "The microphone state is unexpected. Check the recording.",
        emphasis: null,
      });
      expect(
        recordingView("recording", "read_failed:9" as MicStateReason, {
          isDevelopmentOrTest: false,
        }),
      ).toMatchObject({
        ring: "still",
        statusLine: "The microphone state is unexpected. Check the recording.",
      });
      expect(consoleError).toHaveBeenCalledWith(
        "Unexpected recorder mic combination: recording/call",
        { state: "recording", reason: "call" },
      );
      expect(consoleError).toHaveBeenCalledWith(
        "Unexpected recorder mic combination: recording/read_failed:9",
        { state: "recording", reason: "read_failed:9" },
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  test("idle/user after user Stop or Discard uses the saving view", () => {
    expect(recordingView("idle", "user")).toMatchObject({
      ring: "idle",
      pill: { label: "Finishing…", dot: "hollow" },
      statusLine: null,
      controls: { busy: true, stop: false, discard: false },
    });
  });

  test("recording and writer_stalled remain live; no_signal is flat", () => {
    expect(recordingView("recording", null)).toMatchObject({
      ring: "live",
      flat: false,
      pill: { label: "Listening", dot: "red" },
      statusLine: null,
    });
    expect(recordingView("recording", "writer_stalled")).toMatchObject({
      ring: "live",
      flat: false,
      pill: { label: "Listening", dot: "red" },
      statusLine: null,
    });
    expect(
      recordingView("recording", "no_signal", {
        nowMs: 5_000,
        silencedSinceMs: 0,
        inputName: null,
      }),
    ).toMatchObject({
      ring: "live",
      flat: true,
      statusLine: "No sound from the microphone",
    });
  });

  test.each(["os_silenced", "input_muted"] as const)(
    "silenced/%s stays live, red and flat",
    (reason) => {
      expect(
        recordingView("silenced", reason, {
          nowMs: 5_000,
          silencedSinceMs: 0,
          inputName: "AirPods",
        }),
      ).toMatchObject({
        ring: "live",
        flat: true,
        pill: { label: "Listening", dot: "red" },
        statusLine: "No sound from AirPods",
      });
    },
  );

  test("paused/user is the only breathing treatment and remains resumable", () => {
    expect(recordingView("paused", "user")).toMatchObject({
      ring: "paused",
      flat: false,
      pill: { label: "Resting · tap to continue", dot: "filled-grey" },
      controls: { pause: false, resume: true, stop: true, discard: true },
      tapRingAction: "resume",
    });
  });

  test.each([
    ["starting", "Starting…", true],
    ["stopping", "Finishing…", true],
    ["saving", "Finishing…", true],
    ["discarding", "Discarding…", true],
  ] as const)("phase %s disables controls", (phase, label, busy) => {
    const view = selectRecorderView({ ...base, phase }, input);
    expect(view).toMatchObject({
      ring: "idle",
      flat: false,
      pill: { label, dot: "hollow" },
      controls: {
        pause: false,
        resume: false,
        stop: false,
        discard: false,
        busy,
        openSettings: false,
      },
    });
  });

  test("finishing names the local save on each device", () => {
    const copy = (["phone", "mac"] as const).map((device) => {
      const view = selectRecorderView({ ...base, phase: "stopping" }, { ...input, device });
      return { pill: view.pill.label, status: view.statusLine };
    });
    expect(copy).toMatchInlineSnapshot(`
      [
        {
          "pill": "Finishing…",
          "status": "Saving on this phone…",
        },
        {
          "pill": "Finishing…",
          "status": "Saving on this Mac…",
        },
      ]
    `);
  });

  test("mic denial and phase-idle permission revocation open Settings", () => {
    expect(
      selectRecorderView(
        { ...initialRecorderState, permissionDenied: true },
        input,
      ),
    ).toMatchObject({
      ring: "idle",
      pill: { label: "Microphone off", dot: "hollow" },
      statusLine: FINAL_COPY.denied,
      micDenied: true,
      controls: { openSettings: true },
    });
  });

  test("pending pause and resume disable their respective controls", () => {
    expect(
      selectRecorderView({ ...base, controlPending: "pause" }, input).controls
        .pause,
    ).toBe(false);
    expect(
      selectRecorderView(
        {
          ...base,
          mic: { state: "paused", reason: "user" },
          controlPending: "resume",
        },
        input,
      ).controls.resume,
    ).toBe(false);
  });
});

describe("selectRecorderView: elapsed time and limit", () => {
  const NOW = new Date(2026, 9, 17, 9, 15, 0).getTime();
  const autoBase: RecorderState = { ...base, autoStop: true, maxDurationMs: 3 * 60 * 60 * 1000 };

  test("from the first second of a recording, the view says when the limit stops it", () => {
    const oneHour = { ...autoBase, maxDurationMs: 60 * 60 * 1000 };
    expect(selectRecorderView(oneHour, { ...input, nowMs: NOW, elapsedMs: 0 }).timer).toEqual({
      text: "0:00",
      countdown: { text: `Stops at ${clockTime(NOW + 60 * 60 * 1000)}`, remainingMs: 60 * 60 * 1000, remainingText: "1:00:00" },
    });
    // Ten recorded minutes later the stop time is the same clock time.
    expect(selectRecorderView(oneHour, { ...input, nowMs: NOW + 10 * 60_000, elapsedMs: 10 * 60_000 }).timer.countdown?.text)
      .toBe(`Stops at ${clockTime(NOW + 60 * 60 * 1000)}`);
    // 3-hour limit option.
    expect(selectRecorderView(autoBase, { ...input, nowMs: NOW, elapsedMs: 0 }).timer.countdown?.text)
      .toBe(`Stops at ${clockTime(NOW + 3 * 60 * 60 * 1000)}`);
  });

  test("while recording, the stop time comes from the native checkpoint, so the view's tick never moves it", () => {
    // The limit falls 300 ms before a minute boundary: a stop time from "now" plus the ticked remainder would flip a minute.
    const at = NOW - 300;
    const checkpointed = { ...autoBase, maxDurationMs: 60 * 60 * 1000, elapsedMs: 10 * 60_000, elapsedAt: at };
    const stop = `Stops at ${clockTime(at + 50 * 60_000)}`;
    for (const lag of [0, 499]) {
      expect(selectRecorderView(checkpointed, { ...input, nowMs: at + 30_000 + lag, elapsedMs: 10 * 60_000 + 30_000 }).timer.countdown?.text).toBe(stop);
    }
  });

  test("time spent paused moves the stop time later", () => {
    const paused = { ...autoBase, maxDurationMs: 60 * 60 * 1000, mic: { state: "paused" as const, reason: "user" as const } };
    expect(selectRecorderView(paused, { ...input, nowMs: NOW + 20 * 60_000, elapsedMs: 10 * 60_000 }).timer.countdown?.text)
      .toBe(`Stops at ${clockTime(NOW + 70 * 60_000)}`);
  });

  test("only a live recording has a stop time", () => {
    for (const phase of ["idle", "starting", "stopping", "saving", "discarding"] as const) {
      expect(selectRecorderView({ ...autoBase, phase }, { ...input, elapsedMs: 0 }).timer.countdown).toBeUndefined();
    }
  });

  test("uses elapsedMs, never audioMs, and clamps remaining time", () => {
    expect(selectRecorderView({ ...autoBase, audioMs: 10_799_000 }, { ...input, elapsedMs: 10_000 }).timer.text).toBe("0:10");
    expect(selectRecorderView({ ...autoBase, maxDurationMs: 60 * 60 * 1000 }, { ...input, nowMs: NOW, elapsedMs: 61 * 60 * 1000 }).timer.countdown)
      .toEqual({ text: `Stops at ${clockTime(NOW)}`, remainingMs: 0, remainingText: "0:00" });
  });
});
