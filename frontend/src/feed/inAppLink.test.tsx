import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Capacitor } from "@capacitor/core";
import { installDom } from "@/test/dom";
import { inAppTarget, isPasskeyDomain, nativeBrowser, openExternalInTauri, openLinkInApp, useLinkSheet, useLinkSheetHost, type LinkClick } from "./inAppLink";
import { refusesFraming } from "./refusesFraming";

type TauriWindow = { __TAURI_INTERNALS__?: unknown };
const saved = Capacitor.isNativePlatform;
let restoreDom: (() => void) | undefined;
let root: Root | undefined;

beforeEach(() => { restoreDom = installDom(); });
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  delete (window as TauriWindow).__TAURI_INTERNALS__;
  Capacitor.isNativePlatform = saved;
  mock.restore();
  restoreDom?.();
});

function click(init: Partial<LinkClick> = {}) {
  const preventDefault = mock(() => {});
  return { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, preventDefault, ...init };
}

let shown: { url: string | null; open: boolean } = { url: null, open: false };
/** Mounts a screen with the web sheet, which records what the sheet would show. */
async function mountSheet() {
  function Host() {
    useLinkSheetHost();
    shown = useLinkSheet();
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(<Host />));
}

describe("inAppTarget", () => {
  test("only an absolute http(s) address on another origin opens inside the app", () => {
    const here = "https://app.example.test/chat/feed";
    expect(inAppTarget("https://example.com/a?b=1", here)).toBe("https://example.com/a?b=1");
    expect(inAppTarget("http://example.com/", here)).toBe("http://example.com/");
    for (const href of ["mailto:sam@example.com", "javascript:alert(1)", "data:text/html,hi", "tel:+15551234", "/chat/feed/abc", "https://app.example.test/s/x", "not a url"]) {
      expect(inAppTarget(href, here)).toBeUndefined();
    }
  });
});

describe("refusesFraming", () => {
  test("matches known refuser domains and subdomains, with or without www, and nothing broader", () => {
    expect(refusesFraming("https://github.com/acme/site/pull/1")).toBe(true);
    expect(refusesFraming("https://gist.github.com/acme/1")).toBe(true);
    expect(refusesFraming("https://www.youtube.com/watch?v=1")).toBe(true);
    expect(refusesFraming("https://linear.app/acme/issue/TC-1")).toBe(true);
    expect(refusesFraming("https://docs.google.com/document/d/1")).toBe(true);
    expect(refusesFraming("https://dash.cloudflare.com/")).toBe(true);
    expect(refusesFraming("https://blog.cloudflare.com/post")).toBe(true);
    expect(refusesFraming("https://devbox.tailnet-abc.ts.net/status")).toBe(true);
    expect(refusesFraming("https://acme.notion.site/roadmap")).toBe(true);
    expect(refusesFraming("https://acme.atlassian.net/browse/TC-2")).toBe(true);
    expect(refusesFraming("https://www.figma.com/file/abc")).toBe(true);
    expect(refusesFraming("https://example.com/")).toBe(false);
    expect(refusesFraming("https://notgithub.com/acme/repo")).toBe(false);
    expect(refusesFraming("https://evil-ts.net/")).toBe(false);
    expect(refusesFraming("https://constructor/")).toBe(false);
    expect(refusesFraming("not a url")).toBe(false);
  });
});

describe("openExternalInTauri", () => {
  test("invokes plugin:opener|open_url only in Tauri and only for https URLs", async () => {
    expect(openExternalInTauri("https://account.tinycloud.xyz/billing")).toBeNull();

    const invoke = mock((_cmd: string, _args?: Record<string, unknown>): unknown => Promise.resolve());
    (window as TauriWindow).__TAURI_INTERNALS__ = { invoke };

    expect(await openExternalInTauri("https://account.tinycloud.xyz/billing")).toBe(true);
    for (const bad of ["http://example.com/plain", "mailto:sam@example.com", "javascript:alert(1)", "file:///etc/passwd", "not a url"]) {
      expect(openExternalInTauri(bad)).toBeNull();
    }
    expect(invoke.mock.calls).toEqual([
      ["plugin:opener|open_url", { url: "https://account.tinycloud.xyz/billing" }],
    ]);

    invoke.mockImplementationOnce(() => Promise.reject(new Error("denied")));
    const first = openExternalInTauri("https://example.com/retry");
    const repeated = openExternalInTauri("https://example.com/retry");
    expect(await Promise.all([first, repeated])).toEqual([false, false]);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(await openExternalInTauri("https://example.com/retry")).toBe(true);
  });
});

describe("openLinkInApp", () => {
  test("on the web a plain click opens the sheet and keeps the page from leaving", async () => {
    await mountSheet();
    const event = click();
    await act(async () => { expect(openLinkInApp("https://example.com/r", event)).toBe("sheet"); });
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(shown).toEqual({ url: "https://example.com/r", open: true });
  });

  test("modified, middle and already-handled clicks keep the browser's own behaviour", async () => {
    await mountSheet();
    const open = spyOn(nativeBrowser, "open").mockImplementation(async () => {});
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { defaultPrevented: true }]) {
      for (const native of [false, true]) {
        Capacitor.isNativePlatform = () => native;
        const event = click(init);
        expect(openLinkInApp("https://example.com/", event)).toBe("browser");
        expect(event.preventDefault).not.toHaveBeenCalled();
      }
    }
    expect(open).not.toHaveBeenCalled();
    expect(shown.open).toBe(false);
  });

  test("other schemes and this app's own pages stay plain links", async () => {
    await mountSheet();
    for (const href of ["mailto:sam@example.com", `${window.location.origin}/chat/feed`]) {
      const event = click();
      expect(openLinkInApp(href, event)).toBe("browser");
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
  });

  test("with no sheet on the screen, a link kept out of it, or a passkey/account host, the web keeps the new tab", async () => {
    const event = click();
    expect(openLinkInApp("https://example.com/", event)).toBe("browser");
    await mountSheet();
    expect(openLinkInApp("https://example.com/", event, { sheet: false })).toBe("browser");
    for (const href of ["https://openkey.so/delegate", "https://app.openkey.so/login", "https://account.tinycloud.xyz/billing"]) {
      expect(openLinkInApp(href, event)).toBe("browser");
    }
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(shown.open).toBe(false);
  });

  test("in the phone app it opens the system's in-app browser, approvals included, and never the sheet", async () => {
    await mountSheet();
    Capacitor.isNativePlatform = () => true;
    const open = spyOn(nativeBrowser, "open").mockImplementation(async () => {});
    const event = click();
    expect(openLinkInApp("https://example.com/r", event)).toBe("native");
    expect(openLinkInApp("https://openkey.so/review", click(), { sheet: false })).toBe("native");
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(open.mock.calls).toEqual([["https://example.com/r"], ["https://openkey.so/review"]]);
    expect(shown.open).toBe(false);
    // Anything but http(s) never reaches it.
    expect(openLinkInApp("mailto:sam@example.com", click())).toBe("browser");
    expect(open).toHaveBeenCalledTimes(2);
  });

  test("in the desktop app plain click opens the embedded sheet while Cmd+click, passkey hosts, and sheet:false open the system browser via Tauri opener", async () => {
    await mountSheet();
    const invoke = mock((_cmd: string, _args?: Record<string, unknown>) => Promise.resolve());
    (window as TauriWindow).__TAURI_INTERNALS__ = { invoke };

    const plain = click();
    await act(async () => {
      expect(openLinkInApp("https://example.com/docs", plain)).toBe("sheet");
    });
    expect(plain.preventDefault).toHaveBeenCalledTimes(1);
    expect(shown).toEqual({ url: "https://example.com/docs", open: true });

    const cmdClick = click({ metaKey: true });
    expect(openLinkInApp("https://github.com/TinyCloudLabs/tinychat", cmdClick)).toBe("native");
    expect(cmdClick.preventDefault).toHaveBeenCalledTimes(1);

    const passkeyClick = click();
    expect(openLinkInApp("https://openkey.so/delegate", passkeyClick)).toBe("native");
    expect(passkeyClick.preventDefault).toHaveBeenCalledTimes(1);

    const noSheetClick = click();
    expect(openLinkInApp("https://account.tinycloud.xyz/billing", noSheetClick, { sheet: false })).toBe("native");
    expect(noSheetClick.preventDefault).toHaveBeenCalledTimes(1);

    expect(invoke.mock.calls).toEqual([
      ["plugin:opener|open_url", { url: "https://github.com/TinyCloudLabs/tinychat" }],
      ["plugin:opener|open_url", { url: "https://openkey.so/delegate" }],
      ["plugin:opener|open_url", { url: "https://account.tinycloud.xyz/billing" }],
    ]);

    // Other modifiers, middle clicks, already-handled clicks, non-https and same-origin links are left alone.
    for (const init of [{ ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { defaultPrevented: true }]) {
      const ignored = click(init);
      expect(openLinkInApp("https://example.com/docs", ignored)).toBe("browser");
      expect(ignored.preventDefault).not.toHaveBeenCalled();
    }
    for (const href of ["http://example.com/plain", "mailto:sam@example.com", `${window.location.origin}/chat/feed`]) {
      const local = click();
      expect(openLinkInApp(href, local)).toBe("browser");
      expect(local.preventDefault).not.toHaveBeenCalled();
    }
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  // TC-4817: TinyCloud Secrets opens in a new tab on the web, in the system browser on desktop.
  const secretsLinks = ["https://secrets.tinycloud.xyz/request?name=FOO", "https://sub.secrets.tinycloud.xyz/request?name=FOO"];

  test("TinyCloud Secrets and its subdomains match; other hosts with a similar name do not", () => {
    for (const href of [...secretsLinks, "https://www.secrets.tinycloud.xyz/app", "https://SECRETS.tinycloud.xyz/app"]) {
      expect(isPasskeyDomain(href)).toBe(true);
    }
    for (const href of ["https://notsecrets.tinycloud.xyz/request", "https://secrets.tinycloud.xyz.evil.example/request", "https://tinycloud.xyz/", "https://example.com/?u=secrets.tinycloud.xyz"]) {
      expect(isPasskeyDomain(href)).toBe(false);
    }
  });

  test("on the web a TinyCloud Secrets link stays a new-tab link while the sheet is mounted", async () => {
    await mountSheet();
    for (const href of secretsLinks) {
      const event = click();
      expect(openLinkInApp(href, event)).toBe("browser");
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
    expect(shown.open).toBe(false);
    for (const href of ["https://notsecrets.tinycloud.xyz/request", "https://secrets.tinycloud.xyz.evil.example/request"]) {
      const event = click();
      await act(async () => { expect(openLinkInApp(href, event)).toBe("sheet"); });
      expect(shown).toEqual({ url: href, open: true });
    }
  });

  test("in the desktop app a TinyCloud Secrets link opens in the system browser", async () => {
    await mountSheet();
    const invoke = mock((_cmd: string, _args?: Record<string, unknown>) => Promise.resolve());
    (window as TauriWindow).__TAURI_INTERNALS__ = { invoke };
    for (const href of secretsLinks) {
      const event = click();
      await act(async () => { expect(openLinkInApp(href, event)).toBe("native"); });
      expect(event.preventDefault).toHaveBeenCalledTimes(1);
    }
    expect(invoke.mock.calls).toEqual(secretsLinks.map((url) => ["plugin:opener|open_url", { url }]));
    expect(shown.open).toBe(false);
  });

  test("in the phone app a TinyCloud Secrets link opens in the system's in-app browser", async () => {
    await mountSheet();
    Capacitor.isNativePlatform = () => true;
    const open = spyOn(nativeBrowser, "open").mockImplementation(async () => {});
    for (const href of secretsLinks) {
      const event = click();
      expect(openLinkInApp(href, event)).toBe("native");
      expect(event.preventDefault).toHaveBeenCalledTimes(1);
    }
    expect(open.mock.calls).toEqual(secretsLinks.map((url) => [url]));
    expect(shown.open).toBe(false);
  });
});
