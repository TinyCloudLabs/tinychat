import { afterEach, describe, expect, test } from "bun:test";

import { __resetDesktopUpdateForTests } from "./desktopUpdate";
import { checkForUpdate, openDesktopRelease } from "./updateCheck";
import { installDom } from "@/test/dom";

let restoreDom: (() => void) | undefined;

afterEach(() => {
  __resetDesktopUpdateForTests();
  restoreDom?.();
  restoreDom = undefined;
});

/** The desktop app's command bridge, answering with `answer` for each command. */
function installTauri(answer: (cmd: string, args: unknown) => unknown) {
  restoreDom = installDom();
  const calls: { cmd: string; args: unknown }[] = [];
  Object.assign(window, {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: unknown) => {
        calls.push({ cmd, args });
        return answer(cmd, args);
      },
    },
  });
  return calls;
}

describe("checkForUpdate on the desktop", () => {
  test("an up-to-date answer carries the running version", async () => {
    const calls = installTauri(() => ({ currentVersion: "0.29.0", latestVersion: "0.29.0", tag: "desktop-v0.29.0", updateAvailable: false }));
    expect(await checkForUpdate("tauri")).toEqual({ status: "up-to-date", currentVersion: "0.29.0" });
    expect(calls.map((call) => call.cmd)).toEqual(["desktop_update_check", "check_desktop_update"]);
  });

  test("an available update carries the new and the running version and the release tag", async () => {
    installTauri(() => ({ currentVersion: "0.29.0", latestVersion: "0.30.0", tag: "desktop-v0.30.0", updateAvailable: true }));
    expect(await checkForUpdate("tauri")).toEqual({
      status: "available",
      source: "desktop",
      version: "0.30.0",
      tag: "desktop-v0.30.0",
      currentVersion: "0.29.0",
      canAutoUpdate: false,
    });
  });

  test("prefers in-app updater when it returns ready, available, or stable up-to-date", async () => {
    const calls = installTauri((cmd) => {
      if (cmd === "desktop_update_check") {
        return { kind: "ready", version: "0.32.0", recordingBlocked: false };
      }
      throw new Error(`unexpected ${cmd}`);
    });
    expect(await checkForUpdate("tauri")).toEqual({
      status: "available",
      source: "desktop",
      version: "0.32.0",
      tag: "exo-desktop@0.32.0",
      canAutoUpdate: true,
      readyToInstall: true,
      recordingBlocked: false,
    });
    expect(calls.map((c) => c.cmd)).toEqual(["desktop_update_check"]);

    restoreDom?.();
    installTauri(() => ({ kind: "available", version: "0.32.0", currentVersion: "0.31.1" }));
    expect(await checkForUpdate("tauri")).toEqual({
      status: "available",
      source: "desktop",
      version: "0.32.0",
      tag: "exo-desktop@0.32.0",
      currentVersion: "0.31.1",
      canAutoUpdate: true,
      readyToInstall: false,
    });

    restoreDom?.();
    installTauri(() => ({ kind: "upToDate", currentVersion: "0.32.0" }));
    expect(await checkForUpdate("tauri")).toEqual({
      status: "up-to-date",
      currentVersion: "0.32.0",
    });
  });

  test("falls back to release feed when beta channel reports upToDate from stable manifest", async () => {
    const calls = installTauri((cmd) => {
      if (cmd === "desktop_update_check") {
        return { kind: "upToDate", currentVersion: "0.33.0-beta.1" };
      }
      return { currentVersion: "0.33.0-beta.1", latestVersion: "0.33.0-beta.2", tag: "exo-desktop@0.33.0-beta.2", updateAvailable: true };
    });
    expect(await checkForUpdate("tauri")).toEqual({
      status: "available",
      source: "desktop",
      version: "0.33.0-beta.2",
      tag: "exo-desktop@0.33.0-beta.2",
      currentVersion: "0.33.0-beta.1",
      canAutoUpdate: false,
    });
    expect(calls.map((c) => c.cmd)).toEqual(["desktop_update_check", "check_desktop_update"]);
  });

  test("a malformed answer or a failed command is an error", async () => {
    installTauri(() => ({ latestVersion: "0.30.0" }));
    expect(await checkForUpdate("tauri")).toEqual({ status: "error" });
    restoreDom?.();
    installTauri(() => { throw new Error("offline"); });
    expect(await checkForUpdate("tauri")).toEqual({ status: "error" });
  });

  test("openDesktopRelease asks the desktop app to open the release by its tag", async () => {
    const calls = installTauri(() => undefined);
    await openDesktopRelease("desktop-v0.30.0");
    expect(calls).toEqual([{ cmd: "open_desktop_release", args: { tag: "desktop-v0.30.0" } }]);
  });
});
