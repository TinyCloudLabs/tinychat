import { afterAll, afterEach, describe, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { RootRoute } from "../landing/RootRoute";
import { useLocalThreadStorage } from "../lib/threadStore";
import { accountStorageKey } from "../lib/voiceNotes/sourcePins";
import { installDom } from "../test/dom";
import { HomeEntryGate } from "./HomeEntryGate";
import { FIRST_SCREEN_CACHE_KEY, readCachedFirstScreen, readFirstScreen, writeFirstScreen, type FirstScreen } from "./firstScreenStore";
import { installFakeLocalStorage } from "./firstScreenTestStorage";

const testHome = mkdtempSync(join("/var/tmp", "TC-2079."));
for (const name of ["HOME", "BUN_INSTALL_CACHE_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "TC_PROFILE_DIR"]) process.env[name] = testHome;
afterAll(() => rmSync(testHome, { recursive: true, force: true }));

const DID = "did:a";
const KEY = accountStorageKey(FIRST_SCREEN_CACHE_KEY, DID);
let root: Root | null = null;
let restoreDom: (() => void) | null = null;
let restoreStorage: (() => void) | null = null;
let values = new Map<string, string>();
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  restoreDom?.();
  restoreStorage?.();
  restoreDom = restoreStorage = null;
  jest.useRealTimers();
});

function useStorage(options?: { throwing?: boolean }) {
  const fake = installFakeLocalStorage(options);
  values = fake.values;
  restoreStorage = fake.uninstall;
}

const cached = () => readCachedFirstScreen(DID);
const screenAt = (host: HTMLElement) => host.querySelector('[data-testid="screen"]')?.textContent ?? null;

function Screen({ load }: { load: () => Promise<FirstScreen> }) {
  const { pathname } = useLocation();
  return <HomeEntryGate load={load} cached={cached}><p data-testid="screen">{pathname}</p></HomeEntryGate>;
}

async function mount(load: () => Promise<FirstScreen>, beforeRender?: () => void) {
  expect(process.env.HOME).toBe(testHome);
  restoreDom = installDom();
  beforeRender?.();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(
    <MemoryRouter initialEntries={["/"]}>
      <Routes>
        <Route path="/" element={<RootRoute />} />
        <Route path="/chat/*" element={<Screen load={load} />} />
      </Routes>
    </MemoryRouter>,
  ));
  return host;
}

describe("Home entry with a device-local copy of the choice", () => {
  test("cached Apps opens Apps at once, before the SQL read resolves and without any timer", async () => {
    useStorage();
    values.set(KEY, "apps");
    jest.useFakeTimers();
    const { promise } = Promise.withResolvers<FirstScreen>();
    const load = jest.fn(() => promise);
    const host = await mount(load);
    expect(screenAt(host)).toBe("/chat/apps");
    expect(load).toHaveBeenCalledTimes(1);
  });

  test("cached Feed opens Feed at once while the read is pending", async () => {
    useStorage();
    values.set(KEY, "feed");
    jest.useFakeTimers();
    const host = await mount(() => new Promise<FirstScreen>(() => {}));
    expect(screenAt(host)).toBe("/chat/feed");
  });

  test("a later SQL answer refreshes the copy but never moves the user", async () => {
    useStorage();
    jest.useFakeTimers();
    const account = useLocalThreadStorage({} as TinyCloudWeb);
    await writeFirstScreen(account, "apps");
    const slow = Promise.withResolvers<void>();
    const host = await mount(async () => { await slow.promise; return readFirstScreen(account, DID); });
    expect(screenAt(host)).toBe("/chat/feed");
    expect(values.get(KEY)).toBeUndefined();
    await act(async () => slow.resolve());
    expect(values.get(KEY)).toBe("apps");
    expect(screenAt(host)).toBe("/chat/feed");
  });

  test("a late Apps answer applies on the next launch, never to the open in progress (Local-First 1.5)", async () => {
    useStorage();
    jest.useFakeTimers();
    const late = Promise.withResolvers<FirstScreen>();
    const first = await mount(async () => {
      const screen = await late.promise;
      values.set(KEY, screen);
      return screen;
    });
    expect(screenAt(first)).toBe("/chat/feed");
    await act(async () => late.resolve("apps"));
    expect(screenAt(first)).toBe("/chat/feed");
    await act(async () => root!.unmount());
    root = null;
    restoreDom?.();
    restoreDom = null;
    const next = await mount(() => new Promise<FirstScreen>(() => {}));
    expect(screenAt(next)).toBe("/chat/apps");
  });

  test("a failing read with a copy still opens from the copy", async () => {
    useStorage();
    values.set(KEY, "apps");
    jest.useFakeTimers();
    const host = await mount(() => Promise.reject(new Error("node down")));
    await act(async () => {});
    expect(screenAt(host)).toBe("/chat/apps");
  });

  test("a corrupt copy opens Feed immediately", async () => {
    useStorage();
    values.set(KEY, "garbage");
    jest.useFakeTimers();
    const host = await mount(() => new Promise<FirstScreen>(() => {}));
    expect(screenAt(host)).toBe("/chat/feed");
  });

  test("a failing first-screen cache read opens Feed", async () => {
    useStorage();
    jest.useFakeTimers();
    const host = await mount(async () => "apps", () => {
      const storage = window.localStorage;
      const getItem = storage.getItem.bind(storage);
      storage.getItem = (key: string) => {
        if (key === accountStorageKey(FIRST_SCREEN_CACHE_KEY, DID)) throw new Error("storage unavailable");
        return getItem(key);
      };
    });
    expect(screenAt(host)).toBe("/chat/feed");
  });
});
