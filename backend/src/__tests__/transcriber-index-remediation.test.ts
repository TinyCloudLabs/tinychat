import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { BackendStorageLane } from "../services/backend-storage-lane.js";
import {
  CACHE_TTL_MS,
  JsonTranscriberIndexStore,
  KvJsonKv,
  KvPreconditionFailedError,
  KvSyncResetError,
  TRANSCRIBER_INDEX_KEY_PREFIX,
  type JsonKv,
  type JsonKvChangesPage,
} from "../services/transcriber-index.js";

afterEach(() => { setSystemTime(); });

function fakeJsonKv(options: {
  initial?: Record<string, unknown>;
  getDelayMs?: number;
  changes?: (prefix: string, cursor?: string) => Promise<JsonKvChangesPage | null>;
} = {}) {
  const rows = new Map<string, unknown>(Object.entries(options.initial ?? {}));
  let gets = 0;
  let puts = 0;
  let changesCalls = 0;
  const kv: JsonKv = {
    async get<T>(key: string) {
      gets++;
      if (options.getDelayMs) await Bun.sleep(options.getDelayMs);
      return (rows.has(key) ? structuredClone(rows.get(key)) : null) as T | null;
    },
    async put(key, value) {
      puts++;
      rows.set(key, structuredClone(value));
    },
    async remove(key) {
      rows.delete(key);
    },
    async keys(prefix) {
      return [...rows.keys()].filter(key => key.startsWith(prefix));
    },
    ...(options.changes ? {
      async changes(prefix: string, cursor?: string) {
        changesCalls++;
        return options.changes!(prefix, cursor);
      },
    } : {}),
  };
  return {
    kv,
    rows,
    counts: () => ({ gets, puts, changesCalls }),
  };
}

describe("transcriber-index remediation", () => {
  test("CACHE_TTL_MS is 5 minutes and keeps entries warm past 60s", async () => {
    expect(CACHE_TTL_MS).toBe(5 * 60_000);
    const start = Date.now();
    setSystemTime(start);
    const f = fakeJsonKv({
      initial: { [`${TRANSCRIBER_INDEX_KEY_PREFIX}0xalice`]: { ids: ["m1"] } },
    });
    const store = new JsonTranscriberIndexStore(f.kv, new BackendStorageLane());
    expect(await store.list("0xalice")).toEqual(["m1"]);
    expect(f.counts().gets).toBe(1);

    setSystemTime(start + 120_000);
    expect(await store.list("0xalice")).toEqual(["m1"]);
    expect(f.counts().gets).toBe(1);

    setSystemTime(start + CACHE_TTL_MS + 1);
    expect(await store.list("0xalice")).toEqual(["m1"]);
    expect(f.counts().gets).toBe(2);
  });

  test("coalesces concurrent refreshes for the same cold or expired key into one kv.get", async () => {
    const f = fakeJsonKv({
      initial: { [`${TRANSCRIBER_INDEX_KEY_PREFIX}0xalice`]: { ids: ["m1", "m2"] } },
      getDelayMs: 25,
    });
    const store = new JsonTranscriberIndexStore(f.kv, new BackendStorageLane());
    const [a, b, c] = await Promise.all([
      store.list("0xalice"),
      store.entries("0xalice"),
      store.listPending("0xalice"),
    ]);
    expect(a).toEqual(["m1", "m2"]);
    expect(b.ids).toEqual(["m1", "m2"]);
    expect(c).toEqual([]);
    expect(f.counts().gets).toBe(1);
  });

  test("uses kv.changes() to extend unchanged keys without kv.get and invalidate only changed/deleted keys", async () => {
    const start = Date.now();
    setSystemTime(start);
    let nextPage: JsonKvChangesPage = { changes: [], cursor: "c1", more: false };
    const f = fakeJsonKv({
      initial: {
        [`${TRANSCRIBER_INDEX_KEY_PREFIX}0xalice`]: { ids: ["a1"] },
        [`${TRANSCRIBER_INDEX_KEY_PREFIX}0xbob`]: { ids: ["b1"] },
      },
      changes: async () => nextPage,
    });
    const store = new JsonTranscriberIndexStore(f.kv, new BackendStorageLane());

    expect(await store.list("0xalice")).toEqual(["a1"]);
    expect(await store.list("0xbob")).toEqual(["b1"]);
    expect(f.counts()).toEqual({ gets: 2, puts: 0, changesCalls: 1 });

    // Advance past TTL: kv.changes() reports only bob changed; alice is extended with zero kv.get.
    f.rows.set(`${TRANSCRIBER_INDEX_KEY_PREFIX}0xbob`, { ids: ["b2", "b1"] });
    nextPage = {
      changes: [{ key: `${TRANSCRIBER_INDEX_KEY_PREFIX}0xbob`, deleted: false }],
      cursor: "c2",
      more: false,
    };
    setSystemTime(start + CACHE_TTL_MS + 1);
    expect(await store.list("0xalice")).toEqual(["a1"]);
    expect(await store.list("0xbob")).toEqual(["b2", "b1"]);
    expect(f.counts()).toEqual({ gets: 3, puts: 0, changesCalls: 2 });

    // Advance past TTL again: alice deleted in change feed, bob unchanged.
    f.rows.delete(`${TRANSCRIBER_INDEX_KEY_PREFIX}0xalice`);
    nextPage = {
      changes: [{ key: `${TRANSCRIBER_INDEX_KEY_PREFIX}0xalice`, deleted: true }],
      cursor: "c3",
      more: false,
    };
    setSystemTime(start + 2 * CACHE_TTL_MS + 2);
    expect(await store.list("0xbob")).toEqual(["b2", "b1"]);
    expect(await store.list("0xalice")).toEqual([]);
    expect(f.counts()).toEqual({ gets: 4, puts: 0, changesCalls: 3 });
  });

  test("resets cursor and falls back to full kv.get refresh on KvSyncResetError or sync error", async () => {
    const start = Date.now();
    setSystemTime(start);
    let step = 0;
    const cursors: Array<string | undefined> = [];
    const f = fakeJsonKv({
      initial: { [`${TRANSCRIBER_INDEX_KEY_PREFIX}0xalice`]: { ids: ["a1"] } },
      changes: async (_prefix, cursor) => {
        cursors.push(cursor);
        step++;
        if (step === 1) return { changes: [], cursor: "c1", more: false };
        if (step === 2) throw new KvSyncResetError();
        return { changes: [], cursor: "c2", more: false };
      },
    });
    const store = new JsonTranscriberIndexStore(f.kv, new BackendStorageLane());
    expect(await store.list("0xalice")).toEqual(["a1"]);
    expect(f.counts()).toEqual({ gets: 1, puts: 0, changesCalls: 1 });

    // Expired cursor triggers full refresh and drops the cursor for the next sync.
    f.rows.set(`${TRANSCRIBER_INDEX_KEY_PREFIX}0xalice`, { ids: ["a2"] });
    setSystemTime(start + CACHE_TTL_MS + 1);
    expect(await store.list("0xalice")).toEqual(["a2"]);
    expect(f.counts()).toEqual({ gets: 2, puts: 0, changesCalls: 2 });

    // Next sync after reset re-bootstraps without the old cursor, so the pre-cursor entry re-reads once.
    setSystemTime(start + 2 * CACHE_TTL_MS + 2);
    expect(await store.list("0xalice")).toEqual(["a2"]);
    expect(cursors).toEqual([undefined, "c1", undefined]);
    expect(f.counts()).toEqual({ gets: 3, puts: 0, changesCalls: 3 });

    // Once the new cursor is established, unchanged entries extend without another kv.get.
    setSystemTime(start + 3 * CACHE_TTL_MS + 3);
    expect(await store.list("0xalice")).toEqual(["a2"]);
    expect(cursors).toEqual([undefined, "c1", undefined, "c2"]);
    expect(f.counts()).toEqual({ gets: 3, puts: 0, changesCalls: 4 });
  });

  test("KvJsonKv skips kv.changes() when session lacks tinycloud.kv/sync and maps 410 to KvSyncResetError when granted", async () => {
    let calls = 0;
    const withoutSync = {
      getVerifiedSessionCapabilities: () => [
        { service: "tinycloud.kv", path: "transcriber/", actions: ["tinycloud.kv/get", "tinycloud.kv/put", "tinycloud.kv/del", "tinycloud.kv/list"] },
      ],
      kv: {
        changes: async () => { calls++; return { ok: true, data: { changes: [], cursor: "c1", more: false } }; },
      },
    } as unknown as TinyCloudNode;
    const disabled = new KvJsonKv(withoutSync);
    expect(await disabled.changes(TRANSCRIBER_INDEX_KEY_PREFIX)).toBeNull();
    expect(await disabled.changes(TRANSCRIBER_INDEX_KEY_PREFIX)).toBeNull();
    expect(calls).toBe(0);

    let mode: "ok" | "reset" | "forbidden" = "ok";
    const withSync = {
      getVerifiedSessionCapabilities: () => [
        { service: "tinycloud.kv", path: "transcriber/", actions: ["tinycloud.kv/sync"] },
      ],
      kv: {
        changes: async () => {
          calls++;
          if (mode === "reset") return { ok: false, error: { code: "KV_SYNC_RESET_REQUIRED", meta: { status: 410 } } };
          if (mode === "forbidden") return { ok: false, error: { code: "AUTH_UNAUTHORIZED", meta: { status: 403 } } };
          return { ok: true, data: { changes: [{ key: "0xalice", deleted: false, etag: '"e"', metadata: {} }], cursor: "c1", more: false } };
        },
      },
    } as unknown as TinyCloudNode;
    const enabled = new KvJsonKv(withSync);
    expect(await enabled.changes(TRANSCRIBER_INDEX_KEY_PREFIX)).toEqual({
      changes: [{ key: `${TRANSCRIBER_INDEX_KEY_PREFIX}0xalice`, deleted: false }],
      cursor: "c1",
      more: false,
    });
    mode = "reset";
    await expect(enabled.changes(TRANSCRIBER_INDEX_KEY_PREFIX, "c1")).rejects.toBeInstanceOf(KvSyncResetError);
    mode = "forbidden";
    expect(await enabled.changes(TRANSCRIBER_INDEX_KEY_PREFIX)).toBeNull();
    expect(await enabled.changes(TRANSCRIBER_INDEX_KEY_PREFIX)).toBeNull();
    expect(calls).toBe(3);
  });

  test("baseline !hadCursor sync evicts all pre-cached keys before reusing the cursor", async () => {
    const start = Date.now();
    setSystemTime(start);
    let step = 0;
    const f = fakeJsonKv({
      initial: {
        [`${TRANSCRIBER_INDEX_KEY_PREFIX}0xalice`]: { ids: ["a1"] },
        [`${TRANSCRIBER_INDEX_KEY_PREFIX}0xbob`]: { ids: ["b1"] },
      },
      changes: async () => {
        step++;
        if (step === 1) throw new Error("initial_sync_failed");
        return { changes: [], cursor: "c1", more: false };
      },
    });
    const store = new JsonTranscriberIndexStore(f.kv, new BackendStorageLane());
    expect(await store.list("0xalice")).toEqual(["a1"]);
    expect(await store.list("0xbob")).toEqual(["b1"]);
    expect(f.counts()).toEqual({ gets: 2, puts: 0, changesCalls: 1 });

    // Backing rows change while no cursor exists.
    f.rows.set(`${TRANSCRIBER_INDEX_KEY_PREFIX}0xalice`, { ids: ["a2"] });
    f.rows.set(`${TRANSCRIBER_INDEX_KEY_PREFIX}0xbob`, { ids: ["b2"] });

    // Establishing the initial cursor (!hadCursor) evicts both pre-cached keys.
    setSystemTime(start + CACHE_TTL_MS + 1);
    expect(await store.list("0xalice")).toEqual(["a2"]);
    expect(await store.list("0xbob")).toEqual(["b2"]);
    expect(f.counts()).toEqual({ gets: 4, puts: 0, changesCalls: 2 });

    // Subsequent sync with established cursor extends both keys with zero extra kv.get calls.
    setSystemTime(start + 2 * CACHE_TTL_MS + 2);
    expect(await store.list("0xalice")).toEqual(["a2"]);
    expect(await store.list("0xbob")).toEqual(["b2"]);
    expect(f.counts()).toEqual({ gets: 4, puts: 0, changesCalls: 3 });
  });

  test("KvJsonKv.changes() refreshes session on 401 and latches syncUnavailable only after post-refresh failure or 403", async () => {
    let signInCalls = 0;
    let calls = 0;
    const responses: Array<Record<string, unknown>> = [
      { ok: false, error: { code: "AUTH_UNAUTHORIZED", meta: { status: 401 } } },
      { ok: true, data: { changes: [{ key: "0xalice", deleted: false }], cursor: "c1", more: false } },
      { ok: false, error: { code: "AUTH_EXPIRED", meta: { status: 401 } } },
      { ok: true, data: { changes: [], cursor: "c2", more: false } },
    ];
    const node = {
      spaceId: "tinycloud:pkh:eip155:1:0xAbCdEf0123456789012345678901234567890123:applications",
      getVerifiedSessionCapabilities: () => [
        { service: "tinycloud.kv", space: "applications", path: "/", actions: ["tinycloud.kv/sync"] },
      ],
      signIn: async () => { signInCalls++; },
      kv: { changes: async () => { calls++; return responses.shift()!; } },
    } as unknown as TinyCloudNode;
    const kv = new KvJsonKv(node);

    expect(await kv.changes(TRANSCRIBER_INDEX_KEY_PREFIX)).toEqual({
      changes: [{ key: `${TRANSCRIBER_INDEX_KEY_PREFIX}0xalice`, deleted: false }],
      cursor: "c1",
      more: false,
    });
    expect(signInCalls).toBe(1);
    expect(calls).toBe(2);

    expect(await kv.changes(TRANSCRIBER_INDEX_KEY_PREFIX, "c1")).toEqual({
      changes: [],
      cursor: "c2",
      more: false,
    });
    expect(signInCalls).toBe(2);
    expect(calls).toBe(4);

    // Persistent 401 after refresh latches syncUnavailable instead of retrying forever.
    let failCalls = 0;
    let failSignIns = 0;
    const always401 = {
      spaceId: "tinycloud:pkh:eip155:1:0xAbCdEf0123456789012345678901234567890123:applications",
      getVerifiedSessionCapabilities: () => [
        { service: "tinycloud.kv", space: "tinycloud:pkh:eip155:1:0xabcdef0123456789012345678901234567890123:applications", path: "transcriber/", actions: ["tinycloud.kv/sync"] },
      ],
      signIn: async () => { failSignIns++; },
      kv: { changes: async () => { failCalls++; return { ok: false, error: { code: "AUTH_REQUIRED", meta: { status: 401 } } }; } },
    } as unknown as TinyCloudNode;
    const latched = new KvJsonKv(always401);
    expect(await latched.changes(TRANSCRIBER_INDEX_KEY_PREFIX)).toBeNull();
    expect(await latched.changes(TRANSCRIBER_INDEX_KEY_PREFIX)).toBeNull();
    expect(failSignIns).toBe(1);
    expect(failCalls).toBe(2);

    // AUTH_UNAUTHORIZED with status 403 does not refresh session and latches immediately.
    let forbiddenSignIns = 0;
    let forbiddenCalls = 0;
    const forbidden403 = {
      signIn: async () => { forbiddenSignIns++; },
      kv: { changes: async () => { forbiddenCalls++; return { ok: false, error: { code: "AUTH_UNAUTHORIZED", meta: { status: 403 } } }; } },
    } as unknown as TinyCloudNode;
    const forbiddenKv = new KvJsonKv(forbidden403);
    expect(await forbiddenKv.changes(TRANSCRIBER_INDEX_KEY_PREFIX)).toBeNull();
    expect(await forbiddenKv.changes(TRANSCRIBER_INDEX_KEY_PREFIX)).toBeNull();
    expect(forbiddenSignIns).toBe(0);
    expect(forbiddenCalls).toBe(1);

    // Mismatched entry.space is rejected without calling kv.changes().
    let wrongSpaceCalls = 0;
    const wrongSpace = {
      spaceId: "tinycloud:pkh:eip155:1:0xAbCdEf0123456789012345678901234567890123:applications",
      getVerifiedSessionCapabilities: () => [
        { service: "tinycloud.kv", space: "secrets", path: "/", actions: ["tinycloud.kv/sync"] },
      ],
      kv: { changes: async () => { wrongSpaceCalls++; return { ok: true, data: { changes: [], cursor: "c1", more: false } }; } },
    } as unknown as TinyCloudNode;
    expect(await new KvJsonKv(wrongSpace).changes(TRANSCRIBER_INDEX_KEY_PREFIX)).toBeNull();
    expect(wrongSpaceCalls).toBe(0);
  });

  test("failed kv.put in update() and beginCreate() evicts cached rows so subsequent writes re-read", async () => {
    const aliceKey = `${TRANSCRIBER_INDEX_KEY_PREFIX}0xalice`;
    const bobKey = `${TRANSCRIBER_INDEX_KEY_PREFIX}0xbob`;
    const rows = new Map<string, unknown>([
      [aliceKey, { ids: ["a1"] }],
      [bobKey, { ids: ["b1"] }],
    ]);
    let failPut = false;
    let gets = 0;
    const kv: JsonKv = {
      async get<T>(key: string) {
        gets++;
        return (rows.has(key) ? structuredClone(rows.get(key)) : null) as T | null;
      },
      async put(key, value) {
        if (failPut) throw new Error("put_failed");
        rows.set(key, structuredClone(value));
      },
      async remove(key) { rows.delete(key); },
      async keys(prefix) { return [...rows.keys()].filter(key => key.startsWith(prefix)); },
    };
    const store = new JsonTranscriberIndexStore(kv, new BackendStorageLane());

    // Warm both entries.
    expect(await store.list("0xalice")).toEqual(["a1"]);
    expect(await store.list("0xbob")).toEqual(["b1"]);
    expect(gets).toBe(2);

    // Fail update() and simulate external state advancement before retry.
    failPut = true;
    await expect(store.add("0xalice", "a2")).rejects.toThrow("put_failed");
    rows.set(aliceKey, { ids: ["a_remote"] });
    failPut = false;
    await store.add("0xalice", "a3");
    expect(gets).toBe(3);
    expect(await store.list("0xalice")).toEqual(["a3", "a_remote"]);

    // Fail beginCreate() and simulate external state advancement before retry.
    failPut = true;
    await expect(store.beginCreate("0xbob", { key: "k1", hash: "h1", createdAt: 1 })).rejects.toThrow("put_failed");
    rows.set(bobKey, { ids: ["b_remote"] });
    failPut = false;
    const created = await store.beginCreate("0xbob", { key: "k1", hash: "h1", createdAt: 1 });
    expect(gets).toBe(4);
    expect(created.ids).toEqual(["b_remote"]);
    expect(await store.listPending("0xbob")).toEqual([{ key: "k1", hash: "h1", createdAt: 1 }]);
  });

  test("forget() and update() prevent stale view() results from repopulating cache", async () => {
    const aliceKey = `${TRANSCRIBER_INDEX_KEY_PREFIX}0xalice`;
    const rows = new Map<string, unknown>([[aliceKey, { ids: ["stale"] }]]);
    let gets = 0;
    let releaseGet: (() => void) | undefined;
    let markGetStarted: (() => void) | undefined;
    const getStarted = new Promise<void>(resolve => { markGetStarted = resolve; });
    let holdFirstGet = true;
    const kv: JsonKv = {
      async get<T>(key: string) {
        gets++;
        const snapshot = rows.has(key) ? structuredClone(rows.get(key)) : null;
        if (holdFirstGet) {
          holdFirstGet = false;
          markGetStarted?.();
          await new Promise<void>(resolve => { releaseGet = resolve; });
        }
        return snapshot as T | null;
      },
      async put(key, value) { rows.set(key, structuredClone(value)); },
      async remove(key) { rows.delete(key); },
      async keys(prefix) { return [...rows.keys()].filter(key => key.startsWith(prefix)); },
    };
    const store = new JsonTranscriberIndexStore(kv, new BackendStorageLane());

    // forget() called mid-view() bumps generation immediately, blocking stale cache fill.
    const inflightView = store.list("0xalice");
    await getStarted;
    const forgetting = store.forget("0xalice");
    releaseGet?.();
    const [seen] = await Promise.all([inflightView, forgetting]);
    expect(seen).toEqual(["stale"]);
    expect(await store.list("0xalice")).toEqual([]);
    expect(gets).toBe(2);

    // update() queued behind an in-flight view() supersedes the cached entry.
    holdFirstGet = true;
    rows.set(aliceKey, { ids: ["m1"] });
    await store.forget("0xalice");
    rows.set(aliceKey, { ids: ["m1"] });
    let markSecondGet: (() => void) | undefined;
    const secondGetStarted = new Promise<void>(resolve => { markSecondGet = resolve; });
    markGetStarted = () => markSecondGet?.();
    const pendingRead = store.list("0xalice");
    await secondGetStarted;
    const pendingAdd = store.add("0xalice", "m2");
    releaseGet?.();
    await Promise.all([pendingRead, pendingAdd]);
    expect(await store.list("0xalice")).toEqual(["m2", "m1"]);
  });

  test("bounds cacheGeneration while preserving stale in-flight read protection via generationFloor", async () => {
    const aliceKey = `${TRANSCRIBER_INDEX_KEY_PREFIX}0xalice`;
    const rows = new Map<string, unknown>([[aliceKey, { ids: ["stale"] }]]);
    let gets = 0;
    let releaseGet: (() => void) | undefined;
    let markGetStarted: (() => void) | undefined;
    const getStarted = new Promise<void>(resolve => { markGetStarted = resolve; });
    let holdFirstGet = true;
    const kv: JsonKv = {
      async get<T>(key: string) {
        gets++;
        const snapshot = rows.has(key) ? structuredClone(rows.get(key)) : null;
        if (holdFirstGet) {
          holdFirstGet = false;
          markGetStarted?.();
          await new Promise<void>(resolve => { releaseGet = resolve; });
        }
        return snapshot as T | null;
      },
      async put(key, value) { rows.set(key, structuredClone(value)); },
      async remove(key) { rows.delete(key); },
      async keys(prefix) { return [...rows.keys()].filter(key => key.startsWith(prefix)); },
    };
    const store = new JsonTranscriberIndexStore(kv, new BackendStorageLane(), { maxGenerationEntries: 4 });

    const inflightView = store.list("0xalice");
    await getStarted;
    const forgettingAlice = store.forget("0xalice");

    // Forget many unrelated keys so pruning evicts alice's generation entry and advances generationFloor.
    const unrelatedForgets = Array.from({ length: 20 }, (_, i) => store.forget(`0xuser${i}`));
    const genMap = (store as unknown as { cacheGeneration: Map<string, number> }).cacheGeneration;
    expect(genMap.size).toBeLessThanOrEqual(4);

    releaseGet?.();
    const [seen] = await Promise.all([inflightView, forgettingAlice, ...unrelatedForgets]);
    expect(seen).toEqual(["stale"]);

    // Even after alice's generation map entry was pruned, the raised floor blocks stale repopulation.
    expect(await store.list("0xalice")).toEqual([]);
    expect(gets).toBe(2);
  });

  test("KvJsonKv uses conditional ifNoneMatch/ifMatch updates and reloads on conflict in update() and beginCreate()", async () => {
    let version = 0;
    const rows = new Map<string, { value: unknown; etag: string }>();
    const conditions: Array<{ ifMatch?: string; ifNoneMatch?: "*" } | undefined> = [];
    let omitPutEtag = false;
    let alwaysConflict = false;
    let getCalls = 0;

    const node = {
      kv: {
        get: async (key: string) => {
          getCalls++;
          const entry = rows.get(key);
          if (!entry) return { ok: false, error: { code: "KV_NOT_FOUND", message: `Key not found: ${key}`, service: "kv" } };
          return { ok: true, data: { data: structuredClone(entry.value), headers: { etag: entry.etag } } };
        },
        put: async (key: string, value: unknown, options?: { ifMatch?: string; ifNoneMatch?: "*" }) => {
          conditions.push(options);
          const current = rows.get(key);
          if (alwaysConflict) {
            return { ok: false, error: { code: "KV_PRECONDITION_FAILED", message: "conflict", meta: { status: 412 } } };
          }
          if (options?.ifNoneMatch === "*" && current) {
            return { ok: false, error: { code: "KV_PRECONDITION_FAILED", message: "exists", meta: { status: 412 } } };
          }
          if (options?.ifMatch !== undefined && current?.etag !== options.ifMatch) {
            return { ok: false, error: { code: "KV_PRECONDITION_FAILED", message: "stale", meta: { status: 412 } } };
          }
          const etag = `"v${++version}"`;
          rows.set(key, { value: structuredClone(value), etag });
          return { ok: true, data: { data: undefined, headers: omitPutEtag ? {} : { etag } } };
        },
        delete: async (key: string) => {
          rows.delete(key);
          return { ok: true, data: {} };
        },
        list: async ({ prefix }: { prefix: string }) => ({
          ok: true,
          data: { keys: [...rows.keys()].filter(key => key.startsWith(prefix)), truncated: false },
        }),
      },
    } as unknown as TinyCloudNode;

    const aliceKey = `${TRANSCRIBER_INDEX_KEY_PREFIX}0xalice`;
    const store = new JsonTranscriberIndexStore(new KvJsonKv(node), new BackendStorageLane());

    // Initial write uses ifNoneMatch: "*".
    await store.add("0xalice", "m1");
    expect(conditions[0]).toEqual({ ifNoneMatch: "*" });
    expect(rows.get(aliceKey)?.etag).toBe('"v1"');

    // Simulate another backend updating the row before this instance writes again.
    rows.set(aliceKey, { value: { ids: ["other", "m1"] }, etag: '"v99"' });
    await store.add("0xalice", "m2");
    expect(conditions[1]).toEqual({ ifMatch: '"v1"' });
    expect(conditions[2]).toEqual({ ifMatch: '"v99"' });
    expect(await store.list("0xalice")).toEqual(["m2", "other", "m1"]);

    // beginCreate() also reloads and merges on precondition conflict.
    rows.set(aliceKey, { value: { ids: ["remote", "m2", "other", "m1"] }, etag: '"v100"' });
    const created = await store.beginCreate("0xalice", { key: "k1", hash: "h1", createdAt: 1 });
    expect(created.ids).toEqual(["remote", "m2", "other", "m1"]);
    expect(await store.listPending("0xalice")).toEqual([{ key: "k1", hash: "h1", createdAt: 1 }]);

    // If put omits headers.etag, the next write re-reads via getWithEtag before conditional put.
    omitPutEtag = true;
    const getsBefore = getCalls;
    await store.add("0xalice", "m3");
    omitPutEtag = false;
    await store.add("0xalice", "m4");
    expect(getCalls).toBe(getsBefore + 1);

    // Exhausting conflict retries rejects with KvPreconditionFailedError and evicts cache.
    alwaysConflict = true;
    await expect(store.add("0xalice", "m5")).rejects.toBeInstanceOf(KvPreconditionFailedError);
    alwaysConflict = false;
    const getsAfterConflict = getCalls;
    expect(await store.list("0xalice")).toEqual(["m4", "m3", "remote", "m2", "other", "m1"]);
    expect(getCalls).toBe(getsAfterConflict + 1);
  });
});
