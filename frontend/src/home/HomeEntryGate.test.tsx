import { afterAll, afterEach, describe, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { act, StrictMode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { RootRoute } from "../landing/RootRoute";
import { installDom } from "../test/dom";
import { HomeEntryGate } from "./HomeEntryGate";
import type { FirstScreen } from "./firstScreenStore";
const testHome = mkdtempSync(join("/var/tmp", "TC-2040."));
for (const name of ["HOME", "BUN_INSTALL_CACHE_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "TC_PROFILE_DIR"]) process.env[name] = testHome;
afterAll(() => rmSync(testHome, { recursive: true, force: true }));

let root: Root | null = null;
let restore: (() => void) | null = null;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  restore?.();
  restore = null;
});

function Screen({ load }: { load: () => Promise<FirstScreen> }) {
  const { pathname, search, hash } = useLocation();
  return <HomeEntryGate load={load}><p data-testid="screen">{pathname + search + hash}</p></HomeEntryGate>;
}

async function mount(entry: string, load: () => Promise<FirstScreen>) {
  expect(process.env.HOME).toBe(testHome);
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/" element={<RootRoute />} />
        <Route path="/chat/*" element={<Screen load={load} />} />
      </Routes>
    </MemoryRouter>,
  ));
  return host;
}

describe("Home ordinary entry", () => {
  test("a cache miss paints Feed immediately and preserves the query and fragment", async () => {
    const { promise, resolve } = Promise.withResolvers<FirstScreen>();
    const load = jest.fn(() => promise);
    const host = await mount("/?x=1#share=abc", load);
    expect(host.querySelector('[data-testid="screen"]')?.textContent).toBe("/chat/feed?x=1#share=abc");
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => resolve("apps"));
    expect(host.querySelector('[data-testid="screen"]')?.textContent).toBe("/chat/feed?x=1#share=abc");
  });

  test("a failing refresh leaves Feed visible", async () => {
    const host = await mount("/", () => Promise.reject(new Error("node down")));
    expect(host.querySelector('[data-testid="screen"]')?.textContent).toBe("/chat/feed");
  });

  test("explicit Chat, Feed and Apps deep links never wait for or read the choice", async () => {
    for (const path of ["/chat", "/chat/feed", "/chat/apps"]) {
      const load = () => { throw new Error("deep link must not load the preference"); };
      const host = await mount(path, load);
      expect(host.querySelector('[data-testid="screen"]')?.textContent).toBe(path);
      await act(async () => root!.unmount());
      root = null;
      restore?.();
      restore = null;
    }
  });
});

describe("one decision per entry (remounts, StrictMode, deep links)", () => {
  const screenAt = (host: HTMLElement) => host.querySelector('[data-testid="screen"]')?.textContent ?? null;
  let remount: () => void = () => {};

  function Remountable({ load }: { load: () => Promise<FirstScreen> }) {
    const [generation, setGeneration] = useState(0);
    remount = () => setGeneration((n) => n + 1);
    return <Screen key={generation} load={load} />;
  }

  async function mountControlled(entry: string, load: () => Promise<FirstScreen>, strict = false) {
    restore = installDom();
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const tree = (
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/" element={<RootRoute />} />
          <Route path="/chat/*" element={<Remountable load={load} />} />
        </Routes>
      </MemoryRouter>
    );
    await act(async () => root!.render(strict ? <StrictMode>{tree}</StrictMode> : tree));
    return host;
  }

  test("a remount while refresh is pending still shows Feed and refreshes once", async () => {
    const { promise, resolve } = Promise.withResolvers<FirstScreen>();
    const load = jest.fn(() => promise);
    const host = await mountControlled("/", load);
    expect(screenAt(host)).toBe("/chat/feed");
    await act(async () => remount());
    expect(screenAt(host)).toBe("/chat/feed");
    await act(async () => resolve("apps"));
    expect(screenAt(host)).toBe("/chat/feed");
    expect(load).toHaveBeenCalledTimes(1);
  });

  test("StrictMode refreshes once", async () => {
    const load = jest.fn(async (): Promise<FirstScreen> => "apps");
    const host = await mountControlled("/", load, true);
    expect(screenAt(host)).toBe("/chat/feed");
    expect(load).toHaveBeenCalledTimes(1);
  });
});
