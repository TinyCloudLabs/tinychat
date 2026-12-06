import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Window as HappyWindow } from "happy-dom";
import { installDom } from "@/test/dom";

const actualSheet = { ...(await import("../components/ui/bottom-sheet")) };

const actualInAppLink = { ...(await import("./inAppLink")) };

afterAll(() => {
  mock.module("../components/ui/bottom-sheet", () => actualSheet);
  mock.module("./inAppLink", () => actualInAppLink);
});

// The shipped flag is false (desktop links open in the system browser). The close-not-hide lifecycle below is what the
// sheet does once the flag is on, so it is exercised with the flag on.
mock.module("./inAppLink", () => ({ ...actualInAppLink, DESKTOP_CHILD_WEBVIEW_ENABLED: true }));

mock.module("../components/ui/bottom-sheet", () => ({
  ...actualSheet,
  BottomSheet: (props: { open: boolean; title: ReactNode; children?: ReactNode; contentProps?: Record<string, string> }) =>
    props.open ? <div role="dialog" aria-label={String(props.title)} {...props.contentProps}>{props.children}</div> : null,
}));

const { LinkSheet } = await import("./LinkSheet");

function Harness() {
  const [open, setOpen] = useState(true);
  return <LinkSheet url="https://github.com/TinyCloudLabs/tinychat" open={open} onOpenChange={setOpen} />;
}

let restore: (() => void) | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  delete (document as { hidden?: boolean }).hidden;
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  restore?.();
  restore = undefined;
});

async function settle(ticks = 20) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Bun.sleep(5); });
}

async function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  await settle();
}

test("the desktop child WebView is closed, never hidden, when the page hides, and opens fresh when it shows again", async () => {
  restore = installDom();
  (window as unknown as HappyWindow).happyDOM.settings.disableIframePageLoading = true;
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const origGetRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = () => ({
    x: 24, y: 80, left: 24, top: 80, right: 824, bottom: 680, width: 800, height: 600, toJSON: () => ({}),
  });
  const invoke = mock(async (_cmd: string, _args?: Record<string, unknown>) => null);
  (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };
  const commands = () => invoke.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd.startsWith("in_app_webview"));

  try {
    await act(async () => root!.render(<Harness />));
    await settle();
    expect(commands().filter((cmd) => cmd === "in_app_webview_open")).toHaveLength(1);
    const openedAt = commands().length;

    // The app or window hides: the remote page is closed, not kept alive in the background.
    await setHidden(true);
    expect(commands().slice(openedAt)).toEqual(["in_app_webview_close"]);

    // Shown again: a fresh child WebView opens at the sheet's bounds.
    await setHidden(false);
    const reopened = invoke.mock.calls.filter(([cmd]) => cmd === "in_app_webview_open");
    expect(reopened).toHaveLength(2);
    expect(reopened[1]![1]).toMatchObject({ url: "https://github.com/TinyCloudLabs/tinychat", width: 800, height: 600 });

    // Hidden once more, then the sheet closes: still one close per live child, and nothing is ever hidden.
    await setHidden(true);
    const sheet = document.querySelector("[data-link-sheet]")!;
    await act(async () => { (sheet.querySelector("button[aria-label='Close']") as HTMLButtonElement).click(); });
    await settle();
    expect(commands()).not.toContain("in_app_webview_set_visible");
    expect(commands().filter((cmd) => cmd === "in_app_webview_open")).toHaveLength(2);
    expect(commands().filter((cmd) => cmd === "in_app_webview_close").length).toBeGreaterThanOrEqual(2);
    expect(commands().at(-1)).toBe("in_app_webview_close");
  } finally {
    HTMLElement.prototype.getBoundingClientRect = origGetRect;
  }
});
