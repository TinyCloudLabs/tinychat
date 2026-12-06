// The sign-in drops One's broad applications KV root and asks only for One's own folders. The audience gate must
// accept that narrow session, keep accepting the old broad root for sessions signed on the earlier grant (a renewal
// replays what the session first signed), and refuse a folder of another app.
import { describe, expect, test } from "bun:test";
import { parseSiweMessage } from "viem/siwe";
import { privateKeyToAccount } from "viem/accounts";
import { makeSpaceId, prepareSession, TCWSessionManager } from "@tinycloud/node-sdk-wasm";
import { hasTinyChatNativeAudience } from "../native-siwe-audience.js";

const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const KV_ALL = ["tinycloud.kv/get", "tinycloud.kv/put", "tinycloud.kv/del", "tinycloud.kv/list", "tinycloud.kv/metadata"];
const KV_READ = ["tinycloud.kv/get", "tinycloud.kv/list", "tinycloud.kv/metadata"];
const HOSTED_JOBS = { "xyz.tinycloud.tinychat/exo/voiceNotes/hostedJobs/": ["tinycloud.kv/get", "tinycloud.kv/put", "tinycloud.kv/del", "tinycloud.kv/list"] };
const OWN_THREADS = { "xyz.tinycloud.tinychat/threads/": ["tinycloud.kv/get", "tinycloud.kv/put"] };

function accepts(kv: Record<string, string[]>): boolean {
  const manager = new TCWSessionManager();
  manager.createSessionKey("narrow-grant");
  const jwk = JSON.parse(manager.jwk("narrow-grant")!);
  const issuedAt = new Date();
  const prepared = prepareSession({
    address: account.address,
    chainId: 1,
    domain: "openkey.so",
    issuedAt: issuedAt.toISOString(),
    expirationTime: new Date(issuedAt.getTime() + 60_000).toISOString(),
    spaceId: makeSpaceId(account.address, 1, "applications"),
    jwk,
    nonce: "narrowgrant01",
    abilities: { kv },
  });
  manager.free();
  const message = prepared.siwe as string;
  return hasTinyChatNativeAudience(message, account.address, 1, parseSiweMessage(message).resources as string[]);
}

describe("native audience: the narrowed applications KV grant", () => {
  test("accepts One's own folders with no root entry, including the hosted voice-note job folder", () => {
    expect(accepts({ ...OWN_THREADS, ...HOSTED_JOBS })).toBe(true);
  });

  test("still accepts the old broad root next to One's own prefix, for sessions signed on the earlier grant", () => {
    expect(accepts({ ...OWN_THREADS, "": KV_ALL })).toBe(true);
  });

  test("the old broad root alone does not prove a TinyChat sign-in", () => {
    expect(accepts({ "": KV_ALL })).toBe(false);
  });

  test("refuses a folder of another app next to One's own prefix", () => {
    for (const path of ["xyz.tinycloud.rocinante/", "xyz.tinycloud.other/", "applications/"]) {
      expect(accepts({ ...OWN_THREADS, [path]: KV_READ })).toBe(false);
    }
  });
});
