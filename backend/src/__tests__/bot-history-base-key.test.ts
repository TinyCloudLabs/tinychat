import { afterEach, expect, spyOn, test } from "bun:test";
import express from "express";
import { once } from "node:events";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { makePkhSpaceId } from "@tinycloud/sdk-core";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { BotHistory, BOT_HISTORY_GRANT_KEY_PREFIX, HISTORY_PREFIX, historyBotId, historyOwner } from "../bot-history";
import { BASE_KEY_MAX_MS, BOT_HISTORY_KEY_PATH, botHistoryNetworkId, type BotHistoryKeyDescriptorPayload } from "../bot-history-key";
import { createBotHistoryRouter, startBotHistoryDrain } from "../routes/bot-history";
import type { BotsConfig } from "../routes/bots";
import { computeDelegationCid, makeSignedTranscriptGrant, type SignedTranscriptGrant } from "./helpers/transcript-grant";

const DAY = 86_400_000;
const backendKey = generatePrivateKey();
const backendDid = historyOwner(privateKeyToAccount(backendKey).address);
const host = "http://127.0.0.1:9137";
const ownerKey = generatePrivateKey();
const address = privateKeyToAccount(ownerKey).address;
const networkId = botHistoryNetworkId(address);
const descriptorKey = `${BOT_HISTORY_GRANT_KEY_PREFIX}${address.toLowerCase()}/key-descriptor`;
const batch = { v: 1, generation: "ab".repeat(16), seq: 1, challenge: "cd".repeat(32), record: { type: "assistant", text: "private words" } };

const signedGrant = (options: { privateKey?: `0x${string}`; now?: number; sessionMs?: number } = {}) => {
  const { privateKey = ownerKey, now = Date.now(), sessionMs = 30 * DAY } = options;
  const owner = privateKeyToAccount(privateKey).address;
  return makeSignedTranscriptGrant({
    privateKey, audience: backendDid, host, now, expirationTime: new Date(now + sessionMs).toISOString(),
    att: { [`${makePkhSpaceId(owner, 1, "applications")}/kv/${HISTORY_PREFIX}${historyBotId(owner)}/`]: { "tinycloud.kv/get": [{}], "tinycloud.kv/put": [{}] } },
  });
};

/** The twelve base fields, signed as they are sent. JSON drops the three fields left undefined. */
const signBase = (grant: SignedTranscriptGrant, overrides: Partial<BotHistoryKeyDescriptorPayload> = {}) =>
  JSON.parse(JSON.stringify(grant.signKeyDescriptor({
    ...overrides, publicKemKey: undefined, publicKemKeyHash: undefined, keyAttestation: undefined,
  }))) as { descriptor: Record<string, unknown>; descriptorSignature: string; signerDid: string; siwe: string; signature: string };

function storage() {
  const entries = new Map<string, { body: unknown; etag: string }>();
  let puts = 0;
  return {
    entries, puts: () => puts,
    get: async (key: string) => {
      const entry = entries.get(key);
      return entry ? { ok: true, data: { data: entry.body, headers: { etag: entry.etag } } }
        : { ok: false, error: { code: "KV_NOT_FOUND", message: `Key not found: ${key}`, service: "kv" } };
    },
    put: async (key: string, body: unknown, options?: { ifMatch?: string; ifNoneMatch?: string }) => {
      const entry = entries.get(key);
      puts++;
      if ((options?.ifNoneMatch === "*" && entry) || (options?.ifMatch && options.ifMatch !== entry?.etag)) {
        return { ok: false, error: { code: "KV_PRECONDITION_FAILED" } };
      }
      entries.set(key, { body, etag: `"${puts}"` });
      return { ok: true, data: {} };
    },
    list: async ({ prefix }: { prefix: string }) =>
      ({ ok: true, data: { keys: [...entries.keys()].filter(key => key.startsWith(prefix)), truncated: false } }),
  };
}

function fixture() {
  const service = storage();
  const owned = storage();
  let sealed = 0;
  const node = {
    did: backendDid, computeDelegationCid, kv: service, useDelegation: async () => ({ kv: owned }),
    keys: {
      encrypt: async (path: string, _plaintext: Uint8Array, options: { aad: Uint8Array; descriptor: { networkId: string; keyVersion: number } }) => {
        sealed++;
        return { v: 2, networkId: options.descriptor.networkId, keyPath: path, keyVersion: options.descriptor.keyVersion, aad: Buffer.from(options.aad).toString("base64"), ciphertext: "sealed" };
      },
    },
  } as unknown as TinyCloudNode;
  return { service, owned, sealed: () => sealed, history: new BotHistory(node, backendKey, host) };
}

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

async function keyRoute(history: BotHistory, owner = address) {
  const app = express();
  app.use("/history", createBotHistoryRouter(history, {
    serviceUrl: host, serviceSecret: "fixture", accountAllowed: () => true, postTimeoutMs: 1000,
  }, (req, _res, next) => { req.user = { address: owner } as typeof req.user; next(); }));
  const server = app.listen(0, "127.0.0.1");
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  return async (body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}/history/key`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
}

test("a valid base descriptor is answered with its expiry and nothing is written", async () => {
  const f = fixture();
  const post = await keyRoute(f.history);
  const envelope = signBase(await signedGrant());
  expect(Object.keys(envelope.descriptor)).toHaveLength(12);
  expect(await post(envelope)).toEqual({ status: 200, body: { validUntil: Number(envelope.descriptor.exp) * 1000 } });
  expect(f.service.puts()).toBe(0);
  expect(f.owned.puts()).toBe(0);
});

test("a base descriptor is refused for a wrong signature, owner, network, path, field set or value", async () => {
  const f = fixture();
  const post = await keyRoute(f.history);
  const grant = await signedGrant();
  const valid = signBase(grant);
  const another = await signedGrant({ privateKey: generatePrivateKey() });
  const full = grant.signKeyDescriptor();
  const { publicKemKey, publicKemKeyHash, keyAttestation } = full.descriptor;
  const sec = Math.floor(Date.now() / 1000);
  const { state: _state, ...withoutState } = valid.descriptor;
  for (const refused of [
    { ...valid, descriptorSignature: Buffer.alloc(64, 3).toString("base64") },
    { ...valid, descriptor: { ...valid.descriptor, keyVersion: 2 } },
    { ...valid, signerDid: another.sessionDid },
    { ...valid, signature: another.signature },
    signBase(another),
    signBase(another, { owner: String(valid.descriptor.owner), networkId }),
    signBase(grant, { networkId: networkId.replace(":default", ":other") }),
    signBase(grant, { keyPath: `${BOT_HISTORY_KEY_PATH}-other` }),
    signBase(grant, { alg: "other" }),
    signBase(grant, { keyVersion: 0 }),
    signBase(grant, { publicEncryptionKey: "bad==" }),
    signBase(grant, { iat: sec + 400, exp: sec + 3600 }),
    { ...valid, descriptor: { ...valid.descriptor, note: "extra" } },
    { ...valid, descriptor: { ...withoutState, note: "extra" } },
    { ...valid, descriptor: withoutState },
    { ...full, descriptor: { ...valid.descriptor, publicKemKey } },
    { ...full, descriptor: { ...valid.descriptor, publicKemKey, publicKemKeyHash } },
    { ...full, descriptor: { ...valid.descriptor, publicKemKeyHash, keyAttestation } },
  ]) {
    expect(await post(refused)).toEqual({ status: 400, body: { error: "history_key_descriptor_rejected" } });
  }
  expect(f.service.puts()).toBe(0);
});

test("a base descriptor lasts at most thirty days and never past its session", async () => {
  const f = fixture();
  const post = await keyRoute(f.history);
  const now = Date.now();
  const sec = Math.floor(now / 1000);
  const long = await signedGrant({ now, sessionMs: 90 * DAY });
  expect(BASE_KEY_MAX_MS).toBe(30 * DAY);
  expect((await post(signBase(long, { exp: sec + 30 * 86_400 }))).status).toBe(200);
  const exceeded = { status: 400, body: { error: "history_key_descriptor_lifetime_exceeded" } };
  expect(await post(signBase(long, { exp: sec + 30 * 86_400 + 1 }))).toEqual(exceeded);
  const short = await signedGrant({ now, sessionMs: DAY });
  expect(await post(signBase(short, { exp: sec + 2 * 86_400 }))).toEqual(exceeded);
  expect(await post(signBase(long, { iat: sec - 60, exp: sec - 1 }))).toEqual({ status: 400, body: { error: "history_key_descriptor_expired" } });
  expect(f.service.puts()).toBe(0);
  expect((await post(long.signKeyDescriptor({ exp: sec + 89 * 86_400 }))).status).toBe(200);
});

test("a stored descriptor stays byte for byte the same after base descriptors are checked against it", async () => {
  const f = fixture();
  const post = await keyRoute(f.history);
  const grant = await signedGrant();
  await f.history.accept(address, grant);
  expect((await post(grant.signKeyDescriptor({ keyVersion: 2 }))).status).toBe(200);
  const stored = JSON.stringify(f.service.entries.get(descriptorKey));
  const puts = f.service.puts();

  const conflict = (error: string) => ({ status: 409, body: { error } });
  expect((await post(signBase(grant, { keyVersion: 2 }))).status).toBe(200);
  expect((await post(signBase(grant, { keyVersion: 3, publicEncryptionKey: Buffer.alloc(32, 9).toString("base64") }))).status).toBe(200);
  expect(await post(signBase(grant, { keyVersion: 1 }))).toEqual(conflict("history_key_version_downgrade"));
  expect(await post(signBase(grant, { keyVersion: 2, publicEncryptionKey: Buffer.alloc(32, 9).toString("base64") }))).toEqual(conflict("history_key_mismatch"));
  const older = await signedGrant({ now: Date.now() - 5000 });
  expect(await post(signBase(older, { keyVersion: 2 }))).toEqual(conflict("history_key_descriptor_stale"));

  expect(f.service.puts()).toBe(puts);
  expect(JSON.stringify(f.service.entries.get(descriptorKey))).toBe(stored);
  await f.history.archive(address, batch, async () => {});
  expect(f.sealed()).toBe(1);
});

test("a base descriptor is never archived with and the store refuses it", async () => {
  const f = fixture();
  const post = await keyRoute(f.history);
  const grant = await signedGrant();
  await f.history.accept(address, grant);
  const base = signBase(grant);
  expect((await post(base)).status).toBe(200);
  await expect(f.history.archive(address, batch, async () => {})).rejects.toThrow("history_recipient_unavailable");
  // @ts-expect-error A base envelope is not the type that can be stored.
  await expect(f.history.acceptKeyDescriptor(address, base)).rejects.toThrow("history_key_descriptor_rejected");
  expect(f.service.entries.has(descriptorKey)).toBe(false);
  expect(f.owned.puts()).toBe(0);
  expect(f.sealed()).toBe(0);
});

test("one drain pass logs only how many bots wait for a key, and their batches stay", async () => {
  const f = fixture();
  const secondKey = generatePrivateKey();
  const second = privateKeyToAccount(secondKey).address;
  await f.history.accept(address, await signedGrant());
  await f.history.accept(second, await signedGrant({ privateKey: secondKey }));
  const posts: string[] = [];
  let reads = 0;
  const config = {
    serviceUrl: "http://bots.test", serviceSecret: "b".repeat(64), accountAllowed: () => true, postTimeoutMs: 1000,
    fetchImpl: (async (input, init) => {
      if ((init?.method ?? "GET") === "GET") { reads++; return Response.json({ batch }); }
      posts.push(String(input));
      return new Response(null, { status: 204 });
    }) as typeof fetch,
  } satisfies BotsConfig;
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  cleanups.push(() => warn.mockRestore());
  const drain = startBotHistoryDrain(f.history, config);
  cleanups.push(() => drain.stop());
  for (let i = 0; i < 400 && warn.mock.calls.length === 0; i++) await Bun.sleep(5);
  expect(warn.mock.calls).toEqual([[JSON.stringify({ event: "bot_history_key_waiting", count: 2 })]]);
  expect(reads).toBe(2);
  expect(posts).toEqual([]);
  // Both bots are between retries, so this pass has nothing to report.
  await drain.drain();
  expect(warn.mock.calls).toHaveLength(1);
});
