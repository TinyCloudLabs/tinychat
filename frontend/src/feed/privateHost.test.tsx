import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SessionStore } from "@tinyboilerplate/client";
import type { Window as HappyWindow } from "happy-dom";
import { installDom } from "@/test/dom";
import { closeLinkSheet } from "./inAppLink";
import { isPrivateHost } from "./privateHost";

const actualSheet = { ...(await import("../components/ui/bottom-sheet")) };

afterAll(() => {
  mock.module("../components/ui/bottom-sheet", () => actualSheet);
});

mock.module("../components/ui/bottom-sheet", () => ({
  ...actualSheet,
  BottomSheet: (props: { open: boolean; title: ReactNode; children?: ReactNode; contentProps?: Record<string, string> }) =>
    props.open ? <div role="dialog" aria-label={String(props.title)} {...props.contentProps}>{props.children}</div> : null,
}));

const { LinkSheet } = await import("./LinkSheet");
const { FeedLink, LinkSheetHost } = await import("./FeedLink");

describe("isPrivateHost", () => {
  test("private-network hosts", () => {
    for (const url of [
      "https://nas.tail1234.ts.net/files",
      "https://box.TAIL1234.TS.NET./",
      "https://foo.ts.net../",
      "http://printer.local/status",
      "http://localhost:3000/",
      "http://app.localhost/",
      "http://intranet/",
      "http://router.lan/",
      "https://api.default.svc/",
      "https://10.0.0.1.in-addr.arpa/",
      "https://db.prod.cluster.local/",
      "https://metadata.google.internal/",
      "http://10.0.0.8/",
      "http://172.16.4.1/",
      "http://172.31.255.255/",
      "http://192.0.0.1/",
      "http://192.0.2.1/",
      "http://192.88.99.1/",
      "http://192.168.1.1/",
      "http://198.18.0.1/",
      "http://198.51.100.1/",
      "http://203.0.113.1/",
      "http://224.0.0.1/",
      "http://127.0.0.1:8080/",
      "http://0x7f.1/",
      "http://100.64.0.1/",
      "http://100.101.102.103/",
      "http://100.127.255.255/",
      "http://169.254.169.254/latest",
      "http://0.0.0.0/",
      "http://[::1]/",
      "http://[::127.0.0.1]/",
      "http://[::ffff:0:127.0.0.1]/",
      "http://[64:ff9b::10.0.0.1]/",
      "http://[64:ff9b:1::1]/",
      "http://[3fff::1]/",
      "http://[5f00::1]/",
      "http://[fd7a:115c:a1e0::1]/",
      "http://[fc00::1]/",
      "http://[fe80::1]/",
      "http://[fec0::1]/",
      "http://[ff02::1]/",
      "http://[::ffff:192.168.0.1]/",
    ]) {
      expect(isPrivateHost(url), url).toBe(true);
    }
  });

  test("public hosts and unparseable input", () => {
    for (const url of [
      "https://example.com/",
      "https://github.com/TinyCloudLabs/tinychat",
      "https://ts.net/",
      "https://ts.net.example.com/",
      "https://local.example.com/",
      "http://8.8.8.8/",
      "http://100.63.255.255/",
      "http://100.128.0.1/",
      "http://172.15.0.1/",
      "http://172.32.0.1/",
      "http://192.169.0.1/",
      "http://[2606:4700:4700::1111]/",
      "http://[::ffff:8.8.8.8]/",
      "http://[::8.8.8.8]/",
      "http://[64:ff9b::8.8.8.8]/",
      "not a url",
      "",
    ]) {
      expect(isPrivateHost(url), url).toBe(false);
    }
  });
});

let restore: (() => void) | undefined;
let root: Root | undefined;
const originalFetch = globalThis.fetch;

afterEach(async () => {
  closeLinkSheet();
  if (root) await act(async () => root!.unmount());
  root = undefined;
  globalThis.fetch = originalFetch;
  if (!restore) return;
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  delete (window as { __TAURI_EVENT_PLUGIN_INTERNALS__?: unknown }).__TAURI_EVENT_PLUGIN_INTERNALS__;
  restore?.();
  restore = undefined;
});

function setupDom() {
  restore = installDom();
  (window as unknown as HappyWindow).happyDOM.settings.disableIframePageLoading = true;
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
}

function makeSessionStore(): SessionStore {
  return {
    getToken: () => "session-jwt",
    setToken: () => {},
    clear: () => {},
    isExpired: () => false,
  } as unknown as SessionStore;
}

async function settle(ticks = 20) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Bun.sleep(5); });
}

async function waitForSelector(selector: string, timeoutMs = 2_000): Promise<Element> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = document.querySelector(selector);
    if (found) {
      await settle(4);
      return found;
    }
    await act(async () => { await Bun.sleep(10); });
  }
  const found = document.querySelector(selector);
  if (!found) throw new Error(`Timed out waiting for ${selector}`);
  return found;
}

describe("LinkSheet on a private-network link", () => {
  test("web: shows the private-network note with Open in browser and never asks the link-preview backend", async () => {
    setupDom();
    const fetchMock = mock(async () => new Response("{}", { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    for (const url of ["https://nas.tail1234.ts.net/files", "http://192.168.1.20/", "http://printer.local/"]) {
      await act(async () => root!.render(
        <LinkSheet url={url} open onOpenChange={() => {}} backendUrl="https://api.example.test" sessionStore={makeSessionStore()} />,
      ));
      await settle();

      const sheet = document.querySelector("[data-link-sheet]")!;
      expect(sheet.textContent).toContain("This page is on a private network.");
      expect(sheet.textContent).not.toContain("Couldn’t load a reader preview");
      expect(sheet.textContent).not.toContain("only opens in a browser");
      expect(sheet.querySelector("iframe")).toBeNull();
      const open = [...sheet.querySelectorAll("a")].filter((a) => a.textContent?.includes("Open in browser"));
      expect(open.length).toBeGreaterThan(0);
      expect(open.every((a) => a.getAttribute("href") === url)).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("web: a public link still frames the page", async () => {
    setupDom();
    await act(async () => root!.render(<LinkSheet url="https://example.org/post" open onOpenChange={() => {}} />));
    await settle();
    const sheet = document.querySelector("[data-link-sheet]")!;
    expect(sheet.textContent).not.toContain("private network");
    expect(sheet.querySelector("iframe")?.getAttribute("src")).toBe("https://example.org/post");
  });

  test("desktop: shows the note and starts no child WebView", async () => {
    setupDom();
    const invoke = mock(async (_cmd: string, _args?: Record<string, unknown>) => null);
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };
    await act(async () => root!.render(<LinkSheet url="https://nas.tail1234.ts.net/files" open onOpenChange={() => {}} />));
    await settle();

    const sheet = document.querySelector("[data-link-sheet]")!;
    expect(sheet.textContent).toContain("This page is on a private network.");
    expect(sheet.querySelector("[data-tauri-child-webview]")).toBeNull();
    expect(invoke.mock.calls.some(([cmd]) => cmd === "in_app_webview_open")).toBe(false);
  });

  test("desktop FeedLink: https private link opens sheet with Open in browser; http private link opens sheet with Copy link", async () => {
    setupDom();
    const invoke = mock(async (_cmd: string, _args?: Record<string, unknown>) => null);
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };

    await act(async () => root!.render(
      <>
        <FeedLink href="https://nas.tail1234.ts.net/files">Tailnet</FeedLink>
        <FeedLink href="http://192.168.1.20/">LAN</FeedLink>
        <LinkSheetHost />
      </>,
    ));

    const links = [...document.querySelectorAll("a")];
    const httpsClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    await act(async () => { links[0]!.dispatchEvent(httpsClick); });
    expect(httpsClick.defaultPrevented).toBe(true);

    const httpsSheet = await waitForSelector("[data-link-sheet]");
    expect(httpsSheet.textContent).toContain("This page is on a private network.");
    const openInBrowser = [...httpsSheet.querySelectorAll("a")].find((a) => a.textContent?.includes("Open in browser"));
    expect(openInBrowser).toBeTruthy();
    await act(async () => { openInBrowser!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    expect(invoke.mock.calls).toContainEqual(["plugin:opener|open_url", { url: "https://nas.tail1234.ts.net/files" }]);
    expect(invoke.mock.calls.some(([cmd]) => cmd === "in_app_webview_open")).toBe(false);

    invoke.mockClear();
    closeLinkSheet();
    await settle(4);

    const httpClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    await act(async () => { links[1]!.dispatchEvent(httpClick); });
    expect(httpClick.defaultPrevented).toBe(true);

    const httpSheet = await waitForSelector("[data-link-sheet]");
    expect(httpSheet.textContent).toContain("This page is on a private network.");
    expect([...httpSheet.querySelectorAll("a")].filter((a) => a.textContent?.includes("Open in browser"))).toHaveLength(0);
    expect([...httpSheet.querySelectorAll("button")].some((b) => b.textContent?.includes("Copy link"))).toBe(true);
    expect(invoke.mock.calls.some(([cmd]) => cmd === "in_app_webview_open")).toBe(false);
    expect(invoke.mock.calls.some(([cmd]) => cmd === "plugin:opener|open_url")).toBe(false);
  });

  test("desktop: navigating to a private host closes the child WebView and shows the fallback", async () => {
    setupDom();
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = () => ({
      x: 24, y: 80, left: 24, top: 80, right: 824, bottom: 680, width: 800, height: 600, toJSON: () => ({}),
    });
    const eventHandlers = new Map<string, (ev: { payload: unknown }) => void>();
    const callbacks = new Map<number, (ev: { payload: unknown }) => void>();
    let nextId = 1;
    const invoke = mock(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "plugin:event|listen" && typeof args?.event === "string" && typeof args?.handler === "number") {
        const fn = callbacks.get(args.handler);
        if (fn) eventHandlers.set(args.event, fn);
        return args.handler;
      }
      return null;
    });
    (window as { __TAURI_EVENT_PLUGIN_INTERNALS__?: unknown }).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener: () => {},
    };
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
      invoke,
      transformCallback: (cb?: (ev: { payload: unknown }) => void) => {
        const id = nextId++;
        if (cb) callbacks.set(id, cb);
        return id;
      },
    };

    try {
      await act(async () => root!.render(<LinkSheet url="https://example.org/start" open onOpenChange={() => {}} />));
      await settle();
      expect(invoke.mock.calls.some(([cmd]) => cmd === "in_app_webview_open")).toBe(true);
      const onNavigated = eventHandlers.get("exo://in-app-webview-navigated");
      expect(onNavigated).toBeTruthy();

      await act(async () => { onNavigated!({ payload: "https://nas.tail1234.ts.net/files" }); });
      await settle();

      const sheet = document.querySelector("[data-link-sheet]")!;
      expect(sheet.textContent).toContain("This page is on a private network.");
      expect(sheet.querySelector("[data-tauri-child-webview]")).toBeNull();
      expect(invoke.mock.calls.some(([cmd]) => cmd === "in_app_webview_close")).toBe(true);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origGetRect;
    }
  });
});
