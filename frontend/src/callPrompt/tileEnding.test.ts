import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { installDom } from "@/test/dom";
import {
  CALL_ENDED_KEEP,
  CALL_ENDED_STOP,
  CALL_ENDED_TITLE,
  CALL_PROMPT_CLICK_GUARD_MS,
  CALL_PROMPT_EVENT,
  formatCallEndCountdown,
  mountCallPromptTile,
  readCallPromptPhase,
  readCallPromptState,
  type CallPromptBridge,
  type CallPromptTile,
} from "./tile";

// "Call ended?" (Stop when a call ends): the countdown the native side sends, run on locally, and its two buttons
// behind the same click guard as the offer.

interface Pending {
  resolve(value?: unknown): void;
  reject(error: unknown): void;
}

let restoreDom: (() => void) | null = null;
let tile: CallPromptTile | null = null;
afterEach(() => {
  tile?.dispose();
  tile = null;
  restoreDom?.();
  restoreDom = null;
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function mount(state: unknown = { phase: "ending", remainingMs: 20_000 }, { guarded = false } = {}) {
  restoreDom = installDom();
  const root = document.createElement("main");
  document.body.append(root);
  const invoked: string[] = [];
  const answers = new Map<string, Pending>();
  let handler: ((event: { payload: unknown }) => void) | null = null;
  const bridge: CallPromptBridge = {
    invoke(command) {
      invoked.push(command);
      if (command === "call_prompt_state") return Promise.resolve(state);
      return new Promise((resolve, reject) => answers.set(command, { resolve, reject }));
    },
    async listen(event, next) {
      expect(event).toBe(CALL_PROMPT_EVENT);
      handler = next;
      return () => {};
    },
  };
  let clock = 1_000;
  const ticks = new Set<() => void>();
  tile = mountCallPromptTile(root, bridge, {
    now: () => clock,
    every: (tick) => { ticks.add(tick); return () => void ticks.delete(tick); },
  });
  await settle();
  if (!guarded) clock += CALL_PROMPT_CLICK_GUARD_MS;
  const button = (name: string) =>
    [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name) ?? null;
  return {
    root,
    invoked,
    emit: (payload: unknown) => handler?.({ payload }),
    answer: (command: string) => answers.get(command)!,
    keep: () => button(CALL_ENDED_KEEP),
    stopNow: () => button(CALL_ENDED_STOP),
    title: () => root.querySelector(".cp-ending-title")?.textContent ?? null,
    countdown: () => root.querySelector(".cp-countdown")?.textContent ?? null,
    advance: (ms: number) => { clock += ms; },
    tick: (ms: number) => { clock += ms; for (const tick of [...ticks]) tick(); },
    ticking: () => ticks.size,
  };
}

describe("the ending state", () => {
  test("ending is a phase; remainingMs only in ending, and only when it is a count", () => {
    expect(readCallPromptPhase({ phase: "ending" })).toBe("ending");
    expect(readCallPromptState({ phase: "ending", remainingMs: 12_000 })).toEqual({ phase: "ending", paused: false, remainingMs: 12_000 });
    for (const remainingMs of [-1, Number.NaN, Infinity, "20", null])
      expect(readCallPromptState({ phase: "ending", remainingMs })).toEqual({ phase: "ending", paused: false });
    expect(readCallPromptState({ phase: "recording", elapsedMs: 1, remainingMs: 5 })).toEqual({ phase: "recording", paused: false, elapsedMs: 1 });
    expect(readCallPromptState({ phase: "offered", remainingMs: 5 })).toEqual({ phase: "offered", paused: false });
  });

  test("the countdown is whole seconds, rounded up, never below zero", () => {
    expect(formatCallEndCountdown(20_000)).toBe("Stopping in 20s");
    expect(formatCallEndCountdown(19_001)).toBe("Stopping in 20s");
    expect(formatCallEndCountdown(19_000)).toBe("Stopping in 19s");
    expect(formatCallEndCountdown(1)).toBe("Stopping in 1s");
    expect(formatCallEndCountdown(0)).toBe("Stopping in 0s");
    expect(formatCallEndCountdown(-500)).toBe("Stopping in 0s");
  });
});

describe("Call ended?", () => {
  test("the title, the countdown and the two buttons, Keep recording first; nothing that names the call", async () => {
    const view = await mount();
    expect(view.title()).toBe(CALL_ENDED_TITLE);
    expect(CALL_ENDED_TITLE).toBe("Call ended?");
    expect(view.countdown()).toBe("Stopping in 20s");
    const buttons = [...view.root.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toEqual(["Keep recording", "Stop now"]);
    expect(view.keep()?.className).toContain("cp-keep");
    expect(view.stopNow()?.className).toContain("cp-stopnow");
    expect(view.root.textContent).toBe("Call ended?Stopping in 20sKeep recordingStop now");
    expect(view.root.querySelector('[role="timer"]')?.textContent).toBe("Stopping in 20s");
    expect(view.root.querySelector("[aria-live]")).toBeNull();
  });

  test("the countdown runs on locally every second and stops at zero", async () => {
    const view = await mount();
    expect(view.ticking()).toBe(1);
    view.tick(250);
    expect(view.countdown()).toBe("Stopping in 20s");
    view.tick(750);
    expect(view.countdown()).toBe("Stopping in 19s");
    view.tick(9_000);
    expect(view.countdown()).toBe("Stopping in 10s");
    // A fresh native state resets the local clock.
    view.emit({ phase: "ending", remainingMs: 12_000 });
    expect(view.countdown()).toBe("Stopping in 12s");
    view.tick(30_000);
    expect(view.countdown()).toBe("Stopping in 0s");
  });

  test("Keep recording sends one command and both buttons stay disabled until the next state", async () => {
    const view = await mount();
    view.keep()!.click();
    view.keep()!.click();
    view.stopNow()!.click();
    expect(view.invoked).toEqual(["call_prompt_state", "call_prompt_keep_recording"]);
    expect(view.keep()!.disabled).toBe(true);
    expect(view.stopNow()!.disabled).toBe(true);
    view.answer("call_prompt_keep_recording").resolve();
    view.emit({ phase: "recording", elapsedMs: 61_000, paused: false });
    expect(view.root.querySelector(".cp-bar")).not.toBeNull();
    expect(view.root.querySelector(".cp-ending")).toBeNull();
    expect(view.root.querySelector(".cp-time")?.textContent).toBe("1:01");
  });

  test("Stop now sends call_prompt_stop once", async () => {
    const view = await mount();
    view.stopNow()!.click();
    view.stopNow()!.click();
    expect(view.invoked).toEqual(["call_prompt_state", "call_prompt_stop"]);
  });

  test("a failed command re-enables the buttons and logs one error", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const view = await mount();
      view.keep()!.click();
      view.answer("call_prompt_keep_recording").reject("call_prompt_unavailable");
      await settle();
      expect(view.keep()!.disabled).toBe(false);
      expect(view.stopNow()!.disabled).toBe(false);
      expect(errors).toHaveBeenCalledTimes(1);
    } finally {
      errors.mockRestore();
    }
  });

  test("clicks in the first half second after it appears do nothing", async () => {
    const view = await mount(undefined, { guarded: true });
    view.keep()!.click();
    view.stopNow()!.click();
    expect(view.invoked).toEqual(["call_prompt_state"]);
    view.advance(CALL_PROMPT_CLICK_GUARD_MS - 1);
    view.stopNow()!.click();
    expect(view.invoked).toEqual(["call_prompt_state"]);
    view.advance(1);
    view.stopNow()!.click();
    expect(view.invoked).toEqual(["call_prompt_state", "call_prompt_stop"]);
  });

  test("the guard starts again when Call ended? follows the bar", async () => {
    const view = await mount({ phase: "recording", elapsedMs: 5_000, paused: false });
    view.emit({ phase: "ending", remainingMs: 20_000 });
    view.keep()!.click();
    expect(view.invoked).toEqual(["call_prompt_state"]);
    view.advance(CALL_PROMPT_CLICK_GUARD_MS);
    view.keep()!.click();
    expect(view.invoked).toEqual(["call_prompt_state", "call_prompt_keep_recording"]);
  });

  test("from Call ended? to the bar, the bar's time ticks again", async () => {
    const view = await mount();
    view.emit({ phase: "recording", elapsedMs: 10_000, paused: false });
    expect(view.ticking()).toBe(1);
    view.tick(1_000);
    expect(view.root.querySelector(".cp-time")?.textContent).toBe("0:11");
    view.emit({ phase: "hidden" });
    expect(view.root.childElementCount).toBe(0);
    expect(view.ticking()).toBe(0);
  });

  test("without a countdown (malformed), the card shows with no time and does not tick", async () => {
    const view = await mount({ phase: "ending" });
    expect(view.title()).toBe("Call ended?");
    expect(view.countdown()).toBe("");
    expect(view.ticking()).toBe(0);
  });
});
