import { describe, expect, test } from "bun:test";
import {
  WEB_COHERE_MODEL_TOTAL_BYTES,
  WEB_COHERE_PARTS,
  createWebTsttModelStore,
  sha256Base64,
  type WebTsttModelPart,
} from "./webTsttModel";

function memoryCacheStorage() {
  const buckets = new Map<string, Map<string, Response>>();
  const keyOf = (req: RequestInfo | URL) => (typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url);

  const storage: CacheStorage = {
    async open(name: string) {
      let bucket = buckets.get(name);
      if (!bucket) {
        bucket = new Map();
        buckets.set(name, bucket);
      }
      return {
        async match(req: RequestInfo | URL) {
          return bucket!.get(keyOf(req))?.clone();
        },
        async put(req: RequestInfo | URL, resp: Response) {
          bucket!.set(keyOf(req), resp.clone());
        },
        async delete(req: RequestInfo | URL) {
          return bucket!.delete(keyOf(req));
        },
      } as unknown as Cache;
    },
    async delete(name: string) {
      return buckets.delete(name);
    },
    async has(name: string) {
      return buckets.has(name);
    },
    async keys() {
      return [...buckets.keys()];
    },
    async match() {
      return undefined;
    },
  };

  return { storage, buckets };
}

async function makeFixtureParts() {
  const data = [
    new Uint8Array([1, 2, 3, 4, 5]),
    new Uint8Array([9, 8, 7]),
  ];
  const parts: WebTsttModelPart[] = [
    { name: "model.part0", size: data[0]!.byteLength, sha256Base64: await sha256Base64(data[0]!) },
    { name: "model.part1", size: data[1]!.byteLength, sha256Base64: await sha256Base64(data[1]!) },
  ];
  return { data, parts };
}

describe("webTsttModel", () => {
  test("part sizes sum cleanly to total byte count", () => {
    const sum = WEB_COHERE_PARTS.reduce((acc, part) => acc + part.size, 0);
    expect(sum).toBe(WEB_COHERE_MODEL_TOTAL_BYTES);
    expect(WEB_COHERE_MODEL_TOTAL_BYTES).toBe(257_251_836);
  });

  test("downloads, verifies SHA-256, resumes partial caches, detects tampering, and deletes cleanly", async () => {
    const { data, parts } = await makeFixtureParts();
    const { storage } = memoryCacheStorage();
    const fetchedUrls: string[] = [];

    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.endsWith("model.part0")) return new Response(data[0], { status: 200 });
      if (url.endsWith("model.part1")) return new Response(data[1], { status: 200 });
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const store = createWebTsttModelStore({
      baseUrl: "https://models.example.test/v1",
      cacheName: "test-models",
      parts,
      cacheStorage: storage,
      fetchImpl,
    });

    expect(await store.inspect()).toEqual({ ready: false, cachedBytes: 0, totalBytes: 8 });

    const progressEvents: [number, number][] = [];
    await store.download({ onProgress: (done, total) => progressEvents.push([done, total]) });

    expect(fetchedUrls).toEqual([
      "https://models.example.test/v1/model.part0",
      "https://models.example.test/v1/model.part1",
    ]);
    expect(progressEvents.at(-1)).toEqual([8, 8]);
    expect(await store.inspect()).toEqual({ ready: true, cachedBytes: 8, totalBytes: 8 });

    // Second download skips already-verified cached parts.
    fetchedUrls.length = 0;
    await store.download();
    expect(fetchedUrls).toEqual([]);

    expect(await store.readVerifiedPart(0)).toEqual(data[0]!);
    expect(await store.readVerifiedPart(1)).toEqual(data[1]!);

    // Tampered cache entry is evicted and rejected on readVerifiedPart.
    const cache = await storage.open("test-models");
    await cache.put(
      "https://models.example.test/v1/model.part1",
      new Response(new Uint8Array([0, 0, 0]), {
        headers: { "Content-Length": "3", "X-Tstt-Sha256": parts[1]!.sha256Base64 },
      }),
    );
    await expect(store.readVerifiedPart(1)).rejects.toThrow("failed integrity verification");
    expect((await store.inspect()).ready).toBe(false);

    // Partial resume fetches only the missing part1.
    fetchedUrls.length = 0;
    await store.download();
    expect(fetchedUrls).toEqual(["https://models.example.test/v1/model.part1"]);
    expect((await store.inspect()).ready).toBe(true);

    await store.remove();
    expect(await store.inspect()).toEqual({ ready: false, cachedBytes: 0, totalBytes: 8 });
  });

  test("rejects server payload whose SHA-256 does not match pinned digest", async () => {
    const { data, parts } = await makeFixtureParts();
    const { storage } = memoryCacheStorage();

    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("model.part0")) return new Response(new Uint8Array([9, 9, 9, 9, 9]), { status: 200 });
      return new Response(data[1], { status: 200 });
    }) as unknown as typeof fetch;

    const store = createWebTsttModelStore({
      baseUrl: "https://models.example.test/v1",
      cacheName: "test-models-bad",
      parts,
      cacheStorage: storage,
      fetchImpl,
    });

    await expect(store.download()).rejects.toThrow("Verification failed");
    expect(await store.inspect()).toEqual({ ready: false, cachedBytes: 0, totalBytes: 8 });
  });

  test("honors AbortSignal", async () => {
    const { parts } = await makeFixtureParts();
    const { storage } = memoryCacheStorage();
    const ac = new AbortController();
    ac.abort();

    const store = createWebTsttModelStore({
      baseUrl: "https://models.example.test/v1",
      cacheName: "test-models-abort",
      parts,
      cacheStorage: storage,
      fetchImpl: (() => Promise.reject(new Error("should not fetch"))) as unknown as typeof fetch,
    });

    await expect(store.download({ signal: ac.signal })).rejects.toThrow("cancelled");
  });
});
