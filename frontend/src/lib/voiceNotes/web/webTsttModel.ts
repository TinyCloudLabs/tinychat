/** Cache Storage + pinned SHA-256 verification for the chunked browser Cohere Transcribe 2.0 Nano model. */

export const WEB_COHERE_MODEL_ID = "cohere-transcribe-2.0-nano" as const;
export const WEB_COHERE_MODEL_LABEL = "Cohere Transcribe 2.0 Nano";
export const WEB_COHERE_MODEL_BASE_URL = "https://tinycloud-models.sam-335.workers.dev/cohere-transcribe-2.0-nano/v1";
export const WEB_COHERE_MODEL_CACHE_NAME = "exo-tstt-models-v1";
export const WEB_COHERE_MODEL_TOTAL_BYTES = 257_251_836;
export const WEB_COHERE_FULL_SHA256_B64 = "aqZYXdRzyXHXApy84TvzKT+IWu4JwT8P6Kohtgk4Cco=";

export interface WebTsttModelPart {
  readonly name: string;
  readonly size: number;
  readonly sha256Base64: string;
}

export const WEB_COHERE_PARTS: readonly WebTsttModelPart[] = [
  { name: "cohere_nano.q4.tstt.part0", size: 25_165_824, sha256Base64: "yPhbMfFO0TZ1iCLVaGLz++HpPirLVpnwyYvcMd14UKQ=" },
  { name: "cohere_nano.q4.tstt.part1", size: 25_165_824, sha256Base64: "HFKBudrAaroytGN/X8gbN12yiRw/BY0+weJUPOKtf2A=" },
  { name: "cohere_nano.q4.tstt.part2", size: 25_165_824, sha256Base64: "2w/mQJlJdobbQNtfxdFZW7Fir8UCAAjb6TE8SPHt9v8=" },
  { name: "cohere_nano.q4.tstt.part3", size: 25_165_824, sha256Base64: "iMrofee5H7/4UBxkNwG480QLV6+nY1tF2qCghXZI61Q=" },
  { name: "cohere_nano.q4.tstt.part4", size: 25_165_824, sha256Base64: "t4X6iFOUcKKOnxNBXVRVur6YCXq53iuS2jaldUNjRVk=" },
  { name: "cohere_nano.q4.tstt.part5", size: 25_165_824, sha256Base64: "vK85/bYdrJ50TWnAvnG3I1Z+Rm8XOSE1Vhxv1Q7FUXA=" },
  { name: "cohere_nano.q4.tstt.part6", size: 25_165_824, sha256Base64: "2rDN68I8NPdDMzfYlW6XYO2VdSdBivToBS/EFBUlFwc=" },
  { name: "cohere_nano.q4.tstt.part7", size: 25_165_824, sha256Base64: "5fMBz76EoPonEqQO0JES31tkYGUKgXp5DsGh+pZq9vs=" },
  { name: "cohere_nano.q4.tstt.part8", size: 25_165_824, sha256Base64: "IBmdMxi8PS0N4vJ0kYP+KiFIFnOG5hB/hazYU1UG76M=" },
  { name: "cohere_nano.q4.tstt.part9", size: 25_165_824, sha256Base64: "RL+GOp8v6WiDB5nZk11K+LwvowUDfCgDmWaUj6kyO9w=" },
  { name: "cohere_nano.q4.tstt.part10", size: 5_593_596, sha256Base64: "04FeHkpp8l5eTH2Lpv8LfhSnKZc0d3VNrUJNdgry5JA=" },
];

const SHA256_HEADER = "X-Tstt-Sha256";

export interface WebTsttModelInspectResult {
  ready: boolean;
  cachedBytes: number;
  totalBytes: number;
}

export interface WebTsttModelStoreOptions {
  baseUrl?: string;
  cacheName?: string;
  parts?: readonly WebTsttModelPart[];
  cacheStorage?: CacheStorage;
  fetchImpl?: typeof fetch;
}

export interface WebTsttModelStore {
  readonly totalBytes: number;
  readonly parts: readonly WebTsttModelPart[];
  inspect(): Promise<WebTsttModelInspectResult>;
  download(options?: {
    signal?: AbortSignal;
    onProgress?: (downloadedBytes: number, totalBytes: number) => void;
  }): Promise<void>;
  readVerifiedPart(index: number): Promise<Uint8Array>;
  remove(): Promise<void>;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export async function sha256Base64(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return bytesToBase64(new Uint8Array(digest));
}

function modelError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function isPartResponseMetadataValid(response: Response, part: WebTsttModelPart): boolean {
  const lengthHeader = Number(response.headers.get("Content-Length"));
  const hashHeader = response.headers.get(SHA256_HEADER);
  return lengthHeader === part.size && hashHeader === part.sha256Base64;
}

async function readPartWithProgress(
  response: Response,
  expectedSize: number,
  onChunk: (loadedBytes: number) => void,
): Promise<Uint8Array> {
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    onChunk(buf.byteLength);
    return buf;
  }
  const reader = response.body.getReader();
  const output = new Uint8Array(expectedSize);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (offset + value.byteLength > expectedSize) {
        throw modelError("model_size_mismatch", "Downloaded model part exceeded expected byte length");
      }
      output.set(value, offset);
      offset += value.byteLength;
      onChunk(offset);
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== expectedSize) {
    throw modelError("model_size_mismatch", `Expected ${expectedSize} bytes, received ${offset}`);
  }
  return output;
}

/** Creates the Cache Storage store backing Cohere Transcribe 2.0 Nano in desktop browsers. */
export function createWebTsttModelStore(options: WebTsttModelStoreOptions = {}): WebTsttModelStore {
  const baseUrl = (options.baseUrl ?? WEB_COHERE_MODEL_BASE_URL).replace(/\/+$/, "");
  const cacheName = options.cacheName ?? WEB_COHERE_MODEL_CACHE_NAME;
  const parts = options.parts ?? WEB_COHERE_PARTS;
  const totalBytes = parts.reduce((sum, part) => sum + part.size, 0);
  const getCacheStorage = () => options.cacheStorage ?? globalThis.caches;
  const getFetch = () => options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const partUrl = (part: WebTsttModelPart) => `${baseUrl}/${part.name}`;

  async function openCache(): Promise<Cache> {
    const storage = getCacheStorage();
    if (!storage) throw modelError("unsupported", "Cache Storage is unavailable in this browser");
    return storage.open(cacheName);
  }

  return {
    totalBytes,
    parts,

    async inspect(): Promise<WebTsttModelInspectResult> {
      const storage = getCacheStorage();
      if (!storage) return { ready: false, cachedBytes: 0, totalBytes };
      const cache = await storage.open(cacheName);
      let cachedBytes = 0;
      let readyCount = 0;
      for (const part of parts) {
        const match = await cache.match(partUrl(part));
        if (match && isPartResponseMetadataValid(match, part)) {
          cachedBytes += part.size;
          readyCount += 1;
        }
      }
      return { ready: readyCount === parts.length, cachedBytes, totalBytes };
    },

    async download({ signal, onProgress } = {}): Promise<void> {
      const cache = await openCache();
      const fetchFn = getFetch();
      const missing: WebTsttModelPart[] = [];
      let completedBytes = 0;

      for (const part of parts) {
        if (signal?.aborted) throw modelError("aborted", "Model download cancelled");
        const existing = await cache.match(partUrl(part));
        if (existing && isPartResponseMetadataValid(existing, part)) {
          const bytes = new Uint8Array(await existing.arrayBuffer());
          if (bytes.byteLength === part.size && (await sha256Base64(bytes)) === part.sha256Base64) {
            completedBytes += part.size;
            continue;
          }
          await cache.delete(partUrl(part));
        }
        missing.push(part);
      }

      onProgress?.(completedBytes, totalBytes);

      for (const part of missing) {
        if (signal?.aborted) throw modelError("aborted", "Model download cancelled");
        const url = partUrl(part);
        const response = await fetchFn(url, { method: "GET", mode: "cors", credentials: "omit", signal });
        if (!response.ok) {
          throw modelError("download_failed", `Could not download ${part.name} (HTTP ${response.status})`);
        }
        const bytes = await readPartWithProgress(response, part.size, (loaded) => {
          onProgress?.(completedBytes + loaded, totalBytes);
        });
        const actualDigest = await sha256Base64(bytes);
        if (actualDigest !== part.sha256Base64) {
          throw modelError("model_corrupt", `Verification failed for ${part.name}`);
        }
        const cacheBytes = new Uint8Array(bytes.byteLength);
        cacheBytes.set(bytes);
        await cache.put(
          url,
          new Response(cacheBytes.buffer, {
            status: 200,
            headers: {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(part.size),
              [SHA256_HEADER]: part.sha256Base64,
            },
          }),
        );
        completedBytes += part.size;
        onProgress?.(completedBytes, totalBytes);
      }
    },

    async readVerifiedPart(index: number): Promise<Uint8Array> {
      const part = parts[index];
      if (!part) throw modelError("invalid_part", `Unknown model part index: ${index}`);
      const cache = await openCache();
      const url = partUrl(part);
      const match = await cache.match(url);
      if (!match) throw modelError("model_missing", `${part.name} is not cached`);
      const bytes = new Uint8Array(await match.arrayBuffer());
      if (bytes.byteLength !== part.size || (await sha256Base64(bytes)) !== part.sha256Base64) {
        await cache.delete(url);
        throw modelError("model_corrupt", `${part.name} failed integrity verification`);
      }
      return bytes;
    },

    async remove(): Promise<void> {
      const storage = getCacheStorage();
      if (!storage) return;
      await storage.delete(cacheName);
    },
  };
}
