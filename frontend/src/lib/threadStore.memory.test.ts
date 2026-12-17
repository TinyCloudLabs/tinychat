import { afterEach, describe, expect, it } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import {
  clearMemory,
  clearThreadStoreMemoryCaches,
  getMemory,
  hydrateMemoryCache,
  listThreads,
  memoryWriteGen,
  readMemoryCache,
  resetMemoryToTemplate,
  retryThreadListLoad,
  setMemory,
  subscribeThreadIndex,
  subscribeThreadListLoadState,
  subscribeThreadListSettled,
} from "./threadStore";
import { MEMORY_TEMPLATE } from "./memory";
import { onPaywallError } from "./chatApi";
import {
  __resetStorageStatusForTests,
  beginStorageAccountSession,
  endStorageAccountSession,
  reportStorageError,
  reportStorageWriteSucceeded,
  STORAGE_FULL_SAVE_MESSAGE,
  subscribeStorageReadOnly,
  subscribeStorageRecoveryWake,
  isStorageReadOnly,
  storageSaveMessage,
} from "./storageStatus";
afterEach(async () => {
  clearThreadStoreMemoryCaches();
  await __resetStorageStatusForTests();
});

/** Capture console.warn output for the duration of `fn` (restores after). */
async function captureWarn(fn: () => Promise<void>): Promise<string> {
  const orig = console.warn;
  const calls: string[] = [];
  console.warn = (...args: unknown[]) => {
    calls.push(args.map((a) => String(a)).join(" "));
  };
  try {
    await fn();
  } finally {
    console.warn = orig;
  }
  return calls.join("\n");
}

// These ids are the stable row keys defined in threadStore.ts (not exported).
const LIVE = "user_context";
const BACKUP = "user_context_backup";

type SqlError = { code: string; message: string };
type SqlResult = { ok: true; data: { rows: unknown[][] } } | { ok: false; error: SqlError };

/**
 * Minimal in-memory stand-in for `tcw.sql.db(...)`. Interprets only the SQL the
 * memory helpers issue (SELECT/UPSERT/DELETE on the `memory` table + the schema
 * CREATEs) by substring match, so we can assert the backup/restore/clear
 * behavior without a real node. `queryError`, when set, fails every SELECT (used
 * to exercise the prior-read-failed and AUTH_UNAUTHORIZED paths).
 */
class FakeSqlDb {
  rows = new Map<string, string>();
  queryError: SqlError | null = null;
  writes = 0;
  rejectWrites = false;
  existingTables = new Set(["threads", "messages", "settings", "memory", "compactions"]);

  query(sql: string, params: unknown[] = []): SqlResult {
    if (/FROM sqlite_master/i.test(sql)) {
      return { ok: true, data: { rows: params.filter((table) => this.existingTables.has(String(table))).map((table) => [table]) } };
    }
    if (this.queryError && /select\s+content\s+from\s+memory/i.test(sql)) {
      return { ok: false, error: this.queryError };
    }
    if (/select\s+content\s+from\s+memory\s+where\s+id/i.test(sql)) {
      const id = String(params[0]);
      return this.rows.has(id)
        ? { ok: true, data: { rows: [[this.rows.get(id)!]] } }
        : { ok: true, data: { rows: [] } };
    }
    return { ok: true, data: { rows: [] } };
  }

  private apply(sql: string, params: unknown[] = []): void {
    if (/create\s+table/i.test(sql)) return;
    if (/insert\s+into\s+memory/i.test(sql)) {
      this.rows.set(String(params[0]), String(params[1]));
    } else if (/delete\s+from\s+memory/i.test(sql)) {
      this.rows.delete(String(params[0]));
    }
  }

  execute(sql: string, params: unknown[] = []): SqlResult {
    this.writes++;
    if (this.rejectWrites) return { ok: false, error: { code: "STORAGE_QUOTA_EXCEEDED", message: "Storage quota exceeded" } };
    this.apply(sql, params);
    return { ok: true, data: { rows: [] } };
  }

  batch(stmts: { sql: string; params?: unknown[] }[]): SqlResult {
    this.writes++;
    if (this.rejectWrites) return { ok: false, error: { code: "STORAGE_QUOTA_EXCEEDED", message: "Storage quota exceeded" } };
    for (const s of stmts) this.apply(s.sql, s.params ?? []);
    return { ok: true, data: { rows: [] } };
  }
}

// tcw with no did/spaceId → the localStorage cache is disabled deterministically
// (memoryCacheKey returns null) and ensureSchema is never memoized, so every
// call exercises the fake fresh. SQL always routes through our FakeSqlDb.
function makeTcw(db: FakeSqlDb): TinyCloudWeb {
  return { did: undefined, spaceId: undefined, sql: { db: () => db } } as unknown as TinyCloudWeb;
}

describe("threadStore memory backup/restore (Layer 3)", () => {
  it("setMemory snapshots the prior live doc into the backup row before overwriting", async () => {
    const db = new FakeSqlDb();
    db.rows.set(LIVE, "OLD DOC");

    await setMemory(makeTcw(db), "NEW DOC");

    expect(db.rows.get(LIVE)).toBe("NEW DOC");
    expect(db.rows.get(BACKUP)).toBe("OLD DOC");
  });

  it("setMemory writes only the live row when there is no prior doc to back up", async () => {
    const db = new FakeSqlDb();

    await setMemory(makeTcw(db), "FIRST DOC");

    expect(db.rows.get(LIVE)).toBe("FIRST DOC");
    expect(db.rows.has(BACKUP)).toBe(false);
  });

  it("setMemory skips the backup (and warns) when the prior-doc read fails, still writing live", async () => {
    const db = new FakeSqlDb();
    db.rows.set(LIVE, "OLD DOC");
    db.queryError = { code: "DB_ERR", message: "boom" }; // fails the prior SELECT only
    const logged = await captureWarn(() => setMemory(makeTcw(db), "NEW DOC"));

    expect(db.rows.get(LIVE)).toBe("NEW DOC"); // primary write still lands
    expect(db.rows.has(BACKUP)).toBe(false); // backup skipped, not silently
    expect(logged).toContain("prior-doc read failed");
  });

  it("getMemory returns the live doc when present", async () => {
    const db = new FakeSqlDb();
    db.rows.set(LIVE, "LIVE DOC");

    expect(await getMemory(makeTcw(db))).toBe("LIVE DOC");
  });

  it("reads an existing table without attempting an unrelated missing-schema write", async () => {
    reportStorageWriteSucceeded();
    const db = new FakeSqlDb();
    db.existingTables.delete("compactions");
    db.rows.set(LIVE, "READABLE DOC");
    db.rejectWrites = true;
    expect(await getMemory(makeTcw(db))).toBe("READABLE DOC");
    // Reads do not check the schema first, so the missing table is not created here.
    expect(db.writes).toBe(0);
    expect(isStorageReadOnly()).toBe(false);
  });

  it("getMemory returns the backup without repairing the live row", async () => {
    const db = new FakeSqlDb();
    db.rows.set(BACKUP, "BACKUP DOC"); // backup present, live absent

    expect(await getMemory(makeTcw(db))).toBe("BACKUP DOC");
    expect(db.rows.has(LIVE)).toBe(false);
    expect(db.writes).toBe(0);
  });

  it("getMemory returns null when neither live nor backup exists", async () => {
    expect(await getMemory(makeTcw(new FakeSqlDb()))).toBeNull();
  });

  it("getMemory falls back gracefully (no throw, returns null) on AUTH_UNAUTHORIZED", async () => {
    const db = new FakeSqlDb();
    db.rows.set(LIVE, "DOC");
    db.queryError = { code: "AUTH_UNAUTHORIZED", message: "no capability" };
    let result: string | null = "unset";
    const logged = await captureWarn(async () => {
      result = await getMemory(makeTcw(db));
    });

    expect(result).toBeNull(); // cache disabled → null, never throws
    expect(logged).toContain("unauthorized");
  });

  it("clearMemory deletes BOTH the live and backup rows (Clear is not resurrected)", async () => {
    const db = new FakeSqlDb();
    db.rows.set(LIVE, "DOC");
    db.rows.set(BACKUP, "OLD DOC");

    await clearMemory(makeTcw(db));

    expect(db.rows.has(LIVE)).toBe(false);
    expect(db.rows.has(BACKUP)).toBe(false);
  });

  it("resetMemoryToTemplate writes the scaffold to the live row and returns it", async () => {
    const db = new FakeSqlDb();
    const written = await resetMemoryToTemplate(makeTcw(db));

    expect(written).toBe(MEMORY_TEMPLATE);
    expect(db.rows.get(LIVE)).toBe(MEMORY_TEMPLATE);
  });

  it("resetMemoryToTemplate snapshots the prior live doc into the backup row", async () => {
    const db = new FakeSqlDb();
    db.rows.set(LIVE, "PRIOR USER NOTES");

    await resetMemoryToTemplate(makeTcw(db));

    expect(db.rows.get(LIVE)).toBe(MEMORY_TEMPLATE);
    // Prior doc is preserved as last-known-good so the user can still surface
    // it through getMemory's backup fallback if the reset turns out to be a mistake.
    expect(db.rows.get(BACKUP)).toBe("PRIOR USER NOTES");
  });

  it("resetMemoryToTemplate bumps memoryWriteGen (so in-flight reads can drop their stale ref writes)", async () => {
    const db = new FakeSqlDb();
    const before = memoryWriteGen();

    await resetMemoryToTemplate(makeTcw(db));

    expect(memoryWriteGen()).toBeGreaterThan(before);
  });

  it("resetMemoryToTemplate refreshes the localStorage cache to the scaffold", async () => {
    // Stand up a minimal localStorage shim and bind a tcw with a did so the
    // memoryCacheKey path is exercised (and we can read back what was cached).
    const storage = new Map<string, string>();
    const originalLocalStorage = (globalThis as { localStorage?: Storage }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
      clear: () => {
        storage.clear();
      },
      key: () => null,
      length: 0,
    } as Storage;
    (globalThis as { window?: { localStorage: Storage } }).window = {
      localStorage: (globalThis as { localStorage: Storage }).localStorage,
    };

    try {
      const db = new FakeSqlDb();
      db.rows.set(LIVE, "OLD DOC");
      const tcw = {
        did: "did:pkh:test:reset",
        spaceId: undefined,
        sql: { db: () => db },
      } as unknown as TinyCloudWeb;

      await resetMemoryToTemplate(tcw);

      expect(readMemoryCache(tcw)).toBe(MEMORY_TEMPLATE);
      expect(storage.has("tinychat:memory:did:pkh:test:reset")).toBe(false);
    } finally {
      if (originalLocalStorage) {
        (globalThis as { localStorage?: Storage }).localStorage = originalLocalStorage;
      } else {
        delete (globalThis as { localStorage?: Storage }).localStorage;
      }
      delete (globalThis as { window?: unknown }).window;
    }
  });
});

describe("full TinyCloud storage", () => {
  it("keeps memory reads on SELECTs and presents a typed failed save", async () => {
    reportStorageWriteSucceeded();
    const db = new FakeSqlDb();
    db.rejectWrites = true;
    const tcw = makeTcw(db);
    const payloads: Array<{ error: string; message: string }> = [];
    const unsubscribe = onPaywallError((payload) => {
      if ("error" in payload) payloads.push({ error: payload.error, message: payload.message });
    });
    const unwatch = subscribeStorageReadOnly(() => undefined);
    try {
      expect(await getMemory(tcw)).toBeNull();
      expect(db.writes).toBe(0);
      await expect(setMemory(tcw, "cannot save")).rejects.toThrow(STORAGE_FULL_SAVE_MESSAGE);
      expect(db.writes).toBe(1);
      expect(isStorageReadOnly()).toBe(true);
      // A raw 402 is not asserted separately: the SDK already maps every 402 to STORAGE_QUOTA_EXCEEDED (TC-1142).
      expect(storageSaveMessage({ code: "STORAGE_LIMIT_REACHED", message: "limited" })).toContain("This change is larger");
      db.rejectWrites = false;
      await setMemory(tcw, "saved after space was freed");
      expect(isStorageReadOnly()).toBe(false);
      expect(payloads).toEqual([{ error: "STORAGE_QUOTA_EXCEEDED", message: STORAGE_FULL_SAVE_MESSAGE }]);
    } finally {
      unsubscribe();
      unwatch();
    }
  });
  it("does not attribute a parked A memory batch quota result to B after handoff", async () => {
    let releaseBatch!: (result: { ok: boolean; error?: { code: string; message: string }; data?: { rows: unknown[][] } }) => void;
    let batchStarted!: () => void;
    const started = new Promise<void>((resolve) => { batchStarted = resolve; });
    const batchResult = new Promise<{ ok: boolean; error?: { code: string; message: string }; data?: { rows: unknown[][] } }>((resolve) => { releaseBatch = resolve; });
    const db = {
      query: async (sql: string, params: unknown[] = []) => /sqlite_master/i.test(sql)
        ? { ok: true as const, data: { rows: params.map((table) => [table]) } }
        : { ok: true as const, data: { rows: [] } },
      execute: async () => ({ ok: true as const, data: { rows: [] } }),
      batch: async () => { batchStarted(); return batchResult; },
    };
    const a = { did: "did:example:memory-A", spaceId: "space-memory-A", sql: { db: () => db } } as unknown as TinyCloudWeb;
    beginStorageAccountSession(a, a.did!, a.spaceId!);
    const saving = setMemory(a, "A memory");
    await started;

    endStorageAccountSession();
    const b = { did: "did:example:memory-B", spaceId: "space-memory-B", sql: { db: () => db } } as unknown as TinyCloudWeb;
    beginStorageAccountSession(b, b.did!, b.spaceId!);
    releaseBatch({ ok: false, error: { code: "STORAGE_QUOTA_EXCEEDED", message: "full" } });
    await expect(saving).rejects.toThrow(STORAGE_FULL_SAVE_MESSAGE);
    expect(isStorageReadOnly()).toBe(false);
  });

  it("keeps a parked A memory read and write from waking B recovery", async () => {
    let releasePrior!: (result: { ok: true; data: { rows: unknown[][] } }) => void;
    let priorStarted!: () => void;
    const started = new Promise<void>((resolve) => { priorStarted = resolve; });
    const priorResult = new Promise<{ ok: true; data: { rows: unknown[][] } }>((resolve) => { releasePrior = resolve; });
    const db = {
      query: async (sql: string, params: unknown[] = []) => {
        if (/sqlite_master/i.test(sql)) return { ok: true as const, data: { rows: params.map((table) => [table]) } };
        if (/SELECT content FROM memory/i.test(sql) && params[0] === "user_context") {
          priorStarted();
          return priorResult;
        }
        return { ok: true as const, data: { rows: [] } };
      },
      execute: async () => ({ ok: true as const, data: { rows: [] } }),
      batch: async () => ({ ok: true as const, data: { rows: [] } }),
    };
    const a = { did: "did:example:memory-read-A", spaceId: "space-memory-read-A", sql: { db: () => db } } as unknown as TinyCloudWeb;
    beginStorageAccountSession(a, a.did!, a.spaceId!);
    const saving = setMemory(a, "A memory");
    await started;

    endStorageAccountSession();
    const b = { did: "did:example:memory-read-B", spaceId: "space-memory-read-B", sql: { db: () => db } } as unknown as TinyCloudWeb;
    const bScope = beginStorageAccountSession(b, b.did!, b.spaceId!);
    let wakes = 0;
    const unsubscribe = subscribeStorageRecoveryWake(() => { wakes++; }, bScope);
    reportStorageError({ code: "STORAGE_QUOTA_EXCEEDED", message: "B full" }, bScope);
    releasePrior({ ok: true, data: { rows: [] } });
    await saving;
    unsubscribe();

    expect(isStorageReadOnly()).toBe(true);
    expect(wakes).toBe(0);
  });

  it("seals memory doc in tinycloud-home-local IDB, migrates legacy localStorage, and shreds on sign-out wipe", async () => {
    const { IDBFactory } = await import("fake-indexeddb");
    const {
      LOCAL_CACHE_DB_NAME,
      LOCAL_CACHE_DB_VERSION,
      resetLocalCacheForTests,
      wipeLocalCacheForAccount,
    } = await import("./localFirst/localCache");

    const storage = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevIndexedDb = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    const factory = new IDBFactory();
    Object.defineProperty(globalThis, "indexedDB", { value: factory, configurable: true, writable: true });
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v); },
        removeItem: (k: string) => { storage.delete(k); },
      },
    };
    resetLocalCacheForTests();
    try {
      const alice = "did:pkh:eip155:1:0xAbCdEf1234567890AbCdEf1234567890AbCdEf12";
      const legacySecret = "Legacy plaintext memory secret";
      storage.set(`tinychat:memory:${alice}`, legacySecret);
      const db = new FakeSqlDb();
      const tcw = { did: alice, spaceId: "space-sealed-mem", sql: { db: () => db } } as unknown as TinyCloudWeb;

      // hydrateMemoryCache migrates legacy localStorage -> sealed IDB and removes plaintext localStorage.
      expect(await hydrateMemoryCache(tcw)).toBe(legacySecret);
      expect(readMemoryCache(tcw)).toBe(legacySecret);
      expect(storage.has(`tinychat:memory:${alice}`)).toBe(false);

      // Overwrite with new memory secret and wait for background sealed write.
      const newSecret = "Sealed memory secret for Alice";
      await setMemory(tcw, newSecret);
      await new Promise((r) => setTimeout(r, 40));

      // Verify raw IDB holds zero plaintext.
      const rawDb = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = factory.open(LOCAL_CACHE_DB_NAME, LOCAL_CACHE_DB_VERSION);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const rawEntries = await new Promise<unknown[]>((resolve, reject) => {
        const tx = rawDb.transaction("entries", "readonly");
        const req = tx.objectStore("entries").getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      rawDb.close();
      expect(rawEntries.length).toBeGreaterThan(0);
      expect(JSON.stringify(rawEntries)).not.toContain(newSecret);
      expect(JSON.stringify(rawEntries)).not.toContain(legacySecret);
      expect(JSON.stringify(rawEntries)).not.toContain(alice.toLowerCase());

      // Cold reload (cleared memory mirror) still hydrates sealed memory via localCache.
      clearThreadStoreMemoryCaches();
      expect(readMemoryCache(tcw)).toBeNull();
      expect(await hydrateMemoryCache(tcw)).toBe(newSecret);

      // Sign-out wipe + clearing memory mirrors shreds sealed memory completely.
      await wipeLocalCacheForAccount(alice);
      clearThreadStoreMemoryCaches();
      expect(await hydrateMemoryCache(tcw)).toBeNull();
    } finally {
      resetLocalCacheForTests();
      clearThreadStoreMemoryCaches();
      Object.defineProperty(globalThis, "indexedDB", { value: prevIndexedDb, configurable: true, writable: true });
      if (prevWindow !== undefined) (globalThis as { window?: unknown }).window = prevWindow;
      else delete (globalThis as { window?: unknown }).window;
    }
  });

  it("skips writing cold-start memory and thread-index reads when clearThreadStoreMemoryCaches runs mid-read", async () => {
    const { IDBFactory } = await import("fake-indexeddb");
    const {
      accountCacheKey,
      resetLocalCacheForTests,
      wipeLocalCacheForAccount,
      writeLocal,
    } = await import("./localFirst/localCache");

    const storage = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevIndexedDb = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    const factory = new IDBFactory();
    Object.defineProperty(globalThis, "indexedDB", { value: factory, configurable: true, writable: true });
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v); },
        removeItem: (k: string) => { storage.delete(k); },
      },
    };
    resetLocalCacheForTests();
    clearThreadStoreMemoryCaches();

    try {
      const memDid = "did:pkh:eip155:1:0xColdStartMemoryRace00000000000000000001";
      const legacyDid = "did:pkh:eip155:1:0xColdStartLegacyRace00000000000000000002";
      const idxDid = "did:pkh:eip155:1:0xColdStartIndexRace00000000000000000003";

      await writeLocal(accountCacheKey(memDid.toLowerCase(), "memory"), "Stale sealed memory");
      await writeLocal(accountCacheKey(idxDid.toLowerCase(), "thread-index"), [
        { id: "t-stale", title: "Stale thread", model: "m", updatedAt: "2026-12-17T00:00:00.000Z" },
      ]);
      storage.set(`tinychat:memory:${legacyDid}`, "Stale legacy memory");

      const memTcw = { did: memDid, spaceId: "space-cold-mem", sql: { db: () => new FakeSqlDb() } } as unknown as TinyCloudWeb;
      const legacyTcw = { did: legacyDid, spaceId: "space-cold-legacy", sql: { db: () => new FakeSqlDb() } } as unknown as TinyCloudWeb;
      let threadSelects = 0;
      const idxDb = {
        query(sql: string, params: unknown[] = []) {
          if (/FROM sqlite_master/i.test(sql)) {
            return { ok: true, data: { rows: params.map((t) => [t]) } };
          }
          if (/FROM threads/i.test(sql)) {
            threadSelects += 1;
            return { ok: false, error: { code: "AUTH_UNAUTHORIZED", message: "signed out" } };
          }
          return { ok: true, data: { rows: [] } };
        },
        execute: () => ({ ok: true, data: { changes: 0 } }),
        batch: () => ({ ok: true, data: { results: [] } }),
      };
      const idxTcw = { did: idxDid, spaceId: "space-cold-idx", sql: { db: () => idxDb } } as unknown as TinyCloudWeb;

      const pendingSealedMem = hydrateMemoryCache(memTcw);
      const pendingLegacyMem = hydrateMemoryCache(legacyTcw);
      const pendingIdx = listThreads(idxTcw);

      // Sign-out clears caches before any of these accountIds enter memoryCacheGen / indexCacheGen.
      clearThreadStoreMemoryCaches();

      expect(await pendingSealedMem).toBeNull();
      expect(readMemoryCache(memTcw)).toBeNull();

      expect(await pendingLegacyMem).toBeNull();
      expect(readMemoryCache(legacyTcw)).toBeNull();

      expect(await pendingIdx).toEqual([]);
      expect(threadSelects).toBe(0);
      await retryThreadListLoad();
      expect(threadSelects).toBe(0);

      await wipeLocalCacheForAccount(idxDid);
      await expect(listThreads(idxTcw)).rejects.toThrow();
      expect(threadSelects).toBe(1);
    } finally {
      resetLocalCacheForTests();
      clearThreadStoreMemoryCaches();
      Object.defineProperty(globalThis, "indexedDB", { value: prevIndexedDb, configurable: true, writable: true });
      if (prevWindow !== undefined) (globalThis as { window?: unknown }).window = prevWindow;
      else delete (globalThis as { window?: unknown }).window;
    }
  });

  async function readAllLocalCacheEntries(factory: IDBFactory, dbName: string, dbVersion: number): Promise<unknown[]> {
    const known = await factory.databases();
    if (!known.some((d) => d.name === dbName)) return [];
    const rawDb = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(dbName, dbVersion);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      if (!rawDb.objectStoreNames.contains("entries")) return [];
      return await new Promise<unknown[]>((resolve, reject) => {
        const tx = rawDb.transaction("entries", "readonly");
        const req = tx.objectStore("entries").getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } finally {
      rawDb.close();
    }
  }

  it("skips cache, projection, retryTarget, and notifications when clearThreadStoreMemoryCaches interrupts retryThreadListLoad", async () => {
    const { IDBFactory } = await import("fake-indexeddb");
    const { LOCAL_CACHE_DB_NAME, LOCAL_CACHE_DB_VERSION, resetLocalCacheForTests } = await import("./localFirst/localCache");

    const storage = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevIndexedDb = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    const factory = new IDBFactory();
    Object.defineProperty(globalThis, "indexedDB", { value: factory, configurable: true, writable: true });
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v); },
        removeItem: (k: string) => { storage.delete(k); },
      },
    };
    resetLocalCacheForTests();
    clearThreadStoreMemoryCaches();

    try {
      const did = "did:pkh:eip155:1:0xRetryRace00000000000000000000000000000001";
      let threadSelects = 0;
      let mode: "error" | "deferred" = "error";
      let markRetryStarted!: () => void;
      const retryStarted = new Promise<void>((resolve) => { markRetryStarted = resolve; });
      let releaseRetry!: (res: { ok: true; data: { rows: unknown[][] } }) => void;
      const retryResult = new Promise<{ ok: true; data: { rows: unknown[][] } }>((resolve) => { releaseRetry = resolve; });

      const db = {
        query(sql: string, params: unknown[] = []) {
          if (/FROM sqlite_master/i.test(sql)) {
            return { ok: true, data: { rows: params.map((t) => [t]) } };
          }
          if (/FROM threads/i.test(sql)) {
            threadSelects += 1;
            if (mode === "error") {
              return { ok: false, error: { code: "SQL_ERROR", message: "boom" } };
            }
            markRetryStarted();
            return retryResult;
          }
          return { ok: true, data: { rows: [] } };
        },
        execute: () => ({ ok: true, data: { changes: 0 } }),
        batch: () => ({ ok: true, data: { results: [] } }),
      };
      const tcw = { did, spaceId: "space-retry-race", sql: { db: () => db } } as unknown as TinyCloudWeb;

      await expect(listThreads(tcw)).rejects.toThrow();
      expect(threadSelects).toBe(1);

      let indexEvents = 0;
      let loadStateEvents = 0;
      let settledEvents = 0;
      const offIndex = subscribeThreadIndex(() => { indexEvents += 1; });
      const offLoadState = subscribeThreadListLoadState(() => { loadStateEvents += 1; });
      const offSettled = subscribeThreadListSettled(() => { settledEvents += 1; });
      try {
        mode = "deferred";
        const pendingRetry = retryThreadListLoad();
        await retryStarted;
        clearThreadStoreMemoryCaches();
        releaseRetry({
          ok: true,
          data: { rows: [["t-stale-retry", "Stale retry", "m", "2026-12-17T00:00:00.000Z"]] },
        });
        await pendingRetry;
        await new Promise((r) => setTimeout(r, 40));

        expect(indexEvents).toBe(0);
        expect(loadStateEvents).toBe(0);
        expect(settledEvents).toBe(0);
        expect(await readAllLocalCacheEntries(factory, LOCAL_CACHE_DB_NAME, LOCAL_CACHE_DB_VERSION)).toEqual([]);

        const callsAfterClear = threadSelects;
        await retryThreadListLoad();
        expect(threadSelects).toBe(callsAfterClear);

        mode = "error";
        await expect(listThreads(tcw)).rejects.toThrow();
        expect(threadSelects).toBe(callsAfterClear + 1);
      } finally {
        offIndex();
        offLoadState();
        offSettled();
      }
    } finally {
      resetLocalCacheForTests();
      clearThreadStoreMemoryCaches();
      Object.defineProperty(globalThis, "indexedDB", { value: prevIndexedDb, configurable: true, writable: true });
      if (prevWindow !== undefined) (globalThis as { window?: unknown }).window = prevWindow;
      else delete (globalThis as { window?: unknown }).window;
    }
  });

  it("skips writing memory cache on live, backup, and fallback paths when clearThreadStoreMemoryCaches interrupts getMemory", async () => {
    const { IDBFactory } = await import("fake-indexeddb");
    const {
      LOCAL_CACHE_DB_NAME,
      LOCAL_CACHE_DB_VERSION,
      accountCacheKey,
      resetLocalCacheForTests,
      writeLocal,
    } = await import("./localFirst/localCache");

    const storage = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevIndexedDb = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    const factory = new IDBFactory();
    Object.defineProperty(globalThis, "indexedDB", { value: factory, configurable: true, writable: true });
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v); },
        removeItem: (k: string) => { storage.delete(k); },
      },
    };
    resetLocalCacheForTests();
    clearThreadStoreMemoryCaches();

    try {
      // Path A: live memory SELECT interrupted by clearThreadStoreMemoryCaches.
      let liveStartedResolve!: () => void;
      const liveStarted = new Promise<void>((resolve) => { liveStartedResolve = resolve; });
      let releaseLive!: (res: SqlResult) => void;
      const livePromise = new Promise<SqlResult>((resolve) => { releaseLive = resolve; });
      let backupQueries = 0;
      const liveDb = {
        query(sql: string, params: unknown[] = []) {
          if (/FROM sqlite_master/i.test(sql)) return { ok: true, data: { rows: params.map((t) => [t]) } };
          if (/SELECT content FROM memory/i.test(sql) && params[0] === LIVE) {
            liveStartedResolve();
            return livePromise;
          }
          if (/SELECT content FROM memory/i.test(sql) && params[0] === BACKUP) {
            backupQueries += 1;
            return { ok: true, data: { rows: [] } };
          }
          return { ok: true, data: { rows: [] } };
        },
        execute: () => ({ ok: true, data: { changes: 0 } }),
        batch: () => ({ ok: true, data: { results: [] } }),
      };
      const liveTcw = {
        did: "did:pkh:eip155:1:0xGetMemoryLive0000000000000000000000000001",
        spaceId: "space-mem-live-race",
        sql: { db: () => liveDb },
      } as unknown as TinyCloudWeb;

      const pendingLive = getMemory(liveTcw);
      await liveStarted;
      clearThreadStoreMemoryCaches();
      releaseLive({ ok: true, data: { rows: [["Stale live secret"]] } });
      expect(await pendingLive).toBeNull();
      expect(readMemoryCache(liveTcw)).toBeNull();
      expect(backupQueries).toBe(0);
      await new Promise((r) => setTimeout(r, 40));
      expect(await readAllLocalCacheEntries(factory, LOCAL_CACHE_DB_NAME, LOCAL_CACHE_DB_VERSION)).toEqual([]);

      // Path B: backup memory SELECT interrupted by clearThreadStoreMemoryCaches.
      let backupStartedResolve!: () => void;
      const backupStarted = new Promise<void>((resolve) => { backupStartedResolve = resolve; });
      let releaseBackup!: (res: SqlResult) => void;
      const backupPromise = new Promise<SqlResult>((resolve) => { releaseBackup = resolve; });
      const backupDb = {
        query(sql: string, params: unknown[] = []) {
          if (/FROM sqlite_master/i.test(sql)) return { ok: true, data: { rows: params.map((t) => [t]) } };
          if (/SELECT content FROM memory/i.test(sql) && params[0] === LIVE) {
            return { ok: true, data: { rows: [] } };
          }
          if (/SELECT content FROM memory/i.test(sql) && params[0] === BACKUP) {
            backupStartedResolve();
            return backupPromise;
          }
          return { ok: true, data: { rows: [] } };
        },
        execute: () => ({ ok: true, data: { changes: 0 } }),
        batch: () => ({ ok: true, data: { results: [] } }),
      };
      const backupTcw = {
        did: "did:pkh:eip155:1:0xGetMemoryBackup00000000000000000000000002",
        spaceId: "space-mem-backup-race",
        sql: { db: () => backupDb },
      } as unknown as TinyCloudWeb;

      const pendingBackup = getMemory(backupTcw);
      await backupStarted;
      clearThreadStoreMemoryCaches();
      releaseBackup({ ok: true, data: { rows: [["Stale backup secret"]] } });
      expect(await pendingBackup).toBeNull();
      expect(readMemoryCache(backupTcw)).toBeNull();
      await new Promise((r) => setTimeout(r, 40));
      expect(await readAllLocalCacheEntries(factory, LOCAL_CACHE_DB_NAME, LOCAL_CACHE_DB_VERSION)).toEqual([]);

      // Path C: SQL failure fallback interrupted by clearThreadStoreMemoryCaches does not hydrate stale cache.
      const errDid = "did:pkh:eip155:1:0xGetMemoryErr00000000000000000000000000003";
      await writeLocal(accountCacheKey(errDid.toLowerCase(), "memory"), "Fallback sealed secret");
      let errStartedResolve!: () => void;
      const errStarted = new Promise<void>((resolve) => { errStartedResolve = resolve; });
      let releaseErr!: (res: SqlResult) => void;
      const errPromise = new Promise<SqlResult>((resolve) => { releaseErr = resolve; });
      const errDb = {
        query(sql: string, params: unknown[] = []) {
          if (/FROM sqlite_master/i.test(sql)) return { ok: true, data: { rows: params.map((t) => [t]) } };
          if (/SELECT content FROM memory/i.test(sql) && params[0] === LIVE) {
            errStartedResolve();
            return errPromise;
          }
          return { ok: true, data: { rows: [] } };
        },
        execute: () => ({ ok: true, data: { changes: 0 } }),
        batch: () => ({ ok: true, data: { results: [] } }),
      };
      const errTcw = { did: errDid, spaceId: "space-mem-err-race", sql: { db: () => errDb } } as unknown as TinyCloudWeb;

      const pendingErr = getMemory(errTcw);
      await errStarted;
      clearThreadStoreMemoryCaches();
      releaseErr({ ok: false, error: { code: "AUTH_UNAUTHORIZED", message: "signed out" } });
      expect(await pendingErr).toBeNull();
      expect(readMemoryCache(errTcw)).toBeNull();
    } finally {
      resetLocalCacheForTests();
      clearThreadStoreMemoryCaches();
      Object.defineProperty(globalThis, "indexedDB", { value: prevIndexedDb, configurable: true, writable: true });
      if (prevWindow !== undefined) (globalThis as { window?: unknown }).window = prevWindow;
      else delete (globalThis as { window?: unknown }).window;
    }
  });

  it("bails before caching, setting retryTarget, or notifying when clearThreadStoreMemoryCaches interrupts listThreads cold load", async () => {
    const { IDBFactory } = await import("fake-indexeddb");
    const { LOCAL_CACHE_DB_NAME, LOCAL_CACHE_DB_VERSION, resetLocalCacheForTests } = await import("./localFirst/localCache");

    const storage = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevIndexedDb = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    const factory = new IDBFactory();
    Object.defineProperty(globalThis, "indexedDB", { value: factory, configurable: true, writable: true });
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v); },
        removeItem: (k: string) => { storage.delete(k); },
      },
    };
    resetLocalCacheForTests();
    clearThreadStoreMemoryCaches();

    try {
      const did = "did:pkh:eip155:1:0xColdListRace000000000000000000000000000001";
      let threadSelects = 0;
      let failNextSelect = false;
      let coldStartedResolve!: () => void;
      const coldStarted = new Promise<void>((resolve) => { coldStartedResolve = resolve; });
      let releaseCold!: (res: { ok: true; data: { rows: unknown[][] } }) => void;
      const coldPromise = new Promise<{ ok: true; data: { rows: unknown[][] } }>((resolve) => { releaseCold = resolve; });

      const db = {
        query(sql: string, params: unknown[] = []) {
          if (/FROM sqlite_master/i.test(sql)) {
            return { ok: true, data: { rows: params.map((t) => [t]) } };
          }
          if (/FROM threads/i.test(sql)) {
            threadSelects += 1;
            if (failNextSelect) return { ok: false, error: { code: "SQL_ERROR", message: "boom" } };
            coldStartedResolve();
            return coldPromise;
          }
          return { ok: true, data: { rows: [] } };
        },
        execute: () => ({ ok: true, data: { changes: 0 } }),
        batch: () => ({ ok: true, data: { results: [] } }),
      };
      const tcw = { did, spaceId: "space-cold-list-race", sql: { db: () => db } } as unknown as TinyCloudWeb;

      let indexEvents = 0;
      let loadStateEvents = 0;
      let settledEvents = 0;
      const offIndex = subscribeThreadIndex(() => { indexEvents += 1; });
      const offLoadState = subscribeThreadListLoadState(() => { loadStateEvents += 1; });
      const offSettled = subscribeThreadListSettled(() => { settledEvents += 1; });
      try {
        const pendingList = listThreads(tcw);
        await coldStarted;
        clearThreadStoreMemoryCaches();
        releaseCold({
          ok: true,
          data: { rows: [["t-stale-cold", "Stale cold", "m", "2026-12-17T00:00:00.000Z"]] },
        });
        expect(await pendingList).toEqual([]);
        await new Promise((r) => setTimeout(r, 40));

        expect(indexEvents).toBe(0);
        expect(loadStateEvents).toBe(0);
        expect(settledEvents).toBe(0);
        expect(await readAllLocalCacheEntries(factory, LOCAL_CACHE_DB_NAME, LOCAL_CACHE_DB_VERSION)).toEqual([]);

        expect(threadSelects).toBe(1);
        await retryThreadListLoad();
        expect(threadSelects).toBe(1);

        failNextSelect = true;
        await expect(listThreads(tcw)).rejects.toThrow();
        expect(threadSelects).toBe(2);
      } finally {
        offIndex();
        offLoadState();
        offSettled();
      }
    } finally {
      resetLocalCacheForTests();
      clearThreadStoreMemoryCaches();
      Object.defineProperty(globalThis, "indexedDB", { value: prevIndexedDb, configurable: true, writable: true });
      if (prevWindow !== undefined) (globalThis as { window?: unknown }).window = prevWindow;
      else delete (globalThis as { window?: unknown }).window;
    }
  });
});
