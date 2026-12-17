import { afterEach, beforeEach, expect, test } from "bun:test";
import { afterFirstPaint, FIRST_PAINT_EVENT } from "./afterFirstPaint";
import {
  afterPaintFrames,
  EXO_PERF_MARKS,
  markExo,
  readExoMarks,
  resetExoMarksForTests,
} from "./perfMarks";

const clear = () => {
  resetExoMarksForTests();
  performance.clearMarks();
};

beforeEach(clear);
afterEach(clear);

test("all six exo:* marks are recorded at most once with sanitized detail", () => {
  expect(EXO_PERF_MARKS).toEqual([
    "exo:boot",
    "exo:engine-ready",
    "exo:session-settled",
    "exo:shell-paint",
    "exo:feed-first-paint",
    "exo:feed-fresh-paint",
  ]);

  expect(markExo("exo:boot")).toBe(true);
  expect(markExo("exo:boot")).toBe(false);
  expect(markExo("exo:engine-ready")).toBe(true);
  expect(markExo("exo:session-settled", { state: "ready", extra: "ignored" } as Record<string, string>)).toBe(true);
  expect(markExo("exo:shell-paint", { from: "session" })).toBe(true);
  expect(markExo("exo:feed-first-paint", { from: "device-copy" })).toBe(true);
  expect(markExo("exo:feed-fresh-paint")).toBe(true);

  const records = readExoMarks();
  expect(records.map((item) => item.name)).toEqual([...EXO_PERF_MARKS]);
  expect(records.find((item) => item.name === "exo:session-settled")?.detail).toEqual({ state: "ready" });
  expect(records.find((item) => item.name === "exo:feed-first-paint")?.detail).toEqual({ from: "device-copy" });
});

test("marking exo:feed-first-paint dispatches the window event consumed by afterFirstPaint", () => {
  const listeners = new Map<string, Set<() => void>>();
  let runs = 0;
  const scope = {
    addEventListener(type: string, cb: () => void) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(cb);
    },
    removeEventListener(type: string, cb: () => void) {
      listeners.get(type)?.delete(cb);
    },
    setTimeout,
    clearTimeout,
  };

  afterFirstPaint(() => { runs += 1; }, { maxWaitMs: 60_000, scope });

  const originalDispatch = globalThis.dispatchEvent;
  Object.defineProperty(globalThis, "dispatchEvent", {
    configurable: true,
    value: (event: Event) => {
      for (const cb of [...(listeners.get(event.type) ?? [])]) cb();
      return true;
    },
  });
  try {
    expect(markExo("exo:feed-first-paint", { from: "device-copy" })).toBe(true);
    expect(runs).toBe(1);
    expect(FIRST_PAINT_EVENT).toBe("exo:feed-first-paint");
  } finally {
    Object.defineProperty(globalThis, "dispatchEvent", { configurable: true, value: originalDispatch });
  }
});

test("afterPaintFrames uses double requestAnimationFrame and supports cancellation", () => {
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  const queue = new Map<number, FrameRequestCallback>();
  const cancelled: number[] = [];
  let nextId = 1;

  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    value: (cb: FrameRequestCallback) => {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    },
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    configurable: true,
    value: (id: number) => {
      cancelled.push(id);
      queue.delete(id);
    },
  });

  try {
    let fired = 0;
    afterPaintFrames(() => { fired += 1; });
    expect(queue.size).toBe(1);
    const first = queue.get(1)!;
    queue.delete(1);
    first(16);
    expect(fired).toBe(0);
    expect(queue.size).toBe(1);
    const second = queue.get(2)!;
    queue.delete(2);
    second(32);
    expect(fired).toBe(1);

    let firedCancelled = 0;
    const cancel = afterPaintFrames(() => { firedCancelled += 1; });
    cancel();
    expect(cancelled).toContain(3);
    expect(firedCancelled).toBe(0);
  } finally {
    Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: originalRaf });
    Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: originalCancel });
  }
});

test("markExo and readExoMarks never throw when User Timing is unavailable", () => {
  const original = globalThis.performance;
  Object.defineProperty(globalThis, "performance", { configurable: true, value: undefined });
  try {
    expect(() => markExo("exo:boot")).not.toThrow();
    expect(readExoMarks()).toEqual([]);
  } finally {
    Object.defineProperty(globalThis, "performance", { configurable: true, value: original });
  }
});
