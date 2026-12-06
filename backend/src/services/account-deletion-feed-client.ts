/**
 * TC-4416: one request to the OpenKey account-deletion feed, and the strict reading of its answer.
 *
 *   GET <origin>/api/internal/account-deletions?after=<cursor>&limit=<n>   Authorization: Bearer <token>
 *   200 {"environment": "<origin>", "events": [{"id": "<decimal>", "addresses": ["0x..."], "deletedAt": "<ISO UTC>"}], "next": "<decimal>"}
 *
 * A page is accepted whole or not at all. Anything else (a redirect, a non-200, a body that is not that JSON, a different
 * `environment`, an id that is not a decimal string or does not ascend, an address that is not an address) throws a `FeedError`
 * whose only content is a code: the token, the body and the URL never reach an error or a log line.
 */

export type FeedErrorCode =
  | "network"
  | "timeout"
  | "redirect"
  | "unauthorized"
  | "unavailable"
  | "http_status"
  | "not_json"
  | "bad_shape"
  | "wrong_environment";

export class FeedError extends Error {
  constructor(readonly code: FeedErrorCode) {
    super(`feed_${code}`);
    this.name = "FeedError";
  }
}

export interface FeedEvent {
  id: string;
  /** The addresses the feed vouches OpenKey generated: lower-case, de-duplicated. Only these are ever erased. */
  erasable: string[];
  /**
   * How many distinct addresses are not erasable: linked external wallets, and every address of an event whose
   * `address_kind` is missing, ragged or names anything but "generated" or "external". An address named both ways is external.
   */
  skippedExternal: number;
  /** Unix ms, from the feed's `deletedAt`. */
  deletedAtMs: number;
}

export interface FeedPage {
  events: FeedEvent[];
  next: string;
}

export interface FeedClient {
  page(after: string): Promise<FeedPage>;
}

export const FEED_PATH = "/api/internal/account-deletions";
/** The feed clamps to 100, so a full page is exactly this many events. */
export const FEED_PAGE_LIMIT = 100;
const MAX_BODY_CHARS = 8_000_000;
const MAX_ADDRESSES_PER_EVENT = 1000;
const ID = /^[0-9]{1,19}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const MAX_ID = 9223372036854775807n;

export interface FeedClientOptions {
  origin: string;
  token: string;
  environment: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export function createFeedClient(options: FeedClientOptions): FeedClient {
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  return {
    async page(after) {
      if (!ID.test(after)) throw new FeedError("bad_shape");
      const url = `${options.origin}${FEED_PATH}?after=${after}&limit=${FEED_PAGE_LIMIT}`;
      const controller = new AbortController();
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new FeedError("timeout"));
        }, timeoutMs);
      });
      try {
        const answer = (async () => {
          let response: Response;
          try {
            response = await doFetch(url, {
              method: "GET",
              redirect: "manual",
              signal: controller.signal,
              headers: { Authorization: `Bearer ${options.token}`, Accept: "application/json" },
            });
          } catch {
            throw new FeedError(timedOut ? "timeout" : "network");
          }
          const status = response.status;
          if (response.redirected || (status >= 300 && status < 400) || status === 0) throw new FeedError("redirect");
          if (status === 401) throw new FeedError("unauthorized");
          if (status >= 500) throw new FeedError("unavailable");
          if (status !== 200) throw new FeedError("http_status");
          let text: string;
          try {
            text = await response.text();
          } catch {
            throw new FeedError(timedOut ? "timeout" : "network");
          }
          return parsePage(text, after, options.environment);
        })();
        // Whichever loses the race must not become an unhandled rejection.
        answer.catch(() => {});
        return await Promise.race([answer, deadline]);
      } finally {
        clearTimeout(timer);
        deadline.catch(() => {});
      }
    },
  };
}

/** Parses a 200 body. Exported for tests. */
export function parsePage(text: string, after: string, environment: string): FeedPage {
  if (text.length > MAX_BODY_CHARS) throw new FeedError("bad_shape");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new FeedError("not_json");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new FeedError("bad_shape");
  const record = body as Record<string, unknown>;
  if (typeof record.environment !== "string") throw new FeedError("bad_shape");
  if (record.environment !== environment) throw new FeedError("wrong_environment");
  if (!Array.isArray(record.events) || record.events.length > FEED_PAGE_LIMIT) throw new FeedError("bad_shape");
  if (typeof record.next !== "string" || !isId(record.next)) throw new FeedError("bad_shape");

  const events: FeedEvent[] = [];
  let previous = BigInt(after);
  for (const raw of record.events as unknown[]) {
    if (typeof raw !== "object" || raw === null) throw new FeedError("bad_shape");
    const event = raw as Record<string, unknown>;
    if (typeof event.id !== "string" || !isId(event.id)) throw new FeedError("bad_shape");
    const id = BigInt(event.id);
    // The feed is exclusive and ascending: an id at or below the previous one is a feed that went backwards.
    if (id <= previous) throw new FeedError("bad_shape");
    previous = id;
    if (!Array.isArray(event.addresses) || event.addresses.length === 0 || event.addresses.length > MAX_ADDRESSES_PER_EVENT) {
      throw new FeedError("bad_shape");
    }
    // One kind per address, same order. Anything else (absent, other length, another value) makes every address external:
    // the reader erases only what the feed says OpenKey generated, so doubt fails toward not erasing.
    const kinds = event.address_kind;
    const kindsKnown =
      Array.isArray(kinds) && kinds.length === event.addresses.length && kinds.every((kind) => kind === "generated" || kind === "external");
    const generated = new Set<string>();
    const external = new Set<string>();
    (event.addresses as unknown[]).forEach((address, index) => {
      if (typeof address !== "string" || !ADDRESS.test(address)) throw new FeedError("bad_shape");
      (kindsKnown && (kinds as unknown[])[index] === "generated" ? generated : external).add(address.toLowerCase());
    });
    for (const address of external) generated.delete(address);
    if (typeof event.deletedAt !== "string" || !ISO_UTC.test(event.deletedAt)) throw new FeedError("bad_shape");
    const deletedAtMs = Date.parse(event.deletedAt);
    if (!Number.isFinite(deletedAtMs)) throw new FeedError("bad_shape");
    events.push({ id: event.id, erasable: [...generated], skippedExternal: external.size, deletedAtMs });
  }
  // `next` is the last event's id, or the cursor that was sent when the page is empty.
  const expectedNext = events.length > 0 ? events[events.length - 1]!.id : after;
  if (BigInt(record.next) !== BigInt(expectedNext)) throw new FeedError("bad_shape");
  return { events, next: expectedNext };
}

function isId(value: string): boolean {
  return ID.test(value) && BigInt(value) <= MAX_ID;
}
