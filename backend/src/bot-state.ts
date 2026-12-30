// Owner-scoped sovereign durable agent state persisted in the owner's TinyCloud `applications` space at
// `xyz.tinycloud.tinychat/threads/bots/state/v1/<botId>/{manifest.json,memory.md,laws.md,wards.json,checkpoint.json}`.
// Enforces owner-signed UCAN scope, CAS (`ifMatch` / `ifNoneMatch`), `hasRawSecret` refusal, `laws.md` owner-only
// write integrity, and immediate node 401 revocation handling.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { assertKvResult, isKvMissingKeyResult, withSessionRefresh, type SessionRenewal } from "@tinyboilerplate/server";
import {
  BOT_STATE_PREFIX,
  botStateKey,
  hasRawSecret,
  isOwnerOnlyStateFile,
  MAX_LAWS_RULES,
  sha256Hex,
  SOVEREIGN_STATE_LIMITS,
  TCAP_WARD_STATUSES,
  type SovereignStateFile,
  type TcapStateDocumentKind,
  type TcapStateDocumentV1,
  type TcapStateFileDigest,
  type TcapStateManifestV1,
  type TcapWardStatus,
  type TcapWardV1,
} from "@tinyboilerplate/core/tcap";
import { HISTORY_BOT_KEY, historyBotId, historyOwner } from "./bot-history.js";
import { projectBotStateGrant, type StateGrant } from "./bot-state-grant.js";
import { DelegationActivationError, nodeRevocationCode, observeActivation } from "./portable-delegation.js";

export { BOT_STATE_PREFIX };
export const BOT_STATE_GRANT_KEY_PREFIX = "bot-state/grants/";
/** Non-secret revocation marker prefix (disjoint from grants/ so listGrants skips revoked bots while readState stays fail-closed). */
export const BOT_STATE_REVOKED_KEY_PREFIX = "bot-state/revoked/";
export const STATE_GRANT_KEYS_CACHE_TTL_MS = 60_000;

export const SOVEREIGN_CONTENT_FILES = ["memory.md", "laws.md", "wards.json", "checkpoint.json"] as const;
export type SovereignContentFile = (typeof SOVEREIGN_CONTENT_FILES)[number];

const MAX_WARDS_COUNT = 100;
const CAS_MAX_ATTEMPTS = 3;

export interface StatePermission {
  cid: string;
  revision: number;
  validUntil: number;
}

export interface BotStateGrantList {
  owners: string[];
  siblings: Array<{ address: string; key: string }>;
}

export interface PendingStateFileInput {
  file: SovereignContentFile;
  content: string;
  contentSha256: string;
  revision: number;
  updatedAt?: string;
}

export interface ReadBotStateResult {
  owner: string;
  botId: string;
  manifest?: TcapStateManifestV1;
  files: Partial<Record<SovereignContentFile, string>>;
  etags: Partial<Record<SovereignStateFile, string>>;
}

export class BotStateGrantMissing extends Error {
  constructor() {
    super("state_grant_missing");
    this.name = "BotStateGrantMissing";
  }
}

export class BotStatePermissionExpired extends Error {
  constructor(readonly expiresAt: number, readonly permission?: StatePermission) {
    super("state_permission_expired");
    this.name = "BotStatePermissionExpired";
  }
}

export class BotStatePermissionRevoked extends Error {
  constructor(readonly permission: StatePermission) {
    super("state_permission_revoked");
    this.name = "BotStatePermissionRevoked";
  }
}

export type BotStateValidationReason =
  | "secret_blocked"
  | "too_large"
  | "owner_only"
  | "invalid_laws"
  | "invalid_wards"
  | "invalid_checkpoint"
  | "invalid";

export class BotStateValidationError extends Error {
  constructor(readonly reason: BotStateValidationReason) {
    super(reason);
    this.name = "BotStateValidationError";
  }
}

export class BotStateConflictError extends Error {
  constructor() {
    super("state_cas_conflict");
    this.name = "BotStateConflictError";
  }
}

interface StoredStateGrantEnvelope {
  expiresAt?: number;
  revision?: number;
  serialized: string;
  siwe: string;
  signature: string;
  renewal?: SessionRenewal;
}

interface RevokedStateMarker {
  v: 1;
  revokedAt: number;
  cid: string;
  revision: number;
  validUntil: number;
}

interface StorageLane {
  run<T>(work: () => Promise<T>): Promise<T>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function resultData<T>(result: { ok: true; data: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error("state_storage_unavailable");
  return result.data;
}

function checkAddress(address: string): void {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("state_owner_invalid");
}

function siblingKey(key: string | undefined): string | undefined {
  if (key === undefined || key === "main") return undefined;
  if (!HISTORY_BOT_KEY.test(key)) throw new Error("state_bot_key_invalid");
  return key;
}

function storedCid(envelope: StoredStateGrantEnvelope): string | undefined {
  const bundle: unknown = JSON.parse(envelope.serialized);
  return isObject(bundle) && typeof bundle.cid === "string" && bundle.cid !== "" ? bundle.cid : undefined;
}

export function isSovereignContentFile(value: unknown): value is SovereignContentFile {
  return typeof value === "string" && (SOVEREIGN_CONTENT_FILES as readonly string[]).includes(value);
}

export function stateDocumentKindFor(file: SovereignStateFile): TcapStateDocumentKind {
  switch (file) {
    case "manifest.json": return "manifest";
    case "memory.md": return "memory";
    case "laws.md": return "laws";
    case "wards.json": return "wards";
    case "checkpoint.json": return "checkpoint";
  }
}

export function countLawRules(markdown: string): number {
  let count = 0;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    count++;
  }
  return count;
}

function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && value.length >= 10 && value.length <= 64 && Number.isFinite(Date.parse(value));
}

function isValidWard(value: unknown): value is TcapWardV1 {
  if (!isObject(value)) return false;
  if (typeof value.id !== "string" || value.id.length < 1 || value.id.length > 64) return false;
  if (typeof value.title !== "string" || value.title.trim().length < 1 || value.title.length > 200) return false;
  if (typeof value.summary !== "string" || value.summary.length > 2000) return false;
  if (typeof value.status !== "string" || !(TCAP_WARD_STATUSES as readonly string[]).includes(value.status as TcapWardStatus)) return false;
  if (!isIsoDate(value.createdAt) || !isIsoDate(value.updatedAt)) return false;
  if (value.nextCheckAt !== undefined && !isIsoDate(value.nextCheckAt)) return false;
  if (value.blocker !== undefined && (typeof value.blocker !== "string" || value.blocker.length > 500)) return false;
  return true;
}

/**
 * Recursively scans decoded JSON strings, object keys, key/value pairs, and re-serialized JSON for raw secrets,
 * closing `\uXXXX` and `\/` JSON-escape smuggling bypasses.
 */
export function jsonContainsRawSecret(parsed: unknown): boolean {
  const stack: unknown[] = [parsed];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      if (hasRawSecret(current)) return true;
      continue;
    }
    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i++) stack.push(current[i]);
      continue;
    }
    if (isObject(current)) {
      for (const [key, value] of Object.entries(current)) {
        if (hasRawSecret(key)) return true;
        if (typeof value === "string") {
          if (hasRawSecret(value) || hasRawSecret(`${key}: ${value}`) || hasRawSecret(`${key}=${value}`)) return true;
        } else if (value !== null && typeof value === "object") {
          stack.push(value);
        }
      }
    }
  }
  const serialized = JSON.stringify(parsed);
  return typeof serialized === "string" && hasRawSecret(serialized);
}

export function validateBotStateContent(file: SovereignContentFile, content: string): void {
  if (typeof content !== "string" || content.includes("\u0000")) {
    throw new BotStateValidationError("invalid");
  }
  if (Buffer.byteLength(content, "utf8") > SOVEREIGN_STATE_LIMITS[file]) {
    throw new BotStateValidationError("too_large");
  }
  if (hasRawSecret(content)) {
    throw new BotStateValidationError("secret_blocked");
  }
  if (file === "laws.md") {
    if (countLawRules(content) > MAX_LAWS_RULES) throw new BotStateValidationError("invalid_laws");
    return;
  }
  if (file === "wards.json") {
    if (content.trim() === "") throw new BotStateValidationError("invalid_wards");
    let parsed: unknown;
    try { parsed = JSON.parse(content); } catch { throw new BotStateValidationError("invalid_wards"); }
    if (!Array.isArray(parsed) || parsed.length > MAX_WARDS_COUNT || !parsed.every(isValidWard)) {
      throw new BotStateValidationError("invalid_wards");
    }
    if (jsonContainsRawSecret(parsed)) throw new BotStateValidationError("secret_blocked");
    return;
  }
  if (file === "checkpoint.json") {
    if (content.trim() === "") throw new BotStateValidationError("invalid_checkpoint");
    let parsed: unknown;
    try { parsed = JSON.parse(content); } catch { throw new BotStateValidationError("invalid_checkpoint"); }
    if (!isObject(parsed)) throw new BotStateValidationError("invalid_checkpoint");
    if (jsonContainsRawSecret(parsed)) throw new BotStateValidationError("secret_blocked");
  }
}

function isRevocationKvError(error: { code?: unknown; meta?: Record<string, unknown>; message?: unknown }): boolean {
  if (error.meta?.status !== 401) return false;
  if (typeof error.message === "string" && nodeRevocationCode(error.message)) return true;
  if (typeof error.code === "string" && ["DELEGATION_REVOKED", "PARENT_REVOKED", "ANCESTOR_REVOKED"].includes(error.code)) {
    return true;
  }
  return false;
}

function parseStateDocument(
  raw: unknown,
  expectedOwner: string,
  expectedBotId: string,
  file: SovereignContentFile,
): TcapStateDocumentV1 | undefined {
  if (!isObject(raw)) return undefined;
  if (
    raw.v !== 1
    || raw.codec !== "utf8"
    || raw.owner !== expectedOwner
    || raw.botId !== expectedBotId
    || raw.kind !== stateDocumentKindFor(file)
    || typeof raw.revision !== "number"
    || !Number.isSafeInteger(raw.revision)
    || raw.revision < 1
    || typeof raw.updatedAt !== "string"
    || typeof raw.contentSha256 !== "string"
    || typeof raw.content !== "string"
  ) {
    return undefined;
  }
  if (sha256Hex(raw.content) !== raw.contentSha256) return undefined;
  try {
    validateBotStateContent(file, raw.content);
  } catch {
    return undefined;
  }
  return raw as unknown as TcapStateDocumentV1;
}

function parseManifest(raw: unknown, expectedOwner: string, expectedBotId: string): TcapStateManifestV1 | undefined {
  if (!isObject(raw)) return undefined;
  if (
    raw.v !== 1
    || raw.owner !== expectedOwner
    || raw.botId !== expectedBotId
    || typeof raw.revision !== "number"
    || !Number.isSafeInteger(raw.revision)
    || raw.revision < 0
    || typeof raw.updatedAt !== "string"
    || typeof raw.checkpointSeq !== "number"
    || !Number.isSafeInteger(raw.checkpointSeq)
    || raw.checkpointSeq < 0
    || !isObject(raw.files)
  ) {
    return undefined;
  }
  const files: Partial<Record<SovereignContentFile, TcapStateFileDigest>> = {};
  for (const file of SOVEREIGN_CONTENT_FILES) {
    const entry = raw.files[file];
    if (entry === undefined) continue;
    if (
      !isObject(entry)
      || typeof entry.sha256 !== "string"
      || typeof entry.bytes !== "number"
      || typeof entry.updatedAt !== "string"
      || typeof entry.revision !== "number"
    ) {
      return undefined;
    }
    files[file] = {
      sha256: entry.sha256,
      bytes: entry.bytes,
      updatedAt: entry.updatedAt,
      revision: entry.revision,
    };
  }
  return {
    v: 1,
    owner: expectedOwner,
    botId: expectedBotId,
    revision: raw.revision,
    updatedAt: raw.updatedAt,
    checkpointSeq: raw.checkpointSeq,
    files,
  };
}

/**
 * Backend store for per-bot sovereign state grants (AES-256-GCM at rest) and CAS-protected reads/writes
 * against the owner's `applications` space on `tinycloud-node`.
 */
export class BotStateStore {
  readonly #key: Buffer;
  readonly #storageLane?: StorageLane;
  readonly #grantKeysCacheTtlMs: number;
  #grantKeysCache?: { keys: string[]; until: number };
  #grantKeysInFlight?: { gen: number; promise: Promise<string[]> };
  #grantKeysGeneration = 0;

  constructor(
    readonly node: TinyCloudNode,
    privateKey: `0x${string}`,
    readonly host: string,
    options?: { storageLane?: StorageLane; grantKeysCacheTtlMs?: number },
  ) {
    this.#key = Buffer.from(hkdfSync("sha256", Buffer.from(privateKey.slice(2), "hex"), Buffer.alloc(0), "tinychat.bot-state.grants/v1", 32));
    this.#storageLane = options?.storageLane;
    this.#grantKeysCacheTtlMs = options?.grantKeysCacheTtlMs ?? STATE_GRANT_KEYS_CACHE_TTL_MS;
  }

  #runBackendWrite<T>(work: () => Promise<T>): Promise<T> {
    return this.#storageLane ? this.#storageLane.run(work) : work();
  }

  #invalidateGrantKeys(): void {
    this.#grantKeysCache = undefined;
    this.#grantKeysInFlight = undefined;
    this.#grantKeysGeneration++;
  }

  #keyFor(address: string, botKey?: string): string {
    checkAddress(address);
    const sibling = siblingKey(botKey);
    return `${BOT_STATE_GRANT_KEY_PREFIX}${address.toLowerCase()}${sibling ? `/${sibling}` : ""}`;
  }

  #revokedKeyFor(address: string, botKey?: string): string {
    checkAddress(address);
    const sibling = siblingKey(botKey);
    return `${BOT_STATE_REVOKED_KEY_PREFIX}${address.toLowerCase()}${sibling ? `/${sibling}` : ""}`;
  }

  async #readRevokedMarker(address: string, botKey?: string): Promise<RevokedStateMarker | undefined> {
    const key = this.#revokedKeyFor(address, botKey);
    const stored = await withSessionRefresh(this.node, async () => {
      const result = await this.node.kv.get<RevokedStateMarker>(key);
      if (isKvMissingKeyResult(result, key)) return undefined;
      return resultData(assertKvResult(result));
    });
    const raw = stored?.data;
    if (
      !isObject(raw)
      || raw.v !== 1
      || typeof raw.revokedAt !== "number"
      || typeof raw.cid !== "string"
      || typeof raw.revision !== "number"
      || typeof raw.validUntil !== "number"
    ) {
      return undefined;
    }
    return raw as unknown as RevokedStateMarker;
  }

  async #writeRevokedMarker(address: string, botKey: string | undefined, permission: StatePermission): Promise<void> {
    const key = this.#revokedKeyFor(address, botKey);
    const marker: RevokedStateMarker = {
      v: 1,
      revokedAt: Date.now(),
      cid: permission.cid,
      revision: permission.revision,
      validUntil: permission.validUntil,
    };
    await this.#runBackendWrite(() =>
      withSessionRefresh(this.node, async () => {
        assertKvResult(await this.node.kv.put(key, marker));
      }),
    );
  }

  async #clearRevokedMarker(address: string, botKey?: string): Promise<void> {
    const key = this.#revokedKeyFor(address, botKey);
    await this.#runBackendWrite(() =>
      withSessionRefresh(this.node, async () => {
        const result = await this.node.kv.delete(key);
        if (!isKvMissingKeyResult(result, key)) assertKvResult(result);
      }),
    );
  }

  #seal(value: unknown, aad: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(Buffer.from(aad));
    return Buffer.concat([nonce, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]).toString("base64");
  }

  #open(value: string, aad: string): unknown {
    const bytes = Buffer.from(value, "base64");
    const cipher = createDecipheriv("aes-256-gcm", this.#key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(aad));
    cipher.setAuthTag(bytes.subarray(-16));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString("utf8"));
  }

  async #storedGrant(key: string) {
    return withSessionRefresh(this.node, async () => {
      const result = await this.node.kv.get<string>(key);
      if (isKvMissingKeyResult(result, key)) return undefined;
      return resultData(assertKvResult(result));
    });
  }

  async #handleRevoked(address: string, botKey: string | undefined, permission: StatePermission): Promise<never> {
    // Persist a minimal non-secret revoked marker BEFORE removing the active grant so every subsequent
    // readState/hydrateBotState retry stays fail-closed (BotStatePermissionRevoked) until re-granted,
    // while listGrants() stops polling the revoked grant immediately.
    await this.#writeRevokedMarker(address, botKey, permission).catch(() => {});
    const key = this.#keyFor(address, botKey);
    await this.#runBackendWrite(() =>
      withSessionRefresh(this.node, async () => {
        const result = await this.node.kv.delete(key);
        if (!isKvMissingKeyResult(result, key)) assertKvResult(result);
      }),
    ).catch(() => {});
    this.#invalidateGrantKeys();
    throw new BotStatePermissionRevoked(permission);
  }

  async #activate(
    address: string,
    botKey: string | undefined,
    grant: StateGrant,
    permission: StatePermission,
    forgetOnRevoke = true,
  ) {
    const resource = grant.resources[0]!;
    try {
      return await observeActivation(() => this.node.useDelegation({
        cid: grant.cid,
        delegationHeader: { Authorization: grant.authorization },
        spaceId: grant.spaceId,
        path: resource.path,
        actions: resource.actions,
        resources: [resource],
        expiry: grant.expiresAt,
        delegateDID: grant.backendDid,
        ownerAddress: grant.ownerAddress,
        chainId: grant.chainId,
        host: this.host,
      }));
    } catch (error) {
      if (error instanceof DelegationActivationError && error.status === 401 && nodeRevocationCode(error.body)) {
        if (forgetOnRevoke) return await this.#handleRevoked(address, botKey, permission);
        throw new BotStatePermissionRevoked(permission);
      }
      throw error;
    }
  }

  async #checkedOwnerKvResult<T extends { ok: true } | { ok: false; error: { code?: unknown; meta?: Record<string, unknown>; message?: unknown } }>(
    address: string,
    botKey: string | undefined,
    permission: StatePermission,
    result: T,
  ): Promise<T> {
    if (!result.ok && isRevocationKvError(result.error)) {
      await this.#handleRevoked(address, botKey, permission);
    }
    return result;
  }

  /** Verifies, activates against tinycloud-node, and stores a per-bot sovereign state grant (CAS protected). */
  async accept(
    address: string,
    envelope: { serialized: string; siwe: string; signature: string },
    botKey?: string,
    renewal?: SessionRenewal,
  ): Promise<{ active: StatePermission; replaced?: StatePermission }> {
    const record: StoredStateGrantEnvelope = { ...envelope, renewal };
    const grant = await projectBotStateGrant(this.node, this.host, address, record, botKey, renewal);
    const key = this.#keyFor(address, botKey);
    const validUntil = grant.expiresAt.getTime();
    await this.#activate(address, botKey, grant, { cid: grant.cid, revision: 0, validUntil }, false);

    const storedResult = await this.#runBackendWrite(() =>
      withSessionRefresh(this.node, async () => {
        const initial: StatePermission = { cid: grant.cid, revision: 1, validUntil };
        const seal = (revision: number) => this.#seal({ ...record, expiresAt: validUntil, revision }, key);
        const inserted = await this.node.kv.put(key, seal(initial.revision), { ifNoneMatch: "*" });
        if (inserted.ok) {
          this.#invalidateGrantKeys();
          return { active: initial };
        }
        if (inserted.error.code !== "KV_PRECONDITION_FAILED") assertKvResult(inserted);

        for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++) {
          const stored = await this.#storedGrant(key);
          if (!stored) continue;
          const prior = this.#open(stored.data, key) as StoredStateGrantEnvelope;
          const priorCid = storedCid(prior);
          const priorRevision = prior.revision ?? 0;
          if (priorCid === grant.cid) {
            return { active: { cid: grant.cid, revision: priorRevision, validUntil } };
          }
          const etag = stored.headers?.etag;
          if (!etag) throw new Error("state_grant_unavailable");
          const revision = priorRevision + 1;
          const written = await this.node.kv.put(key, seal(revision), { ifMatch: etag });
          if (written.ok) {
            this.#invalidateGrantKeys();
            const replaced = priorCid !== undefined && prior.expiresAt !== undefined
              ? { cid: priorCid, revision: priorRevision, validUntil: prior.expiresAt }
              : undefined;
            return { active: { cid: grant.cid, revision, validUntil }, replaced };
          }
          if (written.error.code !== "KV_PRECONDITION_FAILED") assertKvResult(written);
        }
        throw new BotStateConflictError();
      }),
    );
    await this.#clearRevokedMarker(address, botKey).catch(() => {});
    return storedResult;
  }

  async #grant(address: string, botKey?: string): Promise<{ grant: StateGrant; permission: StatePermission }> {
    const key = this.#keyFor(address, botKey);
    const stored = await this.#storedGrant(key);
    if (!stored) {
      const revoked = await this.#readRevokedMarker(address, botKey);
      if (revoked) {
        throw new BotStatePermissionRevoked({
          cid: revoked.cid,
          revision: revoked.revision,
          validUntil: revoked.validUntil,
        });
      }
      throw new BotStateGrantMissing();
    }
    const envelope = this.#open(stored.data, key) as StoredStateGrantEnvelope;
    const revision = envelope.revision ?? 0;
    if (typeof envelope.expiresAt === "number" && Date.now() >= envelope.expiresAt) {
      const cid = storedCid(envelope);
      throw new BotStatePermissionExpired(envelope.expiresAt, cid === undefined ? undefined : { cid, revision, validUntil: envelope.expiresAt });
    }
    const grant = await projectBotStateGrant(this.node, this.host, address, envelope, botKey, envelope.renewal);
    return { grant, permission: { cid: grant.cid, revision, validUntil: grant.expiresAt.getTime() } };
  }

  async grantPermission(address: string, botKey?: string): Promise<StatePermission | undefined> {
    try {
      const { grant, permission } = await this.#grant(address, botKey);
      await this.#activate(address, botKey, grant, permission);
      return permission;
    } catch (error) {
      if (error instanceof BotStatePermissionExpired || error instanceof BotStateGrantMissing) return undefined;
      throw error;
    }
  }

  async forget(address: string, botKey?: string): Promise<void> {
    const key = this.#keyFor(address, botKey);
    const revokedKey = this.#revokedKeyFor(address, botKey);
    await this.#runBackendWrite(() =>
      withSessionRefresh(this.node, async () => {
        const result = await this.node.kv.delete(key);
        if (!isKvMissingKeyResult(result, key)) assertKvResult(result);
        const markerRes = await this.node.kv.delete(revokedKey);
        if (!isKvMissingKeyResult(markerRes, revokedKey)) assertKvResult(markerRes);
      }),
    );
    this.#invalidateGrantKeys();
  }

  /** Removes Main's and every sibling's stored state grant and revoked marker for an erased account. */
  async forgetOwner(address: string): Promise<void> {
    checkAddress(address);
    const normalized = address.toLowerCase();
    const { siblings } = await this.listGrants();
    for (const sibling of siblings) {
      if (sibling.address === normalized) {
        await this.forget(normalized, sibling.key);
      }
    }
    // Also remove any sibling revoked markers whose active grant was already dropped.
    let cursor: string | undefined;
    const prefix = `${BOT_STATE_REVOKED_KEY_PREFIX}${normalized}/`;
    do {
      const page = resultData(
        await withSessionRefresh(this.node, async () =>
          assertKvResult(await this.node.kv.list({ prefix, cursor })),
        ),
      );
      for (const markerKey of page.keys) {
        const match = /(?:^|\/)revoked\/0x[a-f0-9]{40}\/([0-9a-f]{32})$/.exec(markerKey);
        if (match) await this.#clearRevokedMarker(normalized, match[1]!);
      }
      cursor = page.nextCursor;
      if (page.truncated && !cursor) throw new Error("state_owner_pagination_unavailable");
    } while (cursor);
    await this.forget(normalized);
  }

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
        const result = resultData(
          await withSessionRefresh(this.node, async () =>
            assertKvResult(await this.node.kv.list({ prefix: BOT_STATE_GRANT_KEY_PREFIX, cursor })),
          ),
        );
        keys.push(...result.keys);
        cursor = result.nextCursor;
        if (result.truncated && !cursor) throw new Error("state_owner_pagination_unavailable");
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

  async listGrants(): Promise<BotStateGrantList> {
    const keys = await this.listKeys();
    const owners: string[] = [];
    const siblings: Array<{ address: string; key: string }> = [];
    for (const key of keys) {
      const ownerMatch = /(?:^|\/)grants\/(0x[a-f0-9]{40})$/.exec(key);
      if (ownerMatch) {
        owners.push(ownerMatch[1]!);
        continue;
      }
      const siblingMatch = /(?:^|\/)grants\/(0x[a-f0-9]{40})\/([0-9a-f]{32})$/.exec(key);
      if (siblingMatch) {
        siblings.push({ address: siblingMatch[1]!, key: siblingMatch[2]! });
      }
    }
    return { owners, siblings };
  }

  /**
   * Reads the bot's validated sovereign state (`manifest.json` + all present content files) from the owner's
   * TinyCloud space at `xyz.tinycloud.tinychat/threads/bots/state/v1/<botId>/`.
   */
  async readState(address: string, botKey?: string): Promise<ReadBotStateResult> {
    const sibling = siblingKey(botKey);
    const owner = historyOwner(address);
    const botId = historyBotId(address, sibling);
    const { grant, permission } = await this.#grant(address, sibling);
    const access = await this.#activate(address, sibling, grant, permission);

    const files: Partial<Record<SovereignContentFile, string>> = {};
    const etags: Partial<Record<SovereignStateFile, string>> = {};

    const manifestPath = botStateKey(botId, "manifest.json");
    const manifestRes = await this.#checkedOwnerKvResult(address, sibling, permission, await access.kv.get(manifestPath, { prefix: "" }));
    let manifest: TcapStateManifestV1 | undefined;
    if (!isKvMissingKeyResult(manifestRes, manifestPath)) {
      const record = resultData(manifestRes);
      if (record.headers?.etag) etags["manifest.json"] = record.headers.etag;
      manifest = parseManifest(record.data, owner, botId);
    }

    for (const file of SOVEREIGN_CONTENT_FILES) {
      const path = botStateKey(botId, file);
      const res = await this.#checkedOwnerKvResult(address, sibling, permission, await access.kv.get(path, { prefix: "" }));
      if (isKvMissingKeyResult(res, path)) continue;
      const record = resultData(res);
      if (record.headers?.etag) etags[file] = record.headers.etag;
      const parsed = parseStateDocument(record.data, owner, botId, file);
      if (parsed) files[file] = parsed.content;
    }

    return { owner, botId, manifest, files, etags };
  }

  async #putWithCas<T>(
    access: Awaited<ReturnType<TinyCloudNode["useDelegation"]>>,
    address: string,
    botKey: string | undefined,
    permission: StatePermission,
    path: string,
    buildNext: (current: unknown | undefined) => T,
  ): Promise<{ value: T; etag?: string }> {
    for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++) {
      const before = await this.#checkedOwnerKvResult(address, botKey, permission, await access.kv.get(path, { prefix: "" }));
      const missing = isKvMissingKeyResult(before, path);
      let current: unknown | undefined;
      let etag: string | undefined;
      if (!missing) {
        const record = resultData(before);
        current = record.data;
        etag = record.headers?.etag;
        if (!etag) throw new Error("state_etag_missing");
      }
      const nextValue = buildNext(current);
      const putRes = await this.#checkedOwnerKvResult(
        address,
        botKey,
        permission,
        await access.kv.put(path, nextValue, etag ? { ifMatch: etag, prefix: "" } : { ifNoneMatch: "*", prefix: "" }),
      );
      if (putRes.ok) {
        const nextEtag = isObject(putRes.data) && isObject(putRes.data.headers) && typeof putRes.data.headers.etag === "string"
          ? putRes.data.headers.etag
          : undefined;
        return { value: nextValue, etag: nextEtag };
      }
      if (putRes.error.code === "KV_PRECONDITION_FAILED") {
        continue;
      }
      throw new Error("state_storage_unavailable");
    }
    throw new BotStateConflictError();
  }

  /**
   * Persists bot-harvested dirty state documents to the owner's TinyCloud space via CAS.
   * Defense in depth: strictly refuses `laws.md` (owner-only) and enforces `hasRawSecret`, size caps, and schemas.
   */
  async persistPending(
    address: string,
    pending: readonly PendingStateFileInput[],
    botKey?: string,
  ): Promise<{ acked: Array<{ file: SovereignContentFile; contentSha256: string; revision: number }>; manifest: TcapStateManifestV1 }> {
    const sibling = siblingKey(botKey);
    const owner = historyOwner(address);
    const botId = historyBotId(address, sibling);

    // Validate all inputs up front before touching the node.
    for (const item of pending) {
      if (!isSovereignContentFile(item.file)) throw new BotStateValidationError("invalid");
      if (isOwnerOnlyStateFile(item.file)) throw new BotStateValidationError("owner_only");
      validateBotStateContent(item.file, item.content);
      if (sha256Hex(item.content) !== item.contentSha256) throw new BotStateValidationError("invalid");
    }

    const { grant, permission } = await this.#grant(address, sibling);
    const access = await this.#activate(address, sibling, grant, permission);

    const acked: Array<{ file: SovereignContentFile; contentSha256: string; revision: number }> = [];
    const digests: Partial<Record<SovereignContentFile, TcapStateFileDigest>> = {};
    let checkpointUpdated = false;
    const now = new Date().toISOString();

    for (const item of pending) {
      const path = botStateKey(botId, item.file);
      const { value: doc } = await this.#putWithCas<TcapStateDocumentV1>(access, address, sibling, permission, path, current => {
        const prior = parseStateDocument(current, owner, botId, item.file);
        const nextRevision = Math.max((prior?.revision ?? 0) + 1, item.revision);
        return {
          v: 1,
          codec: "utf8",
          owner,
          botId,
          kind: stateDocumentKindFor(item.file),
          revision: nextRevision,
          updatedAt: item.updatedAt ?? now,
          contentSha256: item.contentSha256,
          content: item.content,
        };
      });
      if (item.file === "checkpoint.json") checkpointUpdated = true;
      digests[item.file] = {
        sha256: doc.contentSha256,
        bytes: Buffer.byteLength(doc.content, "utf8"),
        updatedAt: doc.updatedAt,
        revision: doc.revision,
      };
      acked.push({ file: item.file, contentSha256: doc.contentSha256, revision: doc.revision });
    }

    const manifestPath = botStateKey(botId, "manifest.json");
    const { value: manifest } = await this.#putWithCas<TcapStateManifestV1>(access, address, sibling, permission, manifestPath, current => {
      const prior = parseManifest(current, owner, botId);
      return {
        v: 1,
        owner,
        botId,
        revision: (prior?.revision ?? 0) + 1,
        updatedAt: now,
        checkpointSeq: (prior?.checkpointSeq ?? 0) + (checkpointUpdated ? 1 : 0),
        files: {
          ...(prior?.files ?? {}),
          ...digests,
        },
      };
    });

    return { acked, manifest };
  }

  /**
   * Owner-only write path for `laws.md` (persisted directly into the owner's TinyCloud space via CAS).
   * Enforces size cap, MAX_LAWS_RULES (20), and hasRawSecret.
   */
  async writeLaws(
    address: string,
    content: string,
    botKey?: string,
  ): Promise<{ file: "laws.md"; contentSha256: string; revision: number; updatedAt: string; manifest: TcapStateManifestV1 }> {
    validateBotStateContent("laws.md", content);
    const sibling = siblingKey(botKey);
    const owner = historyOwner(address);
    const botId = historyBotId(address, sibling);
    const { grant, permission } = await this.#grant(address, sibling);
    const access = await this.#activate(address, sibling, grant, permission);

    const now = new Date().toISOString();
    const contentSha256 = sha256Hex(content);
    const lawsPath = botStateKey(botId, "laws.md");
    const { value: doc } = await this.#putWithCas<TcapStateDocumentV1>(access, address, sibling, permission, lawsPath, current => {
      const prior = parseStateDocument(current, owner, botId, "laws.md");
      return {
        v: 1,
        codec: "utf8",
        owner,
        botId,
        kind: "laws",
        revision: (prior?.revision ?? 0) + 1,
        updatedAt: now,
        contentSha256,
        content,
      };
    });

    const manifestPath = botStateKey(botId, "manifest.json");
    const { value: manifest } = await this.#putWithCas<TcapStateManifestV1>(access, address, sibling, permission, manifestPath, current => {
      const prior = parseManifest(current, owner, botId);
      return {
        v: 1,
        owner,
        botId,
        revision: (prior?.revision ?? 0) + 1,
        updatedAt: now,
        checkpointSeq: prior?.checkpointSeq ?? 0,
        files: {
          ...(prior?.files ?? {}),
          "laws.md": {
            sha256: doc.contentSha256,
            bytes: Buffer.byteLength(doc.content, "utf8"),
            updatedAt: doc.updatedAt,
            revision: doc.revision,
          },
        },
      };
    });

    return {
      file: "laws.md",
      contentSha256: doc.contentSha256,
      revision: doc.revision,
      updatedAt: doc.updatedAt,
      manifest,
    };
  }
}
