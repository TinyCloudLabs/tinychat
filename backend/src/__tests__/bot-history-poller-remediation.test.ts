import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { makePkhSpaceId } from "@tinycloud/sdk-core";
import { BotHistory, GRANT_KEYS_CACHE_TTL_MS, HISTORY_PREFIX, historyBotId, historyHash } from "../bot-history";
import { BotsRegistry, registryKey, type Bot } from "../bots-registry";
import { startBotHistoryDrain } from "../routes/bot-history";
import type { BotsConfig } from "../routes/bots";
import * as serviceCalls from "../../../bots/src/signed-call";
import { fakeRegistryStore } from "./helpers/fake-registry-store";
import { computeDelegationCid, makeSignedTranscriptGrant } from "./helpers/transcript-grant";

const ownerKey = `0x${"11".repeat(32)}` as const;
const owner = privateKeyToAccount(ownerKey).address;
const secret = "b".repeat(64);
const backendDid = "did:pkh:eip155:1:0x141f8c2b0fc5d114875f02627deb085e46ddd810";
const host = "http://127.0.0.1:9137";
const KEY_A = "ab".repeat(16);
const space = makePkhSpaceId(owner, 1, "applications");
const directory = (key?: string) => `${HISTORY_PREFIX}${historyBotId(owner, key)}/`;
const grantFor = async (key?: string) => {
  const grant = await makeSignedTranscriptGrant({
    privateKey: ownerKey,
    att: { [`${space}/kv/${directory(key)}`]: { "tinycloud.kv/get": [{}], "tinycloud.kv/put": [{}] } },
  });
  return { grant, envelope: { serialized: grant.serialized, siwe: grant.siwe, signature: grant.signature } };
};
const bot = (key: string): Bot => ({
  key, name: key.slice(0, 4), shape: "pebble", colour: "blue", environment: "private", state: "active",
  createdAt: "2026-11-01T00:00:00.000Z",
});
const batchFor = (seq = 1) => ({
  v: 1, generation: "0".repeat(32), seq, challenge: "1".repeat(64), record: { type: "user", text: "hi" },
});
const notFound = (key: string) => ({ ok: false, error: { code: "KV_NOT_FOUND", message: `Key not found: ${key}`, service: "kv" } });

function createBackend(options: { putEtag?: string; putFail?: boolean; listDelayMs?: number } = {}) {
  const grants = new Map<string, unknown>();
  const written = new Map<string, unknown>();
  let listCalls = 0;
  let archiveGetCalls = 0;
  let archivePutCalls = 0;
  let releaseList: (() => void) | undefined;
  let listStarted: Promise<void> = Promise.resolve();
  let markListStarted: (() => void) | undefined;
  const resetListGate = () => {
    listStarted = new Promise<void>(resolve => { markListStarted = resolve; });
  };
  const node = {
    did: backendDid,
    computeDelegationCid,
    useDelegation: async () => ({
      kv: {
        get: async (key: string) => {
          archiveGetCalls++;
          return written.has(key) ? { ok: true, data: { data: written.get(key) } } : notFound(key);
        },
        put: async (key: string, value: unknown) => {
          archivePutCalls++;
          if (options.putFail) {
            return { ok: false, error: { code: "KV_PRECONDITION_FAILED", message: "conflict", meta: { status: 412 } } };
          }
          written.set(key, value);
          return {
            ok: true,
            data: {
              data: undefined,
              ...(options.putEtag !== undefined ? { headers: { etag: options.putEtag } } : {}),
            },
          };
        },
      },
    }),
    keys: {
      encrypt: async (keyPath: string, _bytes: Uint8Array, { networkId, aad, descriptor }: { networkId: string; aad: Buffer; descriptor: { keyVersion: number } }) => ({
        v: 2, networkId, keyPath, keyVersion: descriptor.keyVersion, aad: Buffer.from(aad).toString("base64"), ciphertext: "c",
      }),
    },
    kv: {
      put: async (key: string, value: unknown) => { grants.set(key, value); return { ok: true, data: {} }; },
      get: async (key: string) => (grants.has(key) ? { ok: true, data: { data: grants.get(key) } } : notFound(key)),
      delete: async (key: string) => (grants.delete(key) ? { ok: true, data: {} } : notFound(key)),
      list: async ({ prefix }: { prefix: string }) => {
        listCalls++;
        const snapshot = [...grants.keys()].filter(key => key.startsWith(prefix));
        markListStarted?.();
        if (options.listDelayMs) {
          await new Promise<void>(resolve => {
            releaseList = resolve;
            setTimeout(resolve, options.listDelayMs);
          });
        } else if (releaseList) {
          await new Promise<void>(resolve => { releaseList = resolve; });
        }
        return { ok: true, data: { keys: snapshot, truncated: false } };
      },
    },
  } as unknown as TinyCloudNode;
  return {
    grants,
    written,
    history: new BotHistory(node, `0x${"22".repeat(32)}`, host),
    counts: () => ({ listCalls, archiveGetCalls, archivePutCalls }),
    resetCounts: () => { listCalls = 0; archiveGetCalls = 0; archivePutCalls = 0; },
    pauseNextList: () => {
      resetListGate();
      releaseList = () => {};
    },
    listStarted: () => listStarted,
    releaseList: () => { releaseList?.(); releaseList = undefined; },
  };
}

function emptyService(): BotsConfig {
  const nonces = new serviceCalls.NonceGuard();
  const fetchImpl = (async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const text = typeof init?.body === "string" ? init.body : undefined;
    const claims = serviceCalls.verifyCall(new Headers(init?.headers).get("authorization"), { method, path: url.pathname + url.search, body: text }, { secret, direction: "to-service", environment: "private", nonces });
    if (!claims) return new Response(null, { status: 401 });
    return Response.json({ batch: null });
  }) as typeof fetch;
  return { serviceUrl: "http://bots.test", serviceSecret: secret, accountAllowed: () => true, postTimeoutMs: 1000, fetchImpl };
}

function registryOf(bots: Bot[]) {
  const kv = fakeRegistryStore();
  kv.rows.set(registryKey(owner), { value: JSON.stringify({ v: 1, seq: 1, bots: [bot("main"), ...bots], deleted: [] }), version: 1 });
  return new BotsRegistry(kv);
}

afterEach(() => { setSystemTime(); });

describe("bot-history poller remediation", () => {
  test("drain coalesces owners and siblings into one kv.list call and caches within GRANT_KEYS_CACHE_TTL_MS", async () => {
    const f = createBackend();
    const { envelope: mainEnv } = await grantFor();
    const { envelope: sibEnv } = await grantFor(KEY_A);
    await f.history.accept(owner, mainEnv);
    await f.history.accept(owner, sibEnv, KEY_A);
    f.resetCounts();

    const start = Date.now();
    setSystemTime(start);
    const drain = startBotHistoryDrain(f.history, emptyService(), registryOf([bot(KEY_A)]));
    try {
      await Bun.sleep(20);
      expect(f.counts().listCalls).toBe(1);

      // Next ticks inside the TTL reuse the cached listing instead of issuing 2 kv.list calls per tick.
      await drain.drain();
      await drain.drain();
      expect(f.counts().listCalls).toBe(1);

      // After TTL elapses, exactly 1 fresh kv.list pass runs for both owners and siblings.
      setSystemTime(start + GRANT_KEYS_CACHE_TTL_MS + 1);
      await drain.drain();
      expect(f.counts().listCalls).toBe(2);

      // Local forget invalidates the cache immediately.
      await f.history.forget(owner, KEY_A);
      await drain.drain();
      expect(f.counts().listCalls).toBe(3);
    } finally {
      drain.stop();
    }
  });

  test("concurrent owners() and siblings() share one in-flight kv.list pass", async () => {
    const f = createBackend({ listDelayMs: 50 });
    const { envelope: mainEnv } = await grantFor();
    const { envelope: sibEnv } = await grantFor(KEY_A);
    await f.history.accept(owner, mainEnv);
    await f.history.accept(owner, sibEnv, KEY_A);
    f.resetCounts();

    const [owners, siblings] = await Promise.all([f.history.owners(), f.history.siblings()]);
    expect(owners).toEqual([owner.toLowerCase()]);
    expect(siblings).toEqual([{ address: owner.toLowerCase(), key: KEY_A }]);
    expect(f.counts().listCalls).toBe(1);
  });

  test("archive skips post-put kv.get readback on create and on retry, relying on put() result/ETag", async () => {
    const f = createBackend({ putEtag: '"v1"' });
    const { grant, envelope } = await grantFor();
    await f.history.accept(owner, envelope);
    await f.history.acceptKeyDescriptor(owner, grant.signKeyDescriptor());
    f.resetCounts();

    const batch = batchFor(1);
    let staged: unknown;
    const receipt = await f.history.archive(owner, batch, async value => { staged = value; });
    expect(f.counts().archiveGetCalls).toBe(1);
    expect(f.counts().archivePutCalls).toBe(1);

    // Retry of the already-committed batch also uses only the initial existence read (no second readback).
    const retry = await f.history.archive(owner, { ...batch, staged }, async () => {
      throw new Error("should reuse staged envelope");
    });
    expect(retry.body.ciphertextHash).toBe(receipt.body.ciphertextHash);
    expect(f.counts().archiveGetCalls).toBe(2);
    expect(f.counts().archivePutCalls).toBe(1);
    expect(receipt.body.batchHash).toBe(historyHash(JSON.stringify(batch)));
  });

  test("archive rejects an empty ETag header returned by put() and rejects failed puts without issuing a receipt", async () => {
    const emptyEtag = createBackend({ putEtag: "" });
    const { grant, envelope } = await grantFor();
    await emptyEtag.history.accept(owner, envelope);
    await emptyEtag.history.acceptKeyDescriptor(owner, grant.signKeyDescriptor());
    await expect(emptyEtag.history.archive(owner, batchFor(1), async () => {})).rejects.toThrow("history_integrity_failure");
    expect(emptyEtag.counts().archiveGetCalls).toBe(1);

    const failing = createBackend({ putFail: true });
    await failing.history.accept(owner, envelope);
    await failing.history.acceptKeyDescriptor(owner, grant.signKeyDescriptor());
    await expect(failing.history.archive(owner, batchFor(2), async () => {})).rejects.toThrow("history_storage_unavailable");
    expect(failing.counts().archiveGetCalls).toBe(1);
  });

  test("accept() during an in-flight listKeys() prevents stale cache fill and invalidates warm cache", async () => {
    const f = createBackend();
    const { envelope: mainEnv } = await grantFor();
    const { envelope: sibEnv } = await grantFor(KEY_A);
    await f.history.accept(owner, mainEnv);
    f.resetCounts();

    // Warm cache, then verify post-cache accept() invalidates immediately.
    const initial = await f.history.listKeys();
    expect(initial).toHaveLength(1);
    expect(f.counts().listCalls).toBe(1);
    await f.history.listKeys();
    expect(f.counts().listCalls).toBe(1);

    await f.history.accept(owner, sibEnv, KEY_A);
    const afterAccept = await f.history.listKeys();
    expect(f.counts().listCalls).toBe(2);
    expect(afterAccept).toHaveLength(2);

    // Start a fresh in-flight listKeys() after removing KEY_A from grants directly to simulate an older snapshot.
    const KEY_B = "cd".repeat(16);
    const { envelope: sibBEnv } = await grantFor(KEY_B);
    await f.history.forget(owner, KEY_A);
    f.resetCounts();
    f.pauseNextList();
    const staleInFlight = f.history.listKeys();
    await f.listStarted();
    await f.history.accept(owner, sibBEnv, KEY_B);
    f.releaseList();
    const stale = await staleInFlight;
    expect(stale.some(key => key.endsWith(`/${KEY_B}`))).toBe(false);

    // Stale in-flight result did not populate the cache; next read re-lists and includes KEY_B.
    const fresh = await f.history.listKeys();
    expect(f.counts().listCalls).toBe(2);
    expect(fresh.some(key => key.endsWith(`/${KEY_B}`))).toBe(true);
  });

  test("forget() during an in-flight listKeys() prevents stale cache fill", async () => {
    const f = createBackend();
    const { envelope: mainEnv } = await grantFor();
    const { envelope: sibEnv } = await grantFor(KEY_A);
    await f.history.accept(owner, mainEnv);
    await f.history.accept(owner, sibEnv, KEY_A);
    f.resetCounts();

    f.pauseNextList();
    const staleInFlight = f.history.listKeys();
    await f.listStarted();
    await f.history.forget(owner, KEY_A);
    f.releaseList();
    const stale = await staleInFlight;
    expect(stale.some(key => key.endsWith(`/${KEY_A}`))).toBe(true);

    // Stale in-flight result did not populate the cache; next read re-lists without KEY_A.
    const fresh = await f.history.listKeys();
    expect(f.counts().listCalls).toBe(2);
    expect(fresh.some(key => key.endsWith(`/${KEY_A}`))).toBe(false);
    expect(fresh).toHaveLength(1);
  });
});
