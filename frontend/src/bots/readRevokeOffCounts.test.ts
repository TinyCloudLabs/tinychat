import { afterEach, expect, spyOn, test } from "bun:test";
import { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { installDom } from "@/test/dom";
import { pendingReadRevokes } from "./readRevokePending";
import { changeReadArea, ensureTrustBotReadGrant, revokeReadGrant, type ReadAreaApi, type ReadSettings } from "./trustbotReadGrant";

const DID = "did:pkh:eip155:1:0x" + "11".repeat(20);
const ADDRESS = "0x" + "22".repeat(20);
const GRANT = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const DAY_MS = 86_400_000;
let restore: (() => void) | undefined;
let fetchSpy: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
  restore?.();
  restore = undefined;
});

/** The owner dismisses every signing window. The app builds a new handle at each sign-in. */
function setup() {
  restore = installDom({});
  const signIn = (token: string) => new SessionStore("xyz.tinycloud.tinychat:session").setSession(token, 3600, ADDRESS);
  signIn("first-session");
  const faces: string[] = [];
  const handle = () => ({
    session: () => ({ siwe: `Expiration Time: ${new Date(Date.now() + 14 * DAY_MS).toISOString()}`, signature: "fixture" }),
    hosts: [],
    hasPermissions: () => true,
    revokeDelegation: async (cid: string) => {
      faces.push(cid);
      return { ok: false };
    },
  }) as unknown as TinyCloudWeb;
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ serviceDid: DID, expiresAt: null, grantCid: null, areas: { meetings: "off", feed_chats: "off" } }));
  /** The owner's Turn off, wired as the app wires it: the revoke goes through the handle's own revokeReadGrant. */
  const turnOff = (tcw: TinyCloudWeb) => {
    const api: ReadAreaApi = {
      readSettings: async () => { throw new Error("unused"); },
      signReadGrant: async () => { throw new Error("unused"); },
      revokeReadGrant: cid => revokeReadGrant(tcw, cid),
      setReadArea: async () => ({ serviceDid: DID, expiresAt: null, grantCid: null, areas: { meetings: "off", feed_chats: "off" } }) as ReadSettings,
    };
    const saved = { serviceDid: DID, expiresAt: Date.now() + 3 * DAY_MS, grantCid: GRANT, areas: { meetings: "on", feed_chats: "off" } } as ReadSettings;
    return changeReadArea(api, saved, "meetings", false);
  };
  return { tcw: handle(), faces, handle, turnOff, signIn };
}

test("a dismissed window on the owner's Turn off does not come back on the next ticks", async () => {
  const { tcw, faces, turnOff } = setup();
  const result = await turnOff(tcw);
  expect(result.revokePending).toEqual({ retrying: true });
  await ensureTrustBotReadGrant(tcw);
  await ensureTrustBotReadGrant(tcw);
  expect(faces).toEqual([GRANT]);
  expect(pendingReadRevokes(ADDRESS).map(entry => entry.cid)).toEqual([GRANT]);
});

test("the next sign-in tries the kept grant once", async () => {
  const { tcw, faces, handle, turnOff, signIn } = setup();
  await turnOff(tcw);
  await ensureTrustBotReadGrant(tcw);
  const next = handle();
  signIn("second-session");
  await ensureTrustBotReadGrant(next);
  await ensureTrustBotReadGrant(next);
  expect(faces).toEqual([GRANT, GRANT]);
});

const REPLACED = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

/** The service still names a grant a Turn on replaced, until the node confirms its revoke. */
function replacedGrantNamed() {
  fetchSpy?.mockRestore();
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ serviceDid: DID, expiresAt: null, grantCid: null, areas: { meetings: "off", feed_chats: "off" }, replacedGrantCid: REPLACED }));
}

test("a dismissed window on a replaced grant does not come back on the next ticks", async () => {
  const { tcw, faces } = setup();
  replacedGrantNamed();
  await ensureTrustBotReadGrant(tcw);
  await ensureTrustBotReadGrant(tcw);
  await ensureTrustBotReadGrant(tcw);
  expect(faces).toEqual([REPLACED]);
});

test("the next sign-in tries the replaced grant once", async () => {
  const { tcw, faces, handle, signIn } = setup();
  replacedGrantNamed();
  await ensureTrustBotReadGrant(tcw);
  const next = handle();
  signIn("second-session");
  await ensureTrustBotReadGrant(next);
  await ensureTrustBotReadGrant(next);
  expect(faces).toEqual([REPLACED, REPLACED]);
});
