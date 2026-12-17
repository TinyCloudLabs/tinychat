import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { CaptureEngineGate } from "@/capture/recorder/CaptureEngineGate";
import { readExoMarks, resetExoMarksForTests } from "@/lib/perfMarks";
import { __resetCaptureEngineForTests } from "@/lib/voiceNotes/captureEngine";
import { installDom } from "@/test/dom";
import { HomeFeedEntries } from "./HomeFeedEntries";
import type { HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "./feedStoreTypes";

let restoreDom: (() => void) | undefined;
const roots = new Set<Root>();

beforeEach(() => {
  resetExoMarksForTests();
  performance.clearMarks();
});

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  restoreDom?.();
  restoreDom = undefined;
  __resetCaptureEngineForTests();
  resetExoMarksForTests();
  performance.clearMarks();
});

function sampleEntry(cardId: string, title: string): HomeFeedEntry {
  return {
    source: {
      sourceId: "agent-test",
      agentDid: "did:key:synthetic-perf-agent",
      label: "Test Agent",
      output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_test" },
      responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_test" },
    },
    state: {
      card: {
        cardId,
        revision: 1,
        issuanceId: "iss-1",
        kind: "ask",
        needsResponse: true,
        title,
        body: "Body",
        urgency: 1,
        createdAt: "2026-12-01T12:00:00Z",
      },
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: { sourceId: "agent-test", cardId, revision: 1, issuanceId: "iss-1" },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function flushPaintFrames() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
}

test("CaptureEngineGate emits exo:engine-ready once install settles", async () => {
  restoreDom ??= installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);

  await act(async () => {
    root.render(<CaptureEngineGate><div>ready</div></CaptureEngineGate>);
  });
  await act(async () => {});

  expect(readExoMarks().map((m) => m.name)).toContain("exo:engine-ready");
});

test("HomeFeedEntries emits exo:feed-first-paint from device-copy before network, then exo:feed-fresh-paint", async () => {
  restoreDom ??= installDom();
  const localSnap: HomeFeedSnapshot = {
    entries: [sampleEntry("c-local", "Cached card")],
    settings: { defaultSelector: "both" },
  };
  const netSnap: HomeFeedSnapshot = {
    entries: [sampleEntry("c-net", "Fresh card")],
    settings: { defaultSelector: "both" },
  };
  const network = deferred<HomeFeedSnapshot>();
  const source: HomeFeedSource = {
    load: () => network.promise,
    cached: async () => localSnap,
    async saveResponse() { throw new Error("unused"); },
    async markSeen() {},
    async snooze() {},
    async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);

  await act(async () => {
    root.render(<MemoryRouter><HomeFeedEntries source={source} /></MemoryRouter>);
  });
  await flushPaintFrames();

  let marks = readExoMarks();
  const firstPaint = marks.find((m) => m.name === "exo:feed-first-paint");
  expect(firstPaint).toBeDefined();
  expect(firstPaint?.detail).toEqual({ from: "device-copy" });
  expect(marks.find((m) => m.name === "exo:feed-fresh-paint")).toBeUndefined();

  await act(async () => network.resolve(netSnap));
  await flushPaintFrames();

  marks = readExoMarks();
  expect(marks.find((m) => m.name === "exo:feed-fresh-paint")).toBeDefined();
  expect(marks.find((m) => m.name === "exo:feed-first-paint")?.detail).toEqual({ from: "device-copy" });
});
