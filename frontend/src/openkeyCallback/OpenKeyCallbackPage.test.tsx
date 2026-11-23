import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { BrowserRouter, MemoryRouter } from "react-router-dom";

import { ACCOUNT_SETUP_URL } from "@/lib/accountSetup";
import { installDom } from "@/test/dom";
import { OpenKeyCallbackPage } from "./OpenKeyCallbackPage";
import { OPENKEY_CALLBACK_PATH, openkeyCallbackStrings } from "./strings";

const SECRETS = ["code=SECRET-CODE-1", "state=SECRET-STATE-2", "error=SECRET-ERROR-3", "SECRET-FRAGMENT-4"];
const ADDRESS = `${OPENKEY_CALLBACK_PATH}?${SECRETS[0]}&${SECRETS[1]}&${SECRETS[2]}#${SECRETS[3]}`;

let cleanupDom: (() => void) | undefined;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  cleanupDom?.();
  cleanupDom = undefined;
});

describe("the OpenKey callback page", () => {
  test("shows the written words and one button to tinycloud.one", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={[OPENKEY_CALLBACK_PATH]}><OpenKeyCallbackPage /></MemoryRouter>,
    );
    expect(openkeyCallbackStrings).toEqual({
      heading: "Finish signing in on the app",
      body: "This page finishes signing in to the TinyCloud One phone app, so it can't sign you in here. Open TinyCloud One on your phone and sign in from there.",
      button: "Go to tinycloud.one",
    });
    expect(html).toMatch(/<h1[^>]*>Finish signing in on the app<\/h1>/);
    expect(html).toContain("This page finishes signing in to the TinyCloud One phone app, so it can&#x27;t sign you in here. Open TinyCloud One on your phone and sign in from there.");
    expect(html).toContain(`<a href="${ACCOUNT_SETUP_URL}"`);
    expect(html).toContain("Go to tinycloud.one</a>");
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).not.toContain("Don&#x27;t have the app");
  });

  test("a code, state, error or fragment in the address never reaches the page", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={[ADDRESS]}><OpenKeyCallbackPage /></MemoryRouter>,
    );
    for (const secret of SECRETS) expect(html).not.toContain(secret);
    expect(html).not.toContain("SECRET");
  });

  test("on mount the address loses its query and fragment, in place and not as a new history entry", async () => {
    cleanupDom = installDom();
    window.history.pushState({ marker: 1 }, "", ADDRESS);
    const before = window.history.length;
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<BrowserRouter><OpenKeyCallbackPage /></BrowserRouter>));
    expect(window.location.pathname).toBe(OPENKEY_CALLBACK_PATH);
    expect(window.location.search).toBe("");
    expect(window.location.hash).toBe("");
    expect(window.history.length).toBe(before);
    expect(host.textContent).not.toContain("SECRET");
    expect(host.innerHTML).not.toContain("SECRET");
  });

  test("the page sends nothing: it makes no request and sets no storage while it mounts", async () => {
    cleanupDom = installDom();
    window.history.pushState({}, "", ADDRESS);
    const requests: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => { requests.push(String(input)); return new Response("{}"); }) as typeof fetch;
    const writes: string[] = [];
    const realSetItem = window.localStorage.setItem.bind(window.localStorage);
    window.localStorage.setItem = (key: string, value: string) => { writes.push(key); realSetItem(key, value); };
    try {
      const host = document.createElement("div");
      document.body.append(host);
      root = createRoot(host);
      await act(async () => root!.render(<BrowserRouter><OpenKeyCallbackPage /></BrowserRouter>));
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(requests).toEqual([]);
    expect(writes).toEqual([]);
  });
});

describe("index.html strips the address before any module runs", () => {
  const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]!).find((body) => body.includes("openkey"))!;

  function run(pathname: string, search: string, hash: string) {
    const calls: string[] = [];
    const location = { pathname, search, hash, replace: (target: string) => { calls.push(`replace ${target}`); } };
    runInNewContext(script, {
      window: {
        location,
        history: { state: null, replaceState: (_state: unknown, _title: string, target: string) => { calls.push(`state ${target}`); } },
      },
    });
    return calls;
  }

  test("the callback path keeps only the path, with or without a trailing slash", () => {
    expect(run("/openkey/callback", `?${SECRETS[0]}&${SECRETS[1]}`, `#${SECRETS[3]}`)).toEqual(["state /openkey/callback"]);
    expect(run("/openkey/callback/", `?${SECRETS[2]}`, "")).toEqual(["state /openkey/callback/"]);
  });

  test("other paths and a bare callback path are left alone", () => {
    expect(run("/openkey/callback", "", "")).toEqual([]);
    expect(run("/chat/feed", "?code=x&state=y", "#z")).toEqual([]);
    expect(run("/openkey/callbacks", "?code=x", "")).toEqual([]);
  });
});
