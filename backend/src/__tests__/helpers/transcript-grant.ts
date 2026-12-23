import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { APP_ID } from "@tinyboilerplate/core";
import { canonicalizeEncryptionJson, makePkhSpaceId, SiweMessage } from "@tinycloud/sdk-core";
import { KEY_WRAP_V3_ALG, NETWORK_KEY_ATTESTATION_TYPE, type NetworkKeyAttestation } from "@tinycloud/sdk-services/encryption";
import type { Manifest } from "@tinycloud/node-sdk";
import { computeCid, siweToDelegationHeaders } from "@tinycloud/node-sdk-wasm";
import { getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  BOT_HISTORY_KEY_MAX_MS,
  BOT_HISTORY_KEY_PATH,
  type BotHistoryKeyDescriptorPayload,
  type SignedBotHistoryKeyEnvelope,
} from "../../bot-history-key";

export const backendHistoryFixtureManifest: Manifest = {
  manifest_version: 1,
  app_id: "xyz.tinycloud.tinychat.history-fixture",
  name: "Bot history fixture",
  defaults: false,
  permissions: [{
    service: "tinycloud.kv",
    path: "bot-history/grants/",
    space: "applications",
    skipPrefix: true,
    actions: ["get", "put", "list", "del"],
  }],
};

// Keys are generated in memory and never included in a bundle or stored fixture.
const WALLET_A = generatePrivateKey();
const WALLET_B = generatePrivateKey();
const BACKEND_DID = "did:pkh:eip155:1:0x141f8c2b0fc5d114875f02627deb085e46ddd810";
const HOST = "http://127.0.0.1:9137";
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58(bytes: Uint8Array): string {
  let number = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let encoded = "";
  while (number) {
    encoded = ALPHABET[Number(number % 58n)] + encoded;
    number /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    encoded = "1" + encoded;
  }
  return encoded;
}

export type TranscriptAtt = Record<string, Record<string, unknown[]>>;
export interface SignedGrantOverrides {
  wallet?: "A" | "B";
  privateKey?: `0x${string}`;
  now?: number;
  expirationTime?: string | null;
  expiresAt?: number;
  sessionUri?: string;
  audience?: string;
  issuer?: string;
  att?: TranscriptAtt;
  proof?: string[];
  host?: string | null;
  unsigned?: Record<string, unknown>;
  nbf?: number;
}
export interface SignedTranscriptGrant {
  serialized: string;
  siwe: string;
  signature: string;
  address: string;
  backendDid: string;
  configuredHost: string;
  spaceId: string;
  sessionDid: string;
  cid: string;
  authorization: string;
  expiresAt: Date;
  envelope: string;
  computeDelegationCid: (authorization: string) => string;
  /** Sign a bot-history key descriptor using the same session key and SIWE chain (TC-3823). */
  signKeyDescriptor: (overrides?: Partial<BotHistoryKeyDescriptorPayload>) => SignedBotHistoryKeyEnvelope;
}

// The compact authorization CID uses the same raw codec (0x55) as TinyCloudNode.
export function computeDelegationCid(authorization: string): string {
  return computeCid(new TextEncoder().encode(authorization.replace(/^Bearer /i, "")), 0x55n);
}

const TEST_NODE_KEYS = generateKeyPairSync("ed25519");
const TEST_NODE_RAW_PUB = Buffer.from(TEST_NODE_KEYS.publicKey.export({ format: "jwk" }).x!, "base64url");
export const TEST_ATTESTATION_NODE_ID = `did:key:z${base58(Buffer.concat([Buffer.from([0xed, 0x01]), TEST_NODE_RAW_PUB]))}`;

export function makeTestKemKey(fill = 1): { publicKemKey: string; publicKemKeyHash: string } {
  const bytes = Buffer.alloc(1184, fill);
  return {
    publicKemKey: bytes.toString("base64"),
    publicKemKeyHash: createHash("sha256").update(bytes).digest("hex"),
  };
}

export function makeTestKeyAttestation(input: {
  networkId: string;
  keyPath: string;
  keyVersion: number;
  publicEncryptionKey: string;
  publicKemKeyHash: string;
  nodeId?: string;
}): NetworkKeyAttestation {
  const encBytes = Buffer.from(input.publicEncryptionKey, "base64");
  const unsigned = {
    type: NETWORK_KEY_ATTESTATION_TYPE,
    networkId: input.networkId,
    keyPath: input.keyPath,
    keyVersion: input.keyVersion,
    alg: KEY_WRAP_V3_ALG,
    publicEncryptionKeyHash: createHash("sha256").update(encBytes).digest("hex"),
    publicKemKeyHash: input.publicKemKeyHash,
    nodeId: input.nodeId ?? TEST_ATTESTATION_NODE_ID,
  };
  const nodeSignature = sign(null, Buffer.from(canonicalizeEncryptionJson(unsigned), "utf8"), TEST_NODE_KEYS.privateKey).toString("base64");
  return { ...unsigned, nodeSignature };
}

/** An offline, cryptographically signed equivalent of the V1 browser-captured grant. */
export async function makeSignedTranscriptGrant(overrides: SignedGrantOverrides = {}): Promise<SignedTranscriptGrant> {
  const now = overrides.now ?? Date.now();
  const account = privateKeyToAccount(overrides.privateKey ?? (overrides.wallet === "B" ? WALLET_B : WALLET_A));
  const address = account.address;
  const spaceId = makePkhSpaceId(address, 1, "applications");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  if (!jwk.x) throw new Error("Ed25519 public key export has no x coordinate");
  const rawPublicKey = Buffer.from(jwk.x, "base64url");
  const keyId = `z${base58(Buffer.concat([Buffer.from([0xed, 0x01]), rawPublicKey]))}`;
  const sessionDid = `did:key:${keyId}`;
  const sessionUri = overrides.sessionUri ?? `${sessionDid}#${keyId}`;
  const expirationTime = overrides.expirationTime === null ? undefined :
    overrides.expirationTime ?? new Date(now + 30 * 86_400_000).toISOString();
  const siwe = new SiweMessage({
    domain: "localhost",
    address,
    statement: "Sign in to TinyCloud",
    uri: sessionUri,
    version: "1",
    chainId: 1,
    nonce: randomBytes(12).toString("hex"),
    issuedAt: new Date(now - 60_000).toISOString(),
    expirationTime,
  }).prepareMessage();
  const signature = await account.signMessage({ message: siwe });
  const siweHeaders: unknown = siweToDelegationHeaders({ siwe, signature });
  if (!siweHeaders || typeof siweHeaders !== "object" || !("Authorization" in siweHeaders) || typeof siweHeaders.Authorization !== "string") {
    throw new Error("SIWE proof did not produce an authorization");
  }
  const proof = computeDelegationCid(siweHeaders.Authorization);
  const expiresAt = overrides.expiresAt ?? Math.floor((now + 29 * 86_400_000) / 1000);
  const att: TranscriptAtt = overrides.att ?? {
    [`${spaceId}/sql/${APP_ID}/connectors`]: { "tinycloud.sql/read": [{}], "tinycloud.sql/write": [{}] },
    [`${spaceId}/kv/${APP_ID}/connectors/tinycloud-transcriber/`]: { "tinycloud.kv/get": [{}], "tinycloud.kv/put": [{}] },
  };
  const payload = {
    att,
    aud: overrides.audience ?? BACKEND_DID,
    exp: expiresAt,
    iss: overrides.issuer ?? `${sessionDid}#${keyId}`,
    nnc: randomBytes(12).toString("hex"),
    prf: overrides.proof ?? [proof],
    ...(overrides.nbf === undefined ? {} : { nbf: overrides.nbf }),
  };
  const header = { alg: "EdDSA", jwk: { alg: "EdDSA", crv: "Ed25519", kty: "OKP", x: rawPublicKey.toString("base64url") }, typ: "JWT", ucv: "0.10.0" };
  const signed = `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  const authorization = `Bearer ${signed}.${sign(null, Buffer.from(signed), privateKey).toString("base64url")}`;
  const cid = computeDelegationCid(authorization);
  const bundle: Record<string, unknown> = {
    cid,
    delegationHeader: { Authorization: authorization },
    host: HOST,
    spaceId,
    ownerAddress: address,
    chainId: 1,
    delegateDID: BACKEND_DID,
    resources: [
      { service: "sql", space: spaceId, path: `${APP_ID}/connectors`, actions: ["read", "write"] },
      { service: "kv", space: spaceId, path: `${APP_ID}/connectors/tinycloud-transcriber/`, actions: ["get", "put"] },
    ],
    actions: ["read", "write"],
    path: `${APP_ID}/connectors`,
    expiry: new Date(expiresAt * 1000).toISOString(),
    disableSubDelegation: true,
    ...overrides.unsigned,
  };
  if (overrides.host === null) delete bundle.host;
  else if (overrides.host !== undefined) bundle.host = overrides.host;
  const serialized = JSON.stringify(bundle);
  const checksumAddress = getAddress(address);
  const signKeyDescriptor = (descriptorOverrides: Partial<BotHistoryKeyDescriptorPayload> = {}): SignedBotHistoryKeyEnvelope => {
    const iat = Math.floor(now / 1000);
    const siweExpMs = expirationTime ? Date.parse(expirationTime) : now + 30 * 86_400_000;
    const exp = Math.floor(Math.min(siweExpMs, now + BOT_HISTORY_KEY_MAX_MS) / 1000);
    const ownerDid = `did:pkh:eip155:1:${checksumAddress}`;
    const networkId = descriptorOverrides.networkId ?? `urn:tinycloud:encryption:${ownerDid}:default`;
    const keyPath = descriptorOverrides.keyPath ?? BOT_HISTORY_KEY_PATH;
    const keyVersion = descriptorOverrides.keyVersion ?? 1;
    const publicEncryptionKey = descriptorOverrides.publicEncryptionKey ?? Buffer.alloc(32, 7).toString("base64");
    const defaultKem = makeTestKemKey(1);
    const publicKemKey = descriptorOverrides.publicKemKey ?? defaultKem.publicKemKey;
    const publicKemKeyHash = descriptorOverrides.publicKemKeyHash ?? (
      descriptorOverrides.publicKemKey !== undefined
        ? createHash("sha256").update(Buffer.from(publicKemKey, "base64")).digest("hex")
        : defaultKem.publicKemKeyHash
    );
    const keyAttestation = descriptorOverrides.keyAttestation ?? makeTestKeyAttestation({
      networkId, keyPath, keyVersion, publicEncryptionKey, publicKemKeyHash,
    });
    const descriptor: BotHistoryKeyDescriptorPayload = {
      v: 1,
      type: "tinychat.bot-history.key-descriptor/v1",
      owner: ownerDid,
      networkId,
      keyPath,
      alg: "x25519-aes256gcm/v1",
      keyVersion,
      publicEncryptionKey,
      publicKemKey,
      publicKemKeyHash,
      keyAttestation,
      kind: "deletable",
      state: "active",
      iat,
      exp,
      ...descriptorOverrides,
    };
    const canonical = canonicalizeEncryptionJson(JSON.parse(JSON.stringify(descriptor)));
    const descriptorSignature = sign(null, Buffer.from(canonical, "utf8"), privateKey).toString("base64");
    return { descriptor, descriptorSignature, signerDid: sessionDid, siwe, signature };
  };
  return {
    serialized, siwe, signature, address, backendDid: BACKEND_DID, configuredHost: HOST,
    spaceId, sessionDid, cid, authorization, expiresAt: new Date(expiresAt * 1000),
    envelope: JSON.stringify({ format: "tinychat.transcript-writer-grant", v: 1, delegation: serialized, siwe, signature }),
    computeDelegationCid,
    signKeyDescriptor,
  };
}
