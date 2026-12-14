import { describe, expect, test } from "bun:test";
import { backoffSchedule, startVisiblePoll, type VisiblePollDocument } from "./visiblePoll";

function fakeScheduler() {
  let time = 1_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();

  const env = {
    now: () => time,
    setTimeout: ((fn: (...args: any[]) => void, delay = 0) => {
      const id = nextId++;
      timers.set(id, { at: time + Math.max(0, delay), fn: () => fn() });
      return id as unknown as ReturnType<typeof globalThis.setTimeout>;
    }) as typeof globalThis.setTimeout,
    clearTimeout: ((id?: ReturnType<typeof globalThis.setTimeout>) => {
      if (id !== undefined) timers.delete(id as unknown as number);
    }) as typeof globalThis.clearTimeout,
  };

  const advanceBy = async (ms: number) => {
    const target = time + ms;
    while (true) {
      let next: { id: number; at: number; fn: () => void } | undefined;
      for (const [id, entry] of timers) {
        if (entry.at <= target && (!next || entry.at < next.at)) {
          next = { id, ...entry };
        }
      }
      if (!next) break;
      time = next.at;
      timers.delete(next.id);
      next.fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    time = target;
  };

  return { env, advanceBy, pendingCount: () => timers.size, setTime: (t: number) => { time = t; } };
}

function fakeDoc(initial: DocumentVisibilityState = "visible") {
  let state: DocumentVisibilityState = initial;
  const listeners = new Set<() => void>();
  const doc: VisiblePollDocument = {
    get visibilityState() { return state; },
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
  };
  const setState = (next: DocumentVisibilityState) => {
    state = next;
    for (const listener of [...listeners]) listener();
  };
  return { doc, setState, listenerCount: () => listeners.size };
}

describe("startVisiblePoll", () => {
  test("does not poll while mounted hidden and polls immediately when returning visible", async () => {
    const sched = fakeScheduler();
    const { doc, setState } = fakeDoc("hidden");
    let runs = 0;

    const stop = startVisiblePoll({
      intervalMs: 15_000,
      task: () => { runs++; },
      env: { ...sched.env, document: doc },
    });

    await sched.advanceBy(60_000);
    expect(runs).toBe(0);
    expect(sched.pendingCount()).toBe(0);

    setState("visible");
    await Promise.resolve();
    expect(runs).toBe(1);
    expect(sched.pendingCount()).toBe(1);

    await sched.advanceBy(15_000);
    expect(runs).toBe(2);
    stop();
  });

  test("pauses timer when hidden and catches up on visible only once interval elapsed", async () => {
    const sched = fakeScheduler();
    const { doc, setState, listenerCount } = fakeDoc("visible");
    let runs = 0;

    const stop = startVisiblePoll({
      intervalMs: 15_000,
      task: () => { runs++; },
      env: { ...sched.env, document: doc },
    });
    await Promise.resolve();
    expect(runs).toBe(1);

    // Hide after 5s; no polls occur while hidden for 20s, and timer is cleared.
    await sched.advanceBy(5_000);
    setState("hidden");
    expect(sched.pendingCount()).toBe(0);
    await sched.advanceBy(4_000);
    expect(runs).toBe(1);

    // Return visible at 9s elapsed (< 15s): waits the remaining 6s instead of firing early.
    setState("visible");
    await Promise.resolve();
    expect(runs).toBe(1);
    await sched.advanceBy(5_999);
    expect(runs).toBe(1);
    await sched.advanceBy(1);
    expect(runs).toBe(2);

    // Hide again and return after 20s (>= 15s): fires immediately on visibility return.
    await sched.advanceBy(2_000);
    setState("hidden");
    await sched.advanceBy(20_000);
    expect(runs).toBe(2);
    setState("visible");
    await Promise.resolve();
    expect(runs).toBe(3);

    stop();
    expect(listenerCount()).toBe(0);
    expect(sched.pendingCount()).toBe(0);
  });

  test("supports exponential backoff, progress reset, and permanent stop", async () => {
    const sched = fakeScheduler();
    const { doc, setState } = fakeDoc("visible");
    const timestamps: number[] = [];
    let outcome: "progress" | "stop" | undefined;

    const stop = startVisiblePoll({
      intervalMs: backoffSchedule([3_500, 7_000, 15_000]),
      task: () => {
        timestamps.push(sched.env.now());
        return outcome;
      },
      env: { ...sched.env, document: doc },
    });
    await Promise.resolve();
    expect(timestamps).toEqual([1_000]);

    // First idle wait: 3_500ms -> t = 4_500
    await sched.advanceBy(3_499);
    expect(timestamps).toHaveLength(1);
    await sched.advanceBy(1);
    expect(timestamps).toEqual([1_000, 4_500]);

    // Second idle wait: 7_000ms -> t = 11_500
    await sched.advanceBy(6_999);
    expect(timestamps).toHaveLength(2);
    await sched.advanceBy(1);
    expect(timestamps).toEqual([1_000, 4_500, 11_500]);

    // Third idle wait: 15_000ms cap -> t = 26_500; returning "progress" resets delay to 3_500ms (streak = 1 after progress)
    outcome = "progress";
    await sched.advanceBy(14_999);
    expect(timestamps).toHaveLength(3);
    await sched.advanceBy(1);
    expect(timestamps).toEqual([1_000, 4_500, 11_500, 26_500]);

    outcome = undefined;
    await sched.advanceBy(3_499);
    expect(timestamps).toHaveLength(4);
    await sched.advanceBy(1);
    expect(timestamps).toEqual([1_000, 4_500, 11_500, 26_500, 30_000]);

    // Returning "stop" at the next 7_000ms tick halts further polls even across visibility toggles
    outcome = "stop";
    await sched.advanceBy(6_999);
    expect(timestamps).toHaveLength(5);
    await sched.advanceBy(1);
    expect(timestamps).toHaveLength(6);
    expect(sched.pendingCount()).toBe(0);
    setState("hidden");
    setState("visible");
    await sched.advanceBy(30_000);
    expect(timestamps).toHaveLength(6);

    stop();
  });
});
