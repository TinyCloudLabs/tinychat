import { describe, expect, test } from "bun:test";
import { afterFirstPaint, FIRST_PAINT_EVENT } from "./afterFirstPaint";

function fakeScope(opts: { idle?: boolean; frame?: boolean } = {}) {
  const timers = new Map<number, () => void>();
  const frames = new Map<number, () => void>();
  const idles = new Map<number, () => void>();
  const listeners = new Map<string, Set<() => void>>();
  let next = 1;
  const scope = {
    setTimeout: (callback: () => void) => { const id = next++; timers.set(id, callback); return id; },
    clearTimeout: (id: never) => { timers.delete(id as unknown as number); },
    addEventListener: (type: string, listener: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener: (type: string, listener: () => void) => { listeners.get(type)?.delete(listener); },
    ...(opts.frame === false ? {} : {
      requestAnimationFrame: (callback: () => void) => { const id = next++; frames.set(id, callback); return id; },
      cancelAnimationFrame: (id: number) => { frames.delete(id); },
    }),
    ...(opts.idle === false ? {} : {
      requestIdleCallback: (callback: () => void) => { const id = next++; idles.set(id, callback); return id; },
      cancelIdleCallback: (id: number) => { idles.delete(id); },
    }),
  };
  const flush = (map: Map<number, () => void>) => { const all = [...map.values()]; map.clear(); for (const run of all) run(); };
  return {
    scope,
    frame: () => flush(frames),
    idle: () => flush(idles),
    cap: () => flush(timers),
    emit: (type: string) => { for (const listener of [...(listeners.get(type) ?? [])]) listener(); },
    pending: () => timers.size + frames.size + idles.size + [...listeners.values()].reduce((n, set) => n + set.size, 0),
  };
}

describe("afterFirstPaint", () => {
  test("does not run synchronously; runs once the browser is idle after a frame", () => {
    const fake = fakeScope();
    let runs = 0;
    afterFirstPaint(() => { runs += 1; }, { scope: fake.scope });
    expect(runs).toBe(0);
    fake.idle();
    expect(runs).toBe(0);
    fake.frame();
    fake.idle();
    expect(runs).toBe(1);
    fake.cap();
    expect(runs).toBe(1);
    expect(fake.pending()).toBe(0);
  });

  test("the first-paint event runs it at once, exactly once", () => {
    const fake = fakeScope();
    let runs = 0;
    afterFirstPaint(() => { runs += 1; }, { scope: fake.scope });
    fake.emit(FIRST_PAINT_EVENT);
    fake.emit(FIRST_PAINT_EVENT);
    fake.frame();
    fake.idle();
    expect(runs).toBe(1);
    expect(fake.pending()).toBe(0);
  });

  test("the cap runs it when the browser never goes idle (or has no idle callback)", () => {
    const fake = fakeScope({ idle: false });
    let runs = 0;
    afterFirstPaint(() => { runs += 1; }, { scope: fake.scope });
    fake.frame();
    expect(runs).toBe(0);
    fake.cap();
    expect(runs).toBe(1);
  });

  test("cancel stops it and leaves nothing scheduled", () => {
    const fake = fakeScope();
    let runs = 0;
    const cancel = afterFirstPaint(() => { runs += 1; }, { scope: fake.scope });
    cancel();
    fake.emit(FIRST_PAINT_EVENT);
    fake.frame();
    fake.idle();
    fake.cap();
    expect(runs).toBe(0);
    expect(fake.pending()).toBe(0);
  });
});
