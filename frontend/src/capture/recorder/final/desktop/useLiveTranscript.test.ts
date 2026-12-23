import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  applyLiveTranscriptEvent,
  EMPTY_LIVE_TRANSCRIPT,
  formatLiveTranscriptCopy,
  formatTranscriptTimestamp,
  finishedRowText,
  isTauriRuntime,
  liveTranscriptRows,
  LIVE_TRANSCRIPT_EVENT,
  speakerLabelForChannel,
  useLiveTranscript,
  type LivePartial,
  type LiveSegment,
  type LiveTranscriptEventPayload,
  type LiveTranscriptSnapshot,
  type LiveTranscriptTransport,
} from "./useLiveTranscript";

function createFakeTransport() {
  const listeners = new Set<
    (event: { payload: LiveTranscriptEventPayload }) => void
  >();
  const pendingResolvers: Array<(snap: LiveTranscriptSnapshot) => void> = [];
  let invokeCalls = 0;

  const transport: LiveTranscriptTransport = {
    async listen(event, handler) {
      expect(event).toBe(LIVE_TRANSCRIPT_EVENT);
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
    invoke<T>() {
      invokeCalls += 1;
      return new Promise<T>((resolve) => {
        pendingResolvers.push(resolve as (snap: LiveTranscriptSnapshot) => void);
      });
    },
  };

  return {
    transport,
    emit(payload: LiveTranscriptEventPayload) {
      for (const handler of listeners) {
        handler({ payload });
      }
    },
    resolveNextInvoke(snapshot: LiveTranscriptSnapshot) {
      const resolve = pendingResolvers.shift();
      if (!resolve) throw new Error("No pending invoke call to resolve");
      resolve(snapshot);
    },
    pendingInvokeCount: () => pendingResolvers.length,
    invokeCallCount: () => invokeCalls,
    listenerCount: () => listeners.size,
  };
}

function flushMicrotasks() {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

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

  const seg = (
    id: string,
    startMs: number,
    endMs: number,
    text = id,
    over: Partial<LiveSegment> = {},
  ): LiveSegment => ({ id, channel: "mic", startMs, endMs, text, ...over });
  const shape = (segments: LiveSegment[], partials: LivePartial[] = []) =>
    liveTranscriptRows({ segments, partials }).map((row) => [
      row.channel,
      row.startMs,
      finishedRowText(row),
      row.liveText,
    ]);

  test("a 20 second sentence without a pause is one line, finished and live", () => {
    const cuts = [
      seg("a", 0, 12_000, "We looked at the numbers"),
      seg("b", 12_000, 20_000, "from the last quarter."),
    ];
    const next = seg("c", 20_450, 22_000, "Next point.");
    expect(shape([...cuts, next])).toEqual([
      ["mic", 0, "We looked at the numbers from the last quarter.", null],
      ["mic", 20_450, "Next point.", null],
    ]);
    const tail: LivePartial = { channel: "mic", startMs: 12_000, endMs: 14_000, text: "from the" };
    expect(shape(cuts.slice(0, 1), [tail])).toEqual([
      ["mic", 0, "We looked at the numbers", "from the"],
    ]);
    expect(
      formatLiveTranscriptCopy({ ...EMPTY_LIVE_TRANSCRIPT, segments: [...cuts, next], partials: [] }),
    ).toBe("0:00  Me: We looked at the numbers from the last quarter.\n0:20  Me: Next point.");
    expect(
      formatLiveTranscriptCopy({ ...EMPTY_LIVE_TRANSCRIPT, segments: cuts.slice(0, 1), partials: [tail] }),
    ).toBe("0:00  Me: We looked at the numbers from the");
  });

  test("no word leaves the line when a long sentence is cut", () => {
    const page = { recordingId: "rec-1", status: "live", provider: null, reason: null } as const;
    const before: LiveTranscriptSnapshot = {
      ...page,
      segments: [],
      partials: [{ channel: "mic", startMs: 0, endMs: 15_800, text: "the main reason why I think" }],
    };
    const after = applyLiveTranscriptEvent(before, {
      kind: "snapshot",
      ...page,
      segments: [seg("a", 0, 15_000, "The main reason why")],
      partials: [{ channel: "mic", startMs: 15_000, endMs: 15_800, text: "I think" }],
    });
    expect(shape(before.segments, before.partials)).toEqual([
      ["mic", 0, "", "the main reason why I think"],
    ]);
    expect(shape(after.segments, after.partials)).toEqual([
      ["mic", 0, "The main reason why", "I think"],
    ]);
  });

  test("a gap of 100 ms, another speaker and Resume start a new line", () => {
    expect(shape([seg("a", 0, 1_000), seg("b", 1_099, 2_000), seg("c", 2_100, 3_000)])).toEqual([
      ["mic", 0, "a b", null],
      ["mic", 2_100, "c", null],
    ]);
    expect(shape([seg("a", 0, 1_000), seg("b", 1_000, 2_000, "b", { channel: "remote" })])).toHaveLength(2);
    expect(shape([seg("a", 0, 1_000, "a", { take: 0 }), seg("b", 1_000, 2_000, "b", { take: 1 })])).toHaveLength(2);
    expect(
      shape([seg("a", 0, 1_000, "a", { take: 0 })], [{ channel: "mic", take: 1, startMs: 1_000, endMs: 2_000, text: "b" }]),
    ).toEqual([
      ["mic", 0, "a", null],
      ["mic", 1_000, "", "b"],
    ]);
  });

  test("lines are in the order they started, finished or not", () => {
    expect(
      shape(
        [seg("early", 0, 1_000), seg("late", 5_000, 6_000, "late", { channel: "remote" })],
        [{ channel: "mic", startMs: 3_000, endMs: 7_000, text: "still talking" }],
      ),
    ).toEqual([
      ["mic", 0, "early", null],
      ["mic", 3_000, "", "still talking"],
      ["remote", 5_000, "late", null],
    ]);
    // An interjection does not cut the sentence it falls into.
    expect(
      shape([
        seg("a", 0, 12_000),
        seg("yes", 6_000, 6_500, "yes", { channel: "remote" }),
        seg("b", 12_000, 20_000),
      ]),
    ).toEqual([
      ["mic", 0, "a b", null],
      ["remote", 6_000, "yes", null],
    ]);
  });

  test("live words make way for their finished text at once", () => {
    const stale: LivePartial = { channel: "mic", startMs: 1_000, endMs: 3_200, text: "hello wor" };
    expect(shape([seg("a", 1_000, 3_000, "Hello world.")], [stale])).toEqual([
      ["mic", 1_000, "Hello world.", null],
    ]);
    expect(shape([seg("a", 1_000, 3_000, "Hi.", { channel: "remote" })], [stale])).toHaveLength(2);
  });

  test("Chinese and Japanese pieces join without a space", () => {
    expect(shape([seg("a", 0, 1_000, "我们看了"), seg("b", 1_000, 2_000, "上个季度")])).toEqual([
      ["mic", 0, "我们看了上个季度", null],
    ]);
    expect(shape([seg("a", 0, 1_000, "이것은"), seg("b", 1_000, 2_000, "문장이다")])).toEqual([
      ["mic", 0, "이것은 문장이다", null],
    ]);
  });

  test("isTauriRuntime returns false when __TAURI_INTERNALS__ is absent", () => {
    expect(isTauriRuntime()).toBe(false);
  });

  test("applyLiveTranscriptEvent preserves segments reference on partials and merges segmentDelta", () => {
    const initial: LiveTranscriptSnapshot = {
      seq: 1,
      recordingId: "rec-1",
      status: "live",
      provider: "Apple Speech",
      reason: null,
      segments: [
        {
          id: "seg-1:0:w:1",
          channel: "mic",
          startMs: 1_000,
          endMs: 2_000,
          text: "First line",
        },
      ],
      partials: [],
    };

    const withPartials = applyLiveTranscriptEvent(initial, {
      kind: "partials",
      seq: 2,
      recordingId: "rec-1",
      status: "live",
      provider: "Apple Speech",
      reason: null,
      partials: [
        {
          channel: "remote",
          startMs: 2_500,
          endMs: 2_900,
          text: "draft",
        },
      ],
    });
    expect(withPartials.segments).toBe(initial.segments);
    expect(withPartials.partials).toEqual([
      { channel: "remote", startMs: 2_500, endMs: 2_900, text: "draft" },
    ]);

    const withDelta = applyLiveTranscriptEvent(withPartials, {
      kind: "segmentDelta",
      seq: 3,
      recordingId: "rec-1",
      status: "live",
      provider: "Apple Speech",
      reason: null,
      upserts: [
        {
          id: "seg-1:1:w:2",
          channel: "remote",
          startMs: 500,
          endMs: 900,
          text: "Earlier remote",
        },
        {
          id: "seg-1:0:w:1",
          channel: "mic",
          startMs: 1_000,
          endMs: 2_100,
          text: "First line updated",
        },
      ],
      removedIds: [],
    });
    expect(withDelta.segments.map((s) => s.id)).toEqual([
      "seg-1:1:w:2",
      "seg-1:0:w:1",
    ]);
    expect(withDelta.segments[1]?.text).toBe("First line updated");
    expect(withDelta.partials).toBe(withPartials.partials);

    const afterRemove = applyLiveTranscriptEvent(withDelta, {
      kind: "segmentDelta",
      seq: 4,
      recordingId: "rec-1",
      status: "live",
      provider: "Apple Speech",
      reason: null,
      upserts: [],
      removedIds: ["seg-1:1:w:2"],
    });
    expect(afterRemove.segments.map((s) => s.id)).toEqual(["seg-1:0:w:1"]);
  });
});

describe("useLiveTranscript hook", () => {
  let savedWindow: unknown;
  let savedAct: unknown;

  beforeEach(() => {
    savedWindow = (globalThis as { window?: unknown }).window;
    savedAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as { window?: unknown }).window = {
      setTimeout,
      clearTimeout,
      event: undefined,
      HTMLIFrameElement: class {},
    };
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = savedWindow;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      savedAct as boolean | undefined;
  });

  const container = () =>
    ({
      nodeType: 1,
      nodeName: "DIV",
      tagName: "DIV",
      ownerDocument: null,
      textContent: "",
      addEventListener() {},
      removeEventListener() {},
    }) as unknown as HTMLElement;

  async function mount(
    recordingId: string | null,
    active: boolean,
    transport: LiveTranscriptTransport,
  ) {
    const seen: LiveTranscriptSnapshot[] = [];
    function Probe(props: { recordingId: string | null; active: boolean }) {
      const value = useLiveTranscript({
        recordingId: props.recordingId,
        active: props.active,
        transport,
      });
      seen.push(value);
      return null;
    }
    const root = createRoot(container());
    await act(async () => {
      root.render(createElement(Probe, { recordingId, active }));
      await flushMicrotasks();
    });
    return {
      seen,
      async rerender(nextRecordingId: string | null, nextActive: boolean) {
        await act(async () => {
          root.render(
            createElement(Probe, {
              recordingId: nextRecordingId,
              active: nextActive,
            }),
          );
          await flushMicrotasks();
        });
      },
      unmount: () =>
        act(async () => {
          root.unmount();
        }),
    };
  }

  test("streamed snapshot arriving before invoke resolves is not overwritten by stale invoke (sequenced and unsequenced)", async () => {
    const fakeSeq = createFakeTransport();
    const mountedSeq = await mount("rec-1", true, fakeSeq.transport);
    expect(fakeSeq.pendingInvokeCount()).toBe(1);

    await act(async () => {
      fakeSeq.emit({
        kind: "snapshot",
        seq: 3,
        recordingId: "rec-1",
        status: "live",
        provider: "Apple Speech",
        reason: null,
        segments: [
          {
            id: "seg-1:0:w:1",
            channel: "mic",
            startMs: 100,
            endMs: 400,
            text: "Fresh event",
          },
        ],
        partials: [],
      });
    });
    expect(mountedSeq.seen.at(-1)?.segments[0]?.text).toBe("Fresh event");

    await act(async () => {
      fakeSeq.resolveNextInvoke({
        seq: 1,
        recordingId: "rec-1",
        status: "starting",
        provider: "Apple Speech",
        reason: null,
        segments: [],
        partials: [],
      });
      await flushMicrotasks();
    });
    expect(mountedSeq.seen.at(-1)?.status).toBe("live");
    expect(mountedSeq.seen.at(-1)?.segments[0]?.text).toBe("Fresh event");
    await mountedSeq.unmount();

    const fakeUnseq = createFakeTransport();
    const mountedUnseq = await mount("rec-2", true, fakeUnseq.transport);
    await act(async () => {
      fakeUnseq.emit({
        recordingId: "rec-2",
        status: "live",
        provider: "Apple Speech",
        reason: null,
        segments: [
          {
            id: "seg-2:a",
            channel: "mic",
            startMs: 200,
            endMs: 500,
            text: "Unsequenced event",
          },
        ],
        partials: [],
      });
    });
    await act(async () => {
      fakeUnseq.resolveNextInvoke({
        recordingId: "rec-2",
        status: "starting",
        provider: "Apple Speech",
        reason: null,
        segments: [],
        partials: [],
      });
      await flushMicrotasks();
    });
    expect(mountedUnseq.seen.at(-1)?.segments[0]?.text).toBe("Unsequenced event");
    await mountedUnseq.unmount();
  });

  test("streamed partials arriving while invoke is in flight replay on top of hydrated segments, and later partials keep segments ref", async () => {
    const fake = createFakeTransport();
    const mounted = await mount("rec-1", true, fake.transport);

    await act(async () => {
      fake.emit({
        kind: "partials",
        seq: 6,
        recordingId: "rec-1",
        status: "live",
        provider: "Apple Speech",
        reason: null,
        partials: [
          {
            channel: "mic",
            startMs: 1_500,
            endMs: 1_800,
            text: "typing now",
          },
        ],
      });
    });

    await act(async () => {
      fake.resolveNextInvoke({
        seq: 5,
        recordingId: "rec-1",
        status: "live",
        provider: "Apple Speech",
        reason: null,
        segments: [
          {
            id: "seg-1:0:w:1",
            channel: "mic",
            startMs: 100,
            endMs: 900,
            text: "Prior finalized line",
          },
        ],
        partials: [],
      });
      await flushMicrotasks();
    });

    const hydrated = mounted.seen.at(-1)!;
    expect(hydrated.segments.map((s) => s.text)).toEqual([
      "Prior finalized line",
    ]);
    expect(hydrated.partials.map((p) => p.text)).toEqual(["typing now"]);

    await act(async () => {
      fake.emit({
        kind: "partials",
        seq: 7,
        recordingId: "rec-1",
        status: "live",
        provider: "Apple Speech",
        reason: null,
        partials: [
          {
            channel: "mic",
            startMs: 1_500,
            endMs: 2_100,
            text: "typing now more",
          },
        ],
      });
    });

    const updated = mounted.seen.at(-1)!;
    expect(updated.segments).toBe(hydrated.segments);
    expect(updated.partials.map((p) => p.text)).toEqual(["typing now more"]);
    await mounted.unmount();
  });

  test("switching recordingId immediately clears prior transcript even before new recording emits or if stale invoke answers", async () => {
    const fake = createFakeTransport();
    const mounted = await mount("rec-1", true, fake.transport);

    await act(async () => {
      fake.resolveNextInvoke({
        seq: 2,
        recordingId: "rec-1",
        status: "live",
        provider: "Apple Speech",
        reason: null,
        segments: [
          {
            id: "seg-1:0:w:1",
            channel: "mic",
            startMs: 100,
            endMs: 600,
            text: "Old recording speech",
          },
        ],
        partials: [
          {
            channel: "mic",
            startMs: 700,
            endMs: 900,
            text: "old partial",
          },
        ],
      });
      await flushMicrotasks();
    });
    expect(mounted.seen.at(-1)?.segments[0]?.text).toBe("Old recording speech");

    await mounted.rerender("rec-2", true);
    expect(mounted.seen.at(-1)).toEqual(EMPTY_LIVE_TRANSCRIPT);

    // Even if invoke for the new effect returns stale rec-1 data, matchesRecording drops it.
    await act(async () => {
      fake.resolveNextInvoke({
        seq: 3,
        recordingId: "rec-1",
        status: "live",
        provider: "Apple Speech",
        reason: null,
        segments: [
          {
            id: "seg-1:0:w:1",
            channel: "mic",
            startMs: 100,
            endMs: 600,
            text: "Old recording speech",
          },
        ],
        partials: [],
      });
      await flushMicrotasks();
    });
    expect(mounted.seen.at(-1)).toEqual(EMPTY_LIVE_TRANSCRIPT);
    await mounted.unmount();
    expect(fake.listenerCount()).toBe(0);
  });
});
