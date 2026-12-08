import { afterAll, beforeAll, expect, test } from "bun:test";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { StaticRecorderProvider } from "@/capture/recorder/RecorderProvider";
import { AgentAccessProvider } from "./useAgentEnablement";
import { appPlatform, PlatformContext, type AppPlatform } from "@/lib/platform";
import { installDom } from "@/test/dom";
import { __setVoiceNotesForTests } from "@/lib/voiceNotes/nativeVoiceNotes";

// App Store 5.1.1(v): Settings → Account offers "Delete OpenKey account", which opens
// OpenKey's deletion page outside the app.
// App Store 5.1.1(i): it also links the privacy policy, on every platform.

let cleanDom: (() => void) | undefined;
let previousCustomElements: PropertyDescriptor | undefined;

beforeAll(() => {
  cleanDom = installDom();
  previousCustomElements = Object.getOwnPropertyDescriptor(globalThis, "customElements");
  Object.defineProperty(globalThis, "customElements", { configurable: true, value: window.customElements });
});
afterAll(() => {
  __setVoiceNotesForTests(null, { available: null });
  if (previousCustomElements) Object.defineProperty(globalThis, "customElements", previousCustomElements);
  else Reflect.deleteProperty(globalThis, "customElements");
  cleanDom?.();
});

async function renderSettings(platform: AppPlatform): Promise<HTMLDivElement> {
  __setVoiceNotesForTests(null, { available: false });
  // Loaded after beforeAll installs the DOM, as SettingsPage.web.test.tsx does: its imports read window at load.
  const { SettingsPage } = await import("./SettingsPage");
  const tcw = { did: "did:example:account", spaceId: "space-1", address: () => "0x00000000000000000000000000000000000000a1" } as unknown as TinyCloudWeb;
  const sessionStore = { getToken: () => "signed-in-token" } as unknown as SessionStore;
  const noop = () => {};
  const page = document.createElement("div");
  page.innerHTML = renderToStaticMarkup(
    <MemoryRouter initialEntries={["/chat/settings/account"]}>
      <PlatformContext.Provider value={platform}>
        <StaticRecorderProvider value={{ signedIn: true, available: false }}>
          <AgentAccessProvider backendUrl="http://localhost" sessionStore={sessionStore} tcw={tcw} appName="TinyCloud One" openkeyHost="http://localhost">
            <SettingsPage
              address={tcw.address()} did={tcw.did} spaceId={tcw.spaceId} state="ready" error={null}
              onSignOut={noop} signingOut={false} paywallEnabled={false} onBack={noop}
              tcw={tcw} memoryRef={createRef<string | null>()} onMemoryUpdated={noop} onImported={noop}
              billingStatus={null} billingTierName={null} onManagePlan={noop} onOpenRates={noop}
              backendUrl="http://localhost" sessionStore={sessionStore}
            />
          </AgentAccessProvider>
        </StaticRecorderProvider>
      </PlatformContext.Provider>
    </MemoryRouter>,
  );
  return page;
}

function accountSection(page: HTMLElement): Element | undefined {
  return [...page.querySelectorAll("h2")].find((heading) => heading.textContent === "Account")?.closest("section, div[class*='rounded']") ?? undefined;
}

test("the Account section offers Delete OpenKey account beside Sign out", async () => {
  expect(appPlatform()).toBe("web");
  const page = await renderSettings("web");
  const buttons = [...page.querySelectorAll("button")];
  const del = buttons.find((button) => button.textContent === "Delete OpenKey account");
  expect(del).toBeDefined();
  const section = accountSection(page);
  expect(section?.contains(del!)).toBe(true);
  expect(section?.textContent).toContain("Sign out");
  expect(section?.textContent).toContain("You'll confirm on openkey.so.");
});

test("the Account section puts Delete my recordings first above Delete OpenKey account (TC-3136)", async () => {
  const page = await renderSettings("web");
  const buttons = [...page.querySelectorAll("button")];
  const recordings = buttons.find((button) => button.textContent === "Delete my recordings first");
  const del = buttons.find((button) => button.textContent === "Delete OpenKey account");
  expect(recordings).toBeDefined();
  expect(recordings!.compareDocumentPosition(del!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("desktop, which has no fixed-URL opener for it, shows no deletion row", async () => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
  try {
    expect(appPlatform()).toBe("tauri");
    const page = await renderSettings("tauri");
    expect(page.textContent).not.toContain("Delete OpenKey account");
  } finally {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  }
});

test("the Account section links the privacy policy, on the web and on desktop", async () => {
  for (const platform of ["web", "tauri"] as const) {
    if (platform === "tauri") Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    try {
      const page = await renderSettings(platform);
      const link = [...page.querySelectorAll("button")].find((button) => button.textContent === "Privacy policy");
      expect(link).toBeDefined();
      expect(accountSection(page)?.contains(link!)).toBe(true);
    } finally {
      Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    }
  }
});
