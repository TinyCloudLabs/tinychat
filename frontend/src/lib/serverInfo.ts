import { dedupedRequest, invalidateDeduped } from "./dedupedFetch";

const SERVER_INFO_TTL_MS = 60_000;
const KEY_PREFIX = "server-info\u0000";
const REQUEST_HEADERS = {
  accept: "application/json",
  "X-Requested-With": "XMLHttpRequest",
} as const;

export interface ServerInfoResponse {
  did?: unknown;
  capabilities?: {
    firefliesServerImport?: unknown;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface FetchServerInfoOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

const lastFetchByBase = new Map<string, typeof fetch>();

/**
 * Shared reader for `GET ${base}/api/server-info` (DID + capability flags).
 * Deduplicates concurrent and recent reads via a 60s TTL cache, isolates
 * caller AbortSignals, and lets errors bypass caching so failures retry.
 */
export async function fetchServerInfo(
  backendUrl: string,
  options: FetchServerInfoOptions = {},
): Promise<ServerInfoResponse | null> {
  const base = backendUrl.replace(/\/+$/, "");
  if (!base) return null;
  const { fetchImpl, signal } = options;
  if (signal?.aborted) return null;

  const effectiveFetch = fetchImpl ?? globalThis.fetch;
  const key = `${KEY_PREFIX}${base}`;
  if (lastFetchByBase.get(base) !== effectiveFetch) {
    invalidateDeduped(key);
    lastFetchByBase.set(base, effectiveFetch);
  }

  const request = dedupedRequest<ServerInfoResponse>(
    key,
    async () => {
      const response = await effectiveFetch(`${base}/api/server-info`, {
        method: "GET",
        headers: REQUEST_HEADERS,
      });
      if (!response.ok) throw new Error(`server-info HTTP ${response.status}`);
      const body = (await response.json()) as ServerInfoResponse | null;
      if (!body || typeof body !== "object") {
        throw new Error("Invalid server-info payload");
      }
      return body;
    },
    { ttlMs: SERVER_INFO_TTL_MS },
  );

  try {
    if (!signal) return await request;
    return await raceWithAbort(request, signal);
  } catch {
    return null;
  }
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) return null;
  // Prevent unhandled rejection noise if the caller aborts before the shared fetch fails.
  promise.catch(() => {});
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Tests only: clear cached `/api/server-info` entries and fetch tracking. */
export function __resetServerInfoForTests(): void {
  lastFetchByBase.clear();
  invalidateDeduped(KEY_PREFIX, { prefix: true });
}
