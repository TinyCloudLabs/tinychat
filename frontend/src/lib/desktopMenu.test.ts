import { afterEach, describe, expect, test } from "bun:test";
import { setImmediate, setTimeout as deadline } from "node:timers/promises";

import {
  __resetNewChatForTests,
  computeDesktopMenuState,
  focusVisibleChatComposer,
  MENU_ACTION_EVENT,
  requestNewChat,
  setClassicNewChat,
  startClassicNewChat,
  subscribeDesktopMenuActions,
  subscribeNewChat,
  syncDesktopMenuState,
  watchDesktopMenuActions,
  type DesktopMenuAction,
  type DesktopMenuActionSource,
  type DesktopMenuInputs,
} from "./desktopMenu";
import { installDom } from "@/test/dom";

let restoreDom: (() => void) | undefined;
let stopDesktopMenuActions: (() => void) | undefined;

afterEach(() => {
  try {
    stopDesktopMenuActions?.();
    __resetNewChatForTests();
  } finally {
    stopDesktopMenuActions = undefined;
    restoreDom?.();
    restoreDom = undefined;
  }
});

const SIGNED_OUT: DesktopMenuInputs = {
  isReady: false,
  deviceCapture: false,
  nativeSignInScreenShown: false,
  voiceNotesInApp: true,
  shareLinkActive: false,
};
const NONE = { settings: false, newChat: false, newRecording: false, helpInApp: false };

describe("computeDesktopMenuState", () => {
  test("signed in: every item leads somewhere", () => {
    expect(computeDesktopMenuState({ ...SIGNED_OUT, isReady: true }))
      .toEqual({ settings: true, newChat: true, newRecording: true, helpInApp: true });
  });

  test("a build that does not record never offers New Recording", () => {
    expect(computeDesktopMenuState({ ...SIGNED_OUT, isReady: true, voiceNotesInApp: false }))
      .toEqual({ settings: true, newChat: true, newRecording: false, helpInApp: true });
    expect(computeDesktopMenuState({ ...SIGNED_OUT, deviceCapture: true, voiceNotesInApp: false }))
      .toEqual({ settings: true, newChat: false, newRecording: false, helpInApp: false });
  });

  test("the signed-out recorder: its Settings and New Recording, no chat, Help on the docs site", () => {
    expect(computeDesktopMenuState({ ...SIGNED_OUT, deviceCapture: true }))
      .toEqual({ settings: true, newChat: false, newRecording: true, helpInApp: false });
  });

  test("the sign-in screen covers the recorder: nothing", () => {
    expect(computeDesktopMenuState({ ...SIGNED_OUT, deviceCapture: true, nativeSignInScreenShown: true })).toEqual(NONE);
  });

  test("signed out or still starting: nothing", () => {
    expect(computeDesktopMenuState(SIGNED_OUT)).toEqual(NONE);
  });

  test("a share link or shared thread on screen: nothing, signed in or not", () => {
    expect(computeDesktopMenuState({ ...SIGNED_OUT, isReady: true, shareLinkActive: true })).toEqual(NONE);
    expect(computeDesktopMenuState({ ...SIGNED_OUT, deviceCapture: true, shareLinkActive: true })).toEqual(NONE);
  });

  test("local validation has no Settings screen or New Recording", () => {
    const state = computeDesktopMenuState({ ...SIGNED_OUT, isReady: true, localValidation: true });
    expect(state.settings).toBe(false);
    expect(state.newRecording).toBe(false);
  });
});

/** A native side that is driven by the test: `emit` is a menu click's event, `pending` what a claim returns. */
function fakeSource() {
  let listener: ((payload: unknown) => void) | null = null;
  let resolveListen: (() => void) | null = null;
  const state = {
    pending: null as unknown,
    claims: 0,
    unlistened: 0,
    listening: new Promise<void>((resolve) => { resolveListen = resolve; }),
  };
  const source: DesktopMenuActionSource = {
    async listen(handler) {
      listener = handler;
      resolveListen?.();
      return () => { state.unlistened += 1; listener = null; };
    },
    async take() {
      state.claims += 1;
      const pending = state.pending;
      state.pending = null;
      return pending;
    },
  };
  return {
    source,
    state,
    emit(payload: unknown) { listener?.(payload); },
  };
}

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

describe("watchDesktopMenuActions", () => {
  test("an action clicked before the listener existed is claimed on start, once", async () => {
    const native = fakeSource();
    native.state.pending = { id: 1, action: "check-updates" };
    const seen: DesktopMenuAction[] = [];
    const stop = watchDesktopMenuActions(native.source, (action) => seen.push(action));
    await flush();
    expect(seen).toEqual(["check-updates"]);
    expect(native.state.claims).toBe(1);
    stop();
    expect(native.state.unlistened).toBe(1);
  });

  test("an action seen as the event and as the claim runs once", async () => {
    const native = fakeSource();
    const seen: DesktopMenuAction[] = [];
    const stop = watchDesktopMenuActions(native.source, (action) => seen.push(action));
    await flush();
    native.state.pending = { id: 2, action: "settings" };
    native.emit({ id: 2, action: "settings" });
    await flush();
    expect(seen).toEqual(["settings"]);
    // Each click is a new id: the same action clicked again runs again.
    native.state.pending = { id: 3, action: "settings" };
    native.emit({ id: 3, action: "settings" });
    await flush();
    expect(seen).toEqual(["settings", "settings"]);
    stop();
  });

  test("two clicks before the claim answers run in order", async () => {
    const native = fakeSource();
    const seen: DesktopMenuAction[] = [];
    const stop = watchDesktopMenuActions(native.source, (action) => seen.push(action));
    await flush();
    native.emit({ id: 4, action: "new-chat" });
    native.state.pending = { id: 5, action: "help" };
    native.emit({ id: 5, action: "help" });
    await flush();
    expect(seen).toEqual(["new-chat", "help"]);
    stop();
  });

  test("an unknown payload is ignored", async () => {
    const native = fakeSource();
    const seen: DesktopMenuAction[] = [];
    const stop = watchDesktopMenuActions(native.source, (action) => seen.push(action));
    await flush();
    native.emit("check-updates");
    native.emit({ id: 9, action: "toggle-sidebar" });
    await flush();
    expect(seen).toEqual([]);
    stop();
  });

  test("the event still acts when the claim fails", async () => {
    const native = fakeSource();
    native.source.take = async () => { throw new Error("gone"); };
    const seen: DesktopMenuAction[] = [];
    const warn = console.warn;
    console.warn = () => {};
    try {
      const stop = watchDesktopMenuActions(native.source, (action) => seen.push(action));
      await flush();
      native.emit({ id: 1, action: "check-updates" });
      await flush();
      stop();
    } finally {
      console.warn = warn;
    }
    expect(seen).toEqual(["check-updates"]);
  });

  test("nothing is delivered after it stops", async () => {
    const native = fakeSource();
    const seen: DesktopMenuAction[] = [];
    const stop = watchDesktopMenuActions(native.source, (action) => seen.push(action));
    stop();
    native.state.pending = { id: 1, action: "settings" };
    await flush();
    expect(seen).toEqual([]);
    expect(native.state.unlistened).toBe(1);
  });
});

describe("the desktop bridge", () => {
  test("outside the desktop app nothing is listened to or sent", async () => {
    restoreDom = installDom();
    const seen: DesktopMenuAction[] = [];
    const stop = subscribeDesktopMenuActions((action) => seen.push(action));
    await syncDesktopMenuState({ settings: true, newChat: true, newRecording: true, helpInApp: true });
    stop();
    expect(seen).toEqual([]);
  });

  test("in the desktop app the state goes to the menu command and actions arrive on the menu event", async () => {
    restoreDom = installDom();
    const calls: { cmd: string; args: unknown }[] = [];
    const claimInvoked = Promise.withResolvers<void>();
    let pending: unknown = { id: 7, action: "help" };
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: unknown) => {
          calls.push({ cmd, args });
          if (cmd === "plugin:event|listen") return 1;
          if (cmd === "desktop_menu_take_pending_action") {
            const claimed = pending;
            pending = null;
            claimInvoked.resolve();
            return claimed;
          }
          return undefined;
        },
        transformCallback: () => 1,
        unregisterCallback: () => {},
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    });
    await syncDesktopMenuState({ settings: true, newChat: false, newRecording: true, helpInApp: false });
    expect(calls[0]).toEqual({
      cmd: "desktop_menu_sync_state",
      args: { settings: true, newChat: false, newRecording: true, helpInApp: false },
    });
    const seen: DesktopMenuAction[] = [];
    stopDesktopMenuActions = subscribeDesktopMenuActions((action) => seen.push(action));
    const waiting = new AbortController();
    try {
      await Promise.race([claimInvoked.promise, deadline(1_000, undefined, { signal: waiting.signal })]);
    } finally {
      waiting.abort();
    }
    // Drain the claim's delivery and any queued duplicate, not just the first callback.
    await setImmediate();
    const listen = calls.find((call) => call.cmd === "plugin:event|listen");
    expect((listen?.args as { event?: string } | undefined)?.event).toBe(MENU_ACTION_EVENT);
    expect(seen).toEqual(["help"]);
  });
});

describe("the New Chat request", () => {
  test("reaches the chat on screen at once", () => {
    let started = 0;
    const stop = subscribeNewChat(() => { started += 1; });
    requestNewChat();
    expect(started).toBe(1);
    stop();
    requestNewChat(1_000);
    expect(started).toBe(1);
  });

  test("made before the chat mounts, it is answered when the chat mounts, if still fresh", () => {
    let started = 0;
    requestNewChat(1_000);
    const stop = subscribeNewChat(() => { started += 1; }, 2_000);
    expect(started).toBe(1);
    stop();
    // Answered once.
    const again = subscribeNewChat(() => { started += 1; }, 2_000);
    expect(started).toBe(1);
    again();
    requestNewChat(1_000);
    const late = subscribeNewChat(() => { started += 1; }, 1_000 + 15_001);
    expect(started).toBe(1);
    late();
  });

  test("the classic chat's new thread starts at once while it is mounted", () => {
    let threads = 0;
    const unregister = setClassicNewChat(() => { threads += 1; });
    expect(threads).toBe(0);
    expect(startClassicNewChat()).toBe(true);
    expect(threads).toBe(1);
    unregister();
    expect(startClassicNewChat()).toBe(false);
    expect(threads).toBe(1);
  });

  test("a new thread asked for while the classic chat loads starts as it registers, if still fresh", () => {
    restoreDom = installDom();
    let threads = 0;
    expect(startClassicNewChat(1_000)).toBe(false);
    const unregister = setClassicNewChat(() => { threads += 1; }, 2_000);
    expect(threads).toBe(1);
    unregister();
    // Answered once.
    const again = setClassicNewChat(() => { threads += 1; }, 2_000);
    expect(threads).toBe(1);
    again();
    expect(startClassicNewChat(1_000)).toBe(false);
    const late = setClassicNewChat(() => { threads += 1; }, 1_000 + 15_001);
    expect(threads).toBe(1);
    late();
  });

  test("focuses the composer that is on screen, not a hidden one", () => {
    restoreDom = installDom();
    const hidden = document.createElement("textarea");
    hidden.setAttribute("data-chat-composer", "");
    hidden.getClientRects = () => [] as unknown as DOMRectList;
    const shown = document.createElement("textarea");
    shown.setAttribute("data-chat-composer", "");
    shown.getClientRects = () => [{}] as unknown as DOMRectList;
    document.body.append(hidden, shown);
    expect(focusVisibleChatComposer()).toBe(true);
    expect(document.activeElement).toBe(shown);
    shown.remove();
    expect(focusVisibleChatComposer()).toBe(false);
  });
});
