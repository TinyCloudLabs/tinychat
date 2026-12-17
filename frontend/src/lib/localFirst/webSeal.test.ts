import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import {
  deleteSealKey,
  ensureSealKey,
  generateSealKeyRecord,
  hmacHex,
  isSealedEnvelope,
  loadSealKey,
  sealBytes,
  sealJsonPayload,
  sha256Hex,
  unsealBytes,
  unsealJsonPayload,
} from "./webSeal";

function openKeyDb(factory: IDBFactory, name = "seal-test-db"): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("keys", { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

describe("webSeal WebCrypto helper", () => {
  let factory: IDBFactory;

  beforeEach(() => {
    factory = new IDBFactory();
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, "indexedDB");
  });

  test("generates non-extractable AES-GCM and HMAC keys and rejects key export", async () => {
    const record = await generateSealKeyRecord("account:sha");
    expect(record.id).toBe("account:sha");
    expect(record.version).toBe(1);
    expect(record.encKey.extractable).toBe(false);
    expect(record.macKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("raw", record.encKey)).rejects.toThrow();
    await expect(crypto.subtle.exportKey("jwk", record.macKey)).rejects.toThrow();
  });

  test("seals and unseals structured values including Map, Set, Date, and Uint8Array", async () => {
    const record = await generateSealKeyRecord("structured");
    const sample = {
      text: "private snapshot",
      date: new Date("2026-12-17T10:00:00.000Z"),
      tags: new Set(["alpha", "beta"]),
      previews: new Map([["a", "preview-a"], ["b", "preview-b"]]),
      raw: Uint8Array.of(1, 2, 3, 4),
    };
    const envelope = await sealJsonPayload(record.encKey, sample, "ctx:v2");
    expect(isSealedEnvelope(envelope)).toBe(true);
    const decoded = await unsealJsonPayload<typeof sample>(record.encKey, envelope, "ctx:v2");
    expect(decoded.text).toBe("private snapshot");
    expect(decoded.date.toISOString()).toBe("2026-12-17T10:00:00.000Z");
    expect([...decoded.tags]).toEqual(["alpha", "beta"]);
    expect(decoded.previews.get("b")).toBe("preview-b");
    expect(Array.from(decoded.raw)).toEqual([1, 2, 3, 4]);
  });

  test("rejects decryption with wrong key, wrong AAD, or modified ciphertext", async () => {
    const k1 = await generateSealKeyRecord("k1");
    const k2 = await generateSealKeyRecord("k2");
    const env = await sealBytes(k1.encKey, Uint8Array.of(9, 8, 7, 6), "aad-a");
    await expect(unsealBytes(k2.encKey, env, "aad-a")).rejects.toThrow();
    await expect(unsealBytes(k1.encKey, env, "aad-b")).rejects.toThrow();
    const tampered = new Uint8Array(env.ct);
    tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
    await expect(unsealBytes(k1.encKey, { v: 1, iv: env.iv, ct: tampered }, "aad-a")).rejects.toThrow();
  });

  test("computes deterministic HMAC lookup keys separated per key", async () => {
    const k1 = await generateSealKeyRecord("k1");
    const k2 = await generateSealKeyRecord("k2");
    const mac1a = await hmacHex(k1.macKey, "entry:sam\0home-feed");
    const mac1b = await hmacHex(k1.macKey, "entry:sam\0home-feed");
    const mac2 = await hmacHex(k2.macKey, "entry:sam\0home-feed");
    expect(mac1a).toBe(mac1b);
    expect(mac1a).toHaveLength(64);
    expect(mac1a).not.toBe(mac2);
    expect(await sha256Hex("did:pkh:eip155:1:0xsam")).toHaveLength(64);
  });

  test("persists seal key in IDB outside transactions and shreds via deletion", async () => {
    const db = await openKeyDb(factory);
    try {
      expect(await loadSealKey(db, "keys", "k1")).toBeNull();
      const first = await ensureSealKey(db, "keys", "k1");
      const again = await ensureSealKey(db, "keys", "k1");
      expect(again.id).toBe("k1");
      const sealed = await sealJsonPayload(first.encKey, { secret: 42 }, "ctx");
      const loaded = await loadSealKey(db, "keys", "k1");
      expect(await unsealJsonPayload<{ secret: number }>(loaded!.encKey, sealed, "ctx")).toEqual({ secret: 42 });

      await deleteSealKey(db, "keys", "k1");
      expect(await loadSealKey(db, "keys", "k1")).toBeNull();
    } finally {
      db.close();
    }
  });
});
