import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { BuildInfoLine } from "./BuildInfoLine";
import { __setInjectedBuildInfoForTests } from "@/lib/buildInfo";
import { __resetDesktopUpdateForTests, __setDesktopUpdateForTests } from "@/lib/desktopUpdate";
import { PlatformContext, type AppPlatform } from "@/lib/platform";
import { __setUpdateCheckForTests, type UpdateCheckOutcome } from "@/lib/updateCheck";
import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";

let restoreDom: (() => void) | undefined;
let clock: FakeClock | undefined;
const roots = new Set<Root>();

beforeEach(() => {
  __resetDesktopUpdateForTests();
});

afterEach(async () => {
  for (const root of roots) {
    await act(async () => root.unmount());
  }
  roots.clear();
  __setInjectedBuildInfoForTests(null);
  __setUpdateCheckForTests(null);
  __resetDesktopUpdateForTests();
  clock?.restore();
  clock = undefined;
  restoreDom?.();
  restoreDom = undefined;
});

async function mountBuildInfo(platform: AppPlatform = "web") {
  restoreDom ??= installDom();
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copied.push(text);
      },
    },
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => {
    root.render(
      <PlatformContext.Provider value={platform}>
        <BuildInfoLine />
      </PlatformContext.Provider>,
    );
  });
  // Flush resolveBuildInfo microtask.
  await act(async () => {
    await Promise.resolve();
  });
  return { host, copied };
}

describe("BuildInfoLine update check and copy interactions", () => {
  test("single click copies build info after 260ms debounce and resets to idle", async () => {
    const { host, copied } = await mountBuildInfo("web");
    clock = installFakeClock();
    const button = host.querySelector<HTMLButtonElement>('[data-testid="build-info"]')!;
    expect(button).not.toBeNull();

    await act(async () => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });
    expect(copied).toHaveLength(0);
    expect(button.textContent).not.toContain("Copied");

    await clock.advance(260);
    await act(async () => {
      await Promise.resolve();
    });
    expect(copied).toHaveLength(1);
    expect(button.textContent).toContain("Copied");

    await clock.advance(1600);
    expect(button.textContent).not.toContain("Copied");
  });

  test("double click cancels pending single-click copy and checks for updates without flashing Copied", async () => {
    let checks = 0;
    let resolveCheck!: (outcome: UpdateCheckOutcome) => void;
    __setUpdateCheckForTests({
      check: () => {
        checks += 1;
        return new Promise<UpdateCheckOutcome>((resolve) => {
          resolveCheck = resolve;
        });
      },
    });
    const { host, copied } = await mountBuildInfo("web");
    clock = installFakeClock();
    const button = host.querySelector<HTMLButtonElement>('[data-testid="build-info"]')!;

    await act(async () => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
      button.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    });
    expect(checks).toBe(1);
    expect(button.textContent).toContain("Checking for updates…");

    // Advance past 260ms debounce: copy must never fire.
    await clock.advance(300);
    expect(copied).toHaveLength(0);
    expect(button.textContent).not.toContain("Copied");

    await act(async () => {
      resolveCheck({ status: "up-to-date" });
      await Promise.resolve();
    });
    expect(button.textContent).toContain("Up to date");
    expect(host.querySelector('[aria-live="polite"]')?.textContent).toBe("Up to date");

    await clock.advance(3000);
    expect(button.textContent).not.toContain("Up to date");
  });

  test("Shift+Enter triggers update check while plain Enter copies immediately", async () => {
    let checks = 0;
    __setUpdateCheckForTests({
      check: async () => {
        checks += 1;
        return { status: "up-to-date" };
      },
    });
    const { host, copied } = await mountBuildInfo("web");
    const button = host.querySelector<HTMLButtonElement>('[data-testid="build-info"]')!;

    await act(async () => {
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(checks).toBe(1);
    expect(copied).toHaveLength(0);
    expect(button.textContent).toContain("Up to date");
  });

  test("web update available renders non-nested Reload action button", async () => {
    __setUpdateCheckForTests({
      check: async () => ({ status: "available", source: "web" }),
    });
    const { host } = await mountBuildInfo("web");
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="build-info"]')!;

    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
      await Promise.resolve();
    });

    const container = host.querySelector<HTMLElement>('[data-testid="build-info"]')!;
    expect(container.tagName).toBe("DIV");
    expect(container.textContent).toContain("Update available");
    const reloadButton = [...container.querySelectorAll("button")].find((node) => node.textContent === "Reload");
    expect(reloadButton).toBeDefined();
    expect(reloadButton?.closest("button")).toBe(reloadButton);
  });

  test("desktop inline results and screen reader messages identify the installed channel", async () => {
    __setUpdateCheckForTests({ check: async () => ({ status: "up-to-date", currentVersion: "0.29.1" }) });
    const { host } = await mountBuildInfo("tauri");
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="build-info"]')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    });
    expect(trigger.textContent).toContain("Up to date on stable");
    expect(host.querySelector('[aria-live="polite"]')?.textContent).toBe("Up to date on stable");
  });

  test("desktop update available renders version and invokes openDesktopRelease on View release", async () => {
    const opened: string[] = [];
    __setUpdateCheckForTests({
      check: async () => ({
        status: "available",
        source: "desktop",
        version: "0.24.0",
        tag: "exo-desktop@0.24.0",
      }),
      openRelease: async (tag) => {
        opened.push(tag);
      },
    });
    const { host } = await mountBuildInfo("tauri");
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="build-info"]')!;

    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
      await Promise.resolve();
    });

    const container = host.querySelector<HTMLElement>('[data-testid="build-info"]')!;
    expect(container.textContent).toContain("Update available (v0.24.0)");
    const viewRelease = [...container.querySelectorAll("button")].find((node) => node.textContent === "View release")!;
    expect(viewRelease).toBeDefined();

    await act(async () => {
      viewRelease.click();
      await Promise.resolve();
    });
    expect(opened).toEqual(["exo-desktop@0.24.0"]);
  });

  test("iOS and Android show honest app store fallback notice", async () => {
    const { host } = await mountBuildInfo("ios");
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="build-info"]')!;

    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
      await Promise.resolve();
    });
    expect(trigger.textContent).toContain("Check your app store for updates");
  });

  test("coalesces concurrent checks and times out hanging check after 10s with opaque error", async () => {
    let checks = 0;
    __setUpdateCheckForTests({
      check: () => {
        checks += 1;
        return new Promise<UpdateCheckOutcome>(() => {});
      },
    });
    const { host } = await mountBuildInfo("web");
    clock = installFakeClock();
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="build-info"]')!;

    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
      trigger.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    });
    expect(checks).toBe(1);
    expect(trigger.textContent).toContain("Checking for updates…");

    await clock.advance(10_000);
    expect(trigger.textContent).toContain("Couldn't check for updates");
  });

  test("renders clean version and build number without beta or stable channel labels", async () => {
    __setInjectedBuildInfoForTests({
      version: "0.30.0-beta.27",
      commit: "89936d5abcdef",
      channel: "beta",
    });
    const { host } = await mountBuildInfo("web");
    const button = host.querySelector<HTMLButtonElement>('[data-testid="build-info"]')!;
    expect(button.textContent).toBe("TinyCloud One 0.30.0 (27) · web · 89936d5");
    expect(button.textContent).not.toContain("beta");
    expect(button.textContent).not.toContain("stable");
  });

  test("desktop auto-update renders clickable Update button and handles install errors with View release fallback", async () => {
    let installs = 0;
    const opened: string[] = [];
    __setDesktopUpdateForTests(
      { phase: "idle" },
      {
        install: async () => {
          installs += 1;
          return "error";
        },
      },
    );
    __setUpdateCheckForTests({
      check: async () => ({
        status: "available",
        source: "desktop",
        version: "0.32.0",
        tag: "exo-desktop@0.32.0",
        canAutoUpdate: true,
        readyToInstall: false,
      }),
      openRelease: async (tag) => {
        opened.push(tag);
      },
    });
    const { host } = await mountBuildInfo("tauri");
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="build-info"]')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
      await Promise.resolve();
    });

    const container = host.querySelector<HTMLElement>('[data-testid="build-info"]')!;
    expect(container.textContent).toContain("Update available (v0.32.0)");
    const updateBtn = [...container.querySelectorAll("button")].find((node) => node.textContent === "Update")!;
    expect(updateBtn).toBeDefined();

    await act(async () => {
      updateBtn.click();
      await Promise.resolve();
    });
    expect(installs).toBe(1);
    expect(container.textContent).toContain("Couldn't install update");
    const viewRelease = [...container.querySelectorAll("button")].find((node) => node.textContent === "View release")!;
    expect(viewRelease).toBeDefined();
    await act(async () => {
      viewRelease.click();
      await Promise.resolve();
    });
    expect(opened).toEqual(["exo-desktop@0.32.0"]);
  });

  test("desktop passive updater states show download progress, installing, ready restart button, and recording guard", async () => {
    let installs = 0;
    __setDesktopUpdateForTests(
      { phase: "downloading", version: "0.32.0", downloadedBytes: 50, totalBytes: 100 },
      {
        install: async () => {
          installs += 1;
          return "restarting";
        },
      },
    );
    const { host } = await mountBuildInfo("tauri");
    expect(host.textContent).toContain("Downloading v0.32.0 (50%)…");

    await act(async () => {
      __setDesktopUpdateForTests({ phase: "ready", version: "0.32.0", recordingBlocked: true });
    });
    expect(host.textContent).toContain("Update available (v0.32.0) · Finish recording to update");
    expect(host.querySelector("button")).toBeNull();

    await act(async () => {
      __setDesktopUpdateForTests({ phase: "ready", version: "0.32.0", recordingBlocked: false });
    });
    expect(host.textContent).toContain("Update available (v0.32.0)");
    const restartBtn = [...host.querySelectorAll("button")].find((node) => node.textContent === "Restart to update")!;
    expect(restartBtn).toBeDefined();
    await act(async () => {
      restartBtn.click();
      await Promise.resolve();
    });
    expect(installs).toBe(1);

    await act(async () => {
      __setDesktopUpdateForTests({ phase: "installing", version: "0.32.0" });
    });
    expect(host.textContent).toContain("Installing v0.32.0…");
  });
});
