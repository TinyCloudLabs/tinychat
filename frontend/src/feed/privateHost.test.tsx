import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SessionStore } from "@tinyboilerplate/client";
import type { Window as HappyWindow } from "happy-dom";
import { installDom } from "@/test/dom";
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

describe("isPrivateHost", () => {
  test("private-network hosts", () => {
    for (const url of [
      "https://nas.tail1234.ts.net/files",
      "https://box.TAIL1234.TS.NET./",
      "http://printer.local/status",
      "http://localhost:3000/",
      "http://app.localhost/",
      "http://intranet/",
      "http://router.lan/",
      "http://10.0.0.8/",
      "http://172.16.4.1/",
      "http://172.31.255.255/",
      "http://192.168.1.1/",
      "http://127.0.0.1:8080/",
      "http://0x7f.1/",
      "http://100.64.0.1/",
      "http://100.101.102.103/",
      "http://100.127.255.255/",
      "http://169.254.169.254/latest",
      "http://0.0.0.0/",
      "http://[::1]/",
      "http://[fd7a:115c:a1e0::1]/",
      "http://[fc00::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:192.168.0.1]/",
    ]) {
      expect(isPrivateHost(url), url).toBe(true);
    }
  });

  test("public hosts and unparseable input", () => {
    for (const url of [
      "https://example.com/",
      "https://github.com/TinyCloudLabs/tinychat",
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
  if (root) await act(async () => root!.unmount());
  root = undefined;
  globalThis.fetch = originalFetch;
  if (!restore) return;
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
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
});
