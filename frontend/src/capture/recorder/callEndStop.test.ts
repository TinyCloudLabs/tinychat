// "Stop when a call ends" on the web side: the Mac's stop request says why, and the recorder's receipt says
// "Stopped when the call ended." for that stop only. The tile's own Stop, and an older Mac's `true`, say nothing.
import { describe, expect, test } from "bun:test";

import { initialRecorderState, recorderReducer, type RecorderEvent, type RecorderState } from "./recorderReducer";
import { CALL_ENDED_STOP_NOTICE, CALL_END_STOP_HINT, CALL_END_STOP_LABEL } from "./recorderCopy";
import { stopRequestNotice, watchStopRequests, type StopRequests } from "./stopShortcut";

const run = (events: RecorderEvent[], from: RecorderState = initialRecorderState) => events.reduce(recorderReducer, from);
const STARTED: RecorderEvent = { type: "STARTED", id: "rec-1", startedAt: 1000, maxDurationMs: 3_600_000, elapsedAt: 0 };
const recording = () => run([{ type: "START_REQUESTED" }, STARTED]);

describe("the copy", () => {
  test("generic: no meeting, participant or app named", () => {
    expect(CALL_ENDED_STOP_NOTICE).toBe("Stopped when the call ended.");
    expect(CALL_END_STOP_LABEL).toBe("Stop when a call ends");
    expect(CALL_END_STOP_HINT).toBe("Stops recording shortly after your call ends, with a 20-second chance to keep going.");
  });
});

describe("the receipt's notice", () => {
  test("a stop with a notice keeps it through the save, as the limit's does", () => {
    const stopping = recorderReducer(recording(), { type: "STOP_REQUESTED", at: 5_000, notice: CALL_ENDED_STOP_NOTICE });
    expect(stopping).toMatchObject({ phase: "stopping", limitNotice: CALL_ENDED_STOP_NOTICE, limitStopMs: null });
    const saved = run([{ type: "SAVE_PROGRESS", percent: null }, { type: "SAVED", id: "rec-1", durationMs: 5_000, at: 6_000 }], stopping);
    expect(saved).toMatchObject({ phase: "idle", outcome: "saved", limitNotice: CALL_ENDED_STOP_NOTICE });
    // The next recording clears it.
    expect(recorderReducer(saved, { type: "START_REQUESTED" }).limitNotice).toBeNull();
  });

  test("the user's own Stop leaves no notice", () => {
    expect(recorderReducer(recording(), { type: "STOP_REQUESTED", at: 5_000 }).limitNotice).toBeNull();
  });

  test("only a call_ended claim has one", () => {
    expect(stopRequestNotice("call_ended")).toBe(CALL_ENDED_STOP_NOTICE);
    for (const claimed of ["tile", true, 1, "other"]) expect(stopRequestNotice(claimed)).toBeUndefined();
  });
});

function requests(answers: unknown[]) {
  let handler: (() => void) | null = null;
  const stopRequests: StopRequests = {
    async subscribe(next) {
      handler = next;
      return () => { handler = null; };
    },
    async take() {
      return answers.shift() ?? null;
    },
  };
  return { stopRequests, fire: () => handler?.() };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("a claimed stop request", () => {
  test("call_ended stops with the notice; the tile's Stop and an older Mac's true stop without one", async () => {
    const stops: unknown[] = [];
    const { stopRequests, fire } = requests([null, "call_ended", "tile", true, null]);
    const unwatch = watchStopRequests(stopRequests, () => ({ recording: true, stop: (options) => stops.push(options) }));
    await flush();
    for (let i = 0; i < 4; i++) {
      fire();
      await flush();
    }
    unwatch();
    expect(stops).toEqual([{ notice: CALL_ENDED_STOP_NOTICE }, undefined, undefined]);
  });

  test("nothing is stopped when no recording is live or paused", async () => {
    const stops: unknown[] = [];
    const { stopRequests } = requests(["call_ended"]);
    const unwatch = watchStopRequests(stopRequests, () => ({ recording: false, stop: (options) => stops.push(options) }));
    await flush();
    unwatch();
    expect(stops).toEqual([]);
  });
});
