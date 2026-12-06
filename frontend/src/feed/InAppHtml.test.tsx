import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SessionStore } from "@tinyboilerplate/client";
import type { Window as HappyWindow } from "happy-dom";
import { installDom } from "@/test/dom";
import { briefOf } from "./brief";
import { openHtmlInApp } from "./inAppLink";

const actualSheet = { ...(await import("../components/ui/bottom-sheet")) };
const actualDialog = { ...(await import("@radix-ui/react-dialog")) };

afterAll(() => {
  mock.module("../components/ui/bottom-sheet", () => actualSheet);
  mock.module("@radix-ui/react-dialog", () => actualDialog);
});

mock.module("../components/ui/bottom-sheet", () => ({
  ...actualSheet,
  BottomSheet: (props: { open: boolean; title: ReactNode; children?: ReactNode; contentProps?: Record<string, string> }) =>
    props.open ? <div role="dialog" aria-label={String(props.title)} {...props.contentProps}>{props.children}</div> : null,
}));

mock.module("@radix-ui/react-dialog", () => ({
  ...actualDialog,
  Root: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <>{children}</> : null),
  Portal: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Overlay: () => null,
  Content: ({ children }: { children?: ReactNode }) => <div role="dialog" data-brief-dialog="">{children}</div>,
  Title: ({ className, children }: { className?: string; children?: ReactNode }) => <h2 className={className}>{children}</h2>,
  Close: ({ className, children }: { className?: string; children?: ReactNode }) => <button type="button" className={className}>{children}</button>,
}));

const { FeedLink, LinkSheetHost } = await import("./FeedLink");
const { BriefButton } = await import("./BriefButton");

let restore: (() => void) | undefined;
let root: Root | undefined;
const originalFetch = globalThis.fetch;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  globalThis.fetch = originalFetch;
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  restore?.();
  restore = undefined;
});

function setupDom() {
  restore = installDom();
  const dom = window as unknown as HappyWindow;
  dom.happyDOM.settings.disableIframePageLoading = true;
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  return host;
}

function makeSessionStore(token = "session-jwt"): SessionStore {
  return {
    getToken: () => token,
    setToken: () => {},
    clear: () => {},
    isExpired: () => false,
    getAddress: () => "0x1111111111111111111111111111111111111111",
    getDid: () => "did:pkh:eip155:1:0x1111111111111111111111111111111111111111",
    getSpaceId: () => "space-1",
  } as unknown as SessionStore;
}

async function settle(ticks = 20) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Bun.sleep(5); });
}

test("openHtmlInApp sanitizes inline HTML and renders srcDoc without allow-scripts or allow-same-origin", async () => {
  setupDom();
  await act(async () => root!.render(<LinkSheetHost />));

  await act(async () => {
    expect(openHtmlInApp({
      title: "Security Sweep Report",
      html: `<style>h1{color:#111} @import url("https://evil.example/a.css");</style><h1>Audit Clean</h1><script>alert(1)</script><p><a href="javascript:alert(2)">bad</a> <a href="https://example.com/ok">details</a></p><img src="https://tracker.invalid/p.gif" width="1" height="1">`,
      url: "https://example.com/report",
    })).toBe(true);
  });
  await settle();

  const sheet = document.querySelector("[data-link-sheet]")!;
  expect(sheet).toBeTruthy();
  expect(sheet.getAttribute("aria-label")).toBe("Security Sweep Report");
  const frame = sheet.querySelector("iframe")!;
  const srcdoc = frame.getAttribute("srcdoc")!;
  expect(srcdoc).toContain("<h1>Audit Clean</h1>");
  expect(srcdoc).not.toContain("<script");
  expect(srcdoc).not.toContain("javascript:");
  expect(srcdoc).not.toContain("@import");
  expect(srcdoc).not.toContain("tracker.invalid");
  expect(frame.getAttribute("sandbox")!.split(" ").sort()).toEqual(["allow-popups", "allow-popups-to-escape-sandbox"]);
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
});

test("openHtmlInApp reads TinyCloud KV HTML via readBody and renders sanitized srcDoc", async () => {
  setupDom();
  await act(async () => root!.render(<LinkSheetHost />));
  const readBody = mock(async (key: string) => {
    expect(key).toBe("reports/r1.html");
    return "<article><h1>KV Report</h1><p>Stored cleanly inside TinyCloud.</p><script>evil()</script></article>";
  });

  await act(async () => {
    expect(openHtmlInApp({
      title: "KV HTML Report",
      htmlKey: "reports/r1.html",
      readBody,
    })).toBe(true);
  });
  await settle();

  expect(readBody).toHaveBeenCalledTimes(1);
  const frame = document.querySelector("[data-link-sheet] iframe")!;
  const srcdoc = frame.getAttribute("srcdoc")!;
  expect(srcdoc).toContain("<h1>KV Report</h1>");
  expect(srcdoc).toContain("Stored cleanly inside TinyCloud.");
  expect(srcdoc).not.toContain("<script");
});

test("BriefButton & BriefSheet sanitize brief.html and KV-stored brief.htmlKey cleanly", async () => {
  const host = setupDom();
  const payloadBrief = briefOf({
    brief: {
      title: "Architecture Brief",
      htmlKey: "briefs/arch-1.html",
    },
  })!;
  expect(payloadBrief).toEqual({ title: "Architecture Brief", htmlKey: "briefs/arch-1.html" });

  const readBody = mock(async (key: string) => {
    expect(key).toBe("briefs/arch-1.html");
    return `<h2>System Plan</h2><svg onload="alert(1)"><script>bad()</script></svg><p>Verified safe HTML brief.</p>`;
  });

  await act(async () => root!.render(<BriefButton brief={payloadBrief} readBody={readBody} />));
  const btn = host.querySelector("button")!;
  await act(async () => { btn.click(); });
  await settle();

  expect(readBody).toHaveBeenCalledTimes(1);
  const frame = document.querySelector("[data-brief-dialog] iframe")!;
  const srcdoc = frame.getAttribute("srcdoc")!;
  expect(srcdoc).toContain("<h2>System Plan</h2>");
  expect(srcdoc).toContain("<p>Verified safe HTML brief.</p>");
  expect(srcdoc).not.toContain("<svg");
  expect(srcdoc).not.toContain("<script");
  expect(frame.getAttribute("sandbox")!.split(" ").sort()).toEqual(["allow-popups", "allow-popups-to-escape-sandbox"]);
});

test("web LinkSheet fetches POST /api/link-preview for frame-blocked domains when signed in and supports Try reader preview", async () => {
  setupDom();
  const fetchMock = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe("https://api.example.test/api/link-preview");
    expect(init?.method).toBe("POST");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer session-jwt");
    expect((init?.headers as Record<string, string>)["X-Requested-With"]).toBe("XMLHttpRequest");
    const parsed = JSON.parse(String(init?.body)) as { url: string };
    return new Response(JSON.stringify({
      url: parsed.url,
      title: "Pull Request #1",
      html: "<h1>Pull Request #1</h1><p>Clean reader preview loaded from backend.</p>",
      partial: false,
      contentType: "text/html",
    }), { status: 200, headers: { "content-type": "application/json" } });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  await act(async () => root!.render(
    <>
      <FeedLink href="https://github.com/TinyCloudLabs/tinychat/pull/1">PR #1</FeedLink>
      <LinkSheetHost backendUrl="https://api.example.test" sessionStore={makeSessionStore()} />
    </>,
  ));

  const link = document.querySelector("a")!;
  await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
  await settle();

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const sheet = document.querySelector("[data-link-sheet]")!;
  const frame = sheet.querySelector("iframe")!;
  const srcdoc = frame.getAttribute("srcdoc")!;
  expect(srcdoc).toContain("<h1>Pull Request #1</h1>");
  expect(srcdoc).toContain("Clean reader preview loaded from backend.");
  expect(sheet.textContent).toContain("Reader preview");
});

// Skipped while DESKTOP_CHILD_WEBVIEW_ENABLED is false (inAppLink.ts); re-enabled with the child WebView.
test.skip("desktop LinkSheet opens, resizes, and closes native child WebView while Open in browser routes via opener", async () => {
  setupDom();
  const origGetRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = () => ({
    x: 24,
    y: 80,
    left: 24,
    top: 80,
    right: 824,
    bottom: 680,
    width: 800,
    height: 600,
    toJSON: () => ({}),
  });

  const invoke = mock(async (_cmd: string, _args?: Record<string, unknown>) => null);
  (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };

  try {
    await act(async () => root!.render(
      <>
        <FeedLink href="https://github.com/TinyCloudLabs/tinychat">Repo</FeedLink>
        <LinkSheetHost />
      </>,
    ));

    const link = document.querySelector("a")!;
    await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    await settle();

    expect(invoke.mock.calls.some(([cmd, args]) =>
      cmd === "in_app_webview_open" &&
      (args as { url?: string; width?: number })?.url === "https://github.com/TinyCloudLabs/tinychat" &&
      (args as { width?: number })?.width === 800,
    )).toBe(true);

    const sheet = document.querySelector("[data-link-sheet]")!;
    expect(sheet.querySelector("[data-tauri-child-webview]")).toBeTruthy();

    const openBtn = [...sheet.querySelectorAll("a")].find((a) => a.textContent?.includes("Open in browser"))!;
    await act(async () => { openBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    expect(invoke.mock.calls.some(([cmd, args]) =>
      cmd === "plugin:opener|open_url" && (args as { url?: string })?.url === "https://github.com/TinyCloudLabs/tinychat",
    )).toBe(true);

    const closeBtn = sheet.querySelector("button[aria-label='Close']") as HTMLButtonElement;
    await act(async () => { closeBtn.click(); });
    await settle();

    expect(invoke.mock.calls.some(([cmd]) => cmd === "in_app_webview_close")).toBe(true);
  } finally {
    HTMLElement.prototype.getBoundingClientRect = origGetRect;
  }
});

test("briefOf rejects URL-like htmlKey and BriefSheet never fetches external URLs or missing readBody via HTTP", async () => {
  expect(briefOf({ brief: { title: "Bad", htmlKey: "https://evil.test/steal.html" } })).toBeUndefined();
  expect(briefOf({ brief: { title: "Bad", htmlKey: "/index.html" } })).toBeUndefined();
  expect(briefOf({ brief: { title: "Bad", htmlKey: "../secret" } })).toBeUndefined();

  const host = setupDom();
  const fetchSpy = mock(() => { throw new Error("unexpected fetch"); });
  globalThis.fetch = fetchSpy as unknown as typeof fetch;

  await act(async () => root!.render(<BriefButton brief={{ title: "Missing KV", htmlKey: "briefs/only-kv.html" }} />));
  await act(async () => { host.querySelector("button")!.click(); });
  await settle();

  expect(fetchSpy).not.toHaveBeenCalled();
  expect(document.querySelector("[data-brief-dialog]")?.textContent).toContain("This brief couldn’t be opened.");
});

test("LinkSheet clears failed reader/desktop errors across reopens, adds Try live view, and handles desktop http:// safely", async () => {
  setupDom();
  const { readFeedBody } = await import("./readFeedBody");
  const kvMock = {
    kv: {
      get: mock(async (key: string) => ({ ok: true, data: { data: key === "ok.html" ? "<p>KV body</p>" : new Uint8Array([60, 112, 62, 66, 60, 47, 112, 62]) } })),
    },
    spaceId: "space-1",
  } as never;
  const ctrl = new AbortController();
  expect(await readFeedBody(kvMock, "space-1", "ok.html", ctrl.signal)).toBe("<p>KV body</p>");
  expect(await readFeedBody(kvMock, "space-1", "bin.html", ctrl.signal)).toBe("<p>B</p>");
  await expect(readFeedBody(kvMock, "space-1", "https://evil.test/x", ctrl.signal)).rejects.toThrow();

  expect(openHtmlInApp({ title: "X", html: "<p>Hi</p>" })).toBe(false);

  let failFirst = true;
  const fetchMock = mock(async () => {
    if (failFirst) {
      failFirst = false;
      return new Response(JSON.stringify({ message: "Too many link preview requests. Please wait a moment." }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({
      url: "https://example.org/post",
      title: "Recovered Title",
      html: "<p>Live preview works now.</p>",
      partial: false,
      contentType: "text/html",
    }), { status: 200, headers: { "content-type": "application/json" } });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  await act(async () => root!.render(
    <>
      <FeedLink href="https://example.org/post">Post</FeedLink>
      <LinkSheetHost backendUrl="https://api.example.test" sessionStore={makeSessionStore()} />
    </>,
  ));

  await act(async () => {
    expect(openHtmlInApp({ title: "SafeDoc", html: "<p>Hi</p>", url: "javascript:alert(1)" })).toBe(true);
  });
  await settle();
  expect(document.querySelector("[data-link-sheet] a[href*='javascript']")).toBeNull();
  await act(async () => { (document.querySelector("[data-link-sheet] button[aria-label='Close']") as HTMLButtonElement).click(); });
  await settle();

  const link = document.querySelector("a")!;
  await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
  await settle();

  let sheet = document.querySelector("[data-link-sheet]")!;
  const frame = sheet.querySelector("iframe")!;
  await act(async () => { frame.dispatchEvent(new Event("load")); });
  const tryReader = [...sheet.querySelectorAll("button")].find((b) => b.textContent?.includes("Try reader preview"))!;
  await act(async () => { tryReader.click(); });
  await settle();

  expect(sheet.textContent).toContain("Too many link preview requests.");
  expect([...sheet.querySelectorAll("button")].some((b) => b.textContent?.includes("Try live view"))).toBe(true);

  await act(async () => { (sheet.querySelector("button[aria-label='Close']") as HTMLButtonElement).click(); });
  await settle();

  // Reopen resets reader override & failed state cleanly back to live iframe.
  await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
  await settle();
  sheet = document.querySelector("[data-link-sheet]")!;
  expect(sheet.querySelector("iframe")?.getAttribute("src")).toBe("https://example.org/post");
  await act(async () => { (sheet.querySelector("button[aria-label='Close']") as HTMLButtonElement).click(); });
  await settle();

  // Desktop http:// uses Copy link instead of calling openExternalInTauri
  const origGetRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = () => ({
    x: 0, y: 0, left: 0, top: 0, right: 500, bottom: 500, width: 500, height: 500, toJSON: () => ({}),
  });
  const invoke = mock(async () => null);
  (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };
  try {
    await act(async () => {
      expect(openHtmlInApp({ title: "Legacy Report", html: "<p>Body</p>", url: "http://legacy.example.com/r" })).toBe(true);
    });
    await settle();
    sheet = document.querySelector("[data-link-sheet]")!;
    expect([...sheet.querySelectorAll("button")].some((b) => b.textContent?.includes("Copy link"))).toBe(true);
  } finally {
    HTMLElement.prototype.getBoundingClientRect = origGetRect;
  }
});
