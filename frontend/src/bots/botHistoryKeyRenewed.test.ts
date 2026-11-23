// A session restored through its renewal outlives the end its sign-in was signed for. Its key descriptor is then signed
// to the renewed end, and never past the end of the backend bearer the key is posted with.
import { afterEach, expect, test } from "bun:test";
import { SessionStore } from "@tinyboilerplate/client";
import { BOT_HISTORY_KEY_PATH } from "@tinycloud/sdk-services";
import type { ClientSession, TinyCloudWeb } from "@tinycloud/web-sdk";
import { installDom } from "@/test/dom";
import { signBotHistoryKeyDescriptor } from "./botHistoryKey";
import { encryptionNetworkId } from "../lib/connectors/encryptionGrant";

const HOUR = 3_600_000;
const address = `0x${"44".repeat(20)}`;
const descriptor = {
  networkId: encryptionNetworkId(address), keyPath: BOT_HISTORY_KEY_PATH, alg: "x25519-aes256gcm/v1", keyVersion: 1,
  publicEncryptionKey: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=", kind: "deletable", state: "active",
} as const;
const tcw = { signSessionBytes: async () => new Uint8Array(64) } as unknown as TinyCloudWeb;

let restore: (() => void) | undefined;
afterEach(() => restore?.());

/** A session that was signed for one hour and started two hours before `now`. */
function session(now: number, endsInMs: number): ClientSession {
  return {
    address, chainId: 1, sessionKey: "key-1", signature: "fixture",
    siwe: `URI: did:key:z6Mkfixture#z6Mkfixture\nExpiration Time: ${new Date(now + endsInMs).toISOString()}`,
  } as ClientSession;
}

/** A backend bearer that ends `endsInMs` after `now`; `null` leaves this device without one. */
function bearer(now: number, endsInMs: number | null) {
  restore = installDom({});
  if (endsInMs === null) return;
  const payload = btoa(JSON.stringify({ exp: Math.floor((now + endsInMs) / 1000) })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  new SessionStore("xyz.tinycloud.tinychat:session").setSession(`e30.${payload}.sig`, 3600, address);
}

const sign = (now: number, endsInMs: number, renewedEnd: number | null, calls: string[] = []) =>
  signBotHistoryKeyDescriptor(tcw, descriptor, session(now, endsInMs), now, async () => { calls.push("lookup"); return renewedEnd; });

test("past its signed end, the key is signed to the renewed end", async () => {
  const now = Date.now();
  bearer(now, 3 * HOUR);
  const signed = await sign(now, -HOUR, now + 2 * HOUR);
  expect(signed.descriptor.exp).toBe(Math.floor((now + 2 * HOUR) / 1000));
  expect(signed.descriptor.iat).toBe(Math.floor(now / 1000));
});

test("the key is never signed past the end of the bearer it is posted with", async () => {
  const now = Date.now();
  bearer(now, 2 * HOUR);
  expect((await sign(now, -HOUR, now + 40 * HOUR)).descriptor.exp).toBe(Math.floor((now + 2 * HOUR) / 1000));
});

test("past its signed end, with no renewed end or no readable bearer, the session is over", async () => {
  const now = Date.now();
  bearer(now, 2 * HOUR);
  await expect(sign(now, -HOUR, null)).rejects.toThrow("history_session_expired");
  restore?.();
  bearer(now, null);
  await expect(sign(now, -HOUR, now + 2 * HOUR)).rejects.toThrow("history_session_expired");
});

test("before its signed end, the signed end applies and no renewed end is looked up", async () => {
  const now = Date.now();
  bearer(now, 2 * HOUR);
  const calls: string[] = [];
  expect((await sign(now, HOUR, now + 40 * HOUR, calls)).descriptor.exp).toBe(Math.floor((now + HOUR) / 1000));
  expect(calls).toEqual([]);
});
