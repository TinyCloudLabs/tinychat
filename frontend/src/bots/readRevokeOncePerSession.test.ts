import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { installDom } from "@/test/dom";
import { pendingReadRevokes, rememberPendingReadRevoke } from "./readRevokePending";
import { ensureTrustBotReadGrant, revokeReadGrant } from "./trustbotReadGrant";

const DID = "did:pkh:eip155:1:0x" + "11".repeat(20);
const ADDRESS = "0x" + "22".repeat(20);
const GRANT = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const SECOND = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const DAY_MS = 86_400_000;
let restore: (() => void) | undefined;
let fetchSpy: ReturnType<typeof spyOn> | undefined;
const openWindows: Array<(result: { ok: boolean }) => void> = [];

afterEach(async () => {
  jest.useRealTimers();
  // Close every window a test left open, so the revoke that waits on it ends and the module's in-flight count returns to zero.
  for (const close of openWindows.splice(0)) close({ ok: false });
  await Promise.resolve();
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
  restore?.();
  restore = undefined;
});

const signIn = (token: string) => new SessionStore("xyz.tinycloud.tinychat:session").setSession(token, 3600, ADDRESS);

/** `mode` is what the owner's signing window does: closes without approving, or stays open. */
function setup(mode: "dismissed" | "open") {
  restore = installDom({});
  signIn("first-session");
  const faces: string[] = [];
  /** The app builds a new handle at each sign-in. */
  const handle = () => ({
    session: () => ({ siwe: `Expiration Time: ${new Date(Date.now() + 14 * DAY_MS).toISOString()}`, signature: "fixture" }),
    hosts: [],
    hasPermissions: () => true,
    revokeDelegation: async (cid: string) => {
      faces.push(cid);
      if (mode === "open") return new Promise<{ ok: boolean }>(resolve => { openWindows.push(resolve); });
      return { ok: false };
    },
  }) as unknown as TinyCloudWeb;
  const tcw = handle();
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ serviceDid: DID, expiresAt: null, grantCid: null, areas: { meetings: "off", feed_chats: "off" } }));
  rememberPendingReadRevoke(ADDRESS, GRANT, Date.now() + 2 * DAY_MS);
  return { tcw, faces, handle };
}

test("a dismissed signing window does not return on later ticks of the same sign-in", async () => {
  const { tcw, faces } = setup("dismissed");
  await ensureTrustBotReadGrant(tcw);
  await ensureTrustBotReadGrant(tcw);
  await ensureTrustBotReadGrant(tcw);
  expect(faces).toEqual([GRANT]);
  expect(pendingReadRevokes(ADDRESS).map(entry => entry.cid)).toEqual([GRANT]);
});

test("a new sign-in tries the kept grant once", async () => {
  const { tcw, faces, handle } = setup("dismissed");
  await ensureTrustBotReadGrant(tcw);
  const next = handle();
  signIn("second-session");
  await ensureTrustBotReadGrant(next);
  await ensureTrustBotReadGrant(next);
  expect(faces).toEqual([GRANT, GRANT]);
});

test("a session renewal in the same sign-in does not bring a dismissed window back", async () => {
  const { tcw, faces } = setup("dismissed");
  await ensureTrustBotReadGrant(tcw);
  signIn("renewed-token");
  await ensureTrustBotReadGrant(tcw);
  signIn("renewed-again");
  await ensureTrustBotReadGrant(tcw);
  expect(faces).toEqual([GRANT]);
});

test("overlapping ticks open no second window, and a window left open is not tried again", async () => {
  jest.useFakeTimers();
  const { tcw, faces } = setup("open");
  rememberPendingReadRevoke(ADDRESS, SECOND, Date.now() + 2 * DAY_MS);

  const first = ensureTrustBotReadGrant(tcw);
  await Promise.resolve();
  expect(await ensureTrustBotReadGrant(tcw)).toBe(false);
  jest.advanceTimersByTime(10_000);
  await first;
  await ensureTrustBotReadGrant(tcw);

  expect(faces).toHaveLength(1);
});

test("a retry waits while the owner's own Turn off has a window open", async () => {
  const { tcw, faces } = setup("open");
  void revokeReadGrant(tcw, SECOND).catch(() => {});
  await Promise.resolve();
  await ensureTrustBotReadGrant(tcw);
  expect(faces).toEqual([SECOND]);
});
