import type { QueryOptions, SqlValue } from "@tinycloud/sdk-services";
import type { FeedDatabase } from "@tinycloud/sdk-services/feed";

import { DeadlineExceededError, deadlineSignal } from "@/lib/abortTimeout";

const privateOptions = { redactErrors: true } as const;
const databases = new WeakMap<FeedDatabase, FeedDatabase>();
function sensitiveOptions<T extends { redactErrors?: boolean }>(options?: T): T | typeof privateOptions {
  return options?.redactErrors ? options : options ? { ...options, redactErrors: true } : privateOptions;
}

/**
 * Feed SQL reads get a client-side deadline: the SDK's own `timeout` config is not applied, so a
 * dropped response never settled and the Feed waited on it forever. Same budget as threadStore's
 * per-call deadline. Only reads: a write that timed out has an unknown outcome, so writes keep
 * their own handling.
 */
export const FEED_SQL_READ_TIMEOUT_MS = 15_000;
let feedReadTimeoutMs = FEED_SQL_READ_TIMEOUT_MS;

/** Tests only: shorten the read deadline. Returns a restore function. */
export function setFeedReadTimeoutForTests(ms: number): () => void {
  const previous = feedReadTimeoutMs;
  feedReadTimeoutMs = ms;
  return () => { feedReadTimeoutMs = previous; };
}

/** Result code a Feed read reports when it hit the deadline (threadStore's TIMEOUT). */
export const FEED_SQL_TIMEOUT_CODE = "TIMEOUT";

/**
 * Run a read with a signal that aborts at the deadline (cancelling the fetch) and race it, so an
 * SDK that ignores the signal still answers `{ ok: false, code: TIMEOUT }` like any failed read.
 * A caller's own abort is left to the SDK, which reports it as before.
 */
function boundedRead<R>(options: QueryOptions | undefined, read: (options: QueryOptions) => Promise<R>): Promise<R> {
  const deadline = deadlineSignal(feedReadTimeoutMs, options?.signal);
  const { signal } = deadline;
  let onAbort = () => {};
  const timedOut = new Promise<R>((resolve) => {
    onAbort = () => {
      if (!(signal.reason instanceof DeadlineExceededError)) return;
      resolve({
        ok: false,
        error: { code: FEED_SQL_TIMEOUT_CODE, message: `Feed read: no response within ${signal.reason.ms}ms`, service: "sql" },
      } as R);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([read({ ...options, signal }), timedOut]).finally(() => {
    deadline.clear();
    signal.removeEventListener("abort", onAbort);
  });
}

/** SQL sanitizes before SERVICE_ERROR emission, not after a subscriber saw private input. */
export function privateFeedDatabase(database: FeedDatabase, beforeRequest?: () => void): FeedDatabase {
  const existing = beforeRequest ? undefined : databases.get(database);
  if (existing) return existing;
  const wrapped: FeedDatabase = {
    query<T>(sql: string, params?: SqlValue[], options?: QueryOptions) {
      beforeRequest?.();
      return boundedRead(sensitiveOptions(options), (bounded) => database.query<T>(sql, params, bounded));
    },
    execute(sql, params, options) { beforeRequest?.(); return database.execute(sql, params, sensitiveOptions(options)); },
    batch(statements, options) { beforeRequest?.(); return database.batch(statements, sensitiveOptions(options)); },
  };
  if (!beforeRequest) databases.set(database, wrapped);
  databases.set(wrapped, wrapped);
  return wrapped;
}

/** Parser snippets and attached causes may contain codes or private owner notes. */
export function parseOwnerJSON(bytes: string, message: string): unknown {
  try { return JSON.parse(bytes); }
  catch { throw new Error(message); }
}
