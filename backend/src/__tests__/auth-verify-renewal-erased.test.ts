/**
 * TC-4416: `POST /api/auth/verify-renewal` and the account erase. Real owner signatures (viem), a real session key and
 * SIWE CACAO (node-sdk WASM) and a real owner-signed lease, as in `auth-verify-renewal.test.ts`. Every refusal checked here
 * is answered before the node is asked, so no node stand-in is started: the node origin below is never reached.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createPrivateKey, randomBytes, sign as signEd25519 } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import express from "express";
import { createNonceStore, type NonceStore } from "@tinyboilerplate/server";
import { NodeWasmBindings } from "@tinycloud/node-sdk";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { createApiBodyParser } from "../body-parsing.js";
import { RENEWAL_LEASE_MAX_SECONDS } from "../renewal-limits.js";
import type { RenewalVerifyConfig } from "../renewal-verify.js";
import { createAuthRouter } from "../routes/auth.js";
import { EraseStore } from "../services/erase-store.js";
import { renewalVerifyProof } from "../../../packages/client/src/auth.ts";
import { MemoryEraseKv } from "./erase-memory-kv.js";

const SESSION_KEY = "synthetic-session-signing-key";
const BACKEND_ORIGIN = "https://api.renewal.test";
const HOUR = 3600;
const DAY = 24 * HOUR;

const sdkCorePath = createRequire(import.meta.path).resolve("@tinycloud/sdk-core");
const coreRequire = createRequire(sdkCorePath);
const { ed25519 } = await import(coreRequire.resolve("@noble/curves/ed25519"));
const multiformats = join(dirname(sdkCorePath), "../../../multiformats/dist/src");
const { bases } = await import(join(multiformats, "basics.js"));

const wasm = new NodeWasmBindings();
const nowSeconds = () => Math.floor(Date.now() / 1000);
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const didKey = (seed: Uint8Array) => `did:key:${bases.base58btc.encode(Uint8Array.from([0xed, 1, ...ed25519.getPublicKey(seed)]))}`;

const identity = { nodeDid: didKey(randomBytes(32)), renewerDid: didKey(randomBytes(32)), origin: "http://127.0.0.1:9" };

interface Grant {
  account: PrivateKeyAccount;
  address: string;
  siwe: string;
  signature: string;
  delegationCid: string;
  sessionDid: string;
  signSessionBytes: (bytes: Uint8Array) => Promise<Uint8Array>;
}

/** An owner-signed session grant issued `issuedAgo` seconds ago, whose signed end has passed. */
async function grantIssued(issuedAgo: number, account = privateKeyToAccount(generatePrivateKey())): Promise<Grant> {
  const manager = wasm.createSessionManager();
  const jwk = JSON.parse(manager.jwk("default"));
  const now = nowSeconds();
  const prepared = wasm.prepareSession({
    abilities: { kv: { "xyz.tinycloud.tinychat/connectors/": ["tinycloud.kv/get", "tinycloud.kv/list"] } },
    address: account.address,
    chainId: 1,
    domain: "localhost",
    issuedAt: iso(now - issuedAgo),
    expirationTime: iso(now - 60),
    spaceId: wasm.makeSpaceId(account.address, 1, "default"),
    jwk,
  });
  const signature = await account.signMessage({ message: prepared.siwe });
  const session = wasm.completeSessionSetup({ ...prepared, signature });
  const key = createPrivateKey({ key: jwk as never, format: "jwk" });
  return {
    account, address: account.address, siwe: prepared.siwe, signature,
    delegationCid: session.delegationCid,
    sessionDid: manager.getDID("default"),
    signSessionBytes: async (bytes) => new Uint8Array(signEd25519(null, bytes, key)),
  };
}

/** An owner-signed lease for the grant, signed 3 hours ago and ending `spanFromSigning` seconds after that. */
async function leaseSpanning(grant: Grant, spanFromSigning: number): Promise<string> {
  const now = nowSeconds();
  const prepared = wasm.prepareSession({
    abilities: {},
    rawAbilities: { [`urn:cid:${grant.delegationCid}`]: ["tinycloud.delegation/renew"] },
    address: wasm.ensureEip55(grant.address),
    chainId: 1,
    domain: "localhost",
    spaceId: wasm.makeSpaceId(grant.address, 1, "default"),
    delegateUri: identity.renewerDid,
    issuedAt: iso(now - 3 * HOUR),
    expirationTime: iso(now - 3 * HOUR + spanFromSigning),
  });
  const signature = await grant.account.signMessage({ message: prepared.siwe });
  return wasm.completeSessionSetup({ ...prepared, signature }).delegationHeader.Authorization;
}

function restoredTcw(grant: Grant) {
  return {
    session: () => ({ address: grant.address, walletAddress: grant.address, chainId: 1, sessionKey: "default", siwe: grant.siwe, signature: grant.signature }),
    accountAuthorizationCid: () => grant.delegationCid,
    sessionDid: grant.sessionDid,
    signSessionBytes: grant.signSessionBytes,
    activeNodeIdentity: async () => ({ origin: identity.origin, nodeDid: identity.nodeDid }),
  };
}

async function requestBody(grant: Grant, leaseAuthorization: string, nonceStore: NonceStore) {
  const nonce = nonceStore.generate(grant.address);
  const proof = await renewalVerifyProof({ tcw: restoredTcw(grant), backendOrigin: BACKEND_ORIGIN, address: grant.address, nonce });
  return { address: grant.address, nonce, leaseAuthorization, ...proof };
}

const openServers: Array<{ closeAllConnections(): void; close(): void }> = [];
afterAll(() => { for (const server of openServers) { server.closeAllConnections(); server.close(); } });

function backend(erased?: EraseStore, options: { leaseCap?: boolean } = {}) {
  const renewal: RenewalVerifyConfig = { backendOrigin: BACKEND_ORIGIN, nodeOrigin: identity.origin, nodeDid: identity.nodeDid, renewerDid: identity.renewerDid };
  const nonceStore = createNonceStore();
  const app = express();
  app.use(createApiBodyParser());
  app.use("/api/auth", createAuthRouter({
    nonceStore, privateKey: SESSION_KEY, frontendOrigins: ["http://localhost:5186"], renewal, leaseCap: options.leaseCap ?? true, ...(erased ? { erased } : {}),
  }));
  const server = app.listen(0, "127.0.0.1");
  openServers.push(server);
  const listening = Promise.withResolvers<string>();
  server.once("listening", () => {
    const address = server.address();
    if (address && typeof address === "object") listening.resolve(`http://127.0.0.1:${address.port}`);
  });
  return {
    nonceStore,
    async post(body: unknown) {
      const response = await fetch(`${await listening.promise}/api/auth/verify-renewal`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-requested-with": "XMLHttpRequest" },
        body: JSON.stringify(body),
      });
      return { status: response.status, error: ((await response.json()) as { error?: string }).error };
    },
  };
}

async function tombstoned(address: string, erasedAgo: number) {
  const store = new EraseStore(new MemoryEraseKv());
  await store.writeTombstone(address, Date.now() - erasedAgo * 1000);
  return store;
}

describe("a renewal lease over the limit", () => {
  test("is refused as too long, from its own signed span and before the node is asked", async () => {
    const grant = await grantIssued(2 * HOUR);
    const api = backend();
    const tooLong = await leaseSpanning(grant, RENEWAL_LEASE_MAX_SECONDS + 1);
    expect(await api.post(await requestBody(grant, tooLong, api.nonceStore))).toEqual({ status: 401, error: "lease_too_long" });
    const wayOver = await leaseSpanning(grant, 400 * DAY);
    expect(await api.post(await requestBody(grant, wayOver, api.nonceStore))).toEqual({ status: 401, error: "lease_too_long" });
  });

  test("the 90 days the sign-in asks for is not refused as too long", async () => {
    const grant = await grantIssued(2 * HOUR);
    const api = backend();
    const asked = await leaseSpanning(grant, 90 * DAY);
    // It goes on to ask the node, which is not running here: any other answer than `lease_too_long` proves the limit passed.
    const result = await api.post(await requestBody(grant, asked, api.nonceStore));
    expect(result.error).not.toBe("lease_too_long");
  });

  test("with the erase switch off a lease over the limit is not refused as too long", async () => {
    const grant = await grantIssued(2 * HOUR);
    const api = backend(undefined, { leaseCap: false });
    for (const span of [RENEWAL_LEASE_MAX_SECONDS + 1, 400 * DAY]) {
      const lease = await leaseSpanning(grant, span);
      // It goes on to ask the node, which is not running here: any other answer than `lease_too_long` proves the limit did not apply.
      const result = await api.post(await requestBody(grant, lease, api.nonceStore));
      expect(result.error).not.toBe("lease_too_long");
    }
  });

  test("with the erase switch off an erased address is still refused, whatever the lease", async () => {
    const grant = await grantIssued(2 * HOUR);
    const api = backend(await tombstoned(grant.address, HOUR), { leaseCap: false });
    const lease = await leaseSpanning(grant, 400 * DAY);
    expect(await api.post(await requestBody(grant, lease, api.nonceStore))).toEqual({ status: 401, error: "account_erased" });
  });
});

describe("a renewal for an erased address", () => {
  test("is refused when the grant was signed at or prior to the erase", async () => {
    const grant = await grantIssued(2 * HOUR);
    const api = backend(await tombstoned(grant.address, HOUR));
    const lease = await leaseSpanning(grant, 90 * DAY);
    expect(await api.post(await requestBody(grant, lease, api.nonceStore))).toEqual({ status: 401, error: "account_erased" });
  });

  test("is not refused for the erase when the grant was signed after it, so a recreated account renews", async () => {
    const grant = await grantIssued(HOUR);
    const api = backend(await tombstoned(grant.address, 2 * HOUR));
    // A lease over the limit stops the request after the erase check, without a node: the erase did not refuse it.
    const lease = await leaseSpanning(grant, 400 * DAY);
    expect(await api.post(await requestBody(grant, lease, api.nonceStore))).toEqual({ status: 401, error: "lease_too_long" });
  });

  test("is not touched when the address was never erased, or when another address was", async () => {
    const grant = await grantIssued(2 * HOUR);
    const other = privateKeyToAccount(generatePrivateKey()).address;
    const api = backend(await tombstoned(other, HOUR));
    const lease = await leaseSpanning(grant, 400 * DAY);
    expect(await api.post(await requestBody(grant, lease, api.nonceStore))).toEqual({ status: 401, error: "lease_too_long" });
  });

  test("is refused for the erase only after the holder proof, so a stranger learns nothing about the erase", async () => {
    const grant = await grantIssued(2 * HOUR);
    const api = backend(await tombstoned(grant.address, HOUR));
    const lease = await leaseSpanning(grant, 90 * DAY);
    const body = await requestBody(grant, lease, api.nonceStore);
    const message = `tinychat-renewal-verify|${BACKEND_ORIGIN}|${grant.address.toLowerCase()}|${grant.delegationCid}|${body.nonce}`;
    body.holderProof = Buffer.from(ed25519.sign(Buffer.from(message), randomBytes(32))).toString("base64url");
    expect(await api.post(body)).toEqual({ status: 401, error: "invalid_holder_proof" });
  });

  test("cannot be steered by an Issued At line written into the signed text: the strict parser refuses the grant", async () => {
    const grant = await grantIssued(2 * HOUR);
    const api = backend(await tombstoned(grant.address, HOUR));
    const lease = await leaseSpanning(grant, 90 * DAY);
    const body = await requestBody(grant, lease, api.nonceStore);
    const later = iso(nowSeconds() + DAY);
    // The owner's own signature over a text with a second, later `Issued At` line in front of the real one.
    const forged = grant.siwe.replace(/^Issued At: /m, `Issued At: ${later}\nIssued At: `);
    expect(forged).not.toBe(grant.siwe);
    body.delegation = { ...body.delegation, message: forged, signature: await grant.account.signMessage({ message: forged }) };
    const result = await api.post(body);
    expect(result).toEqual({ status: 401, error: "invalid_grant" });
  });
});
