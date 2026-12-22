import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import { StaticRecorderProvider, type RecorderValue } from "../../RecorderProvider";
import {
  beginLiveStart,
  clearLiveStart,
  endLiveStart,
  useLiveStartDriver,
  useLiveStartStage,
  type LiveStartStage,
} from "./liveStart";

const LIVE = { state: "recording", reason: null } as const;
const PAUSED = { state: "paused", reason: "user" } as const;

let restore: () => void;
let root: Root;
let calls: string[];
let value: RecorderValue;
let stage: LiveStartStage | null;

beforeEach(() => {
  restore = installDom();
  root = createRoot(document.createElement("div"));
  calls = [];
  value = {
    phase: "recording",
    recordingId: "1",
    mic: LIVE,
    controlPending: null,
    pause: () => void calls.push("pause"),
    resume: () => void calls.push("resume"),
  } as unknown as RecorderValue;
});
afterEach(async () => {
  await act(async () => root.unmount());
  clearLiveStart();
  restore();
});

// The owner that stays mounted; no note view is on screen at any point here.
function Owner() {
  useLiveStartDriver();
  stage = useLiveStartStage("1");
  return null;
}
const now = (patch: Partial<RecorderValue> = {}) => {
  value = { ...value, ...patch };
  return act(async () =>
    root.render(<StaticRecorderProvider value={value}><Owner /></StaticRecorderProvider>));
};
const begin = () => act(async () => beginLiveStart(value));
const wait = (ms: number) => act(async () => void (await Bun.sleep(ms)));

describe("starting the live transcript in a running recording", () => {
  test("pauses, waits for the paused state, and only then resumes", async () => {
    await now();
    await begin();
    expect(calls).toEqual(["pause"]);
    await now({ controlPending: "pause" });
    // A long recording takes a while to pause; the microphone may read as paused before the pause is answered.
    await wait(650);
    await now({ mic: PAUSED });
    expect(calls).toEqual(["pause"]);
    expect(stage).toBe("pausing");
    await now({ controlPending: null });
    expect(calls).toEqual(["pause", "resume"]);
    expect(stage).toBe("resuming");
    await now({ controlPending: "resume" });
    await now({ controlPending: null, mic: LIVE });
    expect(stage).toBe("waiting");
    await act(async () => endLiveStart());
    expect(stage).toBeNull();
    expect(calls).toEqual(["pause", "resume"]);
  });

  test("a second click changes nothing", async () => {
    await now();
    await begin();
    await begin();
    await now({ controlPending: "pause" });
    await begin();
    expect(calls).toEqual(["pause"]);
  });

  test.each([
    ["stopped", { phase: "stopping", controlPending: null }],
    ["discarded", { phase: "discarding", controlPending: null }],
    ["replaced by another", { recordingId: "2", mic: PAUSED, controlPending: null }],
  ] as [string, Partial<RecorderValue>][])("a recording %s in between is left alone", async (_, change) => {
    await now();
    await begin();
    await now({ controlPending: "pause" });
    await now(change);
    await now({ phase: "recording", recordingId: "1", mic: PAUSED });
    expect(calls).toEqual(["pause"]);
    expect(stage).toBeNull();
  });

  test("a pause that fails ends it, so a later pause by the user stays paused", async () => {
    await now();
    await begin();
    await now({ controlPending: "pause" });
    await now({ controlPending: null, error: "Could not pause" });
    await wait(600);
    expect(stage).toBeNull();
    await now({ mic: PAUSED });
    expect(calls).toEqual(["pause"]);
  });

  test("a microphone that needs the user instead of pausing ends it", async () => {
    await now();
    await begin();
    await now({ mic: { state: "needs_user", reason: "status_unknown" } });
    expect(calls).toEqual(["pause"]);
    expect(stage).toBeNull();
  });

  test("a resume that fails is not repeated: the recorder's own Resume takes over", async () => {
    await now({ mic: PAUSED });
    await begin();
    expect(calls).toEqual(["resume"]);
    await now({ controlPending: "resume" });
    await now({ controlPending: null, mic: { state: "needs_user", reason: "resume_blocked" }, error: "Could not resume" });
    await wait(600);
    expect(stage).toBeNull();
    expect(calls).toEqual(["resume"]);
  });

  test("nothing starts while another pause or resume is under way, or with no recording", async () => {
    await now({ controlPending: "pause" });
    await begin();
    await now({ controlPending: null, phase: "stopping" });
    await begin();
    await now({ phase: "idle", recordingId: null });
    await begin();
    expect(calls).toEqual([]);
    expect(stage).toBeNull();
  });

  test("a live transcript that never reports itself is said to have failed, and can be tried again", async () => {
    await now({ mic: PAUSED });
    await begin();
    await now({ mic: LIVE });
    await wait(5100);
    expect(stage).toBe("failed");
    await begin();
    expect(stage).toBe("pausing");
    expect(calls).toEqual(["resume", "pause"]);
  }, 10_000);
});
