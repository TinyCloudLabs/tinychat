// Synthetic SQL transport for the browser benchmark only. No account session or credentials.
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { FeedDatabase } from "@tinycloud/sdk-services/feed";
import { createHomeFeedSource } from "@/feed/feedStore";
import type { HomeFeedSnapshot, HomeFeedSource } from "@/feed/feedStoreTypes";
import { DEFAULT_PERF_ACCOUNT } from "./feedFixture";

export async function storeFixture(snapshot: HomeFeedSnapshot, fixture: string) {
  const request = async (operation: string, value: unknown) => {
    const response = await fetch(`/fixture/${operation}?id=${encodeURIComponent(fixture)}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value),
    });
    if (!response.ok) throw new Error(`Synthetic SQL transport failed: ${response.status}`);
    return response.json();
  };
  await request("seed", snapshot);
  const client = {
    did: DEFAULT_PERF_ACCOUNT,
    spaceId: "synthetic-perf-space",
    sql: { db: (resource: string): FeedDatabase => ({
      query: (sql, params = []) => request("sql", { resource, sql, params, operation: "query" }),
      execute: (sql, params = []) => request("sql", { resource, sql, params, operation: "execute" }),
      batch: (statements) => request("sql", { resource, statements, operation: "batch" }),
    }) },
    hooks: { async *subscribe(_resources: unknown, options?: { signal?: AbortSignal }) {
      // The app's TypeScript lib predates Promise.withResolvers.
      await new Promise<void>((resolve) => {
        if (options?.signal?.aborted) resolve();
        else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      yield* [];
    } },
  } as unknown as TinyCloudWeb;
  const real = createHomeFeedSource(client);
  const listeners = new Set<() => void>();
  let loads = 0;
  const timings: { kind: string; start: number; duration: number; entries?: number }[] = [];
  const source: HomeFeedSource = {
    ...real,
    async cached() {
      const start = performance.now();
      const value = await real.cached!();
      timings.push({ kind: "cache-unseal", start, duration: performance.now() - start, entries: value?.entries.length });
      return value;
    },
    async load(focused, options) {
      loads++;
      const start = performance.now();
      const value = await real.load(focused, options);
      timings.push({ kind: "store-load", start, duration: performance.now() - start, entries: value.entries.length });
      return value;
    },
    subscribe(listener) {
      listeners.add(listener);
      const unsubscribe = real.subscribe(listener);
      return () => { listeners.delete(listener); unsubscribe(); };
    },
  };
  return {
    source, timings, loads: () => loads, snapshot: () => real.currentSnapshot?.(),
    notify: () => { for (const listener of listeners) listener(); },
    async arrive() {
      await request("arrive", {});
      for (const listener of listeners) listener();
    },
    async requests() { return request("requests", {}); },
  };
}
