import { expect, test } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { makePkhSpaceId } from "@tinycloud/sdk-core";
import { computeDelegationCid, makeSignedTranscriptGrant } from "./helpers/transcript-grant";
import { BOT_HISTORY_GRANT_MAX_MS, projectBotHistoryGrant } from "../bot-history-grant";
import { BOT_HISTORY_KEY_MAX_MS } from "../bot-history-key";
import { HISTORY_PREFIX, historyBotId } from "../bot-history";

const key = ("0x" + "11".repeat(32)) as `0x${string}`;
const address = privateKeyToAccount(key).address;
const backendDid = "did:pkh:eip155:1:0x141f8c2b0fc5d114875f02627deb085e46ddd810";
const host = "http://127.0.0.1:9137";
const path = `${HISTORY_PREFIX}${historyBotId(address)}/`;
const space = makePkhSpaceId(address, 1, "applications");
const uri = `${space}/kv/${path}`;
const actions = { "tinycloud.kv/get": [{}], "tinycloud.kv/put": [{}] };
const node = { did: backendDid, computeDelegationCid } as TinyCloudNode;

test("bot history grant and key descriptor caps are both 90 days", async () => {
  expect(BOT_HISTORY_KEY_MAX_MS).toBe(90 * 86_400_000);
  expect(BOT_HISTORY_GRANT_MAX_MS).toBe(90 * 86_400_000);

  const now = Date.now();
  const siweExp = new Date(now + 100 * 86_400_000).toISOString();
  const ninetyDay = await makeSignedTranscriptGrant({
    privateKey: key,
    now,
    expirationTime: siweExp,
    expiresAt: Math.floor((now + 90 * 86_400_000) / 1000),
    att: { [uri]: actions },
  });
  const accepted = await projectBotHistoryGrant(node, host, address, {
    serialized: ninetyDay.serialized,
    siwe: ninetyDay.siwe,
    signature: ninetyDay.signature,
  });
  expect(accepted.expiresAt.getTime()).toBe(Math.floor((now + 90 * 86_400_000) / 1000) * 1000);

  const tooLong = await makeSignedTranscriptGrant({
    privateKey: key,
    now,
    expirationTime: siweExp,
    expiresAt: Math.floor((now + 91 * 86_400_000) / 1000),
    att: { [uri]: actions },
  });
  await expect(projectBotHistoryGrant(node, host, address, {
    serialized: tooLong.serialized,
    siwe: tooLong.siwe,
    signature: tooLong.signature,
  })).rejects.toThrow("history_grant_rejected");
});
