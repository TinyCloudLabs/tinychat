import { afterEach, expect, test } from "bun:test";
import type { FeedDatabase } from "@tinycloud/sdk-services/feed";

import { FEED_SQL_READ_TIMEOUT_MS, FEED_SQL_TIMEOUT_CODE, privateFeedDatabase, setFeedReadTimeoutForTests } from "./privateFeedDatabase";

// TC-2766 item 1.6: a Feed SQL read whose response is dropped answers a TIMEOUT failure (the SDK's own timeout is
// not applied), so the Feed shows its failed-read state instead of waiting forever.

let restore = () => {};
afterEach(() => { restore(); restore = () => {}; });

function database(query: FeedDatabase["query"]): FeedDatabase {
  return { query, execute: async () => ({ ok: true, data: { changes: 0 } }), batch: async () => ({ ok: true, data: { results: [] } }) } as unknown as FeedDatabase;
}

test("the read deadline matches threadStore's 15s per-call budget", () => {
  expect(FEED_SQL_READ_TIMEOUT_MS).toBe(15_000);
});

test("a read that never answers (and ignores its signal) resolves to a TIMEOUT failure and aborts the request", async () => {
  restore = setFeedReadTimeoutForTests(10);
  const signals: (AbortSignal | undefined)[] = [];
  const db = privateFeedDatabase(database(((_sql: string, _params?: unknown, options?: { signal?: AbortSignal }) => {
    signals.push(options?.signal);
    return new Promise(() => {});
  }) as FeedDatabase["query"]));
  const result = await db.query("SELECT 1");
  expect(result.ok).toBe(false);
  expect(!result.ok && result.error.code).toBe(FEED_SQL_TIMEOUT_CODE);
  expect(signals[0]?.aborted).toBe(true);
});

test("a read that answers in time passes through with errors still redacted", async () => {
  const seen: unknown[] = [];
  const db = privateFeedDatabase(database((async (_sql: string, _params?: unknown, options?: unknown) => {
    seen.push(options);
    return { ok: true, data: { columns: [], rows: [], rowCount: 0 } };
  }) as unknown as FeedDatabase["query"]));
  expect((await db.query("SELECT 1")).ok).toBe(true);
  expect((seen[0] as { redactErrors?: boolean }).redactErrors).toBe(true);
  expect((seen[0] as { signal?: AbortSignal }).signal?.aborted).toBe(false);
});

test("a caller's own abort is left to the SDK and is not reported as a timeout", async () => {
  restore = setFeedReadTimeoutForTests(10_000);
  const caller = new AbortController();
  const db = privateFeedDatabase(database(((_sql: string, _params?: unknown, options?: { signal?: AbortSignal }) =>
    new Promise((resolve) => options?.signal?.addEventListener("abort", () =>
      resolve({ ok: false, error: { code: "ABORTED", message: "aborted", service: "sql" } })))) as FeedDatabase["query"]));
  const pending = db.query("SELECT 1", [], { signal: caller.signal });
  caller.abort();
  const result = await pending;
  expect(!result.ok && result.error.code).toBe("ABORTED");
});
