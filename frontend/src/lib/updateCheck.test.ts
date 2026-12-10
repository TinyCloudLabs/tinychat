import { afterEach, describe, expect, test } from "bun:test";

import { checkForUpdate, openDesktopRelease } from "./updateCheck";
import { installDom } from "@/test/dom";

let restoreDom: (() => void) | undefined;

afterEach(() => {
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
    expect(calls.map((call) => call.cmd)).toEqual(["check_desktop_update"]);
  });

  test("an available update carries the new and the running version and the release tag", async () => {
    installTauri(() => ({ currentVersion: "0.29.0", latestVersion: "0.30.0", tag: "desktop-v0.30.0", updateAvailable: true }));
    expect(await checkForUpdate("tauri")).toEqual({
      status: "available",
      source: "desktop",
      version: "0.30.0",
      tag: "desktop-v0.30.0",
      currentVersion: "0.29.0",
    });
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
