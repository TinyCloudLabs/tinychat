import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  __resetDesktopUpdateForTests,
  __setDesktopUpdateForTests,
  formatDownloadProgress,
  getDesktopUpdateState,
  getReadyDesktopUpdate,
  installDesktopUpdate,
  parseDesktopUpdateCheckResult,
  parseDesktopUpdateState,
  setupDesktopUpdate,
  subscribeDesktopUpdate,
} from "./desktopUpdate";
import { installDom } from "@/test/dom";

let restoreDom: (() => void) | undefined;

beforeEach(() => {
  __resetDesktopUpdateForTests();
});

afterEach(() => {
  __resetDesktopUpdateForTests();
  restoreDom?.();
  restoreDom = undefined;
});

describe("desktopUpdate parsers and helpers", () => {
  test("parseDesktopUpdateState accepts valid phases and rejects malformed payloads", () => {
    expect(parseDesktopUpdateState({ phase: "idle" })).toEqual({ phase: "idle" });
    expect(parseDesktopUpdateState({ phase: "checking" })).toEqual({ phase: "checking" });
    expect(
      parseDesktopUpdateState({ phase: "downloading", version: "0.32.0", downloadedBytes: 1024, totalBytes: 4096 }),
    ).toEqual({ phase: "downloading", version: "0.32.0", downloadedBytes: 1024, totalBytes: 4096 });
    expect(
      parseDesktopUpdateState({ phase: "downloading", version: "0.32.0", downloadedBytes: 512, totalBytes: null }),
    ).toEqual({ phase: "downloading", version: "0.32.0", downloadedBytes: 512, totalBytes: null });
    expect(
      parseDesktopUpdateState({ phase: "ready", version: "0.32.0", recordingBlocked: false }),
    ).toEqual({ phase: "ready", version: "0.32.0", recordingBlocked: false });
    expect(
      parseDesktopUpdateState({ phase: "installing", version: "0.32.0" }),
    ).toEqual({ phase: "installing", version: "0.32.0" });

    expect(parseDesktopUpdateState(null)).toBeNull();
    expect(parseDesktopUpdateState({ phase: "unknown" })).toBeNull();
    expect(parseDesktopUpdateState({ phase: "downloading", version: "0.32.0" })).toBeNull();
    expect(parseDesktopUpdateState({ phase: "ready", version: "0.32.0" })).toBeNull();
  });

  test("parseDesktopUpdateCheckResult accepts valid responses and rejects malformed payloads", () => {
    expect(
      parseDesktopUpdateCheckResult({ kind: "ready", version: "0.32.0", recordingBlocked: true }),
    ).toEqual({ kind: "ready", version: "0.32.0", recordingBlocked: true });
    expect(
      parseDesktopUpdateCheckResult({ kind: "available", version: "0.32.0", currentVersion: "0.31.1" }),
    ).toEqual({ kind: "available", version: "0.32.0", currentVersion: "0.31.1" });
    expect(
      parseDesktopUpdateCheckResult({ kind: "upToDate", currentVersion: "0.32.0" }),
    ).toEqual({ kind: "upToDate", currentVersion: "0.32.0" });
    expect(parseDesktopUpdateCheckResult({ kind: "unsupported" })).toEqual({ kind: "unsupported" });

    expect(parseDesktopUpdateCheckResult({ kind: "available", version: "0.32.0" })).toBeNull();
    expect(parseDesktopUpdateCheckResult({ kind: "nope" })).toBeNull();
  });

  test("formatDownloadProgress clamps percentages and handles unknown totals", () => {
    expect(formatDownloadProgress(0, null)).toBeNull();
    expect(formatDownloadProgress(0, 0)).toBeNull();
    expect(formatDownloadProgress(0, 100)).toBe("0%");
    expect(formatDownloadProgress(42, 100)).toBe("42%");
    expect(formatDownloadProgress(150, 100)).toBe("100%");
  });

  test("getReadyDesktopUpdate hides the restart offer when recording is blocked", () => {
    __setDesktopUpdateForTests({ phase: "ready", version: "0.32.0", recordingBlocked: true });
    expect(getReadyDesktopUpdate()).toBeNull();
    __setDesktopUpdateForTests({ phase: "ready", version: "0.32.0", recordingBlocked: false });
    expect(getReadyDesktopUpdate()).toEqual({ version: "0.32.0" });
  });

  test("setupDesktopUpdate safely no-ops without Tauri internals", async () => {
    restoreDom = installDom();
    await setupDesktopUpdate();
    expect(getDesktopUpdateState()).toEqual({ phase: "idle" });
  });

  test("installDesktopUpdate maps native error strings to discriminated results", async () => {
    restoreDom = installDom();
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke: async () => {
          throw new Error("recording_in_progress");
        },
      },
    });
    expect(await installDesktopUpdate()).toBe("recording_in_progress");

    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke: async () => {
          throw new Error("no_update");
        },
      },
    });
    expect(await installDesktopUpdate()).toBe("no_update");

    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke: async () => {
          throw new Error("download_failed");
        },
      },
    });
    expect(await installDesktopUpdate()).toBe("error");

    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke: async () => undefined,
      },
    });
    expect(await installDesktopUpdate()).toBe("restarting");
  });

  test("subscribeDesktopUpdate notifies listeners on state changes", () => {
    let calls = 0;
    const stop = subscribeDesktopUpdate(() => {
      calls += 1;
    });
    __setDesktopUpdateForTests({ phase: "checking" });
    expect(calls).toBe(1);
    stop();
    __setDesktopUpdateForTests({ phase: "idle" });
    expect(calls).toBe(1);
  });

  test("setting an equal desktop update state skips listener notifications", () => {
    let calls = 0;
    const stop = subscribeDesktopUpdate(() => {
      calls += 1;
    });
    __setDesktopUpdateForTests({ phase: "idle" });
    expect(calls).toBe(0);

    __setDesktopUpdateForTests({ phase: "downloading", version: "0.32.0", downloadedBytes: 10, totalBytes: 100 });
    __setDesktopUpdateForTests({ phase: "downloading", version: "0.32.0", downloadedBytes: 10, totalBytes: 100 });
    expect(calls).toBe(1);

    __setDesktopUpdateForTests({ phase: "ready", version: "0.32.0", recordingBlocked: false });
    __setDesktopUpdateForTests({ phase: "ready", version: "0.32.0", recordingBlocked: false });
    expect(calls).toBe(2);

    __setDesktopUpdateForTests({ phase: "ready", version: "0.32.0", recordingBlocked: true });
    expect(calls).toBe(3);

    stop();
  });

  test("__resetDesktopUpdateForTests resets state and clears listeners without invoking them", () => {
    let called = false;
    let resetting = false;
    subscribeDesktopUpdate(() => {
      if (resetting) {
        called = true;
        throw new Error("should not invoke orphaned listener during reset");
      }
    });
    __setDesktopUpdateForTests({ phase: "ready", version: "0.32.0", recordingBlocked: false });

    resetting = true;
    __resetDesktopUpdateForTests();
    expect(called).toBe(false);
    expect(getDesktopUpdateState()).toEqual({ phase: "idle" });

    __setDesktopUpdateForTests({ phase: "checking" });
    expect(called).toBe(false);
  });
});
