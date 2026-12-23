import { expect, test } from "bun:test";
import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { makePkhSpaceId } from "@tinycloud/sdk-core";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { KEY_WRAP_V3_ALG, NETWORK_KEY_ATTESTATION_TYPE } from "@tinycloud/sdk-services/encryption";
import { BotHistory, BOT_HISTORY_GRANT_KEY_PREFIX, HISTORY_PREFIX, historyBotId, historyOwner } from "../bot-history";
import {
  assertDescriptorPinCompatible,
  BOT_HISTORY_KEY_PATH,
  botHistoryNetworkId,
  verifyBotHistoryKeyDescriptor,
} from "../bot-history-key";
import { sealBotHistoryBatch } from "../bot-history-seal";
import {
  computeDelegationCid,
  makeSignedTranscriptGrant,
  makeTestKemKey,
  TEST_ATTESTATION_NODE_ID,
} from "./helpers/transcript-grant";

const ownerKey = generatePrivateKey();
const backendKey = generatePrivateKey();
const address = privateKeyToAccount(ownerKey).address;
const backendDid = historyOwner(privateKeyToAccount(backendKey).address);
const host = "http://127.0.0.1:9137";
const networkId = botHistoryNetworkId(address);
const directory = `${HISTORY_PREFIX}${historyBotId(address)}/`;
const spaceId = makePkhSpaceId(address, 1, "applications");

const signedGrant = (now = Date.now()) => makeSignedTranscriptGrant({
  privateKey: ownerKey,
  audience: backendDid,
  host,
  now,
  att: { [`${spaceId}/kv/${directory}`]: { "tinycloud.kv/get": [{}], "tinycloud.kv/put": [{}] } },
});

function storage() {
  const entries = new Map<string, { body: unknown; etag: string }>();
  let writes = 0;
  return {
    entries,
    get: async (key: string) => {
      const entry = entries.get(key);
      return entry
        ? { ok: true, data: { data: entry.body, headers: { etag: entry.etag } } }
        : { ok: false, error: { code: "KV_NOT_FOUND", message: `Key not found: ${key}`, service: "kv" } };
    },
    put: async (key: string, body: unknown, options?: { ifMatch?: string; ifNoneMatch?: string }) => {
      const entry = entries.get(key);
      if ((options?.ifNoneMatch === "*" && entry) || (options?.ifMatch && options.ifMatch !== entry?.etag)) {
        return { ok: false, error: { code: "KV_PRECONDITION_FAILED" } };
      }
      entries.set(key, { body, etag: `"${++writes}"` });
      return { ok: true, data: {} };
    },
  };
}

function sealWithHistoryKey(key: Buffer, value: unknown, aad: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad));
  return Buffer.concat([nonce, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]).toString("base64");
}

test("missing or tampered ML-KEM-768 key attestation fields are rejected", async () => {
  const now = Date.now();
  const grant = await signedGrant(now);
  const valid = grant.signKeyDescriptor();

  expect((await verifyBotHistoryKeyDescriptor(address, valid, now, undefined, [TEST_ATTESTATION_NODE_ID])).descriptor.publicKemKeyHash)
    .toBe(valid.descriptor.publicKemKeyHash);

  for (const field of ["publicKemKey", "publicKemKeyHash", "keyAttestation"] as const) {
    const stripped = { ...valid.descriptor } as Record<string, unknown>;
    delete stripped[field];
    await expect(verifyBotHistoryKeyDescriptor(address, { ...valid, descriptor: stripped }, now)).rejects.toThrow();
  }

  const badKem = grant.signKeyDescriptor({ publicKemKey: Buffer.alloc(100, 1).toString("base64") });
  await expect(verifyBotHistoryKeyDescriptor(address, badKem, now)).rejects.toThrow();

  const otherKem = makeTestKemKey(2);
  const mismatchedHash = grant.signKeyDescriptor({ publicKemKeyHash: otherKem.publicKemKeyHash });
  await expect(verifyBotHistoryKeyDescriptor(address, mismatchedHash, now)).rejects.toThrow();

  const tamperedAttestation = grant.signKeyDescriptor({
    keyAttestation: {
      ...valid.descriptor.keyAttestation,
      nodeSignature: Buffer.alloc(64, 3).toString("base64"),
    },
  });
  await expect(verifyBotHistoryKeyDescriptor(address, tamperedAttestation, now)).rejects.toThrow();

  const wrongAlgAttestation = grant.signKeyDescriptor({
    keyAttestation: {
      type: NETWORK_KEY_ATTESTATION_TYPE,
      networkId,
      keyPath: BOT_HISTORY_KEY_PATH,
      keyVersion: 1,
      alg: "wrong" as typeof KEY_WRAP_V3_ALG,
      publicEncryptionKeyHash: valid.descriptor.keyAttestation.publicEncryptionKeyHash,
      publicKemKeyHash: valid.descriptor.publicKemKeyHash,
      nodeId: TEST_ATTESTATION_NODE_ID,
      nodeSignature: valid.descriptor.keyAttestation.nodeSignature,
    },
  });
  await expect(verifyBotHistoryKeyDescriptor(address, wrongAlgAttestation, now)).rejects.toThrow();
});

test("verifyBotHistoryKeyDescriptor rejects a signer node outside trustedNodeIds", async () => {
  const now = Date.now();
  const grant = await signedGrant(now);
  const valid = grant.signKeyDescriptor();
  await expect(
    verifyBotHistoryKeyDescriptor(address, valid, now, undefined, ["did:key:z6MkOtherUntrustedNode"]),
  ).rejects.toThrow("history_key_descriptor_rejected");
});

test("assertDescriptorPinCompatible pins publicKemKeyHash once set and allows upgrading an unpinned legacy record", () => {
  const enc = Buffer.alloc(32, 7).toString("base64");
  const kemA = makeTestKemKey(1).publicKemKeyHash;
  const kemB = makeTestKemKey(2).publicKemKeyHash;

  expect(() => assertDescriptorPinCompatible({ keyVersion: 1, publicEncryptionKey: enc }, { keyVersion: 1, publicEncryptionKey: enc, publicKemKeyHash: kemA }))
    .not.toThrow();
  expect(() => assertDescriptorPinCompatible({ keyVersion: 1, publicEncryptionKey: enc, publicKemKeyHash: kemA }, { keyVersion: 1, publicEncryptionKey: enc, publicKemKeyHash: kemA }))
    .not.toThrow();
  expect(() => assertDescriptorPinCompatible({ keyVersion: 1, publicEncryptionKey: enc, publicKemKeyHash: kemA }, { keyVersion: 1, publicEncryptionKey: enc, publicKemKeyHash: kemB }))
    .toThrow("history_key_mismatch");
  expect(() => assertDescriptorPinCompatible({ keyVersion: 1, publicEncryptionKey: enc, publicKemKeyHash: kemA }, { keyVersion: 2, publicEncryptionKey: enc, publicKemKeyHash: kemB }))
    .not.toThrow();
});

test("BotHistory upgrades a pre-v3 stored descriptor on accept, refuses unattested stored descriptors on archive, and forwards trustedNodeIds", async () => {
  const owned = storage();
  const service = storage();
  let capturedOptions: Record<string, unknown> | undefined;
  const node = {
    did: backendDid,
    computeDelegationCid,
    kv: service,
    useDelegation: async () => ({ kv: owned }),
    keys: {
      encrypt: async (_path: string, _plaintext: Uint8Array, options: Record<string, unknown>) => {
        capturedOptions = options;
        return {
          v: 2,
          networkId,
          keyPath: BOT_HISTORY_KEY_PATH,
          keyVersion: 1,
          aad: Buffer.from(options.aad as Uint8Array).toString("base64"),
          ciphertext: "sealed",
        };
      },
    },
  } as unknown as TinyCloudNode;
  const history = new BotHistory(node, backendKey, host, {
    trustedNodeIds: async () => [TEST_ATTESTATION_NODE_ID],
  });
  const grant = await signedGrant();
  await history.accept(address, grant);

  const valid = grant.signKeyDescriptor({ keyVersion: 1 });
  const preV3 = {
    ...valid,
    descriptor: Object.fromEntries(
      Object.entries(valid.descriptor).filter(([k]) => k !== "publicKemKey" && k !== "publicKemKeyHash" && k !== "keyAttestation"),
    ),
  };
  const descKey = `${BOT_HISTORY_GRANT_KEY_PREFIX}${address.toLowerCase()}/key-descriptor`;
  const aesKey = Buffer.from(hkdfSync("sha256", Buffer.from(backendKey.slice(2), "hex"), Buffer.alloc(0), "tinychat.bot-history.grants/v1", 32));
  await service.put(descKey, sealWithHistoryKey(aesKey, preV3, descKey));

  const batch = {
    v: 1, generation: "ab".repeat(16), seq: 1, challenge: "cd".repeat(32),
    record: { type: "assistant", text: "hi" },
  };
  await expect(history.archive(address, batch, async () => {})).rejects.toThrow("history_recipient_unavailable");

  await history.acceptKeyDescriptor(address, valid);
  await history.archive(address, batch, async () => {});
  expect(capturedOptions?.trustedNodeIds).toEqual([TEST_ATTESTATION_NODE_ID]);
  expect(capturedOptions?.descriptor).toMatchObject({
    publicKemKey: valid.descriptor.publicKemKey,
    publicKemKeyHash: valid.descriptor.publicKemKeyHash,
    keyAttestation: valid.descriptor.keyAttestation,
  });

  const direct = await sealBotHistoryBatch(node, {
    networkId,
    plaintext: new Uint8Array([1, 2, 3]),
    aad: new Uint8Array([4, 5, 6]),
    descriptor: valid.descriptor,
    trustedNodeIds: [TEST_ATTESTATION_NODE_ID],
  });
  expect(direct.v).toBe(2);
  expect(capturedOptions?.trustedNodeIds).toEqual([TEST_ATTESTATION_NODE_ID]);
});
