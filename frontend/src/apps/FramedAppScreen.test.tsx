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

const restoreDom = installDom();
afterAll(restoreDom);

const OWNER_ADDRESS = "0x1111111111111111111111111111111111111111";
const OTHER_ADDRESS = "0x2222222222222222222222222222222222222222";
const EXPLORER = framedApp("xyz.tinycloud.explorer")!;
const SESSION_DID = "did:key:z6Mkk7yqnGF3YwTrLpqrW6PGsKci7dNqh1CjnvMbzrMerSeL";
const PUBLIC_SPACE = `tinycloud:pkh:eip155:1:${OWNER_ADDRESS}:public`;
const PUBLIC_READ: PermissionEntry = { service: "tinycloud.kv", space: "public", path: "", actions: ["tinycloud.kv/get"] };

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
      const spaceId = entries[0]?.space ?? PUBLIC_SPACE;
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
    (window as unknown as HappyWindow).happyDOM.setURL("https://tinycloud.one/chat/apps/xyz.tinycloud.explorer");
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
          appId={EXPLORER.id}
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
          origin: { value: EXPLORER.origin },
          source: { value: frameWindow },
          data: { value: data },
        });
        window.dispatchEvent(event);
      });
      await flush();
    };

    const hello = () => sendFromFrame({ v: 1, type: "tc-embed/hello", appId: EXPLORER.id, sessionDid: SESSION_DID, nonce: "nonce-hello-00000001" });
    const requestPublic = (nonce = "nonce-request-000001") =>
      sendFromFrame({ v: 1, type: "tc-embed/request", nonce, permissions: [PUBLIC_READ] });

    return { posted, hello, requestPublic };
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

    const { posted, hello, requestPublic } = mountFrame(connect);
    await hello();
    await requestPublic("nonce-direct-0000001");

    expect(connectCalls).toBe(1);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(host.querySelector('[data-testid="one-app-popup-blocked"]')).toBeNull();
    expect(buttonByText("Not now")).toBeUndefined();
    expect(buttonByText(ASK_CONTINUE)).toBeUndefined();

    const lastGrant = posted.at(-1);
    expect(lastGrant?.targetOrigin).toBe(EXPLORER.origin);
    expect(lastGrant?.message.type).toBe("tc-embed/grant");
    if (lastGrant?.message.type === "tc-embed/grant") {
      expect(lastGrant.message.nonce).toBe("nonce-direct-0000001");
      expect(lastGrant.message.grants.map((grant) => grant.spaceId)).toContain(PUBLIC_SPACE);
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

    const { posted, hello, requestPublic } = mountFrame(connect);
    await hello();
    await requestPublic("nonce-popup-00000001");

    expect(connectCalls).toBe(1);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(posted.some((entry) => entry.message.type === "tc-embed/denied")).toBe(false);

    const banner = host.querySelector('[data-testid="one-app-popup-blocked"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain(askPopupBlocked(EXPLORER.name));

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
      expect(lastGrant.message.grants.map((grant) => grant.spaceId)).toContain(PUBLIC_SPACE);
    }
  });

  test("dismissing the popup-blocked fallback notice denies the request cleanly", async () => {
    const connect: StepUpConnect = async () => {
      throw { code: "POPUP_BLOCKED", message: "Popup blocked" };
    };

    const { posted, hello, requestPublic } = mountFrame(connect);
    await hello();
    await requestPublic("nonce-popup-cancel01");

    expect(host.querySelector('[data-testid="one-app-popup-blocked"]')).not.toBeNull();
    const closeButton = buttonByText(ASK_CLOSE);
    expect(closeButton).toBeDefined();
    await act(async () => {
      closeButton!.dispatchEvent(new window.MouseEvent("click", { bubbles: true }) as unknown as Event);
    });
    await flush();

    expect(host.querySelector('[data-testid="one-app-popup-blocked"]')).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toBe(askDeclined(EXPLORER.name));
    expect(posted.at(-1)?.message).toEqual({ v: 1, type: "tc-embed/denied", nonce: "nonce-popup-cancel01" });
  });

  test("preserves declined, wrong-account and error handling when OpenKey does not complete", async () => {
    {
      const connect: StepUpConnect = async () => {
        throw { code: "USER_CANCELLED", message: "User cancelled" };
      };
      const { posted, hello, requestPublic } = mountFrame(connect);
      await hello();
      await requestPublic("nonce-cancel-0000001");
      expect(host.querySelector('[data-testid="one-app-popup-blocked"]')).toBeNull();
      expect(host.querySelector('[role="status"]')?.textContent).toBe(askDeclined(EXPLORER.name));
      expect(posted.at(-1)?.message).toEqual({ v: 1, type: "tc-embed/denied", nonce: "nonce-cancel-0000001" });
    }

    act(() => root.unmount());
    root = createRoot(host);

    {
      const connect: StepUpConnect = async () => ({
        address: OTHER_ADDRESS,
        openkey: { signMessage: async () => ({ signature: "0xsig" }) },
      });
      const { posted, hello, requestPublic } = mountFrame(connect);
      await hello();
      await requestPublic("nonce-wrong-00000001");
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
      const { posted, hello, requestPublic } = mountFrame(connect);
      await hello();
      await requestPublic("nonce-failed-0000001");
      expect(host.querySelector('[data-testid="one-app-popup-blocked"]')).toBeNull();
      expect(host.querySelector('[role="status"]')?.textContent).toBe(FEATURE_ACCESS_FAILED);
      expect(posted.at(-1)?.message).toEqual({ v: 1, type: "tc-embed/denied", nonce: "nonce-failed-0000001" });
    }
  });
});
