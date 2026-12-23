import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Window as HappyWindow } from "happy-dom";
import { installDom } from "@/test/dom";
import { closeLinkSheet, DESKTOP_CHILD_WEBVIEW_ENABLED, openHtmlInApp } from "./inAppLink";

const actualSheet = { ...(await import("../components/ui/bottom-sheet")) };

afterAll(() => {
  mock.module("../components/ui/bottom-sheet", () => actualSheet);
});

mock.module("../components/ui/bottom-sheet", () => ({
  ...actualSheet,
  BottomSheet: (props: { open: boolean; title: ReactNode; children?: ReactNode; contentProps?: Record<string, string> }) =>
    props.open ? <div role="dialog" aria-label={String(props.title)} {...props.contentProps}>{props.children}</div> : null,
}));

const { FeedLink, LinkSheetHost } = await import("./FeedLink");
await import("./LinkSheet");

let restore: (() => void) | undefined;
let root: Root | undefined;

afterEach(async () => {
  closeLinkSheet();
  if (root) await act(async () => root!.unmount());
  root = undefined;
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

const bounds = { x: 24, y: 80, left: 24, top: 80, right: 824, bottom: 680, width: 800, height: 600, toJSON: () => ({}) };

test("desktop: a plain link click opens the page in the sheet's child WebView; a document never starts one", async () => {
  expect(DESKTOP_CHILD_WEBVIEW_ENABLED).toBe(true);
  setupDom();
  const origGetRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = () => bounds;
  const invoke = mock(async (_cmd: string, _args?: Record<string, unknown>) => null);
  (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };

  try {
    await act(async () => root!.render(
      <>
        <FeedLink href="https://github.com/TinyCloudLabs/tinychat">Repo</FeedLink>
        <LinkSheetHost />
      </>,
    ));
    await settle();

    const link = document.querySelector("a")!;
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    await act(async () => { link.dispatchEvent(click); });
    const sheet = await waitForSelector("[data-link-sheet]");
    await waitForSelector("[data-tauri-child-webview]");

    expect(click.defaultPrevented).toBe(true);
    expect(sheet.querySelector("[data-tauri-child-webview]")).toBeTruthy();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "in_app_webview_open")).toEqual([
      ["in_app_webview_open", { url: "https://github.com/TinyCloudLabs/tinychat", x: 24, y: 80, width: 800, height: 600 }],
    ]);
    expect(invoke.mock.calls.some(([cmd]) => cmd === "plugin:opener|open_url")).toBe(false);
  } finally {
    HTMLElement.prototype.getBoundingClientRect = origGetRect;
  }
});

test("desktop: a document opened in the sheet never starts the child WebView, even with a page address", async () => {
  setupDom();
  const invoke = mock(async (_cmd: string, _args?: Record<string, unknown>) => null);
  (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };
  await act(async () => root!.render(<LinkSheetHost />));
  await act(async () => {
    openHtmlInApp({ title: "Report", html: "<p>Body</p>", url: "https://example.com/report" });
  });
  await waitForSelector("[data-link-sheet]");
  expect(document.querySelector("[data-link-sheet]")).toBeTruthy();
  expect(document.querySelector("[data-tauri-child-webview]")).toBeNull();
  expect(invoke.mock.calls.filter(([cmd]) => String(cmd).startsWith("in_app_webview_open"))).toEqual([]);
});

test("web: a plain link click still opens the sandboxed frame in the sheet", async () => {
  setupDom();
  await act(async () => root!.render(
    <>
      <FeedLink href="https://example.org/post">Post</FeedLink>
      <LinkSheetHost />
    </>,
  ));
  const link = document.querySelector("a")!;
  await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
  const sheet = await waitForSelector("[data-link-sheet]");
  expect(sheet.querySelector("iframe")?.getAttribute("src")).toBe("https://example.org/post");
  expect(sheet.querySelector("[data-tauri-child-webview]")).toBeNull();
});

// TC-4817: a TinyCloud Secrets link opens in the system browser on desktop.
test("desktop: a TinyCloud Secrets link opens in the system browser, not in the sheet", async () => {
  setupDom();
  const origGetRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = () => bounds;
  const invoke = mock(async (_cmd: string, _args?: Record<string, unknown>) => null);
  (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };

  try {
    await act(async () => root!.render(
      <>
        <FeedLink href="https://secrets.tinycloud.xyz/request?name=FOO">Add the key</FeedLink>
        <LinkSheetHost />
      </>,
    ));
    await settle();

    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    await act(async () => { document.querySelector("a")!.dispatchEvent(click); });
    await settle();

    expect(click.defaultPrevented).toBe(true);
    expect(document.querySelector("[data-link-sheet]")).toBeNull();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "in_app_webview_open")).toEqual([]);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "plugin:opener|open_url")).toEqual([
      ["plugin:opener|open_url", { url: "https://secrets.tinycloud.xyz/request?name=FOO" }],
    ]);
  } finally {
    HTMLElement.prototype.getBoundingClientRect = origGetRect;
  }
});
