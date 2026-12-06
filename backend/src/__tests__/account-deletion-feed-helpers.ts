import { createFeedClient } from "../services/account-deletion-feed-client.js";
import { AccountDeletionFeedReader, FEED_BREAKER_KEY, type FeedErasePort, type FeedReaderOptions } from "../services/account-deletion-feed.js";
import { MemoryEraseKv } from "./erase-memory-kv.js";

export const ORIGIN = "https://api.feed.test";
export const ENVIRONMENT = "https://api.feed.test";
/** Not a real credential: 40 printable characters, unique enough to grep a log for. */
export const READ_TOKEN = "tkn-feedreader-0123456789-abcdefghijklmnop";
export const HOUR = 60 * 60_000;
export const DAY = 24 * HOUR;

export const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;

export interface TestEvent {
  id: string;
  addresses: string[];
  /** Absent on a feed of the old shape. */
  address_kind?: unknown;
  deletedAt: string;
}

/** An event whose addresses are all `generated` unless `kinds` says otherwise (`OMIT` leaves the field out). */
export const OMIT = Symbol("omit");
export const event = (id: number, addresses: string[], deletedAtMs: number, kinds: unknown = addresses.map(() => "generated")): TestEvent => ({
  id: String(id),
  addresses,
  ...(kinds === OMIT ? {} : { address_kind: kinds }),
  deletedAt: new Date(deletedAtMs).toISOString(),
});

export interface FetchCall {
  url: string;
  init: RequestInit;
}

/** A feed with the real one's paging: exclusive `after`, at most 100 per page, `next` is the last id or the `after` sent. */
export function feedServer(events: TestEvent[], environment = ENVIRONMENT) {
  const calls: FetchCall[] = [];
  const fetchStub = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const query = new URL(String(url)).searchParams;
    const after = BigInt(query.get("after") ?? "0");
    const page = events.filter((candidate) => BigInt(candidate.id) > after).slice(0, Math.min(100, Number(query.get("limit") ?? "100")));
    return Response.json({ environment, events: page, next: page.length > 0 ? page[page.length - 1]!.id : String(after) });
  }) as typeof fetch;
  return { fetch: fetchStub, calls, events };
}

/** A fetch that answers every call with the same response (built fresh each time). */
export function fixedFetch(respond: () => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const fetchStub = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return respond();
  }) as typeof fetch;
  return { fetch: fetchStub, calls };
}

/** Collects console output for the duration of a test. */
export function captureLogs() {
  const lines: string[] = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  const take = (...parts: unknown[]) => void lines.push(parts.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join(" "));
  console.log = take;
  console.warn = take;
  console.error = take;
  return {
    lines,
    restore() {
      Object.assign(console, saved);
    },
  };
}

export class FlakyKv extends MemoryEraseKv {
  failPut: (key: string) => boolean = () => false;
  override async put(key: string, value: unknown): Promise<void> {
    if (this.failPut(key)) throw new Error("put_failed");
    await super.put(key, value);
  }
}

export interface Harness {
  reader: AccountDeletionFeedReader;
  kv: FlakyKv;
  /** Addresses handed to the erase, in order, with the event that asked. */
  erased: { address: string; eventId: string }[];
  receipts: { address: string; eventId: string; code: string }[];
  /** Addresses whose erase should throw. */
  failErase: Set<string>;
  /** Tombstones the erase would report. */
  tombstones: Map<string, number>;
  clock: { now: number };
}

export function build(options: { fetch: typeof fetch; execute?: boolean; maxEvents?: number; knownAccounts?: FeedReaderOptions["knownAccounts"]; kv?: FlakyKv; timeoutMs?: number }): Harness {
  const kv = options.kv ?? new FlakyKv();
  const clock = { now: Date.UTC(2026, 11, 5, 12, 0, 0) };
  const erased: Harness["erased"] = [];
  const receipts: Harness["receipts"] = [];
  const failErase = new Set<string>();
  const tombstones = new Map<string, number>();
  const erase: FeedErasePort = {
    async eraseAddress(address, { eventId }) {
      if (failErase.has(address)) throw new Error("erase_failed");
      erased.push({ address, eventId });
      return { status: "complete" };
    },
    erasedAt: (address) => tombstones.get(address) ?? null,
    async writeSkipReceipt(address, eventId, code) {
      receipts.push({ address, eventId, code });
    },
  };
  const reader = new AccountDeletionFeedReader({
    kv,
    client: createFeedClient({ origin: ORIGIN, token: READ_TOKEN, environment: ENVIRONMENT, fetch: options.fetch, timeoutMs: options.timeoutMs }),
    erase,
    execute: options.execute ?? true,
    pollIntervalMs: 300_000,
    maxEvents: options.maxEvents ?? 50,
    knownAccounts: options.knownAccounts,
    now: () => clock.now,
  });
  return { reader, kv, erased, receipts, failErase, tombstones, clock };
}

export const breakerHeld = (kv: MemoryEraseKv) => kv.rows.has(FEED_BREAKER_KEY);
