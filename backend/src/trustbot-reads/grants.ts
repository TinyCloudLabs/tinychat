// TrustBot's read grants: one delegation per owner, signed in the owner's browser to TrustBot's own read identity,
// read-only, for at most 90 days (primary areas) or 30 days (Telegram). The grant names the resources of every area the owner turned on (areas.ts). It is
// stored sealed in the backend's own space and checked again, then activated, on every read.
// Details: TC-3792
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { SessionRenewal } from "@tinyboilerplate/server";
import type { DelegatedAccess, TinyCloudNode } from "@tinycloud/node-sdk";
import { grantDependencies, isSessionRenewal, verifyTranscriptWriterGrant, type VerifiedTranscriptWriter } from "../delegation-verify.js";
import { activateVerifiedDelegation, DelegationActivationError } from "../portable-delegation.js";
import type { StandingReadPolicyRefusal, StandingReadRuntime } from "./standing.js";
import { areaResources, isReadArea, READ_AREA_NAMES, READ_AREAS, type ReadArea, type ReadResource } from "./areas.js";

/** Where each owner's grant is kept, in the backend's own space. */
export const TRUSTBOT_READ_GRANT_KEY_PREFIX = "trustbot/read-grants/";
/** Where each owner's Telegram read grant is kept, apart from the other areas' grants, in the backend's own space. */
export const TRUSTBOT_TELEGRAM_READ_GRANT_KEY_PREFIX = "trustbot/telegram-read-grants/";
/** The longest a primary read grant (meetings, feed and chats) may last. */
export const PRIMARY_READ_GRANT_MAX_MS = 90 * 86_400_000;
/** The longest a Telegram read grant (messages space) may last. */
export const TELEGRAM_READ_GRANT_MAX_MS = 30 * 86_400_000;
/** Default cap for primary read grants. */
export const READ_GRANT_MAX_MS = PRIMARY_READ_GRANT_MAX_MS;
/** Clock slack between the owner's browser and the backend. */
const CLOCK_SLACK_MS = 5 * 60_000;
/** How long one activation is reused before the node is asked again. The grant itself is checked on every read. */
const ACTIVATION_REUSE_MS = 5 * 60_000;

export type ReadAccess = DelegatedAccess;
export type AreaState = "off" | "on" | "ended";
/**
 * `grantCid` names the stored grant so the owner's browser can revoke it at the node: the node accepts a revocation
 * only from the owner who delegated, never from TrustBot's read identity that received it. `areas` holds only the
 * areas this instance manages (see `TrustBotReadGrantsOptions.areas`).
 */
export interface ReadStatus {
  expiresAt: number | null;
  grantCid: string | null;
  areas: Partial<Record<ReadArea, AreaState>>;
  /** Primary read areas the owner explicitly turned off; retained so default provisioning respects opt-out. */
  disabledAreas?: ReadArea[];
}
export interface GrantEnvelope { serialized: string; siwe: string; signature: string }

/** `none`: nothing stored. `off`: the owner has not turned this area on. `ended`: the grant expired. */
export type ReadRefusal = "none" | "off" | "ended" | "rejected" | "unavailable";
export class ReadGrantRefused extends Error {
  constructor(readonly code: ReadRefusal, readonly auditOutcome?: StandingReadPolicyRefusal, options?: { cause?: unknown }) {
    super(`trustbot_read_${code}`, options);
    this.name = "ReadGrantRefused";
  }
}
/** The grant the owner sent does not match what turning the area on needs. */
export class ReadGrantInvalid extends Error {
  constructor(readonly code: string) { super(`trustbot_read_grant_${code}`); this.name = "ReadGrantInvalid"; }
}

interface StoredReads extends GrantEnvelope {
  v: 1;
  areas: ReadArea[];
  /** Primary areas explicitly turned off by the owner. Retained even when `areas` is empty. */
  disabledAreas?: ReadArea[];
  /** Kept even when all read areas are off. Missing in records created before per-chat settings. */
  deniedChatIds?: string[];
  /** Verified session renewal from the authenticated bearer when the grant was stored. */
  renewal?: SessionRenewal;
  cid: string;
  expiresAt: number;
  mintedAt?: number;
  replacedGrantCid?: string;
}
interface ReadGrantRecord { record: StoredReads; etag: string }
type WriteCondition = { ifMatch: string } | { ifNoneMatch: "*" };

/** The backend store supplies an ETag for conditional writes. In-memory stores may supply just the sealed value. */
export interface ReadGrantStore {
  get(key: string): Promise<string | { value: string; etag: string } | undefined>;
  put(key: string, value: string, condition: WriteCondition): Promise<boolean | void>;
  delete(key: string, condition: { ifMatch: string }): Promise<boolean | void>;
}

export interface TrustBotReadGrantsOptions {
  /** Signed in as TrustBot's read identity, and used for nothing else. */
  reader: Pick<TinyCloudNode, "did" | "useDelegation" | "computeDelegationCid"> & Partial<Pick<TinyCloudNode, "resolveRegisteredDelegationHost">>;
  store: ReadGrantStore;
  /** The configured TinyCloud node. */
  host: string;
  /** Secret the storage key is derived from. */
  sealSecret: Uint8Array;
  /** Storage namespace for the configured reader. */
  keyPrefix?: string;
  now?: () => number;
  standing?: StandingReadRuntime;
  /** Checks a grant; the default is the signed verifier in delegation-verify.ts. */
  verify?: typeof verifyTranscriptWriterGrant;
  /** Activates a checked grant at the node; the default is activateVerifiedDelegation. */
  activate?: (verified: VerifiedTranscriptWriter) => Promise<ReadAccess>;
  /** Areas this instance holds. Telegram has its own instance and record, so the default leaves it out. */
  areas?: readonly ReadArea[];
  /** Maximum grant lifetime for this instance. Defaults to 90 days for primary areas and 30 days for Telegram. */
  maxLifetimeMs?: number;
}

function checkAddress(address: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new ReadGrantRefused("none");
  return address.toLowerCase();
}

function isStored(value: unknown): value is StoredReads {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return v.v === 1 && Array.isArray(v.areas) && v.areas.every(isReadArea)
    && (v.disabledAreas === undefined || (Array.isArray(v.disabledAreas) && v.disabledAreas.every(area => isReadArea(area) && area !== "telegram")))
    && (v.deniedChatIds === undefined || (Array.isArray(v.deniedChatIds)
      && v.deniedChatIds.every(id => typeof id === "string" && id.length > 0 && id.length <= 128)))
    && (v.renewal === undefined || isSessionRenewal(v.renewal))
    && typeof v.cid === "string" && typeof v.expiresAt === "number" && Number.isFinite(v.expiresAt)
    && typeof v.serialized === "string" && typeof v.siwe === "string" && typeof v.signature === "string";
}

/**
 * The activations an area needs: one for the whole area, or one per resource when it names more than one SQL
 * database, since one activation takes at most one.
 */
function activationPaths(area: ReadArea): (string | undefined)[] {
  const resources = READ_AREAS[area] as readonly ReadResource[];
  return resources.filter(entry => entry.service === "sql").length <= 1 ? [undefined] : resources.map(entry => entry.path);
}

export class TrustBotReadGrants {
  readonly #reader: TrustBotReadGrantsOptions["reader"];
  readonly #store: ReadGrantStore;
  readonly #host: string;
  readonly #key: Buffer;
  readonly #keyPrefix: string;
  readonly #now: () => number;
  readonly #standing?: StandingReadRuntime;
  readonly #verify: typeof verifyTranscriptWriterGrant;
  readonly #activate: (verified: VerifiedTranscriptWriter) => Promise<ReadAccess>;
  readonly #activations = new Map<string, { access: ReadAccess; until: number }>();
  readonly #areas: readonly ReadArea[];
  readonly #maxLifetimeMs: number;
  readonly #tracksDisabledAreas: boolean;

  constructor(options: TrustBotReadGrantsOptions) {
    this.#reader = options.reader;
    this.#store = options.store;
    this.#host = options.host;
    // Derive our own buffer here so the caller can clear sealSecret as soon as construction returns.
    this.#key = Buffer.from(hkdfSync("sha256", options.sealSecret, Buffer.alloc(0), "tinychat.trustbot-reads.grants/v1", 32));
    this.#keyPrefix = options.keyPrefix ?? TRUSTBOT_READ_GRANT_KEY_PREFIX;
    this.#now = options.now ?? Date.now;
    this.#standing = options.standing;
    this.#areas = options.areas ?? READ_AREA_NAMES.filter(area => area !== "telegram");
    this.#tracksDisabledAreas = !this.#areas.includes("telegram");
    this.#maxLifetimeMs = options.maxLifetimeMs ?? (this.#areas.includes("telegram") ? TELEGRAM_READ_GRANT_MAX_MS : PRIMARY_READ_GRANT_MAX_MS);
    this.#verify = options.verify ?? verifyTranscriptWriterGrant;
    this.#activate = options.activate ?? (verified => activateVerifiedDelegation(this.#reader as TinyCloudNode, verified, { host: this.#host }));
  }

  /** The DID the owner delegates to. */
  get serviceDid(): string {
    return this.#reader.did;
  }

  /** Each area's state for this owner, and when the grant ends. */
  async status(address: string): Promise<ReadStatus> {
    return this.#status((await this.#load(checkAddress(address)))?.record);
  }

  /** One sealed-record read keeps the area switches and chat exclusions in the same snapshot. */
  async readStatus(address: string): Promise<ReadStatus & { deniedChatIds: Set<string> }> {
    const stored = (await this.#load(checkAddress(address)))?.record;
    return { ...this.#status(stored), deniedChatIds: new Set(stored?.deniedChatIds ?? []) };
  }

  /** Authoritative per-chat settings, loaded afresh for each read; corrupt records fail closed. */
  async deniedChatIds(address: string): Promise<Set<string>> {
    return new Set((await this.#load(checkAddress(address)))?.record.deniedChatIds ?? []);
  }

  async setChatDenied(address: string, chat: string, denied: boolean): Promise<Set<string>> {
    const owner = checkAddress(address);
    if (typeof chat !== "string" || chat.length === 0 || chat.length > 128 || typeof denied !== "boolean") throw new ReadGrantInvalid("invalid_chat");
    for (let attempt = 0; attempt < 3; attempt++) {
      const stored = await this.#load(owner);
      const ids = new Set(stored?.record.deniedChatIds ?? []);
      if (denied) ids.add(chat); else ids.delete(chat);
      if (!stored && ids.size === 0) return ids;
      // With no grant yet, retain only off settings and an empty envelope; access refuses the empty areas.
      const next: StoredReads = { ...(stored?.record ?? {
        v: 1, areas: [], cid: "", expiresAt: 0, serialized: "", siwe: "", signature: "",
      }), deniedChatIds: [...ids] };
      if (await this.#save(owner, next, stored?.etag) !== false) return ids;
    }
    throw new ReadGrantInvalid("changed");
  }

  async renewalStatus(address: string): Promise<ReadStatus & { renewAfter: number | null; replacedGrantCid: string | null }> {
    const stored = (await this.#load(checkAddress(address)))?.record;
    const active = stored && stored.areas.length > 0 ? stored : undefined;
    // Existing records predate mintedAt. The instance lifetime cap gives a consistent fallback bound.
    const lifetime = active?.mintedAt === undefined ? this.#maxLifetimeMs : active.expiresAt - active.mintedAt;
    const renewAfter = active ? active.expiresAt - lifetime / 2 : null;
    return { ...this.#status(stored), renewAfter, replacedGrantCid: stored?.replacedGrantCid ?? null };
  }

  /** Clear only the pending revoke the owner acknowledged, without overwriting a concurrent replacement. */
  async acknowledgeRevokedGrant(address: string, cid: string): Promise<void> {
    const owner = checkAddress(address);
    for (let attempt = 0; attempt < 3; attempt++) {
      const stored = await this.#load(owner);
      if (!stored || stored.record.replacedGrantCid !== cid) return;
      delete stored.record.replacedGrantCid;
      if (await this.#save(owner, stored.record, stored.etag) !== false) return;
    }
    throw new ReadGrantInvalid("changed");
  }

  #areaSelected(stored: StoredReads | undefined, area: ReadArea): boolean {
    return this.#areas.includes(area) && stored?.areas.includes(area) === true;
  }

  #status(stored: StoredReads | undefined): ReadStatus {
    const disabledAreas = this.#tracksDisabledAreas
      ? this.#areas.filter(area => area !== "telegram" && stored?.disabledAreas?.includes(area) === true)
      : undefined;
    const active = stored && stored.areas.length > 0 ? stored : undefined;
    const ended = active !== undefined && active.expiresAt <= this.#now();
    const areas = Object.fromEntries(this.#areas.map(area => [
      area, !this.#areaSelected(stored, area) ? "off" : ended ? "ended" : "on",
    ])) as Partial<Record<ReadArea, AreaState>>;
    return {
      expiresAt: active ? active.expiresAt : null,
      grantCid: active ? active.cid : null,
      areas,
      ...(disabledAreas && disabledAreas.length > 0 ? { disabledAreas } : {}),
    };
  }

  /**
   * Turns `area` on with a grant the owner signed for it and every area that is on. The grant is checked, then
   * activated once so the node confirms the owner's authority, then stored in place of any earlier one. The owner's
   * browser revokes the grant it replaces.
   */
  async enable(address: string, area: ReadArea, envelope: GrantEnvelope, renewal?: SessionRenewal): Promise<ReadStatus> {
    if (!this.#areas.includes(area)) throw new ReadGrantInvalid("area");
    return this.enableAreas(address, [area], envelope, renewal);
  }

  /**
   * Turns one or more managed areas on in a single round-trip with one combined delegation covering those areas plus
   * any currently active areas. Clears newly enabled areas from `disabledAreas`.
   */
  async enableAreas(address: string, requested: readonly ReadArea[], envelope: GrantEnvelope, renewal?: SessionRenewal): Promise<ReadStatus> {
    const owner = checkAddress(address);
    const unique = [...new Set(requested)];
    if (unique.length === 0 || unique.some(area => !this.#areas.includes(area))) throw new ReadGrantInvalid("area");
    const now = this.#now();
    const previous = await this.#load(owner);
    const kept = previous && previous.record.expiresAt > now ? previous.record.areas : [];
    const areas = this.#areas.filter(name => unique.includes(name) || kept.includes(name));
    return this.#replace(owner, envelope, { areas, activateAreas: unique, now, previous, renewal });
  }

  /** Replaces the current grant for exactly the areas the owner has left enabled. */
  async renew(address: string, cid: string, envelope: GrantEnvelope, renewal?: SessionRenewal): Promise<ReadStatus> {
    const owner = checkAddress(address);
    const previous = await this.#load(owner);
    if (!previous || previous.record.cid !== cid || previous.record.areas.length === 0) throw new ReadGrantInvalid("changed");
    const areas = previous.record.areas;
    return this.#replace(owner, envelope, { areas, activateAreas: areas, now: this.#now(), previous, renewing: true, renewal });
  }

  async #replace(owner: string, envelope: GrantEnvelope, options: {
    areas: ReadArea[]; activateAreas: ReadArea[]; now: number; previous?: ReadGrantRecord; renewing?: boolean; renewal?: SessionRenewal;
  }): Promise<ReadStatus> {
    const { areas, activateAreas, now, previous, renewing, renewal } = options;
    const verified = await this.#check(owner, envelope, areas, now, renewal);
    if (!verified.ok) throw new ReadGrantInvalid(verified.code);
    const expiresAt = verified.verified.expiresAt.getTime();
    const maxExpiry = now + this.#maxLifetimeMs + (renewing ? 0 : CLOCK_SLACK_MS);
    if (expiresAt > maxExpiry) throw new ReadGrantInvalid("expiry_too_long");
    if (renewing && previous && expiresAt <= previous.record.expiresAt) throw new ReadGrantInvalid("expiry_not_extended");
    try {
      for (const area of activateAreas) {
        for (const path of activationPaths(area)) await this.#activate(this.#only(verified.verified, area, path));
      }
    } catch (error) {
      throw new ReadGrantInvalid(error instanceof DelegationActivationError && error.status < 500 ? "rejected" : "unavailable");
    }
    const cid = verified.verified.cid;
    const disabledAreas = this.#tracksDisabledAreas
      ? (previous?.record.disabledAreas ?? []).filter(area => !areas.includes(area) && area !== "telegram")
      : undefined;
    const record: StoredReads = {
      v: 1, areas, cid, expiresAt, mintedAt: now, ...envelope,
      deniedChatIds: previous?.record.deniedChatIds ?? [],
      ...(disabledAreas && disabledAreas.length > 0 ? { disabledAreas } : {}),
      ...(renewal ? { renewal } : {}),
    };
    // A retained off-only record has no active grant left for the owner to revoke.
    if (previous?.record.cid && previous.record.areas.length > 0) {
      record.replacedGrantCid = previous.record.cid === cid ? previous.record.replacedGrantCid : previous.record.cid;
    }
    if (await this.#save(owner, record, previous?.etag) === false) throw new ReadGrantInvalid("changed");
    this.#activations.clear();
    return this.#status(record);
  }

  /**
   * Turns `area` off. For primary areas, records `area` in `disabledAreas` so default provisioning respects the
   * owner's opt-out even when all areas are off (wiping the grant envelope once no active area remains).
   */
  async disable(address: string, area: ReadArea): Promise<ReadStatus> {
    if (!this.#areas.includes(area)) throw new ReadGrantInvalid("area");
    const owner = checkAddress(address);
    for (let attempt = 0; attempt < 3; attempt++) {
      const stored = await this.#load(owner);
      const currentDisabled = stored?.record.disabledAreas ?? [];
      const nextDisabled = this.#tracksDisabledAreas
        ? this.#areas.filter(name => name !== "telegram" && (name === area || currentDisabled.includes(name)))
        : [];
      const hadArea = stored?.record.areas.includes(area) === true;
      const addedDisabled = this.#tracksDisabledAreas && !currentDisabled.includes(area);
      if (!hadArea && !addedDisabled) return this.#status(stored?.record);
      const areas = (stored?.record.areas ?? []).filter(name => name !== area);
      const deniedChatIds = stored?.record.deniedChatIds ?? [];
      const retained = areas.length > 0 || deniedChatIds.length > 0 || nextDisabled.length > 0;
      const base: StoredReads = areas.length > 0 && stored
        ? { ...stored.record, areas }
        : { v: 1, areas: [], cid: "", expiresAt: 0, serialized: "", siwe: "", signature: "", deniedChatIds };
      const next: StoredReads = nextDisabled.length > 0 ? { ...base, disabledAreas: nextDisabled } : base;
      if (nextDisabled.length === 0) delete next.disabledAreas;
      const written = retained
        ? await this.#save(owner, next, stored?.etag)
        : stored ? await this.#store.delete(this.#keyFor(owner), { ifMatch: stored.etag }) : true;
      if (written === false) continue;
      this.#activations.clear();
      return this.#status(retained ? next : undefined);
    }
    throw new ReadGrantInvalid("changed");
  }

  /** Recheck the area's setting before returning an in-flight result, without activating a grant. */
  async assertAreaSelected(address: string, area: ReadArea): Promise<void> {
    await this.#loadSelected(checkAddress(address), area);
  }

  /** Recheck the chat area and its exclusions in the same saved snapshot. */
  async selectedChatDenials(address: string): Promise<ReadonlySet<string>> {
    const stored = await this.#loadSelected(checkAddress(address), "feed_chats");
    return new Set(stored.deniedChatIds);
  }

  async #loadSelected(owner: string, area: ReadArea): Promise<StoredReads> {
    let stored: StoredReads | undefined;
    try { stored = (await this.#load(owner))?.record; } catch (cause) { throw new ReadGrantRefused("unavailable", undefined, { cause }); }
    if (!stored || !this.#areaSelected(stored, area)) throw new ReadGrantRefused("off", stored ? undefined : "no_grant");
    return stored;
  }

  /**
   * Access to one selected area's resources through a valid standing or finite grant. `path`
   * narrows the access to that one resource of the area; an area with more than one SQL database needs it.
   */
  async access(address: string, area: ReadArea, path?: string): Promise<ReadAccess> {
    if (path === undefined ? activationPaths(area)[0] !== undefined : !(READ_AREAS[area] as readonly ReadResource[]).some(entry => entry.path === path)) {
      throw new Error("trustbot_read_path_invalid");
    }
    const owner = checkAddress(address);
    const stored = await this.#loadSelected(owner, area);
    let auditOutcome: StandingReadPolicyRefusal | undefined;
    const standing = await this.#standing?.access(owner, area, path, outcome => { auditOutcome = outcome; });
    if (standing?.state === "active") return standing.access;
    const now = this.#now();
    if (stored.expiresAt <= now) throw new ReadGrantRefused("ended", auditOutcome === "no_grant" ? undefined : auditOutcome);
    const verified = await this.#check(owner, stored, stored.areas, now, stored.renewal);
    if (!verified.ok) throw new ReadGrantRefused(verified.code === "expired" || verified.code === "session_expired" ? "ended" : "rejected");
    const cacheKey = `${owner}\n${verified.verified.cid}\n${area}\n${path ?? ""}`;
    const cached = this.#activations.get(cacheKey);
    if (cached && cached.until > now) return cached.access;
    try {
      const access = await this.#activate(this.#only(verified.verified, area, path));
      this.#activations.set(cacheKey, { access, until: Math.min(now + ACTIVATION_REUSE_MS, verified.verified.expiresAt.getTime()) });
      return access;
    } catch (error) {
      throw new ReadGrantRefused(error instanceof DelegationActivationError && error.status < 500 ? "rejected" : "unavailable", undefined, { cause: error });
    }
  }

  /** A failed read may mean the node refused the activation: the next read activates again. */
  forgetActivation(address: string): void {
    const owner = address.toLowerCase();
    for (const key of this.#activations.keys()) if (key.startsWith(`${owner}\n`)) this.#activations.delete(key);
  }

  /** TC-4416: the key the owner's sealed record is stored under. The account erase reads it back by this key (the manifest has no `list` here). */
  recordKey(address: string): string {
    return this.#keyFor(address.toLowerCase());
  }

  /** TC-4416: removes the owner's record whatever it holds, and drops what was activated from it. A missing record is already erased. */
  async erase(address: string): Promise<void> {
    const owner = address.toLowerCase();
    const key = this.#keyFor(owner);
    for (let attempt = 0; attempt < 3; attempt++) {
      const stored = await this.#store.get(key);
      if (stored === undefined) {
        this.forgetActivation(owner);
        return;
      }
      await this.#store.delete(key, { ifMatch: typeof stored === "string" ? "" : stored.etag });
    }
    throw new ReadGrantInvalid("erase_changed");
  }

  #check(owner: string, envelope: GrantEnvelope, areas: readonly ReadArea[], now: number, renewal?: SessionRenewal) {
    return this.#verify({
      serialized: envelope.serialized, siwe: envelope.siwe, signature: envelope.signature, address: owner,
      backendDid: this.#reader.did, configuredHost: this.#host, now, policy: "trustbot-read", expected: areaResources(areas),
      ...(renewal ? { renewal } : {}),
    }, grantDependencies(this.#reader));
  }

  /** The checked grant, narrowed to the resources one area reads, or to one of them when `path` is given. */
  #only(verified: VerifiedTranscriptWriter, area: ReadArea, path?: string): VerifiedTranscriptWriter {
    const wanted = (READ_AREAS[area] as readonly ReadResource[]).filter(entry => path === undefined || entry.path === path);
    const resources = verified.resources
      .filter(resource => wanted.some(entry => entry.service === resource.service && entry.path === resource.path))
      .map(resource => ({ ...resource, actions: resource.actions.filter(action => wanted.some(entry =>
        entry.service === resource.service && entry.path === resource.path && entry.actions.includes(action))) }));
    return { ...verified, resources };
  }

  #keyFor(owner: string): string {
    return `${this.#keyPrefix}${owner}`;
  }

  async #load(owner: string): Promise<ReadGrantRecord | undefined> {
    const key = this.#keyFor(owner);
    const stored = await this.#store.get(key);
    if (stored === undefined) return undefined;
    const { value: sealed, etag } = typeof stored === "string" ? { value: stored, etag: "" } : stored;
    const bytes = Buffer.from(sealed, "base64");
    const decipher = createDecipheriv("aes-256-gcm", this.#key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(key));
    decipher.setAuthTag(bytes.subarray(-16));
    const value: unknown = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString());
    if (!isStored(value)) throw new Error("trustbot_read_record_invalid");
    return { record: value, etag };
  }

  async #save(owner: string, record: StoredReads, etag?: string): Promise<boolean | void> {
    const key = this.#keyFor(owner);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(Buffer.from(key));
    const sealed = Buffer.concat([nonce, cipher.update(JSON.stringify(record)), cipher.final(), cipher.getAuthTag()]);
    return this.#store.put(key, sealed.toString("base64"), etag === undefined ? { ifNoneMatch: "*" } : { ifMatch: etag });
  }
}
