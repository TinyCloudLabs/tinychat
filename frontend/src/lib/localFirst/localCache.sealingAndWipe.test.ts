import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import {
  accountCacheKey,
  invalidateLocalCacheEpoch,
  LOCAL_CACHE_DB_NAME,
  LOCAL_CACHE_DB_VERSION,
  readLocal,
  readLocalKind,
  resetLocalCacheForTests,
  wipeAllLocalCache,
  wipeLocalCacheForAccount,
  writeLocal,
} from "./localCache";
import { isSealedEnvelope } from "./webSeal";

let stored: Map<string, string>;
function memoryStorage() {
  return {
    get length() { return stored.size; },
    key: (index: number) => [...stored.keys()][index] ?? null,
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); },
  };
}

async function dumpRawCache(factory: IDBFactory) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(LOCAL_CACHE_DB_NAME, LOCAL_CACHE_DB_VERSION);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise<{ keys: unknown[]; entries: unknown[] }>((resolve, reject) => {
      const tx = db.transaction(["keys", "entries"], "readonly");
      const kReq = tx.objectStore("keys").getAll();
      const eReq = tx.objectStore("entries").getAll();
      let keys: unknown[] = [];
      let entries: unknown[] = [];
      kReq.onsuccess = () => { keys = kReq.result; };
      eReq.onsuccess = () => { entries = eReq.result; };
      tx.oncomplete = () => resolve({ keys, entries });
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

describe("localCache sealing and crypto-shredding", () => {
  let factory: IDBFactory;

  beforeEach(() => {
    stored = new Map();
    factory = new IDBFactory();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: memoryStorage() });
    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: factory });
    resetLocalCacheForTests();
  });

  afterEach(() => {
    resetLocalCacheForTests();
    Reflect.deleteProperty(globalThis, "localStorage");
    Reflect.deleteProperty(globalThis, "indexedDB");
  });

  test("stores zero plaintext keys, accounts, or payload strings in raw IndexedDB", async () => {
    const alice = "did:pkh:eip155:1:0xAliceAccount";
    await writeLocal(accountCacheKey(alice, "home-feed"), {
      title: "SENSITIVE_FEED_TITLE_ALICE",
      body: "Private meeting summary",
    });
    await writeLocal(accountCacheKey(alice, "thread", "t-1"), {
      id: "t-1",
      title: "SECRET_CHAT_SUBJECT",
    });

    const raw = await dumpRawCache(factory);
    expect(raw.keys).toHaveLength(1);
    expect(raw.entries).toHaveLength(2);
    for (const keyRow of raw.keys as { id: string; encKey: CryptoKey; macKey: CryptoKey }[]) {
      expect(keyRow.id.startsWith("account:")).toBe(true);
      expect(keyRow.id).not.toContain(alice);
      expect(keyRow.encKey.extractable).toBe(false);
      expect(keyRow.macKey.extractable).toBe(false);
    }
    for (const entryRow of raw.entries as { key: string; accountMac: string; bucket: string; payload: unknown }[]) {
      expect(isSealedEnvelope(entryRow.payload)).toBe(true);
      expect(entryRow.key).not.toContain("home-feed");
      expect(entryRow.key).not.toContain("0xAlice");
      expect(entryRow.accountMac).not.toContain("0xAlice");
    }
    const serialized = JSON.stringify(raw);
    expect(serialized).not.toContain("SENSITIVE_FEED_TITLE_ALICE");
    expect(serialized).not.toContain("Private meeting summary");
    expect(serialized).not.toContain("SECRET_CHAT_SUBJECT");
    expect(serialized).not.toContain("0xAliceAccount");

    const threads = await readLocalKind<{ id: string; title: string }>(alice, "thread");
    expect(threads.get("t-1")?.value.title).toBe("SECRET_CHAT_SUBJECT");
  });

  test("upgrading a v1 plaintext database removes legacy plaintext rows cleanly", async () => {
    await new Promise<void>((resolve, reject) => {
      const req = factory.open(LOCAL_CACHE_DB_NAME, 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore("entries", { keyPath: "key" });
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction("entries", "readwrite");
        tx.objectStore("entries").put({
          key: accountCacheKey("did:legacy:user", "home-feed"),
          savedAt: 1000,
          value: { cards: ["LEGACY_PLAINTEXT"] },
        });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });

    expect(await readLocal(accountCacheKey("did:legacy:user", "home-feed"))).toBeNull();
    const raw = await dumpRawCache(factory);
    expect(raw.entries).toHaveLength(0);
  });

  test("wipeLocalCacheForAccount shreds one account without touching another", async () => {
    const alice = "did:pkh:eip155:1:0xAlice";
    const bob = "did:pkh:eip155:1:0xBob";
    await writeLocal(accountCacheKey(alice, "home-feed"), { note: "alice-feed" });
    await writeLocal(accountCacheKey(bob, "home-feed"), { note: "bob-feed" });

    await wipeLocalCacheForAccount(alice);

    expect(await readLocal(accountCacheKey(alice, "home-feed"))).toBeNull();
    expect((await readLocal<{ note: string }>(accountCacheKey(bob, "home-feed")))?.value.note).toBe("bob-feed");

    await wipeAllLocalCache();
    expect(await readLocal(accountCacheKey(bob, "home-feed"))).toBeNull();
  });

  test("invalidateLocalCacheEpoch cancels in-flight pre-signout writes", async () => {
    const key = accountCacheKey("did:pkh:eip155:1:0xRace", "home-feed");
    const pendingWrite = writeLocal(key, { stale: true });
    invalidateLocalCacheEpoch();
    await pendingWrite;
    expect(await readLocal(key)).toBeNull();
  });

  test("wipeLocalCacheForAccount works when indexedDB.databases is unavailable or throws", async () => {
    const mixedDid = "did:pkh:eip155:1:0xAbCdEf1234567890AbCdEf1234567890AbCdEf12";
    const lowerDid = mixedDid.toLowerCase();
    const key = accountCacheKey(mixedDid, "home-feed");
    await writeLocal(key, { hello: "mixed-case" });
    expect((await readLocal<{ hello: string }>(accountCacheKey(lowerDid, "home-feed")))?.value.hello).toBe("mixed-case");

    const origDatabases = (factory as { databases?: unknown }).databases;
    Object.defineProperty(factory, "databases", { value: undefined, configurable: true });
    try {
      await wipeLocalCacheForAccount(lowerDid);
    } finally {
      Object.defineProperty(factory, "databases", { value: origDatabases, configurable: true });
    }
    expect(await readLocal(key)).toBeNull();

    // Missing DB stays uncreated when indexedDB.databases throws.
    resetLocalCacheForTests();
    const emptyFactory = new IDBFactory();
    const prevIndexedDb = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    Object.defineProperty(globalThis, "indexedDB", { value: emptyFactory, configurable: true, writable: true });
    Object.defineProperty(emptyFactory, "databases", {
      value: () => Promise.reject(new Error("databases unavailable")),
      configurable: true,
    });
    try {
      await wipeLocalCacheForAccount(mixedDid);
      Object.defineProperty(emptyFactory, "databases", {
        value: IDBFactory.prototype.databases.bind(emptyFactory),
        configurable: true,
      });
      expect(await emptyFactory.databases()).toHaveLength(0);
    } finally {
      Object.defineProperty(globalThis, "indexedDB", { value: prevIndexedDb, configurable: true, writable: true });
    }
  });
});
