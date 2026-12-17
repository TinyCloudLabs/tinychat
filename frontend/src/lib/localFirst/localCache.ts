/**
 * The device's last-known copy of the account's data (feed, chats), so a
 * screen renders from local data at once and the network only refreshes it.
 * One IndexedDB store; values are structured-cloned. Every key starts with the
 * account (`accountCacheKey`), so two accounts on one device never see each
 * other's data. Like the chat-list cache, the copy stays on the device after
 * sign-out.
 *
 * Reads never throw: a missing database (private mode, tests without
 * IndexedDB, a blocked open) reads as "no local copy" and the screen loads from
 * the network as before. Writes are best effort for the same reason.
 */

import { LAST_PROJECTION_PREFIX } from "../accountSignOutStorage";
import { nativeProjectionStoreFor, nativeReplicaPlugin, type NativeProjectionStore } from "../replication/nativeReplicaStore";

const DB_NAME = "tinycloud-home-local";
const STORE_NAME = "entries";

interface Row<T> {
  key: string;
  savedAt: number;
  value: T;
}

export interface LocalEntry<T> {
  savedAt: number;
  value: T;
}

let database: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (database) return database;
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("IndexedDB unavailable"));
  const factory = indexedDB;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME, { keyPath: "key" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open the local copy"));
    request.onblocked = () => reject(new Error("Local copy open blocked"));
  });
  database = opening;
  void opening.catch(() => { if (database === opening) database = null; });
  return opening;
}

function run<R>(mode: IDBTransactionMode, body: (store: IDBObjectStore) => IDBRequest<R> | void): Promise<R | undefined> {
  return open().then((db) => new Promise<R | undefined>((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, mode);
    const request = body(transaction.objectStore(STORE_NAME));
    transaction.oncomplete = () => resolve(request ? request.result : undefined);
    transaction.onerror = () => reject(transaction.error ?? new Error("Local copy transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("Local copy transaction aborted"));
  }));
}

/** `account` is the signed-in DID (or space when no DID is known). */
export function accountCacheKey(account: string, kind: string, id = ""): string {
  return `${account}\u0000${kind}\u0000${id}`;
}

export async function readLocal<T>(key: string): Promise<LocalEntry<T> | null> {
  try {
    const row = await run<Row<T> | undefined>("readonly", (store) => store.get(key) as IDBRequest<Row<T> | undefined>);
    return row ? { savedAt: row.savedAt, value: row.value } : null;
  } catch {
    return null;
  }
}

type ProjectionKind = "home-feed" | "library";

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
    if (!key || prefetched.has(key)) continue;
    const read = readLocal<unknown>(key);
    prefetched.set(key, read);
    setTimeout(() => { if (prefetched.get(key) === read) prefetched.delete(key); }, PREFETCH_UNUSED_MS);
  }
}

function takePrefetched<T>(key: string): Promise<LocalEntry<T> | null> | undefined {
  const read = prefetched.get(key);
  if (read) prefetched.delete(key);
  return read as Promise<LocalEntry<T> | null> | undefined;
}

function rememberProjection(kind: ProjectionKind, key: string): void {
  try { globalThis.localStorage?.setItem(`${LAST_PROJECTION_PREFIX}${kind}`, key); } catch { /* No early read next boot. */ }
}

function forgetProjection(kind: ProjectionKind): void {
  try { globalThis.localStorage?.removeItem(`${LAST_PROJECTION_PREFIX}${kind}`); } catch { /* Nothing to forget. */ }
}

const projectionWriteGenerations = new WeakMap<NativeProjectionStore, Map<ProjectionKind, number>>();
const projectionKeyWriteGenerations = new Map<string, number>();

function projectionWriteGen(store: NativeProjectionStore, kind: ProjectionKind, key: string): string {
  const storeGen = projectionWriteGenerations.get(store)?.get(kind) ?? 0;
  const keyGen = projectionKeyWriteGenerations.get(key) ?? 0;
  return `${storeGen}:${keyGen}`;
}

function bumpProjectionWriteGen(store: NativeProjectionStore, kind: ProjectionKind, key: string): void {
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
  client: object, kind: ProjectionKind, key: string,
): Promise<LocalEntry<T> | null> {
  const store = nativeProjectionStoreFor(client);
  if (!store) {
    const early = takePrefetched<T>(key);
    return (early && await early) ?? readLocal<T>(key);
  }
  const writeGen = projectionWriteGen(store, kind, key);
  const native = await store.read<T>(kind);
  if (!store.isCurrent()) return null;
  if (native) {
    forgetProjection(kind);
    void deleteLocal(key);
    return native;
  }
  const legacy = await readLocal<T>(key);
  if (!store.isCurrent()) return null;
  if (projectionWriteGen(store, kind, key) !== writeGen) {
    const latest = await store.read<T>(kind);
    return store.isCurrent() ? latest : null;
  }
  if (legacy) {
    void store.write(kind, legacy.value, legacy.savedAt).then((migrated) => {
      if (migrated && store.isCurrent() && projectionWriteGen(store, kind, key) === writeGen) {
        forgetProjection(kind);
        return deleteLocal(key);
      }
    });
  }
  return legacy;
}

export async function writeLocalProjection<T>(
  client: object, kind: ProjectionKind, key: string, value: T,
): Promise<void> {
  const store = nativeProjectionStoreFor(client);
  if (!store) {
    rememberProjection(kind, key);
    return writeLocal(key, value);
  }
  bumpProjectionWriteGen(store, kind, key);
  await store.write(kind, value);
  if (store.isCurrent()) {
    forgetProjection(kind);
    await deleteLocal(key);
  }
}

/** Every entry of one kind for an account, keyed by its id. */
export async function readLocalKind<T>(account: string, kind: string): Promise<Map<string, LocalEntry<T>>> {
  const prefix = accountCacheKey(account, kind);
  try {
    const rows = await run<Row<T>[]>("readonly", (store) =>
      store.getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`)) as IDBRequest<Row<T>[]>);
    return new Map((rows ?? []).map((row) => [row.key.slice(prefix.length), { savedAt: row.savedAt, value: row.value }]));
  } catch {
    return new Map();
  }
}

export async function writeLocal<T>(key: string, value: T): Promise<void> {
  // A newer copy supersedes an early read of the old one.
  prefetched.delete(key);
  try {
    await run("readwrite", (store) => { store.put({ key, savedAt: Date.now(), value } satisfies Row<T>); });
  } catch {
    // Best effort: the next successful load writes it again.
  }
}

export async function deleteLocal(key: string): Promise<void> {
  prefetched.delete(key);
  try {
    await run("readwrite", (store) => { store.delete(key); });
  } catch {
    // A stale entry is replaced by the next load.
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
  database = null;
  prefetched.clear();
  projectionKeyWriteGenerations.clear();
}
