// Gateway-only sealed peer state. Public records never contain portable delegations or pending authority.
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { lockStateDir } from "../state-lock";
import type { CourierLibraryStore, PairedPeer, PairPending } from "./lib-adapter";
import { isRecord } from "../guards";
import { sealedGrantStore } from "../secret-store";
import { courierHost } from "./host";

export interface CourierPeer {
  handle: string;
  peerDid: string;
  status: "paired" | "expired";
  pairedAt: number;
  delegationExpiresAt: number;
}
export interface CourierPeerStore {
  list(owner: string): Promise<CourierPeer[]>;
  put(owner: string, peer: CourierPeer): Promise<void>;
  remove(owner: string, handle: string): Promise<void>;
  getRuntime(owner: string, handle: string): Promise<PairedPeer | undefined>;
  listRuntime(owner: string): Promise<PairedPeer[]>;
  putRuntime(owner: string, peer: PairedPeer, pairedAt: number): Promise<void>;
  renewRuntime(owner: string, expected: PairedPeer, successor: PairedPeer): Promise<boolean>;
  listPending(owner: string): Promise<PendingPairing[]>;
  getPending(owner: string, handle: string): Promise<PendingPairing | undefined>;
  putPending(owner: string, pending: PendingPairing): Promise<void>;
  finalizePending(owner: string, expected: PendingPairing, peer: PairedPeer): Promise<boolean>;
  retire(owner: string, handle: string): Promise<void>;
  /** Seals an SDK-side attempt that has no local row (e.g. a pending grant that never activated) for cleanup retries. */
  retireReference(owner: string, peer: RetiredCourierPeer): Promise<void>;
  listRetired(owner: string): Promise<RetiredCourierPeer[]>;
  clearRetired(owner: string, handle: string): Promise<void>;
  transaction: CourierLibraryStore["transaction"];
  /** The SDK's opaque records for this owner and Courier identity, read under the same per-owner mutex. */
  sdkRecords(owner: string, courierDid: string): Promise<Array<{ handle: string; record: Record<string, unknown> }>>;
  /**
   * What the gateway has to look after for this owner: `rows` when a peer is paired and unexpired, a pairing is pending
   * or a revocation is due; `records` when only the SDK's own records remain; nothing otherwise. Reads no file.
   */
  upkeep(owner: string): "rows" | "records" | undefined;
  /**
   * Account erase: every row and every SDK record of the owner, with no call to the owner's space. Nothing is revoked
   * here, so the delegations already signed run to their expiry.
   */
  eraseOwner(owner: string): Promise<void>;
  /** Releases the state-dir writer lock. */
  close(): void;
}
export interface PendingPairing { pending: PairPending; artifactA: string; startedAt: number }
/** Cleanup target: a retired paired peer, or a retired pending row (signed B, no verified C and so no proof). */
export type RetiredCourierPeer = Pick<PairedPeer, "handle" | "peerDid" | "delegation">;
export const COURIER_HANDLE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DID = /^did:key:z[1-9A-HJ-NP-Za-km-z]{1,128}$/;
const OWNER = /^did:pkh:eip155:1:0x[a-fA-F0-9]{40}$/;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const time = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const artifact = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 64 * 1024;

function syncDir(path: string) {
  const handle = openSync(path, "r");
  try { fsyncSync(handle); } finally { closeSync(handle); }
}

/** The owner a sealed SDK record belongs to: its binding names the owner first. */
function boundOwner(record: unknown): string | undefined {
  if (!isRecord(record) || typeof record.binding !== "string") return undefined;
  try {
    const binding: unknown = JSON.parse(record.binding);
    return Array.isArray(binding) && typeof binding[0] === "string" ? binding[0] : undefined;
  } catch { return undefined; }
}

/**
 * Removes an owner's peer state from the state directory: the owner's sealed rows, and every tenant directory of SDK
 * records bound to the owner (whatever Courier identity they name). A record that does not open with this key cannot be
 * told apart from another owner's and stays. Calls nothing outside this directory.
 */
export function erasePeerFiles(dir: string, owner: string, sealKey: Uint8Array): void {
  const lower = owner.toLowerCase();
  if (!OWNER.test(lower)) throw new Error("invalid_courier_owner");
  const drop = (path: string) => {
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    rmSync(path, { recursive: true, force: true });
    syncDir(dirname(path));
  };
  drop(join(dir, hash(lower)));
  const sdkRoot = join(dir, "sdk");
  if (!existsSync(sdkRoot)) return;
  for (const tenant of readdirSync(sdkRoot)) {
    const tenantDir = join(sdkRoot, tenant);
    if (!lstatSync(tenantDir).isDirectory()) continue;
    if (sealedGrantStore(tenantDir, sealKey).load().some(entry => boundOwner(entry.record) === lower)) drop(tenantDir);
  }
}

export function isCourierPeer(value: unknown): value is CourierPeer {
  return isRecord(value) && typeof value.handle === "string" && COURIER_HANDLE.test(value.handle)
    && typeof value.peerDid === "string" && DID.test(value.peerDid) && (value.status === "paired" || value.status === "expired")
    && time(value.pairedAt) && time(value.delegationExpiresAt) && value.delegationExpiresAt > value.pairedAt;
}
function isRuntime(value: unknown): value is PairedPeer {
  return isRecord(value) && typeof value.handle === "string" && COURIER_HANDLE.test(value.handle)
    && typeof value.peerDid === "string" && DID.test(value.peerDid)
    && time(value.delegationExpiresAt) && isRecord(value.delegation);
}
function isPending(value: unknown): value is PendingPairing {
  if (!isRecord(value) || !isRecord(value.pending) || !artifact(value.artifactA) || !time(value.startedAt)) return false;
  const pending = value.pending;
  return typeof pending.handle === "string" && COURIER_HANDLE.test(pending.handle)
    && typeof pending.peerDid === "string" && DID.test(pending.peerDid) && artifact(pending.artifactB)
    && typeof pending.pairingId === "string" && pending.pairingId.length > 0 && pending.pairingId.length <= 128
    && time(pending.createdAt) && pending.createdAt === value.startedAt
    && time(pending.expiresAt) && pending.expiresAt > value.startedAt
    && pending.expiresAt <= value.startedAt + 15 * 60_000;
}

function isRetiredReference(value: unknown): value is RetiredCourierPeer {
  if (!isRecord(value) || !isRecord(value.delegation) || !isRecord(value.delegation.pending)) return false;
  const ref = value.delegation.pending;
  return typeof value.handle === "string" && COURIER_HANDLE.test(value.handle) && typeof value.peerDid === "string" && DID.test(value.peerDid)
    && ref.handle === value.handle && ref.peerDid === value.peerDid
    && typeof ref.pairingId === "string" && ref.pairingId.length > 0 && ref.pairingId.length <= 128;
}

interface PeerRecord { v: 1; handle: string; peer?: CourierPeer; runtime?: PairedPeer; pending?: PendingPairing; cleanup?: RetiredCourierPeer; retired?: boolean; used?: Array<{ cid: string; expiresAt: number }> }

export function createCourierPeerStore(dir: string, sealKey: Uint8Array, now: () => number = Date.now): CourierPeerStore {
  if (sealKey.length !== 32) throw new Error("invalid_courier_seal_key");
  let lock: number | undefined = lockStateDir(dir, "courier_state_locked");
  const sdkQueues = new Map<string, Promise<void>>();
  function records(owner: string) {
    if (!OWNER.test(owner)) throw new Error("invalid_courier_owner");
    const ownerId = hash(owner.toLowerCase());
    return { ownerId, store: sealedGrantStore(join(dir, ownerId), sealKey) };
  }
  // Every sealed peer file must read back. Skipping one would forget used CIDs or a pending revocation, so any
  // unreadable, foreign or malformed record fails the whole owner closed instead.
  function ownerEntries(ownerId: string): PeerRecord[] {
    const ownerDir = join(dir, ownerId);
    const loaded = sealedGrantStore(ownerDir, sealKey).load();
    const files = existsSync(ownerDir) ? readdirSync(ownerDir).filter(name => name.endsWith(".json")) : [];
    if (files.length !== loaded.length) throw new Error("courier_state_invalid");
    return loaded.map(entry => {
      const value = entry.record;
      if (entry.botId !== ownerId || !isRecord(value) || value.v !== 1
        || typeof value.handle !== "string" || !COURIER_HANDLE.test(value.handle) || entry.id !== hash(value.handle)
        || (value.peer !== undefined && (!isCourierPeer(value.peer) || value.peer.handle !== value.handle))
        || (value.runtime !== undefined && (!isRuntime(value.runtime) || value.runtime.handle !== value.handle))
        || (value.pending !== undefined && (!isPending(value.pending) || value.pending.pending.handle !== value.handle))
        || (value.cleanup !== undefined && (!isRetiredReference(value.cleanup) || value.cleanup.handle !== value.handle || value.retired !== true))
        || (value.retired !== undefined && typeof value.retired !== "boolean")
        || (!value.peer && !value.runtime && !value.pending && !value.cleanup && !value.used)
        || (value.used !== undefined && (!Array.isArray(value.used) || !value.used.every(item =>
          isRecord(item) && typeof item.cid === "string" && item.cid.length > 0 && item.cid.length <= 256 && time(item.expiresAt))))) {
        throw new Error("courier_state_invalid");
      }
      return value as unknown as PeerRecord;
    });
  }
  function entries(owner: string): PeerRecord[] { return ownerEntries(records(owner).ownerId); }
  // Until when each owner's rows need the gateway (Infinity: a pending pairing or a due revocation), and whose SDK
  // records exist. Both follow every write, so owners with nothing to do cost no file read.
  const rowsUntil = new Map<string, number>();
  const sdkTenants = new Map<string, Set<string>>();
  function trackRows(ownerId: string) {
    const until = Math.max(0, ...ownerEntries(ownerId).map(entry =>
      entry.pending || (entry.retired && (entry.runtime || entry.cleanup)) ? Infinity : entry.runtime?.delegationExpiresAt ?? 0));
    if (until) rowsUntil.set(ownerId, until); else rowsUntil.delete(ownerId);
  }
  function trackTenant(ownerId: string, tenant: string, present: boolean) {
    const tenants = sdkTenants.get(ownerId) ?? new Set<string>();
    if (present) tenants.add(tenant); else tenants.delete(tenant);
    if (tenants.size) sdkTenants.set(ownerId, tenants); else sdkTenants.delete(ownerId);
  }
  try {
    // Refuse to start on damaged state rather than serve with cleanup duty or used CIDs missing.
    for (const name of readdirSync(dir)) if (/^[0-9a-f]{64}$/.test(name)) trackRows(name);
    const sdkRoot = join(dir, "sdk");
    for (const tenant of existsSync(sdkRoot) ? readdirSync(sdkRoot) : []) {
      if (!lstatSync(join(sdkRoot, tenant)).isDirectory()) continue;
      for (const entry of sealedGrantStore(join(sdkRoot, tenant), sealKey).load()) {
        const owner = boundOwner(entry.record);
        if (owner) trackTenant(hash(owner), tenant, true);
      }
    }
  } catch (error) {
    closeSync(lock);
    lock = undefined;
    throw error;
  }
  function writable() { if (lock === undefined) throw new Error("courier_state_closed"); }
  // A save is durable once it resolves: the sealed store fsyncs the file and its directory, and a directory created
  // for the first record is itself made durable in its parents.
  const durableDirs = new Set<string>();
  const stateRoot = resolve(dir);
  function durableDir(path: string) {
    const target = resolve(path);
    if (durableDirs.has(target)) return;
    if (!existsSync(target)) {
      mkdirSync(target, { recursive: true, mode: 0o700 });
      // Stops at the state dir, or at the filesystem root for a path outside it.
      for (let at = target; at !== stateRoot && dirname(at) !== at; at = dirname(at)) syncDir(dirname(at));
    }
    durableDirs.add(target);
  }
  function save(owner: string, record: PeerRecord) {
    writable();
    const { ownerId, store } = records(owner);
    const used = record.used ?? entries(owner).find(entry => entry.handle === record.handle)?.used;
    durableDir(join(dir, ownerId));
    store.save(hash(record.handle), ownerId, { ...record, ...(used ? { used: used.filter(item => item.expiresAt > now()) } : {}) });
    trackRows(ownerId);
  }
  function drop(owner: string, handle: string) {
    writable();
    const { ownerId, store } = records(owner);
    store.remove(hash(handle));
    trackRows(ownerId);
  }
  /** The SDK store contract's mutex: one queue per owner, and one process per state dir (the flock above). */
  async function sdkSerial<T>(owner: string, run: () => Promise<T>): Promise<T> {
    const previous = sdkQueues.get(owner) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(run);
    const settled = next.then(() => {}, () => {});
    sdkQueues.set(owner, settled);
    try { return await next; } finally { if (sdkQueues.get(owner) === settled) sdkQueues.delete(owner); }
  }
  function tenantOf(owner: string, courierDid: string, spaceId: string, host: string) {
    const binding = JSON.stringify([owner, courierDid, spaceId.toLowerCase(), host]);
    const tenant = hash(binding);
    const sdkDir = join(dir, "sdk", tenant);
    return { binding, tenant, sdkDir, sdkStore: sealedGrantStore(sdkDir, sealKey) };
  }
  function sdkValue(entry: { id: string; botId: string; record?: unknown }, tenant: string, binding: string) {
    const value = entry.record;
    if (entry.botId !== tenant || !isRecord(value) || value.v !== 1 || value.binding !== binding || typeof value.handle !== "string"
      || !COURIER_HANDLE.test(value.handle) || entry.id !== hash(value.handle) || !isRecord(value.record)) throw new Error("invalid_courier_sdk_seal");
    return { handle: value.handle, record: value.record };
  }
  return {
    upkeep(owner) {
      const ownerId = hash(owner.toLowerCase());
      if ((rowsUntil.get(ownerId) ?? 0) > now()) return "rows";
      return sdkTenants.has(ownerId) ? "records" : undefined;
    },
    async eraseOwner(owner) {
      writable();
      const lower = owner.toLowerCase();
      await sdkSerial(lower, async () => {
        erasePeerFiles(dir, lower, sealKey);
        // A removed directory must be created and synced again by the next save.
        durableDirs.clear();
        rowsUntil.delete(hash(lower));
        sdkTenants.delete(hash(lower));
      });
    },
    close() {
      if (lock === undefined) return;
      closeSync(lock);
      lock = undefined;
    },
    async transaction(scope, operation) {
      const owner = scope.ownerDid.toLowerCase();
      if (!OWNER.test(owner) || !DID.test(scope.courierDid) || scope.host !== courierHost()
        || scope.spaceId.toLowerCase() !== `tinycloud:${owner.slice(4)}:agents`) throw new Error("invalid_courier_scope");
      const { binding, tenant, sdkDir, sdkStore } = tenantOf(owner, scope.courierDid, scope.spaceId, scope.host);
      return sdkSerial(owner, async () => {
        let open = true;
        const checkedId = (handle: string) => {
          if (!open || !COURIER_HANDLE.test(handle) || handle === "__proto__") throw new Error("invalid_courier_transaction");
          return hash(handle);
        };
        try {
          return await operation({
            async get(handle) {
              const id = checkedId(handle);
              const entry = sdkStore.load().find(value => value.id === id);
              if (!entry && !existsSync(join(sdkDir, `${id}.json`))) return undefined;
              const value = entry ? sdkValue(entry, tenant, binding) : undefined;
              if (value?.handle !== handle) throw new Error("invalid_courier_sdk_seal");
              // SDK state is opaque here; the SDK validates its record, scope and signatures on every use.
              return value.record;
            },
            async save(handle, record) {
              const id = checkedId(handle);
              writable();
              if (record === undefined) {
                sdkStore.remove(id);
                trackTenant(hash(owner), tenant, sdkStore.load().length > 0);
              } else {
                if (!isRecord(record)) throw new Error("invalid_courier_sdk_record");
                durableDir(sdkDir);
                sdkStore.save(id, tenant, { v: 1, binding, handle, record });
                trackTenant(hash(owner), tenant, true);
              }
            },
          });
        } finally { open = false; }
      });
    },
    async sdkRecords(owner, courierDid) {
      const lower = owner.toLowerCase();
      if (!OWNER.test(lower) || !DID.test(courierDid)) throw new Error("invalid_courier_scope");
      const { binding, tenant, sdkDir, sdkStore } = tenantOf(lower, courierDid, `tinycloud:${lower.slice(4)}:agents`, courierHost());
      return sdkSerial(lower, async () => {
        const loaded = sdkStore.load();
        const files = existsSync(sdkDir) ? readdirSync(sdkDir).filter(name => name.endsWith(".json")) : [];
        if (files.length !== loaded.length) throw new Error("invalid_courier_sdk_seal");
        return loaded.map(entry => sdkValue(entry, tenant, binding));
      });
    },
    async list(owner) {
      return entries(owner).flatMap(entry => !entry.retired && entry.peer
        ? [{ ...entry.peer, status: entry.peer.delegationExpiresAt <= now() ? "expired" as const : "paired" as const }] : []);
    },
    async put(owner, peer) {
      if (!isCourierPeer(peer)) throw new Error("invalid_courier_peer");
      const current = entries(owner).find(entry => entry.handle === peer.handle && !entry.retired);
      save(owner, { v: 1, handle: peer.handle, peer, ...(current?.runtime ? { runtime: current.runtime } : {}) });
    },
    async remove(owner, handle) {
      if (!COURIER_HANDLE.test(handle)) throw new Error("invalid_courier_handle");
      const used = entries(owner).find(entry => entry.handle === handle)?.used?.filter(item => item.expiresAt > now());
      if (used?.length) save(owner, { v: 1, handle, used }); else drop(owner, handle);
    },
    async getRuntime(owner, handle) {
      return entries(owner).find(entry => entry.handle === handle && !entry.retired)?.runtime;
    },
    async listRuntime(owner) { return entries(owner).flatMap(entry => !entry.retired && entry.runtime ? [entry.runtime] : []); },
    async putRuntime(owner, runtime, pairedAt) {
      if (!isRuntime(runtime)) throw new Error("invalid_courier_runtime");
      const peer: CourierPeer = { handle: runtime.handle, peerDid: runtime.peerDid, status: "paired", pairedAt, delegationExpiresAt: runtime.delegationExpiresAt };
      if (!isCourierPeer(peer)) throw new Error("invalid_courier_peer");
      save(owner, { v: 1, handle: peer.handle, runtime, peer });
    },
    async renewRuntime(owner, expected, successor) {
      const current = entries(owner).find(entry => entry.handle === expected.handle && !entry.retired);
      if (!current?.runtime || !current.peer || JSON.stringify(current.runtime) !== JSON.stringify(expected)) return false;
      if (!isRuntime(successor) || successor.handle !== expected.handle || successor.peerDid !== expected.peerDid
        || successor.delegationExpiresAt <= expected.delegationExpiresAt) throw new Error("invalid_courier_successor");
      const peer = { ...current.peer, delegationExpiresAt: successor.delegationExpiresAt };
      save(owner, { v: 1, handle: successor.handle, runtime: successor, peer });
      return true;
    },
    async listPending(owner) { return entries(owner).flatMap(entry => !entry.retired && entry.pending ? [entry.pending] : []); },
    async getPending(owner, handle) {
      return entries(owner).find(entry => entry.handle === handle && !entry.retired)?.pending;
    },
    async putPending(owner, pending) {
      if (!isPending(pending)) throw new Error("invalid_courier_pending");
      save(owner, { v: 1, handle: pending.pending.handle, pending });
    },
    async finalizePending(owner, expected, runtime) {
      const all = entries(owner);
      const current = all.find(entry => entry.handle === expected.pending.handle && !entry.retired);
      if (!current?.pending || JSON.stringify(current.pending) !== JSON.stringify(expected)
        || current.pending.pending.expiresAt <= now()) return false;
      if (!isRuntime(runtime) || runtime.handle !== expected.pending.handle || runtime.peerDid !== expected.pending.peerDid
        || !runtime.proof || typeof runtime.proof.cid !== "string" || !runtime.proof.cid || runtime.proof.cid.length > 256) throw new Error("invalid_courier_proof");
      if (all.some(entry => entry.used?.some(item => item.cid === runtime.proof.cid && item.expiresAt > now()))) return false;
      const peer: CourierPeer = { handle: runtime.handle, peerDid: runtime.peerDid, status: "paired", pairedAt: expected.startedAt, delegationExpiresAt: runtime.delegationExpiresAt };
      if (!isCourierPeer(peer)) throw new Error("invalid_courier_peer");
      // One durable rename consumes the pending row and records the verified CID together with the active peer.
      save(owner, { v: 1, handle: peer.handle, runtime, peer, used: [...(current.used ?? []), { cid: runtime.proof.cid, expiresAt: runtime.delegationExpiresAt }] });
      return true;
    },
    async retire(owner, handle) {
      const current = entries(owner).find(entry => entry.handle === handle);
      if (current) save(owner, { ...current, retired: true });
    },
    async retireReference(owner, peer) {
      if (!isRetiredReference(peer)) throw new Error("invalid_courier_reference");
      // Never overwrite another live or retired attempt: each cleanup target keeps its own exact reference.
      const current = entries(owner).find(entry => entry.handle === peer.handle);
      if (current && (current.runtime || current.pending || current.cleanup)) throw new Error("courier_reference_in_use");
      save(owner, { v: 1, handle: peer.handle, cleanup: peer, retired: true });
    },
    async listRetired(owner) {
      return entries(owner).flatMap((entry): RetiredCourierPeer[] => !entry.retired ? []
        : entry.runtime ? [entry.runtime]
        : entry.pending ? [{ handle: entry.handle, peerDid: entry.pending.pending.peerDid, delegation: { pending: entry.pending.pending } }]
        : entry.cleanup ? [entry.cleanup]
        : []);
    },
    async clearRetired(owner, handle) {
      const current = entries(owner).find(entry => entry.handle === handle && entry.retired);
      if (!current) return;
      const used = current.used?.filter(item => item.expiresAt > now());
      if (used?.length) save(owner, { v: 1, handle, used }); else drop(owner, handle);
    },
  };
}
