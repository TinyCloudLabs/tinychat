// A session restored through its renewal lease outlives the end its sign-in was signed for. Its key descriptor may then
// last to the end the backend verified for that session, and only to that end.
import { expect, test } from "bun:test";
import express from "express";
import { once } from "node:events";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { makePkhSpaceId } from "@tinycloud/sdk-core";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { issueSessionToken, verifySessionClaims, verifySessionToken } from "@tinyboilerplate/server";
import { BotHistory, HISTORY_PREFIX, historyBotId, historyOwner } from "../bot-history";
import { botHistoryNetworkId, verifyBotHistoryKeyDescriptor } from "../bot-history-key";
import { createAuthMiddleware } from "../middleware/auth";
import { createBotHistoryRouter } from "../routes/bot-history";
import { makeSignedTranscriptGrant } from "./helpers/transcript-grant";

const HOUR = 3_600_000;
const ownerKey = generatePrivateKey();
const backendKey = generatePrivateKey();
const address = privateKeyToAccount(ownerKey).address;
const backendDid = historyOwner(privateKeyToAccount(backendKey).address);
const host = "http://127.0.0.1:9138";
const directory = `${HISTORY_PREFIX}${historyBotId(address)}/`;
const spaceId = makePkhSpaceId(address, 1, "applications");
const secret = "fixture-session-secret";
const networkId = botHistoryNetworkId(address);

/** A sign-in that was signed for one hour, two hours ago: it ended an hour ago. */
const endedSignIn = (now = Date.now()) => makeSignedTranscriptGrant({
  privateKey: ownerKey, audience: backendDid, now: now - 2 * HOUR, expirationTime: new Date(now - HOUR).toISOString(),
});
const descriptorFor = (grant: Awaited<ReturnType<typeof endedSignIn>>, lastsMs: number, now = Date.now()) =>
  grant.signKeyDescriptor({ iat: Math.floor(now / 1000), exp: Math.floor((now + lastsMs) / 1000) });

test("a descriptor past the signed end is accepted only to the end verified for the same session key", async () => {
  const now = Date.now();
  const session = await endedSignIn(now);
  const other = await endedSignIn(now);
  const verified = { holderDid: session.sessionDid, endMs: now + 3 * HOUR };

  const accepted = await verifyBotHistoryKeyDescriptor(address, descriptorFor(session, 2 * HOUR, now), now, verified);
  expect(accepted.expiresAtMs).toBe(Math.floor((now + 2 * HOUR) / 1000) * 1000);

  const signed = descriptorFor(session, 2 * HOUR, now);
  // No verified end: the signed end applies and it has passed.
  await expect(verifyBotHistoryKeyDescriptor(address, signed, now)).rejects.toThrow("history_key_descriptor_rejected");
  // An end verified for another session key adds nothing.
  await expect(verifyBotHistoryKeyDescriptor(address, signed, now, { holderDid: other.sessionDid, endMs: now + 3 * HOUR }))
    .rejects.toThrow("history_key_descriptor_rejected");
  // The descriptor may not outlive the verified end.
  await expect(verifyBotHistoryKeyDescriptor(address, descriptorFor(session, 4 * HOUR, now), now, verified))
    .rejects.toThrow("history_key_descriptor_lifetime_exceeded");
  // A verified end that has passed adds nothing.
  await expect(verifyBotHistoryKeyDescriptor(address, signed, now, { holderDid: session.sessionDid, endMs: now - 1000 }))
    .rejects.toThrow("history_key_descriptor_rejected");
});

test("the bearer carries the verified end, and only a bearer the backend signed can", async () => {
  const now = Date.now();
  const { token } = await issueSessionToken(address, secret, { renewal: { holderDid: "did:key:z6Mkfixture", endMs: now + HOUR } });
  const read = await verifySessionClaims(token, secret);
  expect(await verifySessionToken(token, secret)).toEqual({ address: address.toLowerCase() });
  expect(read.renewal).toEqual({ holderDid: "did:key:z6Mkfixture", endMs: Math.floor((now + HOUR) / 1000) * 1000 });
  expect((await verifySessionClaims((await issueSessionToken(address, secret)).token, secret)).renewal).toBeUndefined();

  const forged = (await issueSessionToken(address, "another-secret", { renewal: { holderDid: "did:key:z6Mkfixture", endMs: now + HOUR } })).token;
  await expect(verifySessionClaims(forged, secret)).rejects.toThrow();
});

function storage() {
  const entries = new Map<string, { body: unknown; etag: string }>();
  let writes = 0;
  return {
    get: async (key: string) => {
      const entry = entries.get(key);
      return entry ? { ok: true, data: { data: entry.body, headers: { etag: entry.etag } } }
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

async function fixture() {
  const owned = storage();
  const service = storage();
  const encrypted: string[] = [];
  const node = {
    did: backendDid, computeDelegationCid: (authorization: string) => authorization, kv: service,
    useDelegation: async () => ({ kv: owned }),
    keys: { encrypt: async (path: string, _plaintext: Uint8Array, options: { aad: Uint8Array; descriptor: { keyVersion: number } }) => {
      encrypted.push(path);
      return { v: 2, networkId, keyPath: path, keyVersion: options.descriptor.keyVersion, aad: Buffer.from(options.aad).toString("base64"), ciphertext: "named ciphertext" };
    } },
  } as unknown as TinyCloudNode;
  const { computeDelegationCid } = await import("./helpers/transcript-grant");
  (node as unknown as { computeDelegationCid: typeof computeDelegationCid }).computeDelegationCid = computeDelegationCid;
  const history = new BotHistory(node, backendKey, host);
  await history.accept(address, await makeSignedTranscriptGrant({
    privateKey: ownerKey, audience: backendDid, host, att: { [`${spaceId}/kv/${directory}`]: { "tinycloud.kv/get": [{}], "tinycloud.kv/put": [{}] } },
  }));
  return { node, history, encrypted };
}

const batch = { v: 1, generation: "ab".repeat(16), seq: 1, challenge: "cd".repeat(32), record: { type: "assistant", text: "named history" } };

test("the route takes the end from the bearer alone, and reads keep using it after a restart until the descriptor ends", async () => {
  const f = await fixture();
  const now = Date.now();
  const session = await endedSignIn(now);
  const other = await endedSignIn(now);
  const app = express();
  app.use("/history", createBotHistoryRouter(f.history, { serviceUrl: host, serviceSecret: "fixture", accountAllowed: () => true, postTimeoutMs: 1000 }, createAuthMiddleware(secret)));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const post = async (token: string, body: unknown) => fetch(`http://127.0.0.1:${port}/history/key`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  const bearer = async (holderDid?: string) => (await issueSessionToken(address, secret, holderDid ? { renewal: { holderDid, endMs: now + 3 * HOUR } } : undefined)).token;
  const body = descriptorFor(session, 2 * HOUR, now);
  try {
    // An ordinary bearer, and a client field that names an end, give nothing.
    expect((await post(await bearer(), body)).status).toBe(400);
    expect((await post(await bearer(), { ...body, renewal: { holderDid: session.sessionDid, endMs: now + 3 * HOUR } })).status).toBe(400);
    // A bearer verified for another session key gives nothing.
    expect((await post(await bearer(other.sessionDid), body)).status).toBe(400);
    // A bearer that is not the backend's own is refused outright.
    const forged = (await issueSessionToken(address, "another-secret", { renewal: { holderDid: session.sessionDid, endMs: now + 3 * HOUR } })).token;
    expect((await post(forged, body)).status).toBe(401);
    expect(f.encrypted).toEqual([]);
    // The bearer for this session key does.
    expect((await post(await bearer(session.sessionDid), body)).status).toBe(200);
  } finally {
    server.closeAllConnections();
    server.close();
  }

  await f.history.archive(address, batch, async () => {});
  // A new process reads the same stored record.
  const restarted = new BotHistory(f.node, backendKey, host);
  await restarted.archive(address, { ...batch, seq: 2 }, async () => {});
  expect(f.encrypted).toHaveLength(2);

  // Past the descriptor's own end it is never readable, whatever end was verified.
  const originalNow = Date.now;
  try {
    Date.now = () => now + 2 * HOUR + 1000;
    await expect(restarted.archive(address, { ...batch, seq: 3 }, async () => {})).rejects.toThrow("history_key_descriptor_expired");
  } finally { Date.now = originalNow; }
  expect(f.encrypted).toHaveLength(2);
});
