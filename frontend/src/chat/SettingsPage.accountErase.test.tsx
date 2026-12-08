import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { StaticRecorderProvider } from "@/capture/recorder/RecorderProvider";
import { AgentAccessProvider } from "./useAgentEnablement";
import { PlatformContext } from "@/lib/platform";
import { installDom } from "@/test/dom";
import { __setVoiceNotesForTests } from "@/lib/voiceNotes/nativeVoiceNotes";

// TC-4416: Settings shows the earlier delete flow unless the server says it runs the account erase.
let cleanDom: (() => void) | undefined;
let previousCustomElements: PropertyDescriptor | undefined;
const realFetch = globalThis.fetch;
let requested: string[] = [];
let roots: Root[] = [];

beforeAll(() => {
  cleanDom = installDom();
  previousCustomElements = Object.getOwnPropertyDescriptor(globalThis, "customElements");
  Object.defineProperty(globalThis, "customElements", { configurable: true, value: window.customElements });
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const root of roots) await act(async () => root.unmount());
  roots = [];
});
afterAll(() => {
  __setVoiceNotesForTests(null, { available: null });
  if (previousCustomElements) Object.defineProperty(globalThis, "customElements", previousCustomElements);
  else Reflect.deleteProperty(globalThis, "customElements");
  cleanDom?.();
});

async function renderSettings(accountEraseEnabled: boolean | undefined): Promise<HTMLDivElement> {
  requested = [];
  // Every request is refused and recorded: this test reads which flow the row starts, not what the server answers.
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requested.push(String(input instanceof Request ? input.url : input));
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  __setVoiceNotesForTests(null, { available: false });
  const { SettingsPage } = await import("./SettingsPage");
  const tcw = { did: "did:example:account", spaceId: "space-1", address: () => "0x00000000000000000000000000000000000000a1" } as unknown as TinyCloudWeb;
  const sessionStore = { getToken: () => "signed-in-token", isExpired: () => false } as unknown as SessionStore;
  const noop = () => {};
  const page = document.createElement("div");
  document.body.append(page);
  const root = createRoot(page);
  roots.push(root);
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/chat/settings/account"]}>
        <PlatformContext.Provider value="web">
          <StaticRecorderProvider value={{ signedIn: true, available: false }}>
            <AgentAccessProvider backendUrl="http://localhost" sessionStore={sessionStore} tcw={tcw} appName="TinyCloud One" openkeyHost="http://localhost">
              <SettingsPage
                address={tcw.address()} did={tcw.did} spaceId={tcw.spaceId} state="ready" error={null}
                onSignOut={noop} signingOut={false} paywallEnabled={false} onBack={noop}
                {...(accountEraseEnabled === undefined ? {} : { accountEraseEnabled })}
                tcw={tcw} memoryRef={createRef<string | null>()} onMemoryUpdated={noop} onImported={noop}
                billingStatus={null} billingTierName={null} onManagePlan={noop} onOpenRates={noop}
                backendUrl="http://localhost" sessionStore={sessionStore}
              />
            </AgentAccessProvider>
          </StaticRecorderProvider>
        </PlatformContext.Provider>
      </MemoryRouter>,
    );
  });
  return page;
}

const NOTE = "Permanently deletes your OpenKey account and destroys its keys. You'll confirm on openkey.so.";
const row = (page: HTMLElement) => [...page.querySelectorAll("button")].find((button) => button.textContent === "Delete OpenKey account");
const occurrences = (text: string, part: string) => text.split(part).length - 1;

for (const [name, value] of [["says nothing", undefined], ["says off", false]] as const) {
  test(`the server ${name}: the earlier delete flow, with its own note under the row`, async () => {
    const page = await renderSettings(value);
    expect(row(page)).toBeDefined();
    expect(occurrences(page.textContent ?? "", NOTE)).toBe(1);
    await act(async () => row(page)!.click());
    // The earlier flow starts at once, without a confirm step, and never calls the erase.
    expect(page.textContent).not.toContain("I understand this can’t be undone.");
    expect(page.textContent).not.toContain("Erase and continue to OpenKey");
    expect(requested.some((url) => url.includes("/api/account/erase"))).toBe(false);
  });
}

test("the server says on: the erase flow, which asks to confirm and has not called the server yet", async () => {
  const page = await renderSettings(true);
  expect(row(page)).toBeDefined();
  expect(occurrences(page.textContent ?? "", NOTE)).toBe(1);
  await act(async () => row(page)!.click());
  expect(page.textContent).toContain("I understand this can’t be undone.");
  expect(page.textContent).toContain("Erase and continue to OpenKey");
  expect(requested.some((url) => url.includes("/api/account/erase"))).toBe(false);
});
