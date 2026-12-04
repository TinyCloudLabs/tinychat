import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PermissionEntry, TinyCloudWeb } from "@tinycloud/web-sdk";
import type { Window as HappyWindow } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { FEATURE_ACCESS_FAILED, FEATURE_ACCESS_WRONG_ACCOUNT } from "@/lib/homeStrings";
import { installDom } from "@/test/dom";
import type { HostMessage } from "./embedHost";
import { FramedAppScreen } from "./FramedAppScreen";
import { framedApp } from "./registry";
import type { StepUpConnect } from "./stepUp";
import { ASK_CLOSE, ASK_CONTINUE, askDeclined, askPopupBlocked } from "./strings";
import { mock, spyOn } from "bun:test";
import { FRAME_SLOW_MS } from "./FramedAppScreen";
import { appUrl } from "./registry";
import { frameOffline, frameSlowHint, loadingApp, openAppInNewTab } from "./strings";

const restoreDom = installDom();
afterAll(restoreDom);

const OWNER_ADDRESS = "0x1111111111111111111111111111111111111111";
const OTHER_ADDRESS = "0x2222222222222222222222222222222222222222";
const DRIVE = framedApp("xyz.tinycloud.tinydrive")!;
const SESSION_DID = "did:key:z6Mkk7yqnGF3YwTrLpqrW6PGsKci7dNqh1CjnvMbzrMerSeL";
const AGENTS_SPACE = `tinycloud:pkh:eip155:1:${OWNER_ADDRESS}:agents`;
const AGENTS_READ: PermissionEntry = { service: "tinycloud.kv", space: "agents", path: "", actions: ["tinycloud.kv/get"] };

function createMockTcw(options: { approveRequest?: boolean } = {}) {
  const held = new Set<string>();
  const keyOf = (entry: PermissionEntry) => `${entry.service}|${entry.space ?? ""}|${entry.path}|${[...entry.actions].sort().join(",")}`;
  const expiry = new Date(Date.now() + 2 * 60 * 60 * 1000);
  const siwe = `tinycloud.one wants you to sign in\nExpiration Time: ${expiry.toISOString()}`;
  let runtimeSigner: { signMessage(message: string): Promise<string> } | null = null;
  let delegationCount = 0;

  const tcw = {
    session: () => ({ address: OWNER_ADDRESS, chainId: 1, sessionKey: "session-key-1", siwe }),
    hasPermissions: (entries: PermissionEntry[]) => entries.every((entry) => held.has(keyOf(entry))),
    setRuntimePermissionSigner: (signer: { signMessage(message: string): Promise<string> }) => {
      runtimeSigner = signer;
    },
    requestPermissions: async (entries: PermissionEntry[]) => {
      if (options.approveRequest === false) return { approved: false };
      if (runtimeSigner) await runtimeSigner.signMessage("authorize-step-up");
      for (const entry of entries) held.add(keyOf(entry));
      return { approved: true };
    },
    delegateTo: async (_audience: string, entries: PermissionEntry[]) => {
      delegationCount += 1;
      const spaceId = entries[0]?.space ?? AGENTS_SPACE;
      return {
        prompted: false,
        delegation: {
          spaceId,
          cid: `cid-${delegationCount}`,
          expiry: new Date(Date.now() + 60 * 60 * 1000),
        },
      };
    },
  };

  return tcw as unknown as TinyCloudWeb;
}

function flush() {
  return act(async () => {
    await Promise.resolve();
    await Bun.sleep(0);
    await Promise.resolve();
  });
}

describe("FramedAppScreen step-up flow", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (window as unknown as HappyWindow).happyDOM.setURL("https://tinycloud.one/chat/apps/xyz.tinycloud.tinydrive");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function mountFrame(connect: StepUpConnect, tcw = createMockTcw()) {
    const posted: Array<{ message: HostMessage; targetOrigin: string }> = [];
    const frameWindow = {
      postMessage: (message: HostMessage, targetOrigin: string) => {
        posted.push({ message, targetOrigin });
      },
    };
    act(() => {
      root.render(
        <FramedAppScreen
          appId={DRIVE.id}
          tcw={tcw}
          connect={connect}
          fallback={<p>fallback</p>}
        />,
      );
    });
    const iframe = host.querySelector("iframe");
    expect(iframe).not.toBeNull();
    Object.defineProperty(iframe!, "contentWindow", { configurable: true, value: frameWindow });

    const sendFromFrame = async (data: unknown) => {
      await act(async () => {
        const event = new window.Event("message");
        Object.defineProperties(event, {
          origin: { value: DRIVE.origin },
          source: { value: frameWindow },
          data: { value: data },
        });
        window.dispatchEvent(event);
      });
      await flush();
    };

    const hello = () => sendFromFrame({ v: 1, type: "tc-embed/hello", appId: DRIVE.id, sessionDid: SESSION_DID, nonce: "nonce-hello-00000001" });
    const requestAgents = (nonce = "nonce-request-000001") =>
      sendFromFrame({ v: 1, type: "tc-embed/request", nonce, permissions: [AGENTS_READ] });

    return { posted, hello, requestAgents };
  }

  const buttonByText = (label: string) => [...host.querySelectorAll("button")].find((button) => button.textContent === label);

  test("invokes OpenKey directly on step-up without showing a Continue / Not now AlertDialog", async () => {
    let connectCalls = 0;
    const connect: StepUpConnect = async () => {
      connectCalls += 1;
      return {
        address: OWNER_ADDRESS,
        openkey: { signMessage: async () => ({ signature: "0xsig" }) },
      };
    };

    const { posted, hello, requestAgents } = mountFrame(connect);
    await hello();
    await requestAgents("nonce-direct-0000001");

    expect(connectCalls).toBe(1);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(host.querySelector('[data-testid="one-app-popup-blocked"]')).toBeNull();
    expect(buttonByText("Not now")).toBeUndefined();
    expect(buttonByText(ASK_CONTINUE)).toBeUndefined();

    const lastGrant = posted.at(-1);
    expect(lastGrant?.targetOrigin).toBe(DRIVE.origin);
    expect(lastGrant?.message.type).toBe("tc-embed/grant");
    if (lastGrant?.message.type === "tc-embed/grant") {
      expect(lastGrant.message.nonce).toBe("nonce-direct-0000001");
      expect(lastGrant.message.grants.map((grant) => grant.spaceId)).toContain(AGENTS_SPACE);
    }
  });

  test("shows fallback notice when OpenKey popup is blocked and completes step-up on retry", async () => {
    let connectCalls = 0;
    const connect: StepUpConnect = async () => {
      connectCalls += 1;
      if (connectCalls === 1) throw { code: "POPUP_BLOCKED", message: "Popup blocked" };
      return {
        address: OWNER_ADDRESS,
        openkey: { signMessage: async () => ({ signature: "0xsig" }) },
      };
    };

    const { posted, hello, requestAgents } = mountFrame(connect);
    await hello();
    await requestAgents("nonce-popup-00000001");

    expect(connectCalls).toBe(1);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(posted.some((entry) => entry.message.type === "tc-embed/denied")).toBe(false);

    const banner = host.querySelector('[data-testid="one-app-popup-blocked"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain(askPopupBlocked(DRIVE.name));

    const retryButton = buttonByText(ASK_CONTINUE);
    expect(retryButton).toBeDefined();
    await act(async () => {
      retryButton!.dispatchEvent(new window.MouseEvent("click", { bubbles: true }) as unknown as Event);
    });
    await flush();

    expect(connectCalls).toBe(2);
    expect(host.querySelector('[data-testid="one-app-popup-blocked"]')).toBeNull();
    const lastGrant = posted.at(-1);
    expect(lastGrant?.message.type).toBe("tc-embed/grant");
    if (lastGrant?.message.type === "tc-embed/grant") {
      expect(lastGrant.message.nonce).toBe("nonce-popup-00000001");
      expect(lastGrant.message.grants.map((grant) => grant.spaceId)).toContain(AGENTS_SPACE);
    }
  });

  test("dismissing the popup-blocked fallback notice denies the request cleanly", async () => {
    const connect: StepUpConnect = async () => {
      throw { code: "POPUP_BLOCKED", message: "Popup blocked" };
    };

    const { posted, hello, requestAgents } = mountFrame(connect);
    await hello();
    await requestAgents("nonce-popup-cancel01");

    expect(host.querySelector('[data-testid="one-app-popup-blocked"]')).not.toBeNull();
    const closeButton = buttonByText(ASK_CLOSE);
    expect(closeButton).toBeDefined();
    await act(async () => {
      closeButton!.dispatchEvent(new window.MouseEvent("click", { bubbles: true }) as unknown as Event);
    });
    await flush();

    expect(host.querySelector('[data-testid="one-app-popup-blocked"]')).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toBe(askDeclined(DRIVE.name));
    expect(posted.at(-1)?.message).toEqual({ v: 1, type: "tc-embed/denied", nonce: "nonce-popup-cancel01" });
  });

  test("preserves declined, wrong-account and error handling when OpenKey does not complete", async () => {
    {
      const connect: StepUpConnect = async () => {
        throw { code: "USER_CANCELLED", message: "User cancelled" };
      };
      const { posted, hello, requestAgents } = mountFrame(connect);
      await hello();
      await requestAgents("nonce-cancel-0000001");
      expect(host.querySelector('[data-testid="one-app-popup-blocked"]')).toBeNull();
      expect(host.querySelector('[role="status"]')?.textContent).toBe(askDeclined(DRIVE.name));
      expect(posted.at(-1)?.message).toEqual({ v: 1, type: "tc-embed/denied", nonce: "nonce-cancel-0000001" });
    }

    act(() => root.unmount());
    root = createRoot(host);

    {
      const connect: StepUpConnect = async () => ({
        address: OTHER_ADDRESS,
        openkey: { signMessage: async () => ({ signature: "0xsig" }) },
      });
      const { posted, hello, requestAgents } = mountFrame(connect);
      await hello();
      await requestAgents("nonce-wrong-00000001");
      expect(host.querySelector('[data-testid="one-app-popup-blocked"]')).toBeNull();
      expect(host.querySelector('[role="status"]')?.textContent).toBe(FEATURE_ACCESS_WRONG_ACCOUNT);
      expect(posted.at(-1)?.message).toEqual({ v: 1, type: "tc-embed/denied", nonce: "nonce-wrong-00000001" });
    }

    act(() => root.unmount());
    root = createRoot(host);

    {
      const connect: StepUpConnect = async () => {
        throw { code: "TIMEOUT", message: "Timed out" };
      };
      const { posted, hello, requestAgents } = mountFrame(connect);
      await hello();
      await requestAgents("nonce-failed-0000001");
      expect(host.querySelector('[data-testid="one-app-popup-blocked"]')).toBeNull();
      expect(host.querySelector('[role="status"]')?.textContent).toBe(FEATURE_ACCESS_FAILED);
      expect(posted.at(-1)?.message).toEqual({ v: 1, type: "tc-embed/denied", nonce: "nonce-failed-0000001" });
    }
  });
});

describe("FramedAppScreen loading, offline and slow-load UX", () => {
  let host: HTMLDivElement;
  let root: Root;
  let savedOnLine: PropertyDescriptor | undefined;
  const noopConnect: StepUpConnect = async () => ({
    address: OWNER_ADDRESS,
    openkey: { signMessage: async () => ({ signature: "0xsig" }) },
  });

  beforeEach(() => {
    const win = window as unknown as HappyWindow;
    win.happyDOM.settings.disableIframePageLoading = true;
    win.happyDOM.setURL("https://tinycloud.one/chat/apps/xyz.tinycloud.tinydrive");
    savedOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    (window as unknown as HappyWindow).happyDOM.settings.disableIframePageLoading = false;
    if (savedOnLine) Object.defineProperty(navigator, "onLine", savedOnLine);
    else Reflect.deleteProperty(navigator, "onLine");
  });

  test("shows a non-blocking loading indicator until iframe load or first embed message", async () => {
    act(() => {
      root.render(<FramedAppScreen appId={DRIVE.id} tcw={createMockTcw()} connect={noopConnect} fallback={<p>fallback</p>} />);
    });

    const loading = host.querySelector('[data-testid="one-app-loading"]');
    expect(loading).not.toBeNull();
    expect(loading?.textContent).toContain(loadingApp(DRIVE.name));
    expect(loading?.className).toContain("pointer-events-none");
    expect(host.querySelector('[data-testid="one-app-slow-load"]')).toBeNull();

    const iframe = host.querySelector("iframe")!;
    await act(async () => {
      iframe.dispatchEvent(new window.Event("load"));
    });
    expect(host.querySelector('[data-testid="one-app-loading"]')).toBeNull();

    // Remount and clear via first valid embed message before load fires.
    act(() => root.unmount());
    root = createRoot(host);
    act(() => {
      root.render(<FramedAppScreen appId={DRIVE.id} tcw={createMockTcw()} connect={noopConnect} fallback={<p>fallback</p>} />);
    });
    expect(host.querySelector('[data-testid="one-app-loading"]')).not.toBeNull();

    const frameWindow = { postMessage: () => {} };
    Object.defineProperty(host.querySelector("iframe")!, "contentWindow", { configurable: true, value: frameWindow });
    await act(async () => {
      const event = new window.Event("message");
      Object.defineProperties(event, {
        origin: { value: DRIVE.origin },
        source: { value: frameWindow },
        data: { value: { v: 1, type: "tc-embed/hello", appId: DRIVE.id, sessionDid: SESSION_DID, nonce: "nonce-ready-00000001" } },
      });
      window.dispatchEvent(event);
    });
    await flush();
    expect(host.querySelector('[data-testid="one-app-loading"]')).toBeNull();
  });

  test("surfaces an offline notice when navigator.onLine is false and clears it on reconnect", async () => {
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    act(() => {
      root.render(<FramedAppScreen appId={DRIVE.id} tcw={createMockTcw()} connect={noopConnect} fallback={<p>fallback</p>} />);
    });
    expect(host.querySelector('[data-testid="one-app-offline"]')?.textContent).toBe(frameOffline(DRIVE.name));

    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    await act(async () => {
      window.dispatchEvent(new window.Event("online"));
    });
    expect(host.querySelector('[data-testid="one-app-offline"]')).toBeNull();

    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    await act(async () => {
      window.dispatchEvent(new window.Event("offline"));
    });
    expect(host.querySelector('[data-testid="one-app-offline"]')?.textContent).toBe(frameOffline(DRIVE.name));
  });

  test("shows a slow-load helper bar with Open in new tab after 8 seconds without load, wired to openLinkInApp", async () => {
    const realSetTimeout = globalThis.setTimeout;
    let fireSlowTimer: (() => void) | null = null;
    let recordedDelay: number | undefined;
    const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((cb: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms === FRAME_SLOW_MS && typeof cb === "function") {
        recordedDelay = ms;
        fireSlowTimer = () => { (cb as (...a: unknown[]) => void)(...args); };
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(cb, ms, ...(args as []));
    }) as typeof setTimeout);

    try {
      const invoke = mock((_cmd: string, _args?: Record<string, unknown>) => Promise.resolve());
      (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };

      act(() => {
        root.render(<FramedAppScreen appId={DRIVE.id} tcw={createMockTcw()} connect={noopConnect} fallback={<p>fallback</p>} />);
      });
      expect(recordedDelay).toBe(8_000);
      expect(fireSlowTimer).not.toBeNull();
      expect(host.querySelector('[data-testid="one-app-slow-load"]')).toBeNull();

      act(() => {
        fireSlowTimer!();
      });
      const slowBar = host.querySelector('[data-testid="one-app-slow-load"]');
      expect(slowBar).not.toBeNull();
      expect(slowBar?.textContent).toContain(frameSlowHint(DRIVE.name));

      const link = slowBar!.querySelector("a")!;
      expect(link.getAttribute("href")).toBe(appUrl(DRIVE));
      expect(link.textContent).toContain(openAppInNewTab(DRIVE.name));

      await act(async () => {
        link.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event);
      });
      expect(invoke.mock.calls).toEqual([["plugin:opener|open_url", { url: appUrl(DRIVE) }]]);

      await act(async () => {
        host.querySelector("iframe")!.dispatchEvent(new window.Event("load"));
      });
      expect(host.querySelector('[data-testid="one-app-slow-load"]')).toBeNull();
    } finally {
      timerSpy.mockRestore();
    }
  });
});
