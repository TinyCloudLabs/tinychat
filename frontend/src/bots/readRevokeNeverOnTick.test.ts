import { afterEach, expect, spyOn, test } from "bun:test";
import { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { installDom } from "@/test/dom";
import {
  changeReadArea, ensureDefaultTrustBotReads, ensureTrustBotReadGrant, revokeReadGrant, signReadGrant,
  type ReadAreaApi, type ReadSettings,
} from "./trustbotReadGrant";

const DID = "did:pkh:eip155:1:0x" + "11".repeat(20);
const ADDRESS = "0x" + "22".repeat(20);
const PRIOR = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const DAY_MS = 86_400_000;
let restore: (() => void) | undefined;
let fetchSpy: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
  restore?.();
  restore = undefined;
});

/** A handle whose every revoke is an OpenKey sign window: `windows` lists the grants a window was opened for. */
function setup() {
  restore = installDom({});
  new SessionStore("xyz.tinycloud.tinychat:session").setSession("fixture-token", 3600, ADDRESS);
  const now = Date.now();
  const windows: string[] = [];
  const tcw = {
    session: () => ({ siwe: `Expiration Time: ${new Date(now + 14 * DAY_MS).toISOString()}`, signature: "fixture" }),
    hosts: [],
    hasPermissions: () => true,
    delegateTo: async (_did: string, _areas: unknown, { expiry }: { expiry: number }) =>
      ({ prompted: false, delegation: { cid: "replacement", expiry: new Date(now + expiry), authHeader: "Bearer fixture" } }),
    revokeDelegation: async (cid: string) => {
      windows.push(cid);
      return { ok: true };
    },
  } as unknown as TinyCloudWeb;
  return { tcw, windows, now };
}

test("Home ticks that renew a grant and clear a replaced one open no sign window", async () => {
  const { tcw, windows, now } = setup();
  const cleared: string[] = [];
  let replacedNote: string | null = PRIOR;
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).endsWith("/renewal/revoked")) {
      cleared.push(JSON.parse(String(init?.body)).cid);
      replacedNote = null;
      return new Response(null, { status: 204 });
    }
    if (init?.method === "PUT") {
      return Response.json({ serviceDid: DID, grantCid: "replacement", expiresAt: now + 14 * DAY_MS, areas: { meetings: "on", feed_chats: "off" } });
    }
    return Response.json({
      serviceDid: DID, grantCid: "current", expiresAt: now + DAY_MS, renewAfter: now - DAY_MS, replacedGrantCid: replacedNote,
      areas: { meetings: "on", feed_chats: "off" },
    });
  });

  for (let tick = 0; tick < 3; tick++) await ensureTrustBotReadGrant(tcw);

  expect(windows).toEqual([]);
  expect(cleared).toEqual([PRIOR]);
});

test("a replaced grant the node never confirmed is cleared without a window, whatever the tick finds", async () => {
  const { tcw, windows } = setup();
  const cleared: string[] = [];
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).endsWith("/renewal/revoked")) {
      cleared.push(JSON.parse(String(init?.body)).cid);
      return new Response(null, { status: 204 });
    }
    return Response.json({
      serviceDid: DID, grantCid: "current", expiresAt: Date.now() + 80 * DAY_MS, renewAfter: Date.now() + 40 * DAY_MS,
      replacedGrantCid: PRIOR, areas: { meetings: "on", feed_chats: "off" },
    });
  });

  expect(await ensureTrustBotReadGrant(tcw)).toBe(false);

  expect(windows).toEqual([]);
  expect(cleared).toEqual([PRIOR]);
});

test("default provisioning replaces the grant it finds and opens no sign window", async () => {
  const { tcw, windows } = setup();
  const stored: string[][] = [];
  const settings = { serviceDid: DID, expiresAt: Date.now() + DAY_MS, grantCid: PRIOR, areas: { meetings: "on", feed_chats: "off" } } as ReadSettings;

  const provisioned = await ensureDefaultTrustBotReads(tcw, {
    readSettings: async () => settings,
    setReadAreas: async areas => { stored.push([...areas]); return { ...settings, grantCid: "replacement" }; },
    signReadGrant: (did, areas) => signReadGrant(tcw, did, areas),
  });

  expect(provisioned).toBe(true);
  expect(stored).toEqual([["meetings", "feed_chats"]]);
  expect(windows).toEqual([]);
});

test("the owner's Turn off asks for the revoke once, and a revoke left unfinished is not retried", async () => {
  const { tcw, windows } = setup();
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
    serviceDid: DID, grantCid: null, expiresAt: null, renewAfter: null, areas: { meetings: "off", feed_chats: "off" },
  }));
  const failing = {
    ...tcw, revokeDelegation: async (cid: string) => { windows.push(cid); return { ok: false }; },
  } as unknown as TinyCloudWeb;
  const api: ReadAreaApi = {
    readSettings: async () => { throw new Error("unused"); },
    signReadGrant: async () => { throw new Error("unused"); },
    revokeReadGrant: cid => revokeReadGrant(failing, cid),
    setReadArea: async () => ({ serviceDid: DID, expiresAt: null, grantCid: null, areas: { meetings: "off", feed_chats: "off" } }) as ReadSettings,
  };
  const saved = { serviceDid: DID, expiresAt: Date.now() + 3 * DAY_MS, grantCid: PRIOR, areas: { meetings: "on", feed_chats: "off" } } as ReadSettings;

  const result = await changeReadArea(api, saved, "meetings", false);
  await ensureTrustBotReadGrant(failing);
  await ensureTrustBotReadGrant(failing);

  expect(result.areas.meetings).toBe("off");
  expect(result.revokePending).toBe(true);
  expect(windows).toEqual([PRIOR]);
});
