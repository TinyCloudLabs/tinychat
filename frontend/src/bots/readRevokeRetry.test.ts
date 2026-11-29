import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { installDom } from "@/test/dom";
import { forgetPendingReadRevoke, pendingReadRevokes, rememberPendingReadRevoke } from "./readRevokePending";
import { changeReadArea, ensureTrustBotReadGrant, type ReadAreaApi, type ReadSettings } from "./trustbotReadGrant";

const DID = "did:pkh:eip155:1:0x" + "11".repeat(20);
const ADDRESS = "0x" + "22".repeat(20);
const OTHER = "0x" + "33".repeat(20);
const GRANT = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const SECOND = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const DAY_MS = 86_400_000;
let restore: (() => void) | undefined;
let fetchSpy: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
  jest.useRealTimers();
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
  restore?.();
  restore = undefined;
});

function signedIn() {
  restore = installDom({});
  new SessionStore("xyz.tinycloud.tinychat:session").setSession("fixture-token", 3600, ADDRESS);
}

function port(options: { revoke?: "ok" | "fail"; set?: "ok" | "fail" } = {}) {
  const revoked: string[] = [];
  const api: ReadAreaApi = {
    readSettings: async () => { throw new Error("unused"); },
    signReadGrant: async () => { throw new Error("unused"); },
    revokeReadGrant: async cid => {
      revoked.push(cid);
      if (options.revoke === "fail") throw new Error("read_revoke_failed");
    },
    setReadArea: async (area, enabled) => {
      if (options.set === "fail") throw new Error("failed");
      return { serviceDid: DID, expiresAt: null, grantCid: null, areas: { meetings: enabled && area === "meetings" ? "on" : "off", feed_chats: "off" } } as ReadSettings;
    },
  };
  return { api, revoked };
}

const meetingsOn = (until: number): ReadSettings =>
  ({ serviceDid: DID, expiresAt: until, grantCid: GRANT, areas: { meetings: "on", feed_chats: "off" } }) as ReadSettings;

test("the pending list is per account, drops ended grants and ignores what is not a grant id", () => {
  signedIn();
  const now = Date.now();
  expect(rememberPendingReadRevoke(ADDRESS, GRANT, now + DAY_MS)).toBe(true);
  expect(rememberPendingReadRevoke(ADDRESS, SECOND, now - 1000)).toBe(true);
  expect(rememberPendingReadRevoke(OTHER, SECOND, now + DAY_MS)).toBe(true);
  expect(rememberPendingReadRevoke(ADDRESS, "not a grant id!", now + DAY_MS)).toBe(false);
  expect(rememberPendingReadRevoke(null, GRANT, now + DAY_MS)).toBe(false);
  expect(pendingReadRevokes(ADDRESS, now)).toEqual([{ cid: GRANT, expiresAt: now + DAY_MS }]);
  expect(pendingReadRevokes(OTHER, now).map(entry => entry.cid)).toEqual([SECOND]);
  forgetPendingReadRevoke(ADDRESS, GRANT);
  expect(pendingReadRevokes(ADDRESS, now)).toEqual([]);
  expect(pendingReadRevokes(OTHER, now).map(entry => entry.cid)).toEqual([SECOND]);
});

test("a corrupt pending record reads as empty", () => {
  signedIn();
  window.localStorage.setItem(`xyz.tinycloud.tinychat:read-revoke-pending:${ADDRESS}`, "{broken");
  expect(pendingReadRevokes(ADDRESS)).toEqual([]);
  window.localStorage.setItem(`xyz.tinycloud.tinychat:read-revoke-pending:${ADDRESS}`, JSON.stringify([{ cid: 5, expiresAt: "x" }, null]));
  expect(pendingReadRevokes(ADDRESS)).toEqual([]);
});

test("Off with a revoke the node did not confirm keeps the grant id and says so", async () => {
  signedIn();
  const until = Date.now() + 3 * DAY_MS;
  const { api, revoked } = port({ revoke: "fail" });
  const result = await changeReadArea(api, meetingsOn(until), "meetings", false);
  expect(revoked).toEqual([GRANT]);
  expect(result.revokePending).toEqual({ retrying: true });
  expect(result.areas.meetings).toBe("off");
  expect(pendingReadRevokes(ADDRESS)).toEqual([{ cid: GRANT, expiresAt: until }]);
});

test("Off with a confirmed revoke keeps nothing and reports no pending revoke", async () => {
  signedIn();
  const { api } = port();
  const result = await changeReadArea(api, meetingsOn(Date.now() + DAY_MS), "meetings", false);
  expect(result.revokePending).toBeUndefined();
  expect(pendingReadRevokes(ADDRESS)).toEqual([]);
});

test("an Off the backend refuses keeps nothing: the setting did not change", async () => {
  signedIn();
  const { api } = port({ revoke: "fail", set: "fail" });
  await expect(changeReadArea(api, meetingsOn(Date.now() + DAY_MS), "meetings", false)).rejects.toThrow();
  expect(pendingReadRevokes(ADDRESS)).toEqual([]);
});

test("Telegram Off keeps its own grant id with the Telegram end date", async () => {
  signedIn();
  const until = Date.now() + 5 * DAY_MS;
  const saved = { ...meetingsOn(Date.now() + DAY_MS), telegramGrantCid: SECOND, telegramExpiresAt: until } as ReadSettings;
  const { api, revoked } = port({ revoke: "fail" });
  const result = await changeReadArea(api, saved, "telegram" as never, false);
  expect(revoked).toEqual([SECOND]);
  expect(result.revokePending).toEqual({ retrying: true });
  expect(pendingReadRevokes(ADDRESS)).toEqual([{ cid: SECOND, expiresAt: until }]);
});

test("a storage that cannot keep the id says it is not retrying", async () => {
  signedIn();
  const { api } = port({ revoke: "fail" });
  const saved = { ...meetingsOn(Date.now() + DAY_MS), grantCid: "not a grant id!" } as ReadSettings;
  const result = await changeReadArea(api, saved, "meetings", false);
  expect(result.revokePending).toEqual({ retrying: false });
});

function tickSetup(hang = false) {
  signedIn();
  const revoked: string[] = [];
  let confirm = false;
  const tcw = {
    session: () => ({ siwe: `Expiration Time: ${new Date(Date.now() + 14 * DAY_MS).toISOString()}`, signature: "fixture" }),
    hosts: [],
    hasPermissions: () => true,
    revokeDelegation: async (cid: string) => {
      revoked.push(cid);
      if (hang) return new Promise(() => {});
      return { ok: confirm };
    },
  } as unknown as TinyCloudWeb;
  const cleared: string[] = [];
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).endsWith("/renewal/revoked")) {
      cleared.push(JSON.parse(String(init?.body)).cid);
      return new Response(null, { status: 204 });
    }
    return Response.json({ serviceDid: DID, expiresAt: null, grantCid: null, areas: { meetings: "off", feed_chats: "off" } });
  });
  return { tcw, revoked, cleared, confirmNow: () => { confirm = true; } };
}

test("the renewal tick tries a kept revoke once per sign-in, and drops it once the node confirms", async () => {
  const { tcw, revoked, cleared, confirmNow } = tickSetup();
  const until = Date.now() + 2 * DAY_MS;
  rememberPendingReadRevoke(ADDRESS, GRANT, until);

  await ensureTrustBotReadGrant(tcw);
  expect(revoked).toEqual([GRANT]);
  expect(pendingReadRevokes(ADDRESS)).toEqual([{ cid: GRANT, expiresAt: until }]);

  confirmNow();
  await ensureTrustBotReadGrant(tcw);
  expect(revoked).toEqual([GRANT]);

  new SessionStore("xyz.tinycloud.tinychat:session").setSession("second-token", 3600, ADDRESS);
  await ensureTrustBotReadGrant(tcw);
  expect(revoked).toEqual([GRANT, GRANT]);
  expect(cleared).toEqual([GRANT]);
  expect(pendingReadRevokes(ADDRESS)).toEqual([]);

  await ensureTrustBotReadGrant(tcw);
  expect(revoked).toHaveLength(2);
});

test("the renewal tick does not try to revoke a grant that has ended", async () => {
  const { tcw, revoked } = tickSetup();
  rememberPendingReadRevoke(ADDRESS, GRANT, Date.now() - 1000);
  await ensureTrustBotReadGrant(tcw);
  expect(revoked).toEqual([]);
  expect(pendingReadRevokes(ADDRESS)).toEqual([]);
});

test("a revoke that hangs ends the retries and does not hold the renewal tick", async () => {
  jest.useFakeTimers();
  const { tcw, revoked } = tickSetup(true);
  const until = Date.now() + 2 * DAY_MS;
  rememberPendingReadRevoke(ADDRESS, GRANT, until);
  rememberPendingReadRevoke(ADDRESS, SECOND, until);

  const tick = ensureTrustBotReadGrant(tcw);
  await Promise.resolve();
  jest.advanceTimersByTime(10_000);
  await tick;

  expect(revoked).toEqual([GRANT]);
  expect(pendingReadRevokes(ADDRESS).map(entry => entry.cid).sort()).toEqual([GRANT, SECOND].sort());
});
