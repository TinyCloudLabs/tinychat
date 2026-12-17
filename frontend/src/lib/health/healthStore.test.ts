// Encrypted `:health` space storage tests (health/v1 named key + daily KV paths).

import { describe, expect, test } from "bun:test";
import type { KeyDescriptor, NamedKeyEnvelope } from "@tinycloud/sdk-services/encryption/named-keys";

import { encryptionNetworkId } from "../connectors/encryptionGrant";
import {
  HEALTH_KEY_PATH,
  HEALTH_RECORD_SCHEMA,
  HEALTH_SPACE_NAME,
  deleteAllHealthDailyRecords,
  healthDailyKvKey,
  healthDailyKvPrefix,
  healthOwnerDid,
  healthRecordAadBase64,
  healthRecordAadJson,
  healthSpaceId,
  loadHealthDailyRecord,
  loadRecentHealthDailyRecords,
  saveHealthDailySummaries,
  toHealthDailyRecords,
  validateHealthKeyEnvelope,
  type HealthStoreClient,
} from "./healthStore";
import type { HealthDailySummaries } from "./nativeHealth";

const OWNER_ADDRESS = "0x1234567890abcdef1234567890abcdef12345678";

function createHealthStoreFake(opts: {
  requireHostedFirst?: boolean;
  failOnPutIndex?: number;
  pageSize?: number;
  keyKind?: string;
  keyState?: string;
} = {}) {
  const spaceId = healthSpaceId(OWNER_ADDRESS, 1);
  const networkId = encryptionNetworkId(OWNER_ADDRESS, 1);
  const store = new Map<string, unknown>();
  const hostedSpaces = new Set<string>(opts.requireHostedFirst ? [] : [HEALTH_SPACE_NAME]);
  let hostEnsureCalls = 0;
  let putCount = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const usedSpaces: string[] = [];

  const descriptor: KeyDescriptor = {
    networkId,
    keyPath: HEALTH_KEY_PATH,
    alg: "x25519-aes256gcm/v1",
    keyVersion: 1,
    publicEncryptionKey: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
    kind: opts.keyKind ?? "deterministic",
    state: opts.keyState ?? "active",
  };

  const client: HealthStoreClient = {
    session: () => ({ address: OWNER_ADDRESS, chainId: 1, sessionKey: "sk", signature: "sig", siwe: "" }) as ReturnType<HealthStoreClient["session"]>,
    async ensureOwnedSpaceHosted(name: string) {
      hostEnsureCalls += 1;
      hostedSpaces.add(name);
      return spaceId;
    },
    keys: {
      async ensureKey(keyPath: string, keyOpts?: { networkId?: string }) {
        expect(keyPath).toBe(HEALTH_KEY_PATH);
        expect(keyOpts?.networkId).toBe(networkId);
        return descriptor;
      },
      async encrypt(keyPath: string, plaintext: Uint8Array, encOpts?: { networkId?: string; aad?: Uint8Array }) {
        const aadBytes = encOpts?.aad ?? new Uint8Array();
        const aadStr = btoa(String.fromCharCode(...aadBytes));
        const cipherStr = btoa(String.fromCharCode(...plaintext));
        const env: NamedKeyEnvelope = {
          v: 2,
          networkId: encOpts?.networkId ?? networkId,
          keyPath,
          alg: "x25519-aes256gcm/v1",
          keyVersion: 1,
          encryptedSymmetricKey: "wrapped-key",
          encryptedSymmetricKeyHash: "wrapped-hash",
          ciphertext: cipherStr,
          aad: aadStr,
        };
        return env;
      },
      async decrypt(envelope: NamedKeyEnvelope) {
        const bin = atob(envelope.ciphertext);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes;
      },
    } as unknown as HealthStoreClient["keys"],
    kvForSpace(targetSpaceId: string) {
      usedSpaces.push(targetSpaceId);
      return {
        async put(key: string, value: unknown) {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await Promise.resolve();
          inFlight -= 1;
          if (!hostedSpaces.has(HEALTH_SPACE_NAME)) {
            return { ok: false, error: { code: "SPACE_NOT_FOUND", message: "Space not found (404)" } };
          }
          if (opts.failOnPutIndex === putCount) {
            return { ok: false, error: { code: "KV_ERROR", message: "write failed" } };
          }
          putCount += 1;
          store.set(key, value);
          return { ok: true, data: {} };
        },
        async get(key: string) {
          if (!hostedSpaces.has(HEALTH_SPACE_NAME)) {
            return { ok: false, error: { code: "SPACE_NOT_FOUND", message: "Space not found" } };
          }
          if (!store.has(key)) {
            return { ok: false, error: { code: "KV_NOT_FOUND", message: "missing" } };
          }
          return { ok: true, data: { data: store.get(key) } };
        },
        async list(listOpts?: { path?: string; cursor?: string }) {
          if (!hostedSpaces.has(HEALTH_SPACE_NAME)) {
            return { ok: false, error: { code: "SPACE_NOT_FOUND", message: "Space not found" } };
          }
          const prefix = listOpts?.path ?? "";
          const matched = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
          const offset = listOpts?.cursor ? Number(listOpts.cursor) : 0;
          const size = opts.pageSize ?? 100;
          const slice = matched.slice(offset, offset + size);
          const nextOffset = offset + size;
          const hasMore = nextOffset < matched.length;
          return {
            ok: true,
            data: {
              keys: slice,
              pagination: { hasMore, nextCursor: hasMore ? String(nextOffset) : null },
            },
          };
        },
        async delete(key: string) {
          if (!store.has(key)) return { ok: false, error: { code: "KV_NOT_FOUND", message: "missing" } };
          store.delete(key);
          return { ok: true, data: {} };
        },
      } as unknown as ReturnType<HealthStoreClient["kvForSpace"]>;
    },
  };

  return { client, store, spaceId, networkId, getHostEnsureCalls: () => hostEnsureCalls, getMaxInFlight: () => maxInFlight, usedSpaces };
}

const sampleSummaries: HealthDailySummaries = {
  platform: "ios",
  source: "healthkit",
  timeZone: "Europe/Paris",
  readAt: Date.parse("2026-12-13T08:00:00.000Z"),
  readStateKnowable: false,
  notGranted: [],
  days: [
    { date: "2026-12-11", steps: null, sleepMinutes: null, sleepBlocks: 0, heartRate: null, restingHeartRateBpm: null, hrvMs: null, sources: [] },
    {
      date: "2026-12-12",
      steps: 8420,
      sleepMinutes: 462,
      sleepBlocks: 1,
      coreSleepMinutes: 260,
      deepSleepMinutes: 94,
      remSleepMinutes: 108,
      heartRate: { min: 49, avg: 66, max: 132 },
      restingHeartRateBpm: 54,
      hrvMs: 68,
      sources: ["watch.app", "health.app"],
    },
    { date: "2026-12-13", steps: 1450, sleepMinutes: null, sleepBlocks: 0, heartRate: null, restingHeartRateBpm: 55, hrvMs: null, sources: ["phone.app"] },
  ],
};

describe("healthStore (:health + health/v1)", () => {
  test("isolates space ID to :health and uses sources/healthkit/daily/{YYYY-MM-DD}", () => {
    const space = healthSpaceId(OWNER_ADDRESS, 1);
    expect(space).toBe("tinycloud:pkh:eip155:1:0x1234567890AbcdEF1234567890aBcdef12345678:health");
    expect(space).not.toContain(":applications");
    expect(space).not.toContain(":biometrics");

    const key = healthDailyKvKey("2026-12-12");
    expect(key).toBe("sources/healthkit/daily/2026-12-12");
    expect(key).not.toContain("exo-health");
    expect(key).not.toContain("connectors");
    expect(() => healthDailyKvKey("12-12-2026")).toThrow();
  });

  test("filters empty days and preserves all 5 metrics and sleep stages", () => {
    const records = toHealthDailyRecords(sampleSummaries);
    expect(records.map((r) => r.date)).toEqual(["2026-12-12", "2026-12-13"]);
    expect(records[0]).toEqual({
      schema: HEALTH_RECORD_SCHEMA,
      date: "2026-12-12",
      timeZone: "Europe/Paris",
      platform: "ios",
      source: "healthkit",
      steps: 8420,
      sleepMinutes: 462,
      sleepBlocks: 1,
      coreSleepMinutes: 260,
      deepSleepMinutes: 94,
      remSleepMinutes: 108,
      heartRate: { min: 49, avg: 66, max: 132 },
      restingHeartRateBpm: 54,
      hrvMs: 68,
      dataSources: ["health.app", "watch.app"],
      readStateKnowable: false,
      readAt: "2026-12-13T08:00:00.000Z",
    });
  });

  test("lazily provisions :health once on first put, encrypts sequentially with health/v1 + canonical AAD, and round-trips", async () => {
    const { client, store, spaceId, networkId, getHostEnsureCalls, getMaxInFlight, usedSpaces } = createHealthStoreFake({
      requireHostedFirst: true,
    });

    // Reading before any write never triggers ensureOwnedSpaceHosted.
    const emptyLoad = await loadHealthDailyRecord(client, "2026-12-12");
    expect(emptyLoad).toEqual({ ok: true, data: null });
    expect(getHostEnsureCalls()).toBe(0);

    const saveRes = await saveHealthDailySummaries(client, sampleSummaries);
    expect(saveRes).toEqual({ ok: true, data: { saved: ["2026-12-12", "2026-12-13"], skipped: 1, spaceId } });
    expect(getHostEnsureCalls()).toBe(1);
    expect(getMaxInFlight()).toBe(1);
    expect(usedSpaces.every((s) => s === spaceId)).toBe(true);

    const storedEnv = store.get("sources/healthkit/daily/2026-12-12") as NamedKeyEnvelope;
    expect(storedEnv.v).toBe(2);
    expect(storedEnv.keyPath).toBe("health/v1");
    expect(storedEnv.networkId).toBe(networkId);
    expect(storedEnv.aad).toBe(healthRecordAadBase64(healthOwnerDid(OWNER_ADDRESS, 1), spaceId, "sources/healthkit/daily/2026-12-12"));

    const loaded = await loadHealthDailyRecord(client, "2026-12-12");
    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(loaded.data?.coreSleepMinutes).toBe(260);
  });

  test("rejects non-deterministic or blocked health/v1 key descriptors", async () => {
    const wrongKind = createHealthStoreFake({ keyKind: "deletable" });
    const res1 = await saveHealthDailySummaries(wrongKind.client, sampleSummaries);
    expect(res1.ok).toBe(false);

    const blocked = createHealthStoreFake({ keyState: "blocked" });
    const res2 = await saveHealthDailySummaries(blocked.client, sampleSummaries);
    expect(res2.ok).toBe(false);
  });

  test("loadHealthDailyRecord fails closed on plaintext, v1 envelopes, wrong keyPath, swapped-day AAD, and date mismatch", async () => {
    const { client, store, spaceId, networkId } = createHealthStoreFake();
    await saveHealthDailySummaries(client, sampleSummaries);

    const validEnv = store.get("sources/healthkit/daily/2026-12-12") as NamedKeyEnvelope;
    const ownerDid = healthOwnerDid(OWNER_ADDRESS, 1);

    // 1. Swapped envelope from 2026-12-12 placed into 2026-12-13 fails AAD binding check.
    store.set("sources/healthkit/daily/2026-12-13", validEnv);
    const swapped = await loadHealthDailyRecord(client, "2026-12-13");
    expect(swapped.ok).toBe(false);
    if (!swapped.ok) expect(swapped.error.code).toBe("HEALTH_ENVELOPE_INVALID");

    // 2. Plaintext JSON fails envelope validation.
    store.set("sources/healthkit/daily/2026-12-10", { schema: HEALTH_RECORD_SCHEMA, date: "2026-12-10", source: "healthkit" });
    const plaintext = await loadHealthDailyRecord(client, "2026-12-10");
    expect(plaintext.ok).toBe(false);

    // 3. v1 root-key or wrong keyPath fails.
    expect(
      validateHealthKeyEnvelope(
        { ...validEnv, v: 1 },
        { networkId, ownerDid, spaceId, key: "sources/healthkit/daily/2026-12-12" },
      ),
    ).toBeNull();
    expect(
      validateHealthKeyEnvelope(
        { ...validEnv, keyPath: "apps/other" },
        { networkId, ownerDid, spaceId, key: "sources/healthkit/daily/2026-12-12" },
      ),
    ).toBeNull();

    // 4. Valid envelope whose inner decrypted date doesn't match the KV key fails closed.
    const innerMismatchKey = "sources/healthkit/daily/2026-12-14";
    const mismatchAad = healthRecordAadJson(ownerDid, spaceId, innerMismatchKey);
    store.set(innerMismatchKey, {
      ...validEnv,
      aad: healthRecordAadBase64(ownerDid, spaceId, innerMismatchKey),
      ciphertext: btoa(JSON.stringify({ ...toHealthDailyRecords(sampleSummaries)[0], date: "2026-12-01" })),
    });
    expect(mismatchAad).toContain(innerMismatchKey);
    const badInner = await loadHealthDailyRecord(client, "2026-12-14");
    expect(badInner.ok).toBe(false);
    if (!badInner.ok) expect(badInner.error.code).toBe("STORE_CORRUPT_HEALTH");
  });

  test("loadRecentHealthDailyRecords and deleteAllHealthDailyRecords paginate across keys cleanly", async () => {
    const { client, store } = createHealthStoreFake({ pageSize: 1 });
    await saveHealthDailySummaries(client, sampleSummaries);
    // Add an unrelated key outside prefix to verify prefix isolation during list/delete.
    store.set("other/key", { keep: true });

    const recent = await loadRecentHealthDailyRecords(client, { limit: 7 });
    expect(recent.ok).toBe(true);
    if (recent.ok) expect(recent.data.map((r) => r.date)).toEqual(["2026-12-12", "2026-12-13"]);

    const deleted = await deleteAllHealthDailyRecords(client);
    expect(deleted).toEqual({ ok: true, data: { deleted: 2 } });
    expect(store.has(`${healthDailyKvPrefix()}2026-12-12`)).toBe(false);
    expect(store.has(`${healthDailyKvPrefix()}2026-12-13`)).toBe(false);
    expect(store.has("other/key")).toBe(true);
  });

  test("saveHealthDailySummaries reads active descriptor via describeKey without calling ensureKey, and falls back when null", async () => {
    const { client, networkId } = createHealthStoreFake();
    const activeDescriptor: KeyDescriptor = {
      networkId,
      keyPath: HEALTH_KEY_PATH,
      alg: "x25519-aes256gcm/v1",
      keyVersion: 1,
      publicEncryptionKey: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
      kind: "deterministic",
      state: "active",
    };

    let describeCalls = 0;
    let ensureCalls = 0;
    const describeOnlyClient: HealthStoreClient = {
      ...client,
      keys: {
        ...client.keys,
        async describeKey(keyPath: string, keyOpts?: { networkId?: string }) {
          describeCalls += 1;
          expect(keyPath).toBe(HEALTH_KEY_PATH);
          expect(keyOpts?.networkId).toBe(networkId);
          return activeDescriptor;
        },
        async ensureKey() {
          ensureCalls += 1;
          return activeDescriptor;
        },
      } as unknown as HealthStoreClient["keys"],
    };

    const res1 = await saveHealthDailySummaries(describeOnlyClient, sampleSummaries);
    expect(res1.ok).toBe(true);
    expect(describeCalls).toBe(1);
    expect(ensureCalls).toBe(0);

    let fallbackDescribeCalls = 0;
    let fallbackEnsureCalls = 0;
    const fallbackClient: HealthStoreClient = {
      ...client,
      keys: {
        ...client.keys,
        async describeKey() {
          fallbackDescribeCalls += 1;
          return null;
        },
        async ensureKey() {
          fallbackEnsureCalls += 1;
          return activeDescriptor;
        },
      } as unknown as HealthStoreClient["keys"],
    };

    const res2 = await saveHealthDailySummaries(fallbackClient, sampleSummaries);
    expect(res2.ok).toBe(true);
    expect(fallbackDescribeCalls).toBe(1);
    expect(fallbackEnsureCalls).toBe(1);
  });
});
