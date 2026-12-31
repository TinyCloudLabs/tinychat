import { afterEach, expect, spyOn, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { SessionStore } from "@tinyboilerplate/client";
import type { PermissionEntry, TinyCloudWeb } from "@tinycloud/web-sdk";
import { BOT_STATE_PREFIX } from "@tinyboilerplate/core/tcap";
import { installDom } from "@/test/dom";
import { MAIN_BOT } from "./BotAvatar";
import type { BotsApi } from "./botsApi";
import type { BotChatApi } from "./botChatApi";
import { BotsChat } from "./BotsChat";
import { HomeAskBox } from "./HomeAskBox";
import { BOT_HISTORY_RECORD_PREFIX } from "./botHistoryPath";
import * as trustbotReadGrant from "./trustbotReadGrant";
import {
  __resetBotStateGrantCacheForTests,
  botStateDirectory,
  ensureBotStateGrant,
  ensureSiblingStateGrant,
} from "./botStateGrant";

const OWNER = `0x${"22".repeat(20)}`;
const OWNER_DID = `did:pkh:eip155:1:${OWNER}`;
const BACKEND_DID = `did:pkh:eip155:1:0x${"11".repeat(20)}`;
const SIBLING_KEY = "ab".repeat(16);

let restore: (() => void) | undefined;
let fetchSpy: ReturnType<typeof spyOn> | undefined;
let mounted: Root | undefined;

afterEach(() => {
  if (mounted) act(() => mounted!.unmount());
  mounted = undefined;
  fetchSpy?.mockRestore();
  restore?.();
  __resetBotStateGrantCacheForTests();
});

function mockTcw(opts: {
  allowed?: boolean;
  prompted?: boolean;
  address?: string;
  chainId?: number;
  onDelegate?: (did: string, permissions: PermissionEntry[], options: Record<string, unknown>) => void;
} = {}) {
  let delegateCalls = 0;
  const tcw = {
    did: OWNER_DID,
    spaceId: "urn:space",
    hosts: ["https://tee.node.tinycloud.xyz"],
    session: () => ({
      address: opts.address ?? OWNER,
      chainId: opts.chainId ?? 1,
      siwe: `Expiration Time: ${new Date(Date.now() + 86_400_000).toISOString()}`,
      signature: "0xsig",
      sessionKey: "sk-1",
    }),
    hasPermissions: () => opts.allowed ?? true,
    delegateTo: async (did: string, permissions: PermissionEntry[], options: Record<string, unknown>) => {
      delegateCalls++;
      opts.onDelegate?.(did, permissions, options);
      return {
        prompted: opts.prompted ?? false,
        delegation: {
          cid: "bafy-test-cid",
          delegationHeader: { Authorization: "Bearer a.b.c" },
          spaceId: "urn:space",
          path: permissions[0]?.path,
          actions: permissions[0]?.actions,
          expiry: new Date(Date.now() + 3_600_000),
          delegateDID: did,
          toJSON() {
            return {
              cid: "bafy-test-cid",
              delegationHeader: { Authorization: "Bearer a.b.c" },
              host: "https://tee.node.tinycloud.xyz",
            };
          },
        },
      };
    },
  } as unknown as TinyCloudWeb;
  return { tcw, delegateCalls: () => delegateCalls };
}

test("botStateDirectory uses disjoint threads/bots/state/v1/<botId>/ prefix and never overlaps threads/bots/v1/", async () => {
  const mainDir = await botStateDirectory(OWNER, "main");
  const siblingDir = await botStateDirectory(OWNER, SIBLING_KEY);

  expect(mainDir).toStartWith(BOT_STATE_PREFIX);
  expect(mainDir).toEndWith("/");
  expect(mainDir.startsWith(BOT_HISTORY_RECORD_PREFIX)).toBe(false);
  expect(siblingDir).toStartWith(BOT_STATE_PREFIX);
  expect(siblingDir).not.toBe(mainDir);
  await expect(botStateDirectory("not-an-address", "main")).rejects.toThrow("state_owner_invalid");
  await expect(botStateDirectory(OWNER, "../escape")).rejects.toThrow("state_bot_key_invalid");
});

test("silently attenuates existing threads/ grant with forceWalletSign: false and caches within session", async () => {
  restore = installDom({});
  const posted: Array<{ url: string; body: string }> = [];
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/bots/state/status")) {
      return Response.json({ enabled: true, backendDid: BACKEND_DID });
    }
    posted.push({ url, body: String(init?.body ?? "") });
    return new Response(null, { status: 204 });
  });

  new SessionStore("xyz.tinycloud.tinychat:session").setSession("fixture-token", 3600, OWNER);

  const seen: Array<{ did: string; permissions: PermissionEntry[]; options: Record<string, unknown> }> = [];
  const { tcw, delegateCalls } = mockTcw({
    onDelegate: (did, permissions, options) => seen.push({ did, permissions, options }),
  });

  await ensureBotStateGrant(tcw);
  // Second call hits session cache and makes zero extra delegateTo / POST calls.
  await ensureBotStateGrant(tcw);

  expect(delegateCalls()).toBe(1);
  expect(posted).toHaveLength(1);
  expect(posted[0]!.url).toEndWith("/api/bots/state/grant");
  expect(seen[0]!.did).toBe(BACKEND_DID);
  expect(seen[0]!.options.forceWalletSign).toBe(false);
  expect(seen[0]!.permissions).toEqual([{
    service: "tinycloud.kv",
    space: "applications",
    skipPrefix: true,
    path: await botStateDirectory(OWNER, "main"),
    actions: ["get", "put"],
  }]);

  // Sibling grant uses its own disjoint prefix and sibling endpoint.
  await ensureSiblingStateGrant(tcw, SIBLING_KEY);
  expect(delegateCalls()).toBe(2);
  expect(posted[1]!.url).toEndWith(`/api/bots/${SIBLING_KEY}/state/grant`);
  expect(seen[1]!.permissions[0]!.path).toBe(await botStateDirectory(OWNER, SIBLING_KEY));
});

test("fails before delegation if threads/ authority is missing and rejects any unexpected OpenKey prompt", async () => {
  restore = installDom({});
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ enabled: true, backendDid: BACKEND_DID }));
  new SessionStore("xyz.tinycloud.tinychat:session").setSession("fixture-token", 3600, OWNER);

  const missing = mockTcw({ allowed: false });
  await expect(ensureBotStateGrant(missing.tcw)).rejects.toThrow("state_authority_missing");
  expect(missing.delegateCalls()).toBe(0);

  const prompted = mockTcw({ allowed: true, prompted: true });
  await expect(ensureBotStateGrant(prompted.tcw)).rejects.toThrow("state_unexpected_approval");
  expect(prompted.delegateCalls()).toBe(1);
});

test("silently no-ops when /api/bots/state/status returns 404 and fails cleanly when signed out or mismatched session", async () => {
  restore = installDom({});
  fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 404 }));
  const { tcw, delegateCalls } = mockTcw();

  await expect(ensureBotStateGrant(tcw)).rejects.toThrow("state_signed_out");

  new SessionStore("xyz.tinycloud.tinychat:session").setSession("fixture-token", 3600, OWNER);
  await ensureBotStateGrant(tcw);
  expect(delegateCalls()).toBe(0);

  // Mismatched address or non-mainnet chainId fails before calling delegateTo.
  __resetBotStateGrantCacheForTests();
  fetchSpy.mockResolvedValue(Response.json({ enabled: true, backendDid: BACKEND_DID }));
  const wrongAddr = mockTcw({ address: `0x${"99".repeat(20)}` });
  await expect(ensureBotStateGrant(wrongAddr.tcw)).rejects.toThrow("state_session_missing");
  expect(wrongAddr.delegateCalls()).toBe(0);

  const wrongChain = mockTcw({ chainId: 11155111 });
  await expect(ensureBotStateGrant(wrongChain.tcw)).rejects.toThrow("state_session_missing");
  expect(wrongChain.delegateCalls()).toBe(0);
});

test("default unified HomeAskBox (MainAskHandoff) silently invokes ensureBotStateGrant without prompting", async () => {
  restore = installDom({});
  const postedUrls: string[] = [];
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/api/bots/state/status")) {
      return Response.json({ enabled: true, backendDid: BACKEND_DID });
    }
    postedUrls.push(url);
    return new Response(null, { status: 204 });
  });
  new SessionStore("xyz.tinycloud.tinychat:session").setSession("fixture-token", 3600, OWNER);

  const delegated: Array<{ path?: string; forceWalletSign?: unknown }> = [];
  const { tcw } = mockTcw({
    onDelegate: (_did, permissions, options) => {
      delegated.push({ path: permissions[0]?.path, forceWalletSign: options.forceWalletSign });
    },
  });
  const api: BotsApi = {
    getBotsStatus: async () => ({ enabled: true }),
    listMainMessages: async () => [],
    sendToMain: async () => {},
  };

  const host = document.createElement("div");
  document.body.append(host);
  mounted = createRoot(host);
  // Rendered inside MemoryRouter without savedView="classic" -> mounts default unified MainAskHandoff branch.
  await act(async () => {
    mounted!.render(
      createElement(MemoryRouter, null, createElement(HomeAskBox, { api, tcw })),
    );
  });
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });

  expect(delegated).toEqual([{ path: await botStateDirectory(OWNER, "main"), forceWalletSign: false }]);
  expect(postedUrls.some(u => u.endsWith("/api/bots/state/grant"))).toBe(true);
});

test("BotsChat silently attenuates state grants for both Main and an active sibling bot", async () => {
  restore = installDom({});
  const postedUrls: string[] = [];
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/api/bots/state/status")) {
      return Response.json({ enabled: true, backendDid: BACKEND_DID });
    }
    postedUrls.push(url);
    return new Response(null, { status: 204 });
  });
  const defaultsSpy = spyOn(trustbotReadGrant, "ensureDefaultTrustBotReads").mockResolvedValue(false);
  const readsSpy = spyOn(trustbotReadGrant, "ensureTrustBotReadGrant").mockResolvedValue(false);
  new SessionStore("xyz.tinycloud.tinychat:session").setSession("fixture-token", 3600, OWNER);

  const delegatedPaths: string[] = [];
  const { tcw } = mockTcw({
    onDelegate: (_did, permissions, options) => {
      expect(options.forceWalletSign).toBe(false);
      if (permissions[0]?.path) delegatedPaths.push(permissions[0].path);
    },
  });
  const chatApi: BotChatApi = {
    listMessages: async () => [],
    listConversation: async () => ({ messages: [], activity: [] }),
    send: async () => {},
    readNotice: async () => null,
    acknowledgeNotice: async () => null,
  };

  try {
    const host = document.createElement("div");
    document.body.append(host);
    mounted = createRoot(host);
    await act(async () => {
      mounted!.render(
        createElement(BotsChat, {
          controller: {
            status: "ready",
            roster: {
              bots: [
                { key: "main", name: "TrustBot", environment: "private", state: "active" },
                { key: SIBLING_KEY, name: "Scout", environment: "private", state: "active" },
              ],
            },
          },
          selected: SIBLING_KEY,
          faceOf: () => MAIN_BOT,
          history: null,
          active: true,
          account: OWNER_DID,
          tcw,
          chatApi,
        }),
      );
    });
    await act(async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });

    expect(delegatedPaths).toContain(await botStateDirectory(OWNER, "main"));
    expect(delegatedPaths).toContain(await botStateDirectory(OWNER, SIBLING_KEY));
    expect(postedUrls.some(u => u.endsWith("/api/bots/state/grant"))).toBe(true);
    expect(postedUrls.some(u => u.endsWith(`/api/bots/${SIBLING_KEY}/state/grant`))).toBe(true);
  } finally {
    defaultsSpy.mockRestore();
    readsSpy.mockRestore();
  }
});
