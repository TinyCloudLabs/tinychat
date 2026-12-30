import { expect, test } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { makePkhSpaceId } from "@tinycloud/sdk-core";
import { BOT_STATE_PREFIX, botStatePrefixFor } from "@tinyboilerplate/core/tcap";
import { HISTORY_PREFIX, historyBotId } from "../bot-history.js";
import { projectBotStateGrant } from "../bot-state-grant.js";
import { BotStatePermissionRevoked, BotStateStore } from "../bot-state.js";
import { computeDelegationCid, makeSignedTranscriptGrant } from "./helpers/transcript-grant.js";

const key = `0x${"11".repeat(32)}` as `0x${string}`;
const address = privateKeyToAccount(key).address;
const backendDid = "did:pkh:eip155:1:0x141f8c2b0fc5d114875f02627deb085e46ddd810";
const host = "http://127.0.0.1:9137";
const siblingKey = "ab".repeat(16);
const mainPath = botStatePrefixFor(historyBotId(address));
const siblingPath = botStatePrefixFor(historyBotId(address, siblingKey));
const space = makePkhSpaceId(address, 1, "applications");
const mainUri = `${space}/kv/${mainPath}`;
const siblingUri = `${space}/kv/${siblingPath}`;
const actions = { "tinycloud.kv/get": [{}], "tinycloud.kv/put": [{}] };
const node = { did: backendDid, computeDelegationCid } as TinyCloudNode;

async function fixture(att: Record<string, Record<string, unknown[]>> = { [mainUri]: actions }, opts?: { host?: string }) {
  const grant = await makeSignedTranscriptGrant({ privateKey: key, att, ...(opts?.host ? { host: opts.host } : {}) });
  return { serialized: grant.serialized, siwe: grant.siwe, signature: grant.signature, cid: grant.cid };
}

test("state grant enforces exact disjoint threads/bots/state/v1/<botId>/ get+put scope and rejects broader or history prefixes", async () => {
  expect(mainPath).toStartWith(BOT_STATE_PREFIX);
  expect(mainPath.startsWith(HISTORY_PREFIX)).toBe(false);

  const projectedMain = await projectBotStateGrant(node, host, address, await fixture());
  expect(projectedMain.resources).toEqual([{
    service: "kv",
    space,
    path: mainPath,
    actions: ["tinycloud.kv/get", "tinycloud.kv/put"],
  }]);

  const projectedSibling = await projectBotStateGrant(node, host, address, await fixture({ [siblingUri]: actions }), siblingKey);
  expect(projectedSibling.resources[0]?.path).toBe(siblingPath);

  const rejectedAtts = [
    // Extra action (del or list)
    { [mainUri]: { ...actions, "tinycloud.kv/del": [{}] } },
    { [mainUri]: { ...actions, "tinycloud.kv/list": [{}] } },
    // Missing put
    { [mainUri]: { "tinycloud.kv/get": [{}] } },
    // Broader prefixes
    { [`${space}/kv/xyz.tinycloud.tinychat/threads/`]: actions },
    { [`${space}/kv/${BOT_STATE_PREFIX}`]: actions },
    // History prefix collision (threads/bots/v1/) MUST be rejected
    { [`${space}/kv/${HISTORY_PREFIX}${historyBotId(address)}/`]: actions },
    // Sibling grant presented for Main
    { [siblingUri]: actions },
    // Extra resource (encryption decrypt)
    { [mainUri]: actions, [`urn:tinycloud:encryption:did:pkh:eip155:1:${address}:default`]: { "tinycloud.encryption/decrypt": [{}] } },
  ];
  for (const att of rejectedAtts) {
    await expect(projectBotStateGrant(node, host, address, await fixture(att))).rejects.toThrow("state_grant_rejected");
  }

  // Wrong owner, wrong host, or malformed sibling key
  await expect(projectBotStateGrant(node, host, `0x${"22".repeat(20)}`, await fixture())).rejects.toThrow("state_grant_rejected");
  await expect(projectBotStateGrant(node, "http://other", address, await fixture())).rejects.toThrow("state_grant_rejected");
  await expect(projectBotStateGrant(node, host, address, await fixture({ [siblingUri]: actions }), "../bad")).rejects.toThrow("state_grant_rejected");
});

test("state grant accepts alternate production TinyCloud node hostname", async () => {
  const env = await fixture({ [mainUri]: actions }, { host: "https://tee.node.tinycloud.xyz" });
  const projected = await projectBotStateGrant(node, "https://node.tinycloud.xyz", address, env);
  expect(projected.cid).toBe(env.cid);
  await expect(projectBotStateGrant(node, host, address, env)).rejects.toThrow("state_grant_rejected");
});

test("node activation precedes encrypted storage and node 401 revocation raises BotStatePermissionRevoked immediately", async () => {
  const storedValues: unknown[] = [];
  const deletedKeys: string[] = [];
  let mode: "revoked" | "ok" = "revoked";

  const fake = {
    ...node,
    useDelegation: async () => {
      if (mode === "revoked") {
        throw new Error("Failed to activate delegated session: 401", {
          cause: { success: false, status: 401, error: JSON.stringify({ code: "delegation_revoked", error: "revoked" }) },
        });
      }
      return { kv: {} };
    },
    kv: {
      put: async (_k: string, value: unknown) => {
        storedValues.push(value);
        return { ok: true, data: { headers: { etag: "e1" } } };
      },
      delete: async (k: string) => {
        deletedKeys.push(k);
        return { ok: true, data: {} };
      },
    },
  } as unknown as TinyCloudNode;

  const store = new BotStateStore(fake, key, host);
  const env = await fixture();

  // Revoked incoming grant is rejected immediately with BotStatePermissionRevoked without modifying stored grants.
  await expect(store.accept(address, env)).rejects.toBeInstanceOf(BotStatePermissionRevoked);
  expect(storedValues).toHaveLength(0);
  expect(deletedKeys).toHaveLength(0);

  // Valid grant activates and stores AES-256-GCM ciphertext (never plaintext UCAN/SIWE).
  mode = "ok";
  const accepted = await store.accept(address, env);
  expect(accepted.active.cid).toBe(env.cid);
  expect(storedValues).toHaveLength(1);
  expect(typeof storedValues[0]).toBe("string");
  expect(JSON.stringify(storedValues[0])).not.toContain(env.serialized);
  expect(JSON.stringify(storedValues[0])).not.toContain(env.siwe);
});
