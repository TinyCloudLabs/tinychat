import { afterEach, beforeEach, expect, test } from "bun:test";
import { Capacitor } from "@capacitor/core";
import { IDBFactory } from "fake-indexeddb";
import { LAST_PROJECTION_PREFIX } from "../accountSignOutStorage";
import {
  bindNativeProjectionStore, createNativeProjectionStore, wipeNativeReplicaOnSignOut,
  type NativeReplicaOp, type TinyCloudReplicaStorePlugin,
} from "../replication/nativeReplicaStore";
import {
  accountCacheKey, prefetchLocalProjections, readLocal, readLocalProjection,
  resetLocalCacheForTests, writeLocal, writeLocalProjection,
} from "./localCache";

let stored: Map<string, string>;
const origIsNative = Capacitor.isNativePlatform;
const origGetPlatform = Capacitor.getPlatform;
const origIsAvailable = Capacitor.isPluginAvailable;

function memoryStorage() {
  return {
    get length() { return stored.size; },
    key: (index: number) => [...stored.keys()][index] ?? null,
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); },
  };
}

function fakeReplicaPlugin() {
  const accounts = new Map<string, Map<string, string>>();
  let openAccount: string | null = null;
  const rows = () => {
    if (!openAccount) throw Object.assign(new Error("NOT_OPEN"), { code: "NOT_OPEN" });
    return accounts.get(openAccount)!;
  };
  const plugin: TinyCloudReplicaStorePlugin = {
    async open({ account }) {
      const created = !accounts.has(account);
      if (created) accounts.set(account, new Map());
      openAccount = account;
      return { schemaVersion: 1, created };
    },
    async close() { openAccount = null; },
    async get({ store, key }) { return { value: rows().get(`${store}\0${key}`) ?? null }; },
    async getMany({ store, keys }) { return { values: keys.map((k) => rows().get(`${store}\0${k}`) ?? null) }; },
    async list({ store, prefix = "", limit }) {
      const entries = [...rows()].filter(([id]) => id.startsWith(`${store}\0${prefix}`))
        .map(([id, value]) => ({ key: id.slice(store.length + 1), value }))
        .sort((a, b) => (a.key < b.key ? -1 : 1));
      return { entries: limit === undefined ? entries : entries.slice(0, limit) };
    },
    async write({ ops }: { ops: NativeReplicaOp[] }) {
      const map = rows();
      for (const op of ops) {
        if (op.op === "put") map.set(`${op.store}\0${op.key}`, op.value);
        else if (op.op === "delete") map.delete(`${op.store}\0${op.key}`);
        else for (const id of [...map.keys()]) if (id.startsWith(`${op.store}\0`)) map.delete(id);
      }
    },
    async estimate() { return { usedBytes: rows().size, freeBytes: null }; },
    async wipe({ account }) {
      accounts.delete(account);
      if (openAccount === account) openAccount = null;
    },
    async wipeAll() {
      accounts.clear();
      openAccount = null;
    },
  };
  return { plugin, accounts };
}

beforeEach(() => {
  stored = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: memoryStorage() });
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: new IDBFactory() });
  resetLocalCacheForTests();
});

afterEach(() => {
  Capacitor.isNativePlatform = origIsNative;
  Capacitor.getPlatform = origGetPlatform;
  Capacitor.isPluginAvailable = origIsAvailable;
  Reflect.deleteProperty(globalThis, "localStorage");
  Reflect.deleteProperty(globalThis, "indexedDB");
  resetLocalCacheForTests();
});

const DID = "did:pkh:eip155:1:0x00000000000000000000000000000000000a11ce";
const SPACE = `${DID}/applications`;
const FEED_KEY = accountCacheKey(DID, "home-feed");

test("native projection writes store in SQLCipher and remove legacy IndexedDB and pointer keys", async () => {
  const { plugin, accounts } = fakeReplicaPlugin();
  const client = { did: DID };
  await writeLocal(FEED_KEY, { cards: ["legacy"] });
  stored.set(`${LAST_PROJECTION_PREFIX}home-feed`, FEED_KEY);

  bindNativeProjectionStore(client, createNativeProjectionStore(plugin, DID, SPACE));
  await writeLocalProjection(client, "home-feed", FEED_KEY, { cards: ["sealed"] });

  expect(await readLocal(FEED_KEY)).toBeNull();
  expect(stored.has(`${LAST_PROJECTION_PREFIX}home-feed`)).toBe(false);
  expect(accounts.get(DID)?.size).toBe(1);
  expect((await readLocalProjection<{ cards: string[] }>(client, "home-feed", FEED_KEY))?.value.cards).toEqual(["sealed"]);
});

test("native projection read silently migrates a legacy IndexedDB snapshot once with original savedAt", async () => {
  const { plugin } = fakeReplicaPlugin();
  const client = { did: DID };
  await writeLocal(FEED_KEY, { cards: ["pre-upgrade"] });
  const seeded = await readLocal<{ cards: string[] }>(FEED_KEY);
  expect(seeded).not.toBeNull();
  stored.set(`${LAST_PROJECTION_PREFIX}home-feed`, FEED_KEY);

  bindNativeProjectionStore(client, createNativeProjectionStore(plugin, DID, SPACE));
  const firstRead = await readLocalProjection<{ cards: string[] }>(client, "home-feed", FEED_KEY);
  expect(firstRead).toEqual(seeded);

  // Let background migration flush to SQLCipher and clean up legacy storage.
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(await readLocal(FEED_KEY)).toBeNull();
  expect(stored.has(`${LAST_PROJECTION_PREFIX}home-feed`)).toBe(false);

  const nextClient = { did: DID };
  bindNativeProjectionStore(nextClient, createNativeProjectionStore(plugin, DID, SPACE));
  const secondRead = await readLocalProjection<{ cards: string[] }>(nextClient, "home-feed", FEED_KEY);
  expect(secondRead).toEqual(seeded);
});

test("wipeNativeReplicaOnSignOut clears sealed native snapshots and fences subsequent reads", async () => {
  const { plugin, accounts } = fakeReplicaPlugin();
  const client = { did: DID };
  bindNativeProjectionStore(client, createNativeProjectionStore(plugin, DID, SPACE));
  await writeLocalProjection(client, "home-feed", FEED_KEY, { cards: ["secret"] });

  const wipeResult = await wipeNativeReplicaOnSignOut(DID, plugin);
  expect(wipeResult).toEqual({ ok: true, skipped: false });
  expect(accounts.size).toBe(0);
  expect(await readLocalProjection(client, "home-feed", FEED_KEY)).toBeNull();
});

test("prefetchLocalProjections skips IndexedDB when the native replica plugin is active on Android or iOS", async () => {
  stored.set(`${LAST_PROJECTION_PREFIX}home-feed`, FEED_KEY);
  let opened = false;
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: {
      open() {
        opened = true;
        throw new Error("should not open IndexedDB on native shell");
      },
    },
  });
  for (const platform of ["android", "ios"] as const) {
    Capacitor.isNativePlatform = () => true;
    Capacitor.getPlatform = () => platform;
    Capacitor.isPluginAvailable = (name: string) => name === "TinyCloudReplicaStore";
    prefetchLocalProjections();
    expect(opened).toBe(false);
  }
});

test("concurrent writeLocalProjection during legacy readLocal migration is never overwritten by older IDB copy", async () => {
  const { plugin } = fakeReplicaPlugin();
  const client = { did: DID };
  await writeLocal(FEED_KEY, { cards: ["legacy-stale"] });
  stored.set(`${LAST_PROJECTION_PREFIX}home-feed`, FEED_KEY);
  // Reset open handle so the instrumented indexedDB wrapper intercepts the legacy readLocal() call.
  resetLocalCacheForTests();

  const realIdb = globalThis.indexedDB;
  let releaseRead!: () => void;
  const readBlocked = new Promise<void>((resolve) => { releaseRead = resolve; });
  let resolveReadStarted!: () => void;
  const readStarted = new Promise<void>((resolve) => { resolveReadStarted = resolve; });
  let holdReadOnce = true;

  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: {
      open(name: string, version?: number) {
        const req = realIdb.open(name, version);
        return new Proxy(req, {
          set(target, prop, value) {
            if (prop === "onsuccess" && typeof value === "function") {
              target.onsuccess = (ev) => {
                const db = target.result;
                const origTx = db.transaction.bind(db);
                db.transaction = ((names: string | string[], mode?: IDBTransactionMode) => {
                  const tx = origTx(names, mode);
                  if (mode === "readonly" && holdReadOnce) {
                    holdReadOnce = false;
                    let onCompleteHandler: ((this: IDBTransaction, ev: Event) => void) | null = null;
                    Object.defineProperty(tx, "oncomplete", {
                      configurable: true,
                      get() { return onCompleteHandler; },
                      set(fn) { onCompleteHandler = fn; },
                    });
                    const origComplete = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(tx), "oncomplete");
                    tx.addEventListener("complete", (ev) => {
                      resolveReadStarted();
                      void readBlocked.then(() => {
                        onCompleteHandler?.call(tx, ev);
                      });
                    });
                    void origComplete;
                  }
                  return tx;
                }) as typeof db.transaction;
                value.call(target, ev);
              };
              return true;
            }
            return Reflect.set(target, prop, value);
          },
        });
      },
    },
  });

  bindNativeProjectionStore(client, createNativeProjectionStore(plugin, DID, SPACE));
  const pendingRead = readLocalProjection<{ cards: string[] }>(client, "home-feed", FEED_KEY);
  await readStarted;

  await writeLocalProjection(client, "home-feed", FEED_KEY, { cards: ["newer-live"] });
  releaseRead();

  const result = await pendingRead;
  expect(result?.value.cards).toEqual(["newer-live"]);

  await new Promise((resolve) => setTimeout(resolve, 20));
  const after = await readLocalProjection<{ cards: string[] }>(client, "home-feed", FEED_KEY);
  expect(after?.value.cards).toEqual(["newer-live"]);
});

test("writeLocalProjection removes stale legacy IDB snapshot even when native write declines an oversized entry", async () => {
  const { plugin } = fakeReplicaPlugin();
  const client = { did: DID };
  await writeLocal(FEED_KEY, { cards: ["stale-legacy"] });
  stored.set(`${LAST_PROJECTION_PREFIX}home-feed`, FEED_KEY);

  bindNativeProjectionStore(client, createNativeProjectionStore(plugin, DID, SPACE));
  await writeLocalProjection(client, "home-feed", FEED_KEY, { big: "x".repeat(9 * 1024 * 1024) });

  expect(await readLocal(FEED_KEY)).toBeNull();
  expect(stored.has(`${LAST_PROJECTION_PREFIX}home-feed`)).toBe(false);
});
