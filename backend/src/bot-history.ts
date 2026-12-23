// TC-2808: owner-scoped encrypted bot history. No storage operation accepts an owner from a bot payload.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { TinyCloudNode } from "@tinycloud/node-sdk";
import { NODE_IDENTITY_CACHE_TTL_MS } from "@tinycloud/sdk-services";
import { privateKeyToAccount } from "viem/accounts";
import { assertKvResult, isKvMissingKeyResult, withSessionRefresh, type SessionRenewal } from "@tinyboilerplate/server";
import { projectBotHistoryGrant, type HistoryGrant } from "./bot-history-grant.js";
import {
  assertBaseDescriptorMatches,
  assertDescriptorPinCompatible,
  BOT_HISTORY_KEY_PATH,
  botHistoryNetworkId,
  HistoryKeyDescriptorRejected,
  type SignedBotHistoryKeyEnvelope,
  type VerifiedBotHistoryKeyDescriptor,
  verifyBaseKeyDescriptor,
  verifyBotHistoryKeyDescriptor,
} from "./bot-history-key.js";
import { bindBotHistoryContext, openBotHistoryBatch } from "./bot-history-context.js";
import { sealBotHistoryBatch } from "./bot-history-seal.js";
import { DelegationActivationError, nodeRevocationCode, observeActivation } from "./portable-delegation.js";

function resultData<T>(result: { ok: true; data: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error("history_storage_unavailable");
  return result.data;
}
export const HISTORY_PREFIX = "xyz.tinycloud.tinychat/threads/bots/v1/";
export const HISTORY_DOMAIN = "tinychat.bot-history.storage/v1\n";
/** Where the backend keeps each bot's history grant, in its own space. */
export const BOT_HISTORY_GRANT_KEY_PREFIX = "bot-history/grants/";
/**
 * Short TTL for cached grant key listings. Local accept/forget invalidate immediately.
 * Account erase removes Main's grant key via EraseKv after closing sibling bots while keeping
 * the address gated for the 60-minute settle window (SETTLE_DELAY_MS), well beyond this 60s TTL.
 */
export const GRANT_KEYS_CACHE_TTL_MS = 60_000;
export interface BotHistoryGrantList {
  owners: string[];
  siblings: Array<{ address: string; key: string }>;
}
export const historyHash = (value: string) => createHash("sha256").update(value).digest("hex");
export const historyOwner = (address: string) => `did:pkh:eip155:1:${address.toLowerCase()}`;
/** How a bot other than Main is named: 32 hex characters chosen by the backend. Checked before it enters any id, path or storage key. */
export const HISTORY_BOT_KEY = /^[0-9a-f]{32}$/;
/** An address is checked before it is hashed or becomes part of a storage key. */
function checkAddress(address: string): void {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("history_owner_invalid");
}
/** `main` and no key both mean Main; anything else must be a well-formed sibling key. */
function siblingKey(key: string | undefined): string | undefined {
  if (key === undefined || key === "main") return undefined;
  if (!HISTORY_BOT_KEY.test(key)) throw new Error("history_bot_key_invalid");
  return key;
}
/**
 * A bot's id, as the bots service derives it: sha256 of the owner DID for Main (unchanged), and of the DID, a newline
 * and the key for any other bot. The address is checked first, so nothing but a lower-case did:pkh is ever hashed.
 */
export function historyBotId(address: string, key?: string): string {
  checkAddress(address);
  const sibling = siblingKey(key);
  return historyHash(sibling ? `${historyOwner(address)}\n${sibling}` : historyOwner(address));
}
export interface StagedHistory { seq: number; challenge: string; batchHash: string; envelope: unknown }
export interface HistoryBatch {
  v: 1; generation: string; seq: number; challenge: string; record: unknown;
  /** A sibling's key, as the service put it inside the batch. Main's batches have none. */
  bot?: string;
}
/** The activity record emitted by the supervisor and stored in the owner's history. */
export type BotActivityRecord = {
  type: "activity";
  id: string;
  count: number;
  at: string;
} & ({ verb: "ran_commands" | "changed_files" } | { verb: "messaged_bot"; targetKey: string });
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function isBotActivityRecord(value: unknown): value is BotActivityRecord {
  return isObject(value) && value.type === "activity"
    && typeof value.id === "string" && value.id.length === 32 && /^[a-f0-9]{32}$/.test(value.id)
    && typeof value.count === "number" && Number.isInteger(value.count) && value.count >= 1 && value.count <= 256
    && typeof value.at === "string" && value.at.length === 24
    && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.at) && Number.isFinite(Date.parse(value.at))
    && (value.verb === "messaged_bot"
      ? Object.keys(value).length === 6 && typeof value.targetKey === "string"
        && (value.targetKey === "main" || (value.targetKey.length === 32 && HISTORY_BOT_KEY.test(value.targetKey)))
      : Object.keys(value).length === 5 && (value.verb === "ran_commands" || value.verb === "changed_files"));
}
export function checkedBatch(value: unknown): HistoryBatch {
  const batch = value as HistoryBatch;
  if (!batch || batch.v !== 1 || !/^[a-f0-9]{32}$/.test(batch.generation) || !Number.isSafeInteger(batch.seq) || batch.seq < 1
    || !/^[a-f0-9]{64}$/.test(batch.challenge) || !batch.record || (batch.bot !== undefined && !HISTORY_BOT_KEY.test(batch.bot))
    || (isObject(batch.record) && batch.record.type === "activity" && !isBotActivityRecord(batch.record))
    || Buffer.byteLength(JSON.stringify(batch)) > 512 * 1024) throw new Error("invalid_history_batch");
  // The same fields in the same order as the service's journal, so both sides hash the same bytes.
  return { v: 1, generation: batch.generation, seq: batch.seq, challenge: batch.challenge, record: batch.record, ...(batch.bot ? { bot: batch.bot } : {}) };
}
/** `sibling` is set for a bot other than Main: its receipt also names the bot and the exact path that was written. */
export function historyReceiptBody(owner: string, batch: HistoryBatch, spaceId: string, host: string, ciphertextHash: string, sibling?: { key: string; path: string }) {
  return { v: 1, owner, botId: historyHash(sibling ? `${owner}\n${sibling.key}` : owner), generation: batch.generation, seq: batch.seq, challenge: batch.challenge,
    batchHash: historyHash(JSON.stringify(batch)), spaceId, host, ciphertextHash, ...(sibling ?? {}) };
}
export interface HistoryPermission {
  cid: string;
  revision: number;
  validUntil: number;
}
export class HistoryPermissionExpired extends Error {
  constructor(readonly expiresAt: number, readonly permission?: HistoryPermission) { super("history_permission_expired"); }
}
export class HistoryPermissionRevoked extends Error {
  constructor(readonly permission: HistoryPermission) { super("history_permission_revoked"); }
}
/** `renewal` is stored with the grant from the verify-renewal bearer it was accepted under, never from a request body. */
interface GrantEnvelope { expiresAt?: number; revision?: number; serialized: string; siwe: string; signature: string; renewal?: SessionRenewal }

function storedCid(envelope: GrantEnvelope): string | undefined {
  const bundle: unknown = JSON.parse(envelope.serialized);
  return isObject(bundle) && typeof bundle.cid === "string" && bundle.cid !== "" ? bundle.cid : undefined;
}
function checkedArchiveResult<T extends { ok: true } | { ok: false; error: { meta?: Record<string, unknown>; message: string } }>(
  result: T, permission: HistoryPermission,
): T {
  if (!result.ok && result.error.meta?.status === 401 && nodeRevocationCode(result.error.message)) {
    throw new HistoryPermissionRevoked(permission);
  }
  return result;
}
/** AES-GCM at rest with a domain-separated key; the grant never leaves this module in plaintext storage. */
export class BotHistory {
  readonly #key: Buffer;
  readonly #account;
  readonly #trustedNodeIdsOverride?: () => Promise<readonly string[]>;
  #cachedHostNodeId?: { nodeId: string; expiresAt: number };
  readonly #grantKeysCacheTtlMs: number;
  #grantKeysCache?: { keys: string[]; until: number };
  #grantKeysInFlight?: { gen: number; promise: Promise<string[]> };
  #grantKeysGeneration = 0;
  constructor(
    readonly node: TinyCloudNode,
    privateKey: `0x${string}`,
    readonly host: string,
    options?: { trustedNodeIds?: () => Promise<readonly string[]>; grantKeysCacheTtlMs?: number },
  ) {
    this.#key = Buffer.from(hkdfSync("sha256", Buffer.from(privateKey.slice(2), "hex"), Buffer.alloc(0), "tinychat.bot-history.grants/v1", 32));
    this.#account = privateKeyToAccount(privateKey);
    this.#trustedNodeIdsOverride = options?.trustedNodeIds;
    this.#grantKeysCacheTtlMs = options?.grantKeysCacheTtlMs ?? GRANT_KEYS_CACHE_TTL_MS;
  }
  #invalidateGrantKeys(): void {
    this.#grantKeysCache = undefined;
    this.#grantKeysInFlight = undefined;
    this.#grantKeysGeneration++;
  }
  async #trustedNodeIds(): Promise<readonly string[] | undefined> {
    if (this.#trustedNodeIdsOverride) return await this.#trustedNodeIdsOverride();
    if (!(this.node instanceof TinyCloudNode)) return undefined;
    const now = Date.now();
    if (this.#cachedHostNodeId && now < this.#cachedHostNodeId.expiresAt) {
      return [this.#cachedHostNodeId.nodeId];
    }
    const base = this.host.replace(/\/+$/, "");
    let info: unknown;
    let keys: unknown;
    try {
      const signal = AbortSignal.timeout(5_000);
      const responses = await Promise.all([
        fetch(`${base}/info`, { signal, redirect: "error" }),
        fetch(`${base}/.well-known/tinycloud/node-keys`, { signal, redirect: "error" }),
      ]);
      if (responses.some((response) => !response.ok)) throw new Error("history_storage_unavailable");
      [info, keys] = await Promise.all(responses.map((response) => response.json()));
    } catch {
      throw new Error("history_storage_unavailable");
    }
    const infoDid = isObject(info) && typeof info.nodeId === "string" && info.nodeId.startsWith("did:key:") ? info.nodeId : undefined;
    const keysDid = isObject(keys) && typeof keys.nodeDid === "string" && keys.nodeDid.startsWith("did:key:") ? keys.nodeDid : undefined;
    if (!infoDid || infoDid !== keysDid) throw new Error("history_storage_unavailable");
    this.#cachedHostNodeId = { nodeId: infoDid, expiresAt: now + NODE_IDENTITY_CACHE_TTL_MS };
    return [infoDid];
  }
  /** Main's grant is stored under the address alone, as it always was, and never under `<address>/main`. */
  #keyFor(address: string, key?: string) {
    checkAddress(address);
    const sibling = siblingKey(key);
    return `${BOT_HISTORY_GRANT_KEY_PREFIX}${address.toLowerCase()}${sibling ? `/${sibling}` : ""}`;
  }
  #seal(value: unknown, aad: string) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(Buffer.from(aad));
    return Buffer.concat([nonce, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]).toString("base64");
  }
  #open(value: string, aad: string): unknown {
    const bytes = Buffer.from(value, "base64");
    const cipher = createDecipheriv("aes-256-gcm", this.#key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(aad)); cipher.setAuthTag(bytes.subarray(-16));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString());
  }
  async #verify(address: string, envelope: GrantEnvelope, botKey?: string): Promise<HistoryGrant> {
    return projectBotHistoryGrant(this.node, this.host, address, envelope, botKey, envelope.renewal);
  }
  async #activate(grant: HistoryGrant, permission: HistoryPermission) {
    const resource = grant.resources[0]!;
    try {
      return await observeActivation(() => this.node.useDelegation({ cid: grant.cid, delegationHeader: { Authorization: grant.authorization }, spaceId: grant.spaceId,
        path: resource.path, actions: resource.actions, resources: [resource], expiry: grant.expiresAt,
        delegateDID: grant.backendDid, ownerAddress: grant.ownerAddress, chainId: grant.chainId, host: this.host }));
    } catch (error) {
      if (error instanceof DelegationActivationError && error.status === 401 && nodeRevocationCode(error.body)) {
        throw new HistoryPermissionRevoked(permission);
      }
      throw error;
    }
  }
  async #storedGrant(key: string) {
    return withSessionRefresh(this.node, async () => {
      const result = await this.node.kv.get<string>(key);
      if (isKvMissingKeyResult(result, key)) return undefined;
      return resultData(assertKvResult(result));
    });
  }
  /**
   * Checks, activates and stores one bot's grant. `botKey` names a bot other than Main. `renewal` is the request's
   * verify-renewal bearer's, for a session past its SIWE's signed end.
   */
  async accept(address: string, envelope: GrantEnvelope, botKey?: string, renewal?: SessionRenewal) {
    const record: GrantEnvelope = { ...envelope, renewal };
    const grant = await this.#verify(address, record, botKey);
    const key = this.#keyFor(address, botKey);
    const validUntil = grant.expiresAt.getTime();
    await this.#activate(grant, { cid: grant.cid, revision: 0, validUntil });
    return withSessionRefresh(this.node, async () => {
      const initial = { cid: grant.cid, revision: 1, validUntil };
      const seal = (revision: number) => this.#seal({ ...record, expiresAt: validUntil, revision }, key);
      const inserted = await this.node.kv.put(key, seal(initial.revision), { ifNoneMatch: "*" });
      if (inserted.ok) { this.#invalidateGrantKeys(); return { active: initial }; }
      if (inserted.error.code !== "KV_PRECONDITION_FAILED") assertKvResult(inserted);

      for (let attempt = 0; attempt < 3; attempt++) {
        const stored = await this.#storedGrant(key);
        if (!stored) continue;
        const prior = this.#open(stored.data, key) as GrantEnvelope;
        const priorCid = storedCid(prior);
        const priorRevision = prior.revision ?? 0;
        if (priorCid === grant.cid) return { active: { cid: grant.cid, revision: priorRevision, validUntil } };
        const etag = stored.headers?.etag;
        if (!etag) throw new Error("history_grant_unavailable");
        const revision = priorRevision + 1;
        const written = await this.node.kv.put(key, seal(revision), { ifMatch: etag });
        if (written.ok) {
          this.#invalidateGrantKeys();
          const replaced = priorCid !== undefined && prior.expiresAt !== undefined
            ? { cid: priorCid, revision: priorRevision, validUntil: prior.expiresAt } : undefined;
          return { active: { cid: grant.cid, revision, validUntil }, replaced };
        }
        if (written.error.code !== "KV_PRECONDITION_FAILED") assertKvResult(written);
      }
      throw new Error("history_grant_conflict");
    });
  }
  async #grant(address: string, botKey?: string) {
    const key = this.#keyFor(address, botKey);
    const stored = await this.#storedGrant(key);
    if (!stored) throw new Error("history_grant_missing");
    const envelope = this.#open(stored.data, key) as GrantEnvelope;
    const revision = envelope.revision ?? 0;
    if (typeof envelope.expiresAt === "number" && Date.now() >= envelope.expiresAt) {
      const cid = storedCid(envelope);
      throw new HistoryPermissionExpired(envelope.expiresAt, cid === undefined ? undefined : { cid, revision, validUntil: envelope.expiresAt });
    }
    const grant = await this.#verify(address, envelope, botKey);
    return { grant, permission: { cid: grant.cid, revision, validUntil: grant.expiresAt.getTime() } };
  }
  /** Checks the stored grant at the node, including when there are no pending batches. */
  async grantPermission(address: string, botKey?: string): Promise<HistoryPermission | undefined> {
    try {
      const { grant, permission } = await this.#grant(address, botKey);
      await this.#activate(grant, permission);
      return permission;
    } catch (error) { if (error instanceof HistoryPermissionExpired) return undefined; throw error; }
  }
  /**
   * Every stored grant's key, page by page, with short TTL caching and single-flight coalescing.
   * A listing that ends without a cursor while truncated is refused.
   */
  async listKeys(): Promise<string[]> {
    const now = Date.now();
    if (this.#grantKeysCache && this.#grantKeysCache.until > now) {
      return [...this.#grantKeysCache.keys];
    }
    const gen = this.#grantKeysGeneration;
    if (this.#grantKeysInFlight && this.#grantKeysInFlight.gen === gen) {
      return [...(await this.#grantKeysInFlight.promise)];
    }
    const promise = (async () => {
      const keys: string[] = [];
      let cursor: string | undefined;
      do {
        const result = resultData(await withSessionRefresh(this.node, async () => assertKvResult(await this.node.kv.list({ prefix: BOT_HISTORY_GRANT_KEY_PREFIX, cursor }))));
        keys.push(...result.keys);
        cursor = result.nextCursor;
        if (result.truncated && !cursor) throw new Error("history_owner_pagination_unavailable");
      } while (cursor);
      if (this.#grantKeysGeneration === gen && this.#grantKeysCacheTtlMs > 0) {
        this.#grantKeysCache = { keys, until: Date.now() + this.#grantKeysCacheTtlMs };
      }
      return keys;
    })();
    this.#grantKeysInFlight = { gen, promise };
    try {
      return [...(await promise)];
    } finally {
      if (this.#grantKeysInFlight?.promise === promise) this.#grantKeysInFlight = undefined;
    }
  }
  /** Owners (Main) and sibling bot grants from a single shared listing pass. */
  async listGrants(): Promise<BotHistoryGrantList> {
    const keys = await this.listKeys();
    const owners: string[] = [];
    const siblings: Array<{ address: string; key: string }> = [];
    for (const key of keys) {
      const ownerMatch = /(?:^|\/)grants\/(0x[a-f0-9]{40})$/.exec(key);
      if (ownerMatch) { owners.push(ownerMatch[1]!); continue; }
      const siblingMatch = /(?:^|\/)grants\/(0x[a-f0-9]{40})\/([0-9a-f]{32})$/.exec(key);
      if (siblingMatch) siblings.push({ address: siblingMatch[1]!, key: siblingMatch[2]! });
    }
    return { owners, siblings };
  }
  /** Owners with a stored grant for Main: the address alone, nothing after it. */
  async owners(): Promise<string[]> {
    return (await this.listGrants()).owners;
  }
  /** Stored grants of bots other than Main: the address and exactly one 32 hex key after it, nothing else. */
  async siblings(): Promise<Array<{ address: string; key: string }>> {
    return (await this.listGrants()).siblings;
  }
  /**
   * The delegation id of a bot's stored grant, so it can be revoked when the bot is deleted. Undefined when nothing is
   * stored. Read from the stored envelope as it was accepted: an expired grant still has an id.
   */
  async storedGrantCid(address: string, botKey: string): Promise<string | undefined> {
    const key = this.#deletableKeyFor(address, botKey);
    const stored = await withSessionRefresh(this.node, async () => {
      const result = await this.node.kv.get<string>(key);
      if (!isKvMissingKeyResult(result, key)) assertKvResult(result);
      return result;
    });
    if (isKvMissingKeyResult(stored, key)) return undefined;
    const value = resultData(stored).data;
    try {
      return storedCid(this.#open(value, key) as GrantEnvelope);
    } catch {
      // What is stored cannot be opened or read, so there is no id to recover from it.
      return undefined;
    }
  }
  /** Removes a bot's stored grant. Never Main's: this is for a bot that is being deleted, and Main cannot be. */
  async forget(address: string, botKey: string): Promise<void> {
    const key = this.#deletableKeyFor(address, botKey);
    await withSessionRefresh(this.node, async () => {
      const result = await this.node.kv.delete(key);
      if (!isKvMissingKeyResult(result, key)) assertKvResult(result);
    });
    this.#invalidateGrantKeys();
  }
  /** Revokes a delegation at the node. */
  async revoke(cid: string): Promise<void> {
    const result = await this.node.revokeDelegation(cid);
    if (!result.ok) throw new Error("history_revoke_failed");
  }
  /** Where a bot other than Main keeps its grant. Main is refused by name, before any storage key is built. */
  #deletableKeyFor(address: string, botKey: string) {
    if (typeof botKey !== "string" || botKey === "main") throw new Error("history_main_grant_kept");
    return this.#keyFor(address, botKey);
  }
  /** Where an owner's signed named-key descriptor is stored, inside the existing grants root. */
  #descriptorKeyFor(address: string) {
    checkAddress(address);
    return `${BOT_HISTORY_GRANT_KEY_PREFIX}${address.toLowerCase()}/key-descriptor`;
  }
  /**
   * Verifies, pin-checks, and stores the owner-signed descriptor for the bot-history named key.
   * Refuses expired, mismatched, or downgraded descriptors. Returns the descriptor's expiry (ms).
   * `renewal` is the request's verify-renewal bearer's; it is stored with the descriptor for later checks.
   */
  async acceptKeyDescriptor(address: string, envelope: SignedBotHistoryKeyEnvelope, renewal?: SessionRenewal): Promise<number> {
    const trustedNodeIds = await this.#trustedNodeIds();
    const verified = await verifyBotHistoryKeyDescriptor(address, envelope, undefined, renewal, trustedNodeIds);
    const key = this.#descriptorKeyFor(address);
    await withSessionRefresh(this.node, async () => {
      const stored = await this.node.kv.get<string>(key);
      const missing = isKvMissingKeyResult(stored, key);
      let etag: string | undefined;
      if (!missing) {
        const record = resultData(assertKvResult(stored));
        const existing = this.#open(record.data, key) as SignedBotHistoryKeyEnvelope;
        assertDescriptorPinCompatible(existing.descriptor, verified.descriptor);
        if (verified.descriptor.iat < existing.descriptor.iat) {
          throw new HistoryKeyDescriptorRejected("history_key_descriptor_stale");
        }
        etag = record.headers?.etag;
        if (!etag) throw new Error("history_key_descriptor_unavailable");
      }
      const written = await this.node.kv.put(key, this.#seal({ ...envelope, renewal }, key), etag ? { ifMatch: etag } : { ifNoneMatch: "*" });
      if (!written.ok && written.error.code === "KV_PRECONDITION_FAILED") {
        throw new HistoryKeyDescriptorRejected("history_key_descriptor_conflict");
      }
      assertKvResult(written);
    });
    return verified.expiresAtMs;
  }
  /**
   * Verifies a base key descriptor and compares it with the stored descriptor, when there is one. Reads only: nothing
   * is written, and what is stored stays the descriptor that batches are sealed to. Returns the expiry (ms).
   */
  async checkBaseKeyDescriptor(address: string, envelope: unknown, renewal?: SessionRenewal): Promise<number> {
    const verified = await verifyBaseKeyDescriptor(address, envelope, undefined, renewal);
    const key = this.#descriptorKeyFor(address);
    const stored = await this.#storedGrant(key);
    if (stored) assertBaseDescriptorMatches((this.#open(stored.data, key) as SignedBotHistoryKeyEnvelope).descriptor, verified);
    return verified.expiresAtMs;
  }
  async #keyDescriptor(address: string): Promise<VerifiedBotHistoryKeyDescriptor> {
    const key = this.#descriptorKeyFor(address);
    const stored = await withSessionRefresh(this.node, async () => {
      const result = await this.node.kv.get<string>(key);
      if (!isKvMissingKeyResult(result, key)) assertKvResult(result);
      return result;
    });
    if (isKvMissingKeyResult(stored, key)) throw new Error("history_recipient_unavailable");
    const envelope = this.#open(resultData(stored).data, key) as SignedBotHistoryKeyEnvelope & { renewal?: SessionRenewal };
    if (!isObject(envelope.descriptor) || !isObject(envelope.descriptor.keyAttestation)) {
      throw new Error("history_recipient_unavailable");
    }
    const trustedNodeIds = await this.#trustedNodeIds();
    return verifyBotHistoryKeyDescriptor(address, envelope, undefined, envelope.renewal, trustedNodeIds);
  }
  /** Saves one batch under the bot's own grant. A batch that names a different bot than the one asked for is refused. */
  async archive(address: string, input: unknown, stage: (staged: StagedHistory) => Promise<void>, botKey?: string) {
    const batch = checkedBatch(input);
    const sibling = siblingKey(botKey);
    if (batch.bot !== sibling) throw new Error("history_bot_mismatch");
    const owner = historyOwner(address);
    const { grant, permission } = await this.#grant(address, sibling);
    const access = await this.#activate(grant, permission);
    const path = `${HISTORY_PREFIX}${historyBotId(address, sibling)}/${batch.generation}/${batch.seq}-${batch.challenge}`;
    const aad = Buffer.from(JSON.stringify({ owner, spaceId: grant.spaceId, path }));
    const encodedAad = aad.toString("base64");
    // Recipient network and exact key path are derived exclusively from the verified owner, never from the batch.
    const network = botHistoryNetworkId(address);
    const batchHash = historyHash(JSON.stringify(batch));
    // The sealed bytes carry the full record context; the receipt hash stays over the batch alone.
    const scope = { owner, spaceId: grant.spaceId, path, bot: sibling ?? "main" };
    const plaintext = bindBotHistoryContext(batch, scope);
    if (openBotHistoryBatch(plaintext, scope).context !== "bound") throw new Error("history_integrity_failure");
    const staged = (input as { staged?: StagedHistory }).staged;
    const saved = staged?.envelope;
    const bound = (value: unknown): value is Record<string, unknown> =>
      isObject(value) && value.networkId === network && value.aad === encodedAad;
    const named = (value: unknown): value is Record<string, unknown> & { keyVersion: number } =>
      bound(value) && value.v === 2 && value.keyPath === BOT_HISTORY_KEY_PATH &&
      typeof value.keyVersion === "number" && Number.isSafeInteger(value.keyVersion) && value.keyVersion > 0;
    const legacy = bound(saved) && saved.v === 1 && saved.keyPath === undefined;
    if (staged && (
      staged.batchHash !== batchHash || staged.seq !== batch.seq || staged.challenge !== batch.challenge ||
      !(legacy || named(saved))
    )) throw new Error("history_integrity_failure");

    const recipient = staged ? undefined : await this.#keyDescriptor(address);

    // This delegated KV client reads directly from the node. A previously committed
    // envelope can receive its original receipt without writing ciphertext again.
    const before = checkedArchiveResult(await access.kv.get(path, { prefix: "" }), permission);
    const missing = isKvMissingKeyResult(before, path);
    let envelope = saved;
    if (missing) {
      const { descriptor } = recipient ?? await this.#keyDescriptor(address);
      if (named(saved) && saved.keyVersion > descriptor.keyVersion) {
        throw new Error("history_recipient_mismatch");
      }
      if (!named(saved) || saved.keyVersion < descriptor.keyVersion) {
        const trustedNodeIds = await this.#trustedNodeIds();
        envelope = await sealBotHistoryBatch(this.node, {
          networkId: network,
          plaintext,
          aad,
          descriptor,
          trustedNodeIds,
        });
        // Persist the randomized ciphertext before its first KV write so a crash
        // leaves the same envelope available for retry.
        await stage({ seq: batch.seq, challenge: batch.challenge, batchHash, envelope });
      }
      const written = resultData(checkedArchiveResult(await access.kv.put(path, envelope, { ifNoneMatch: "*", prefix: "" }), permission));
      // Rely directly on the create-only put() outcome and returned ETag/version (when present)
      // instead of issuing a redundant post-put kv.get readback.
      const putHeaders = isObject(written) && isObject(written.headers) ? written.headers : undefined;
      if (putHeaders?.etag !== undefined && (typeof putHeaders.etag !== "string" || putHeaders.etag.trim() === "")) {
        throw new Error("history_integrity_failure");
      }
    } else {
      const committed = resultData(before).data;
      // An owner may have resealed the committed v1 between its put and receipt.
      // Use the bound named envelope for the receipt without touching that record.
      if (legacy && named(committed)) envelope = committed;
      if (!envelope || historyHash(JSON.stringify(committed)) !== historyHash(JSON.stringify(envelope))) {
        throw new Error("history_integrity_failure");
      }
    }
    if (!envelope) throw new Error("history_integrity_failure");
    const ciphertextHash = historyHash(JSON.stringify(envelope));
    const body = historyReceiptBody(owner, batch, grant.spaceId, this.host, ciphertextHash, sibling ? { key: sibling, path } : undefined);
    const signature = await this.#account.signMessage({ message: HISTORY_DOMAIN + JSON.stringify(body) });
    return { body, signature };
  }
}
