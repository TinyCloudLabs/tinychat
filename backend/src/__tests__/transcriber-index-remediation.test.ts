import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { BackendStorageLane } from "../services/backend-storage-lane.js";
import {
  CACHE_TTL_MS,
  JsonTranscriberIndexStore,
  KvJsonKv,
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
});
