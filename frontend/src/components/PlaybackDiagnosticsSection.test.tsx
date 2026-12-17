import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { PlaybackDiagnosticsSection, SettingsBuildFooter } from "./PlaybackDiagnosticsSection";
import {
  __resetPlaybackDiagnosticsForTests,
  clearPlaybackDiagnostics,
  recordPlaybackDiagnostic,
  setPlaybackDiagnosticsEnabled,
} from "@/lib/audio/playbackDiagnostics";
import { __setInjectedBuildInfoForTests } from "@/lib/buildInfo";
import { PlatformContext, type AppPlatform } from "@/lib/platform";
import { installDom } from "@/test/dom";

class MemoryStorage implements Pick<Storage, "getItem" | "setItem" | "removeItem" | "clear" | "key" | "length"> {
  private readonly items = new Map<string, string>();
  get length() { return this.items.size; }
  clear() { this.items.clear(); }
  getItem(key: string) { return this.items.get(key) ?? null; }
  key(index: number) { return [...this.items.keys()][index] ?? null; }
  removeItem(key: string) { this.items.delete(key); }
  setItem(key: string, value: string) { this.items.set(key, value); }
}

let restoreDom: (() => void) | undefined;
const roots = new Set<Root>();

afterEach(async () => {
  for (const root of roots) {
    await act(async () => root.unmount());
  }
  roots.clear();
  clearPlaybackDiagnostics();
  __resetPlaybackDiagnosticsForTests();
  __setInjectedBuildInfoForTests(null);
  restoreDom?.();
  restoreDom = undefined;
});

function setupDomAndClipboard(platform: AppPlatform = "web") {
  restoreDom ??= installDom({ localStorage: new MemoryStorage() });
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
  return { host, root, copied, platform };
}

describe("PlaybackDiagnosticsSection build provenance", () => {
  test("Copy log exports full diagnostic build metadata including prerelease tag and channel", async () => {
    const { host, root, copied } = setupDomAndClipboard("web");
    __setInjectedBuildInfoForTests({
      version: "0.30.0-beta.27",
      commit: "89936d5abcdef",
      channel: "beta",
    });
    setPlaybackDiagnosticsEnabled(true);
    recordPlaybackDiagnostic("media", { event: "play" });

    await act(async () => {
      root.render(<PlaybackDiagnosticsSection platform="web" />);
    });
    const copyButton = [...host.querySelectorAll("button")].find((button) => button.textContent === "Copy log")!;
    expect(copyButton).toBeDefined();
    expect(copyButton.disabled).toBe(false);

    await act(async () => {
      copyButton.click();
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });

    expect(copied).toHaveLength(1);
    const header = JSON.parse(copied[0]!.split("\n")[0]!) as { kind: string; build: string | null };
    expect(header.kind).toBe("header");
    expect(header.build).toBe("TinyCloud One 0.30.0-beta.27 · web · beta · 89936d5");
  });

  test("SettingsBuildFooter keeps the visible build line clean while exported playback diagnostics stay diagnostic", async () => {
    const { host, root, copied, platform } = setupDomAndClipboard("web");
    __setInjectedBuildInfoForTests({
      version: "0.30.0-beta.27",
      commit: "89936d5abcdef",
      channel: "beta",
    });
    setPlaybackDiagnosticsEnabled(true);
    recordPlaybackDiagnostic("media", { event: "play" });

    await act(async () => {
      root.render(
        <PlatformContext.Provider value={platform}>
          <SettingsBuildFooter />
        </PlatformContext.Provider>,
      );
    });
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });

    const visibleLine = host.querySelector<HTMLElement>("[data-testid=\"build-info\"]")!;
    expect(visibleLine.textContent).toBe("TinyCloud One 0.30.0 (27) · web · 89936d5");
    expect(visibleLine.textContent).not.toContain("beta");

    const copyButton = [...host.querySelectorAll("button")].find((button) => button.textContent === "Copy log")!;
    await act(async () => {
      copyButton.click();
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });

    expect(copied).toHaveLength(1);
    const header = JSON.parse(copied[0]!.split("\n")[0]!) as { build: string | null };
    expect(header.build).toBe("TinyCloud One 0.30.0-beta.27 · web · beta · 89936d5");
  });
});
