import { afterEach, beforeEach, expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { clearAccountSignOutStorage, LAST_PROJECTION_PREFIX } from "../accountSignOutStorage";
import {
  accountCacheKey, LOCAL_CACHE_DB_NAME, LOCAL_CACHE_DB_VERSION, prefetchLocalProjections,
  readLocalProjection, resetLocalCacheForTests, writeLocalProjection,
} from "./localCache";
import { hmacHex, loadSealKey, sealJsonPayload, sha256Hex } from "./webSeal";

let stored: Map<string, string>;
const storage = () => ({
  get length() { return stored.size; },
  key: (index: number) => [...stored.keys()][index] ?? null,
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => { stored.set(key, value); },
  removeItem: (key: string) => { stored.delete(key); },
});
beforeEach(() => {
  stored = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage() });
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: new IDBFactory() });
  resetLocalCacheForTests();
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, "localStorage");
  Reflect.deleteProperty(globalThis, "indexedDB");
  resetLocalCacheForTests();
});

const sam = "did:pkh:eip155:1:0xsam";
const client = { did: sam };
const samKey = accountCacheKey(sam, "home-feed");

/** Writes straight to the sealed store, as another tab would, without passing through localCache. */
async function rawPut(key: string, value: unknown) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(LOCAL_CACHE_DB_NAME, LOCAL_CACHE_DB_VERSION);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const keyId = `account:${await sha256Hex(sam)}`;
  const seal = await loadSealKey(db, "keys", keyId);
  if (!seal) {
    db.close();
    throw new Error("Expected existing seal key in keys store");
  }
  const [macKey, accountMac, payload] = await Promise.all([
    hmacHex(seal.macKey, `entry:${key}`),
    hmacHex(seal.macKey, `account:${sam}`),
    sealJsonPayload(seal.encKey, { key, value }, "local-cache:v2"),
  ]);
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction("entries", "readwrite");
    transaction.objectStore("entries").put({
      key: macKey,
      accountMac,
      bucket: "",
      savedAt: Date.now(),
      payload,
    });
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
  db.close();
}

test("a web write remembers which copy to read at the next boot", async () => {
  await writeLocalProjection(client, "home-feed", samKey, { cards: 1 });
  expect(stored.get(`${LAST_PROJECTION_PREFIX}home-feed`)).toBe(samKey);
});

test("the boot read is handed to that account's own read, once", async () => {
  await writeLocalProjection(client, "home-feed", samKey, { cards: "at boot" });
  resetLocalCacheForTests();
  prefetchLocalProjections();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await rawPut(samKey, { cards: "written after boot" });
  expect((await readLocalProjection<{ cards: string }>(client, "home-feed", samKey))?.value.cards).toBe("at boot");
  // Taken once: the next read is the store's own.
  expect((await readLocalProjection<{ cards: string }>(client, "home-feed", samKey))?.value.cards).toBe("written after boot");
});

test("another account never gets the boot read", async () => {
  await writeLocalProjection(client, "home-feed", samKey, { cards: "sam" });
  resetLocalCacheForTests();
  prefetchLocalProjections();
  const other = "did:pkh:eip155:1:0xother";
  expect(await readLocalProjection(client, "home-feed", accountCacheKey(other, "home-feed"))).toBeNull();
});

test("a newer write supersedes the boot read", async () => {
  await writeLocalProjection(client, "home-feed", samKey, { cards: "old" });
  resetLocalCacheForTests();
  prefetchLocalProjections();
  await writeLocalProjection(client, "home-feed", samKey, { cards: "new" });
  expect((await readLocalProjection<{ cards: string }>(client, "home-feed", samKey))?.value.cards).toBe("new");
});

test("sign-out forgets which copy to read early, so a signed-out boot reads nothing", async () => {
  await writeLocalProjection(client, "home-feed", samKey, { cards: 1 });
  clearAccountSignOutStorage(sam, "0xsam", storage());
  expect(stored.has(`${LAST_PROJECTION_PREFIX}home-feed`)).toBe(false);
});
