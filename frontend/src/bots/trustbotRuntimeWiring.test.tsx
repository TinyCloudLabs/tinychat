// TC-4558: Model & runtime mounts only when a desktop device runner answers turns, so settings cannot be saved
// without taking effect. Checked through BotsSurface -> BotsChat -> BotView.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { initSizeClass } from "@/lib/sizeClass";
import { installDom } from "@/test/dom";
import type { BotChatApi } from "./botChatApi";
import { botPath } from "./botPath";
import type { BotRosterApi } from "./botRosterApi";
import type { BotsApi } from "./botsApi";
import { BotsSurface } from "./BotsSurface";
import { MODEL_RUNTIME_STRINGS as COPY } from "./botsStrings";

const ACCOUNT = "did:pkh:eip155:1:0xabc";

let restore: (() => void) | undefined;
let stopSize: (() => void) | undefined;
let mounted: Root | undefined;
afterEach(() => {
  if (mounted) act(() => mounted!.unmount());
  mounted = undefined;
  stopSize?.();
  stopSize = undefined;
  restore?.();
  restore = undefined;
});

const flush = () => act(async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 5)); });
const unused = () => Promise.reject(new Error("not used"));

async function openPanel(desktop: boolean, runnerActive?: boolean) {
  restore = installDom();
  if (desktop) (window as unknown as { __TAURI_INTERNALS__: object }).__TAURI_INTERNALS__ = {};
  window.innerWidth = 1280;
  window.innerHeight = 900;
  stopSize = initSizeClass(window);
  const host = document.createElement("div");
  document.body.append(host);
  mounted = createRoot(host);
  const rosterApi = {
    list: async () => ({
      bots: [{ key: "main", name: "TrustBot", shape: "pebble", colour: "blue", environment: "private", state: "active", createdAt: "2026-11-01T00:00:00.000Z" }],
      deleted: [], capMode: "flat3", limits: null, canCreate: { private: false, regular: false },
    }),
    create: unused, update: unused, remove: unused,
  } as unknown as BotRosterApi;
  const api = { getBotsStatus: async () => ({ enabled: true }), getAsks: unused, setAsks: unused, listRequests: unused, answerRequest: unused, getMainWeb: unused, setMainWeb: unused } as unknown as BotsApi;
  const chatApi: BotChatApi = {
    listMessages: async () => [], send: () => new Promise<void>(() => {}), readNotice: async () => null, acknowledgeNotice: async (_key, notice) => notice,
  };
  const tcw = {
    session: () => ({ address: "0x0000000000000000000000000000000000000abc", chainId: 1 }),
    hasPermissions: () => false,
    kvForSpace: () => ({}),
  } as unknown as TinyCloudWeb;
  await act(async () => mounted!.render(
    <MemoryRouter initialEntries={[botPath("main")]}>
      <BotsSurface account={ACCOUNT} active api={api} rosterApi={rosterApi} chatApi={chatApi} tcw={tcw} history={null} runnerActive={runnerActive} />
    </MemoryRouter>,
  ));
  await flush();
  await act(async () => host.querySelector<HTMLButtonElement>("h1 button")!.click());
  await flush();
  return host;
}

test("the desktop app's TrustBot panel hides Model & runtime while no device runner is active", async () => {
  const host = await openPanel(true);
  expect(host.querySelector("[data-bot-environment]")).not.toBeNull();
  expect(host.querySelector("[data-bot-runtime]")!.getAttribute("data-bot-runtime")).toBe("tee");
  expect(host.querySelector("[data-bots-model-runtime]")).toBeNull();
});

test("the desktop app's TrustBot panel mounts Model & runtime with all options enabled once a device runner is active", async () => {
  const host = await openPanel(true, true);
  const settings = host.querySelector("[data-bots-model-runtime]")!;
  expect(settings.querySelector("h2")!.textContent).toBe(COPY.title);
  expect([...settings.querySelectorAll<HTMLInputElement>('input[type="radio"]')].map((input) => [input.value, input.checked, input.disabled]))
    .toEqual([["tinycloud-hosted", true, false], ["local", false, false], ["byo-cloud", false, false]]);
  expect(host.querySelector("[data-bot-runtime]")!.getAttribute("data-bot-runtime")).toBe("tee");
});

test("a browser's TrustBot panel never mounts Model & runtime", async () => {
  const host = await openPanel(false, true);
  expect(host.querySelector("[data-bot-environment]")).not.toBeNull();
  expect(host.querySelector("[data-bots-model-runtime]")).toBeNull();
});
