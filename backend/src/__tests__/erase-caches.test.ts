import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { TRUSTBOT_READ_GRANT_KEY_PREFIX, TrustBotReadGrants, type ReadGrantStore } from "../trustbot-reads/grants.js";
import { KvTranscriptDeliveryStore } from "../services/transcript-delivery.js";
import { CredentialStore, InMemoryCredentialRowStore } from "../services/credential-store.js";

const A = "0x7d033300000000000000000000000000000073f2";
const B = "0xb1b1b10000000000000000000000000000001111";

describe("the delivery state is evicted with its row", () => {
  function jsonKv() {
    const rows = new Map<string, unknown>();
    return {
      rows,
      kv: {
        async get<T>(key: string) { return structuredClone(rows.get(key) ?? null) as T | null; },
        async put(key: string, value: unknown) { rows.set(key, structuredClone(value)); },
        async remove(key: string) { rows.delete(key); },
        async keys(prefix: string) { return [...rows.keys()].filter((key) => key.startsWith(prefix)); },
        async putIfAbsent() { return true; },
      },
    };
  }

  test("a state staged or read before the erase is not served after it", async () => {
    const f = jsonKv();
    const store = new KvTranscriptDeliveryStore(f.kv as never);
    await store.write(A, { v: 1, done: { m1: 1 }, watch: {}, retry: {}, confirm: {} } as never);
    store.stage(A, { v: 1, done: { m1: 1, m2: 2 }, watch: {}, retry: {}, confirm: {} } as never);
    expect(Object.keys((await store.read(A)).done)).toEqual(["m1", "m2"]);
    await store.remove(A);
    expect(f.rows.size).toBe(0);
    expect((await store.read(A)).done).toEqual({});
  });

  test("another address is untouched", async () => {
    const f = jsonKv();
    const store = new KvTranscriptDeliveryStore(f.kv as never);
    await store.write(A, { v: 1, done: { a: 1 }, watch: {}, retry: {}, confirm: {} } as never);
    await store.write(B, { v: 1, done: { b: 1 }, watch: {}, retry: {}, confirm: {} } as never);
    await store.remove(A);
    expect(Object.keys((await store.read(B)).done)).toEqual(["b"]);
  });
});

describe("a credential custody is evicted by the domain delete", () => {
  test("a deleted row is not served from the cache", async () => {
    const rows = new InMemoryCredentialRowStore();
    const credentials = new CredentialStore(rows, { master: () => "Zk9pQ2xUb0FzRHZFcldxTnBZeEhtQjNnU2o1dDBjMD0=", previousMaster: () => null });
    await credentials.store({ source: "fireflies", address: A, secret: { kind: "api_key", apiKey: "secret" } });
    expect(await credentials.status("fireflies", A)).not.toBeNull();
    await credentials.delete("fireflies", A);
    expect(await credentials.status("fireflies", A)).toBeNull();
    // Deleting a row that is not there is not an error.
    await credentials.delete("fireflies", A);
  });
});

describe("TrustBot read grants erase their own sealed record", () => {
  const prefix = `${TRUSTBOT_READ_GRANT_KEY_PREFIX}v1/reader/`;
  function grants(store: ReadGrantStore) {
    return new TrustBotReadGrants({
      reader: { did: "did:key:z6MkReader", useDelegation: async () => { throw new Error("not used"); }, computeDelegationCid: () => "cid" } as never,
      store, host: "http://127.0.0.1:9", sealSecret: new Uint8Array(randomBytes(32)), keyPrefix: prefix,
    });
  }

  test("names the record's key and deletes it with its ETag, for an owner in any case", async () => {
    const rows = new Map<string, { value: string; etag: string }>([[`${prefix}${A}`, { value: "sealed", etag: '"e1"' }], [`${prefix}${B}`, { value: "other", etag: '"e2"' }]]);
    const deletes: Array<[string, string]> = [];
    const store: ReadGrantStore = {
      async get(key) { return rows.get(key); },
      async put() { return true; },
      async delete(key, condition) { deletes.push([key, condition.ifMatch]); return rows.delete(key); },
    };
    const g = grants(store);
    expect(g.recordKey(A.toUpperCase().replace("0X", "0x"))).toBe(`${prefix}${A}`);
    await g.erase(A.toUpperCase().replace("0X", "0x"));
    expect(deletes).toEqual([[`${prefix}${A}`, '"e1"']]);
    expect(rows.has(`${prefix}${B}`)).toBe(true);
    // A second erase is a no-op.
    await g.erase(A);
    expect(deletes).toHaveLength(1);
  });

  test("retries a record that changed meanwhile, and fails when it keeps changing", async () => {
    let etag = 0;
    const rows = new Map<string, { value: string; etag: string }>([[`${prefix}${A}`, { value: "sealed", etag: '"0"' }]]);
    const store: ReadGrantStore = {
      async get(key) { const row = rows.get(key); return row && { ...row }; },
      async put() { return true; },
      async delete(key, condition) {
        const row = rows.get(key);
        if (!row || row.etag !== condition.ifMatch) return false;
        rows.delete(key);
        return true;
      },
    };
    const changing: ReadGrantStore = { ...store, async get(key) { const row = rows.get(key); if (row) row.etag = `"${++etag}"`; return row && { ...row, etag: `"${etag - 1}"` }; } };
    await expect(grants(changing).erase(A)).rejects.toThrow("erase_changed");
    await grants(store).erase(A);
    expect(rows.size).toBe(0);
  });
});
