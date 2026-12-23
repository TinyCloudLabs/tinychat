/**
 * The device's last-known copy of the account's data (feed, chats, library), so a
 * screen renders from local data at once and the network only refreshes it.
 *
 * IndexedDB schema v2 seals every entry with a non-extractable WebCrypto AES-GCM
 * key and HMAC-SHA256 lookup keys stored per account in the `keys` object store.
 * Deleting an account's seal key immediately crypto-shreds all cached entries for
 * that account on sign-out.
 *
 * Reads never throw: a missing database (private mode, tests without
 * IndexedDB, a blocked open) reads as "no local copy" and the screen loads from
 * the network as before. Writes are best effort for the same reason.
 */

import { LAST_PROJECTION_PREFIX } from "../accountSignOutStorage";
import { nativeProjectionStoreFor, nativeReplicaPlugin, type NativeProjectionStore } from "../replication/nativeReplicaStore";
import {
  ensureSealKey,
  hmacHex,
  isSealedEnvelope,
  loadSealKey,
  sealJsonPayload,
  sha256Hex,
  unsealJsonPayload,
  type SealedJsonEnvelope,
  type WebSealKeyRecord,
} from "./webSeal";

export const LOCAL_CACHE_DB_NAME = "tinycloud-home-local";
export const LOCAL_CACHE_DB_VERSION = 2;
const STORE_NAME = "entries";
const KEYS_STORE = "keys";
const CACHE_AAD = "local-cache:v2";
const BY_BUCKET_INDEX = "byBucket";
const BY_ACCOUNT_INDEX = "byAccount";

interface SealedRow {
  key: string;
  accountMac: string;
  bucket: string;
  savedAt: number;
  payload: SealedJsonEnvelope;
}

interface UnsealedPayload<T> {
  key: string;
  value: T;
}

export interface LocalEntry<T> {
  savedAt: number;
  value: T;
}

let database: Promise<IDBDatabase> | null = null;
let cacheEpoch = 0;
const sealKeys = new Map<string, Promise<WebSealKeyRecord>>();
const pendingOps = new Map<string, Promise<void>>();

function enqueueKeyOp(key: string, fn: () => Promise<void>): Promise<void> {
  const prev = pendingOps.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tracked = next.finally(() => {
    if (pendingOps.get(key) === tracked) pendingOps.delete(key);
  });
  pendingOps.set(key, tracked);
  return tracked;
}

async function waitPendingForKey(key: string): Promise<void> {
  while (pendingOps.has(key)) {
    const active = pendingOps.get(key);
    await active;
  }
}

async function waitPendingForPrefix(prefix: string): Promise<void> {
  for (const [key, active] of [...pendingOps.entries()]) {
    if (key.startsWith(prefix)) await active;
  }
}

async function waitAllPending(): Promise<void> {
  while (pendingOps.size > 0) {
    await Promise.allSettled([...pendingOps.values()]);
  }
}

function open(): Promise<IDBDatabase> {
  if (database) return database;
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("IndexedDB unavailable"));
  const factory = indexedDB;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(LOCAL_CACHE_DB_NAME, LOCAL_CACHE_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(KEYS_STORE)) {
        db.createObjectStore(KEYS_STORE, { keyPath: "id" });
      }
      // Remove any pre-v2 plaintext cache store; tinycloud-home-local is a pure read-through cache.
      if (db.objectStoreNames.contains(STORE_NAME)) {
        db.deleteObjectStore(STORE_NAME);
      }
      const entries = db.createObjectStore(STORE_NAME, { keyPath: "key" });
      entries.createIndex(BY_BUCKET_INDEX, "bucket", { unique: false });
      entries.createIndex(BY_ACCOUNT_INDEX, "accountMac", { unique: false });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        if (database === opening) database = null;
        sealKeys.clear();
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error("Could not open the local copy"));
    request.onblocked = () => reject(new Error("Local copy open blocked"));
  });
  database = opening;
  void opening.catch(() => {
    if (database === opening) database = null;
  });
  return opening;
}

async function openIfExists(): Promise<{ db: IDBDatabase; owned: boolean } | null> {
  if (typeof indexedDB === "undefined") return null;
  if (database) {
    try {
      return { db: await database, owned: false };
    } catch {
      return null;
    }
  }
  const factory = indexedDB;
  let listed = false;
  if (typeof factory.databases === "function") {
    try {
      const list = await factory.databases();
      listed = true;
      if (!list.some((info) => info.name === LOCAL_CACHE_DB_NAME)) return null;
    } catch {
      // Fall through to the open/onupgradeneeded abort probe when databases() throws.
    }
  }
  if (!listed) {
    const exists = await new Promise<boolean>((resolve) => {
      let created = false;
      try {
        const req = factory.open(LOCAL_CACHE_DB_NAME);
        req.onupgradeneeded = () => {
          created = true;
          req.transaction?.abort();
        };
        req.onsuccess = () => {
          req.result.close();
          resolve(!created);
        };
        req.onerror = (event) => {
          if (created) event.preventDefault();
          resolve(false);
        };
        req.onblocked = () => resolve(true);
      } catch {
        resolve(false);
      }
    });
    if (!exists) return null;
  }
  try {
    return { db: await open(), owned: false };
  } catch {
    return null;
  }
}

function normalizeAccount(account: string): string {
  return account.toLowerCase();
}

function normalizeCacheKey(key: string): string {
  const first = key.indexOf("\u0000");
  if (first < 0) return key;
  const rawAccount = key.slice(0, first);
  const account = rawAccount ? normalizeAccount(rawAccount) : "__global__";
  return `${account}${key.slice(first)}`;
}

function parseCacheKey(key: string): { account: string; kind: string; id: string; normalizedKey: string } {
  const first = key.indexOf("\u0000");
  if (first < 0) return { account: "__global__", kind: "", id: key, normalizedKey: key };
  const rawAccount = key.slice(0, first);
  const account = rawAccount ? normalizeAccount(rawAccount) : "__global__";
  const normalizedKey = `${account}${key.slice(first)}`;
  const second = key.indexOf("\u0000", first + 1);
  if (second < 0) return { account, kind: key.slice(first + 1), id: "", normalizedKey };
  return { account, kind: key.slice(first + 1, second), id: key.slice(second + 1), normalizedKey };
}

async function accountKeyId(account: string): Promise<string> {
  return `account:${await sha256Hex(normalizeAccount(account))}`;
}

async function loadExistingAccountKey(db: IDBDatabase, account: string): Promise<{ keyId: string; seal: WebSealKeyRecord | null }> {
  const keyId = await accountKeyId(account);
  const cached = sealKeys.get(keyId);
  if (cached) {
    try {
      return { keyId, seal: await cached };
    } catch {
      sealKeys.delete(keyId);
    }
  }
  const loaded = await loadSealKey(db, KEYS_STORE, keyId);
  if (loaded) sealKeys.set(keyId, Promise.resolve(loaded));
  return { keyId, seal: loaded };
}

async function ensureAccountKey(db: IDBDatabase, account: string): Promise<WebSealKeyRecord> {
  const keyId = await accountKeyId(account);
  const cached = sealKeys.get(keyId);
  if (cached) return cached;
  const creating = ensureSealKey(db, KEYS_STORE, keyId);
  sealKeys.set(keyId, creating);
  try {
    return await creating;
  } catch (error) {
    if (sealKeys.get(keyId) === creating) sealKeys.delete(keyId);
    throw error;
  }
}

function run<R>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  body: (store: IDBObjectStore) => IDBRequest<R> | void,
): Promise<R | undefined> {
  return new Promise<R | undefined>((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, mode);
    const request = body(transaction.objectStore(STORE_NAME));
    transaction.oncomplete = () => resolve(request ? request.result : undefined);
    transaction.onerror = () => reject(transaction.error ?? new Error("Local copy transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("Local copy transaction aborted"));
  });
}

/** `account` is the signed-in DID (or space when no DID is known). */
export function accountCacheKey(account: string, kind: string, id = ""): string {
  return `${normalizeAccount(account)}\u0000${kind}\u0000${id}`;
}

export async function readLocal<T>(key: string): Promise<LocalEntry<T> | null> {
  try {
    const { account, normalizedKey } = parseCacheKey(key);
    await waitPendingForKey(normalizedKey);
    const db = await open();
    const { seal } = await loadExistingAccountKey(db, account);
    if (!seal) return null;
    const macKey = await hmacHex(seal.macKey, `entry:${normalizedKey}`);
    const row = await run<SealedRow | undefined>(
      db,
      "readonly",
      (store) => store.get(macKey) as IDBRequest<SealedRow | undefined>,
    );
    if (!row || !isSealedEnvelope(row.payload)) return null;
    const unsealed = await unsealJsonPayload<UnsealedPayload<T>>(seal.encKey, row.payload, CACHE_AAD);
    if (!unsealed || normalizeCacheKey(unsealed.key) !== normalizedKey) return null;
    return { savedAt: row.savedAt, value: unsealed.value };
  } catch {
    return null;
  }
}

export type ProjectionKind = "home-feed" | "library" | "thread-index" | "memory" | "bot-chat";

/** An early read by key: started at boot, taken once by the first readLocalProjection of that same key. */
const prefetched = new Map<string, Promise<LocalEntry<unknown> | null>>();
/** An early read nobody took (another account signed in) is let go, so its copy is not held in memory. */
const PREFETCH_UNUSED_MS = 30_000;

/**
 * Boot: start reading the last signed-in account's copy of each kind before the session is restored, so the feed's
 * first render does not wait for an IndexedDB read after sign-in. Only the exact key the account's own read asks for
 * is ever handed out (`readLocalProjection`); the key is forgotten at sign-out. Never throws.
 */
export function prefetchLocalProjections(kinds: readonly ProjectionKind[] = ["home-feed"]): void {
  if (nativeReplicaPlugin()) return;
  for (const kind of kinds) {
    let key: string | null | undefined;
    try { key = globalThis.localStorage?.getItem(`${LAST_PROJECTION_PREFIX}${kind}`); } catch { key = null; }
    const normalizedKey = key ? normalizeCacheKey(key) : null;
    if (!normalizedKey || prefetched.has(normalizedKey)) continue;
    const read = readLocal<unknown>(normalizedKey);
    prefetched.set(normalizedKey, read);
    setTimeout(() => { if (prefetched.get(normalizedKey) === read) prefetched.delete(normalizedKey); }, PREFETCH_UNUSED_MS);
  }
}

function takePrefetched<T>(key: string): Promise<LocalEntry<T> | null> | undefined {
  const read = prefetched.get(key);
  if (read) prefetched.delete(key);
  return read as Promise<LocalEntry<T> | null> | undefined;
}

export function rememberProjection(kind: ProjectionKind, key: string): void {
  try { globalThis.localStorage?.setItem(`${LAST_PROJECTION_PREFIX}${kind}`, normalizeCacheKey(key)); } catch { /* No early read next boot. */ }
}

export function forgetProjection(kind: ProjectionKind): void {
  try { globalThis.localStorage?.removeItem(`${LAST_PROJECTION_PREFIX}${kind}`); } catch { /* Nothing to forget. */ }
}

/** Consume an early boot prefetch for `key` once if present, otherwise read from the sealed local cache. */
export async function readLocalPrefetched<T>(key: string): Promise<LocalEntry<T> | null> {
  const normalizedKey = normalizeCacheKey(key);
  const early = takePrefetched<T>(normalizedKey) ?? takePrefetched<T>(key);
  return (early && await early) ?? readLocal<T>(normalizedKey);
}

export type NativeProjectionKind = Exclude<ProjectionKind, "bot-chat">;

const projectionWriteGenerations = new WeakMap<NativeProjectionStore, Map<NativeProjectionKind, number>>();
const projectionKeyWriteGenerations = new Map<string, number>();

function projectionWriteGen(store: NativeProjectionStore, kind: NativeProjectionKind, key: string): string {
  const storeGen = projectionWriteGenerations.get(store)?.get(kind) ?? 0;
  const keyGen = projectionKeyWriteGenerations.get(key) ?? 0;
  return `${storeGen}:${keyGen}`;
}

function bumpProjectionWriteGen(store: NativeProjectionStore, kind: NativeProjectionKind, key: string): void {
  let byKind = projectionWriteGenerations.get(store);
  if (!byKind) {
    byKind = new Map();
    projectionWriteGenerations.set(store, byKind);
  }
  byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
  projectionKeyWriteGenerations.set(key, (projectionKeyWriteGenerations.get(key) ?? 0) + 1);
}

/** Native mobile sessions (iOS and Android) use the encrypted bridge. Existing IndexedDB copies seed upgrades and other platforms. */
export async function readLocalProjection<T>(
  client: object, kind: NativeProjectionKind, key: string,
): Promise<LocalEntry<T> | null> {
  const normalizedKey = normalizeCacheKey(key);
  const store = nativeProjectionStoreFor(client);
  if (!store) {
    const early = takePrefetched<T>(normalizedKey) ?? takePrefetched<T>(key);
    return (early && await early) ?? readLocal<T>(normalizedKey);
  }
  const writeGen = projectionWriteGen(store, kind, normalizedKey);
  const native = await store.read<T>(kind);
  if (!store.isCurrent()) return null;
  if (native) {
    forgetProjection(kind);
    void deleteLocal(normalizedKey);
    return native;
  }
  const legacy = await readLocal<T>(normalizedKey);
  if (!store.isCurrent()) return null;
  if (projectionWriteGen(store, kind, normalizedKey) !== writeGen) {
    const latest = await store.read<T>(kind);
    return store.isCurrent() ? latest : null;
  }
  if (legacy) {
    void store.write(kind, legacy.value, legacy.savedAt).then((migrated) => {
      if (migrated && store.isCurrent() && projectionWriteGen(store, kind, normalizedKey) === writeGen) {
        forgetProjection(kind);
        return deleteLocal(normalizedKey);
      }
    });
  }
  return legacy;
}

export async function writeLocalProjection<T>(
  client: object, kind: NativeProjectionKind, key: string, value: T,
): Promise<void> {
  const normalizedKey = normalizeCacheKey(key);
  const store = nativeProjectionStoreFor(client);
  if (!store) {
    rememberProjection(kind, normalizedKey);
    return writeLocal(normalizedKey, value);
  }
  bumpProjectionWriteGen(store, kind, normalizedKey);
  await store.write(kind, value);
  if (store.isCurrent()) {
    forgetProjection(kind);
    await deleteLocal(normalizedKey);
  }
}

export async function deleteLocalProjection(
  client: object, kind: NativeProjectionKind, key: string,
): Promise<void> {
  const normalizedKey = normalizeCacheKey(key);
  const store = nativeProjectionStoreFor(client);
  if (!store) {
    forgetProjection(kind);
    return deleteLocal(normalizedKey);
  }
  bumpProjectionWriteGen(store, kind, normalizedKey);
  await store.delete(kind);
  if (store.isCurrent()) {
    forgetProjection(kind);
    await deleteLocal(normalizedKey);
  }
}

/** Every entry of one kind for an account, keyed by its id. */
export async function readLocalKind<T>(account: string, kind: string): Promise<Map<string, LocalEntry<T>>> {
  const normalizedAccount = normalizeAccount(account);
  const prefix = accountCacheKey(normalizedAccount, kind);
  try {
    await waitPendingForPrefix(prefix);
    const db = await open();
    const { seal } = await loadExistingAccountKey(db, normalizedAccount);
    if (!seal) return new Map();
    const bucket = await hmacHex(seal.macKey, `bucket:${normalizedAccount}\u0000${kind}`);
    const rows = await run<SealedRow[]>(
      db,
      "readonly",
      (store) => store.index(BY_BUCKET_INDEX).getAll(bucket) as IDBRequest<SealedRow[]>,
    );
    const out = new Map<string, LocalEntry<T>>();
    for (const row of rows ?? []) {
      if (!isSealedEnvelope(row.payload)) continue;
      try {
        const unsealed = await unsealJsonPayload<UnsealedPayload<T>>(seal.encKey, row.payload, CACHE_AAD);
        const unsealedKey = typeof unsealed?.key === "string" ? normalizeCacheKey(unsealed.key) : "";
        if (unsealed && unsealedKey.startsWith(prefix)) {
          out.set(unsealedKey.slice(prefix.length), { savedAt: row.savedAt, value: unsealed.value });
        }
      } catch {
        // Ignore entries unreadable under this key.
      }
    }
    return out;
  } catch {
    return new Map();
  }
}

export function writeLocal<T>(key: string, value: T): Promise<void> {
  const { account, kind, normalizedKey } = parseCacheKey(key);
  // A newer copy supersedes an early read of the old one.
  prefetched.delete(key);
  prefetched.delete(normalizedKey);
  const epoch = cacheEpoch;
  return enqueueKeyOp(normalizedKey, async () => {
    try {
      if (epoch !== cacheEpoch) return;
      const db = await open();
      const seal = await ensureAccountKey(db, account);
      const [macKey, accountMac, bucket, payload] = await Promise.all([
        hmacHex(seal.macKey, `entry:${normalizedKey}`),
        hmacHex(seal.macKey, `account:${account}`),
        kind ? hmacHex(seal.macKey, `bucket:${account}\u0000${kind}`) : Promise.resolve(""),
        sealJsonPayload(seal.encKey, { key: normalizedKey, value } satisfies UnsealedPayload<T>, CACHE_AAD),
      ]);
      if (epoch !== cacheEpoch) return;
      await run(db, "readwrite", (store) => {
        store.put({
          key: macKey,
          accountMac,
          bucket,
          savedAt: Date.now(),
          payload,
        } satisfies SealedRow);
      });
    } catch {
      // Best effort: the next successful load writes it again.
    }
  });
}

export function deleteLocal(key: string): Promise<void> {
  const { account, normalizedKey } = parseCacheKey(key);
  prefetched.delete(key);
  prefetched.delete(normalizedKey);
  const epoch = cacheEpoch;
  return enqueueKeyOp(normalizedKey, async () => {
    try {
      if (epoch !== cacheEpoch) return;
      const db = await open();
      const { seal } = await loadExistingAccountKey(db, account);
      if (!seal || epoch !== cacheEpoch) return;
      const macKey = await hmacHex(seal.macKey, `entry:${normalizedKey}`);
      if (epoch !== cacheEpoch) return;
      await run(db, "readwrite", (store) => { store.delete(macKey); });
    } catch {
      // A stale entry is replaced by the next load.
    }
  });
}

/** Invalidate in-memory boot prefetches, cached keys, and any in-flight writes before sign-out finishes. */
export function invalidateLocalCacheEpoch(): void {
  cacheEpoch += 1;
  prefetched.clear();
  sealKeys.clear();
}

/** Crypto-shred and remove cached rows for one account (used on both explicit sign-out and credential revocation). */
export async function wipeLocalCacheForAccount(account: string): Promise<void> {
  invalidateLocalCacheEpoch();
  const normalizedAccount = normalizeAccount(account);
  if (!normalizedAccount) return;
  try {
    await waitPendingForPrefix(`${normalizedAccount}\u0000`);
    const found = await openIfExists();
    if (!found) return;
    const { db } = found;
    const { keyId, seal } = await loadExistingAccountKey(db, normalizedAccount);
    const accountMac = seal ? await hmacHex(seal.macKey, `account:${normalizedAccount}`) : null;
    sealKeys.delete(keyId);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([KEYS_STORE, STORE_NAME], "readwrite");
      const keysStore = tx.objectStore(KEYS_STORE);
      const entriesStore = tx.objectStore(STORE_NAME);
      keysStore.delete(keyId);
      if (accountMac) {
        const idxReq = entriesStore.index(BY_ACCOUNT_INDEX).getAllKeys(accountMac);
        idxReq.onsuccess = () => {
          for (const entryKey of idxReq.result) entriesStore.delete(entryKey);
        };
      }
      const remainingReq = keysStore.count();
      remainingReq.onsuccess = () => {
        if (remainingReq.result === 0) entriesStore.clear();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Account local cache wipe failed"));
      tx.onabort = () => reject(tx.error ?? new Error("Account local cache wipe aborted"));
    });
  } catch {
    // Best effort: sign-out continues cleanly even if IndexedDB is unavailable.
  }
}

/** Remove all sealed entries and keys from `tinycloud-home-local`. */
export async function wipeAllLocalCache(): Promise<void> {
  invalidateLocalCacheEpoch();
  try {
    await waitAllPending();
    const found = await openIfExists();
    if (!found) return;
    const { db } = found;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([KEYS_STORE, STORE_NAME], "readwrite");
      tx.objectStore(KEYS_STORE).clear();
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Local cache wipe failed"));
      tx.onabort = () => reject(tx.error ?? new Error("Local cache wipe aborted"));
    });
  } catch {
    // Best effort: sign-out continues cleanly even if IndexedDB is unavailable.
  }
}

/**
 * Small "this device already did X" flags (a schema created once per
 * account) in localStorage, read synchronously. Unavailable storage reads as
 * "not done", so the work simply runs again.
 */
export function hasLocalMarker(key: string): boolean {
  try {
    return globalThis.localStorage?.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function setLocalMarker(key: string): void {
  try {
    globalThis.localStorage?.setItem(key, "1");
  } catch {
    // The work runs again next time.
  }
}

export function clearLocalMarker(key: string): void {
  try {
    globalThis.localStorage?.removeItem(key);
  } catch {
    // Nothing stored.
  }
}

/** Tests only: forget the open handle so a fresh IDBFactory is used. */
export function resetLocalCacheForTests(): void {
  cacheEpoch += 1;
  if (database) {
    void database.then((db) => db.close()).catch(() => undefined);
  }
  database = null;
  prefetched.clear();
  projectionKeyWriteGenerations.clear();
  sealKeys.clear();
  pendingOps.clear();
}
