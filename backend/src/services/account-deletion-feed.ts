import { FEED_PAGE_LIMIT, FeedError, type FeedClient, type FeedEvent } from "./account-deletion-feed-client.js";
import type { EraseKv } from "./erase-store.js";
import { purgeBackoffMs } from "./transcriber-purge.js";
import { keyedLogHash } from "./webhook-tokens.js";

/**
 * TC-4416: the reader of OpenKey's account-deletion feed. It polls, holds each event for 24 hours, then hands every address of
 * the event that the feed marks `generated` (a key OpenKey made, which no one else holds) to `eraseAddress`. A linked external
 * wallet outlives the account, so an `external` address, and every address of an event with no usable `address_kind`, is never
 * erased: it is counted (`skipped_external`) and dropped, never stored. The erase does the work and writes the receipt.
 *
 * State, all in the backend's own space under `erasure/feed/`:
 *
 *   cursor            {after}: the last feed id whose events are ALL recorded below. Moves only after they are.
 *   events/<id>       one row per feed event: its addresses, when it is due, which addresses are handed off. A redelivered
 *                     event finds its row and changes nothing. A closed row drops its addresses and keeps only counts.
 *   cancel/<id>       OPERATOR: put any JSON value to stop the addresses of event <id> that have not been handed off yet.
 *   breaker           the circuit breaker's latch. The reader sets it; an operator may also put it to hold everything, and
 *                     deletes it to release. While it exists nothing is polled and nothing is erased.
 *
 * A row's due time is the feed's `deletedAt` plus 24 hours, or the time this process first saw the event plus 24 hours when
 * `deletedAt` is further in the future than clock skew explains or older than the feed keeps events.
 */
export const ACCOUNT_DELETION_FEED_KEY_PREFIX = "erasure/feed/";
export const FEED_CURSOR_KEY = `${ACCOUNT_DELETION_FEED_KEY_PREFIX}cursor`;
export const FEED_BREAKER_KEY = `${ACCOUNT_DELETION_FEED_KEY_PREFIX}breaker`;
const EVENT_KEYS = `${ACCOUNT_DELETION_FEED_KEY_PREFIX}events/`;
const CANCEL_KEYS = `${ACCOUNT_DELETION_FEED_KEY_PREFIX}cancel/`;
export const feedEventKey = (id: string) => `${EVENT_KEYS}${id}`;
export const feedCancelKey = (id: string) => `${CANCEL_KEYS}${id}`;

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** How long an event waits after its time before the erase runs. */
export const FEED_DELAY_MS = DAY_MS;
/** The feed keeps events 60 days; a `deletedAt` older than that, or later than clock skew allows, is not believed. */
const FEED_RETENTION_MS = 61 * DAY_MS;
const CLOCK_SKEW_MS = 5 * 60_000;
const MAX_PAGES_PER_POLL = 20;
/** A failing poll is an alert once it has failed for this long (at the default interval). */
const ALERT_AFTER_FAILURES = 12;
const LATCHED_ALERT_EVERY_MS = HOUR_MS;
const DEFAULT_MAX_PERCENT = 10;

export type FeedAddressOutcome = "handed" | "skipped" | "cancelled";

export interface FeedEventRow {
  v: 1;
  id: string;
  /** Lower-case; only the addresses the feed says OpenKey generated. Emptied when the row closes. */
  addresses: string[];
  addressCount: number;
  /** Addresses of the event that are not erased: linked external wallets, or every address when the feed gave no usable kind. */
  skippedExternal: number;
  /** The time the delay and the tombstone comparison use: the feed's `deletedAt`, or `firstSeenAt` when that is not believable. */
  eventAt: number;
  firstSeenAt: number;
  dueAt: number;
  /** Per address; emptied when the row closes. */
  done: Record<string, FeedAddressOutcome>;
  attempts: number;
  nextAt: number;
  /** Set once a dry run has recorded the event as one it would erase. */
  dryRunAt: number | null;
  /** The first time an address of the event was handed to the erase. */
  executedAt: number | null;
  closedAt: number | null;
  /** Counts by outcome, set when the row closes. */
  outcomes: Record<FeedAddressOutcome, number> | null;
}

export interface FeedErasePort {
  eraseAddress(address: string, options: { eventId: string }): Promise<unknown>;
  /** The time of the address's erase tombstone (Unix ms), or null. */
  erasedAt(address: string): number | null;
  /** The content-free receipt for an address the reader did not hand to the erase. */
  writeSkipReceipt(address: string, eventId: string, code: "already_erased" | "cancelled"): Promise<void>;
}

export interface FeedReaderOptions {
  kv: EraseKv;
  client: FeedClient;
  erase: FeedErasePort;
  /** False: record what would be erased and call nothing. */
  execute: boolean;
  pollIntervalMs: number;
  /** More events than this in one poll, or due in one hour, latches the breaker. */
  maxEvents: number;
  /** More than this share of the known accounts in one poll latches the breaker; applies only when `knownAccounts` answers. */
  maxPercent?: number;
  /** How many accounts are known, when that is available; null otherwise. */
  knownAccounts?: () => Promise<number | null>;
  now?: () => number;
}

/** The address in a log line: a keyed hash, never the address. Dropped when the salt is not configured. */
function tag(address: string): string {
  try {
    return keyedLogHash(address.toLowerCase());
  } catch {
    return "unavailable";
  }
}

const ALERT_CODES = new Set(["unauthorized", "wrong_environment", "bad_shape", "not_json", "redirect"]);

function parseRow(raw: unknown): FeedEventRow | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (
    value.v !== 1 || typeof value.id !== "string" || !Array.isArray(value.addresses) || typeof value.addressCount !== "number" || typeof value.skippedExternal !== "number" ||
    typeof value.eventAt !== "number" || typeof value.firstSeenAt !== "number" || typeof value.dueAt !== "number" ||
    typeof value.done !== "object" || value.done === null || typeof value.attempts !== "number" || typeof value.nextAt !== "number" ||
    !(value.dryRunAt === null || typeof value.dryRunAt === "number") ||
    !(value.executedAt === null || typeof value.executedAt === "number") ||
    !(value.closedAt === null || typeof value.closedAt === "number")
  ) return null;
  return value as unknown as FeedEventRow;
}

export class AccountDeletionFeedReader {
  private readonly kv: EraseKv;
  private readonly client: FeedClient;
  private readonly erase: FeedErasePort;
  private readonly execute: boolean;
  private readonly intervalMs: number;
  private readonly maxEvents: number;
  private readonly maxPercent: number;
  private readonly knownAccounts?: () => Promise<number | null>;
  private readonly now: () => number;
  private readonly rows = new Map<string, FeedEventRow>();
  private loaded = false;
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private failures = 0;
  private lastLatchedAlert = 0;

  constructor(options: FeedReaderOptions) {
    this.kv = options.kv;
    this.client = options.client;
    this.erase = options.erase;
    this.execute = options.execute;
    this.intervalMs = options.pollIntervalMs;
    this.maxEvents = options.maxEvents;
    this.maxPercent = options.maxPercent ?? DEFAULT_MAX_PERCENT;
    this.knownAccounts = options.knownAccounts;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One pass: poll, then run what is due. Passes never overlap and never throw. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.load();
      if (await this.latched()) return;
      await this.poll();
      if (await this.latched()) return;
      await this.runDue();
    } catch (error) {
      console.error(`[account-deletion-feed] tick_failed kind=${error instanceof Error ? error.name : "unknown"} alert=true`);
    } finally {
      this.running = false;
    }
  }

  // ── State ──────────────────────────────────────────────────────────

  private async load(): Promise<void> {
    if (this.loaded) return;
    const rows = new Map<string, FeedEventRow>();
    let unreadable = 0;
    for (const key of await this.kv.list(EVENT_KEYS)) {
      const row = parseRow(await this.kv.get(key));
      if (row === null) unreadable++;
      else rows.set(row.id, row);
    }
    this.rows.clear();
    for (const [id, row] of rows) this.rows.set(id, row);
    this.loaded = true;
    if (unreadable > 0) console.warn(`[account-deletion-feed] rows_unreadable count=${unreadable}`);
  }

  private async save(row: FeedEventRow): Promise<void> {
    await this.kv.put(feedEventKey(row.id), row);
    this.rows.set(row.id, row);
  }

  private async readCursor(): Promise<string> {
    const raw = await this.kv.get(FEED_CURSOR_KEY);
    if (raw === null) return "0";
    const after = typeof raw === "object" && "after" in raw ? raw.after : undefined;
    // A cursor that cannot be read is not "start over": starting over would re-read events already handled.
    if (typeof after !== "string" || !/^[0-9]{1,19}$/.test(after)) throw new Error("feed_cursor_unreadable");
    return after;
  }

  private async latched(): Promise<boolean> {
    let held: unknown;
    try {
      held = await this.kv.get(FEED_BREAKER_KEY);
    } catch {
      // Fail closed: when the latch cannot be read, nothing runs.
      console.error("[account-deletion-feed] breaker_unreadable alert=true");
      return true;
    }
    if (held === null) return false;
    const now = this.now();
    if (now - this.lastLatchedAlert >= LATCHED_ALERT_EVERY_MS) {
      this.lastLatchedAlert = now;
      console.error("[account-deletion-feed] breaker_latched nothing_polled_or_erased alert=true");
    }
    return true;
  }

  private async trip(reason: string, counts: Record<string, number>): Promise<void> {
    const trippedAt = this.now();
    await this.kv.put(FEED_BREAKER_KEY, { v: 1, trippedAt, reason, ...counts });
    this.lastLatchedAlert = trippedAt;
    const detail = Object.entries(counts).map(([name, value]) => `${name}=${value}`).join(" ");
    console.error(`[account-deletion-feed] breaker_tripped reason=${reason} ${detail} alert=true`);
  }

  // ── Poll ───────────────────────────────────────────────────────────

  private async poll(): Promise<void> {
    const start = await this.readCursor();
    let after = start;
    const events: FeedEvent[] = [];
    let pages = 0;
    try {
      while (pages < MAX_PAGES_PER_POLL) {
        const page = await this.client.page(after);
        pages++;
        events.push(...page.events);
        after = page.next;
        if (page.events.length < FEED_PAGE_LIMIT || events.length > this.maxEvents) break;
      }
    } catch (error) {
      this.pollFailed(error);
      return;
    }
    // Nothing is recorded from a poll that failed anywhere, so a bad page never leaves a half-read batch behind.
    this.failures = 0;

    // The latch is written ahead of the rows and the cursor, so a process cut anywhere after a trip leaves it held. The batch is
    // still recorded below and the cursor still moves, so releasing the latch does not read the same batch into a second trip.
    let tripped = false;
    if (events.length > this.maxEvents) {
      await this.trip("batch_size", { events: events.length, limit: this.maxEvents });
      tripped = true;
    } else if (events.length > 0) {
      const known = await this.knownAccounts?.();
      if (known !== null && known !== undefined && known > 0 && (events.length * 100) / known > this.maxPercent) {
        await this.trip("batch_share", { events: events.length, known, limit_percent: this.maxPercent });
        tripped = true;
      }
    }

    const now = this.now();
    let recorded = 0;
    let skippedExternal = 0;
    for (const event of events) {
      if (this.rows.has(event.id)) continue;
      const believable = event.deletedAtMs <= now + CLOCK_SKEW_MS && event.deletedAtMs >= now - FEED_RETENTION_MS;
      const eventAt = believable ? event.deletedAtMs : now;
      // An event with nothing erasable is recorded already closed: it stays as the redelivery marker and runs nothing.
      const nothingToErase = event.erasable.length === 0;
      await this.save({
        v: 1, id: event.id, addresses: event.erasable, addressCount: event.erasable.length, skippedExternal: event.skippedExternal, eventAt,
        firstSeenAt: now, dueAt: eventAt + FEED_DELAY_MS, done: {}, attempts: 0, nextAt: 0, dryRunAt: null, executedAt: null,
        closedAt: nothingToErase ? now : null, outcomes: nothingToErase ? { handed: 0, skipped: 0, cancelled: 0 } : null,
      });
      recorded++;
      skippedExternal += event.skippedExternal;
    }
    // Every event of the batch is durable above; only now does the cursor move.
    if (after !== start) await this.kv.put(FEED_CURSOR_KEY, { v: 1, after });
    if (events.length > 0) console.log(`[account-deletion-feed] poll_ok events=${events.length} recorded=${recorded} skipped_external=${skippedExternal} pages=${pages}${tripped ? " held=true" : ""}`);
  }

  private pollFailed(error: unknown): void {
    this.failures++;
    const code = error instanceof FeedError ? error.code : "error";
    const alert = ALERT_CODES.has(code) || this.failures >= ALERT_AFTER_FAILURES;
    console.warn(`[account-deletion-feed] poll_failed code=${code} consecutive=${this.failures}${alert ? " alert=true" : ""}`);
  }

  // ── Run what is due ────────────────────────────────────────────────

  private async runDue(): Promise<void> {
    const now = this.now();
    await this.prune(now);
    const open = [...this.rows.values()].filter((row) => row.closedAt === null);
    const due = open.filter((row) => row.dueAt <= now);
    const executedLastHour = [...this.rows.values()].filter((row) => row.executedAt !== null && row.executedAt > now - HOUR_MS).length;
    if (due.length + executedLastHour > this.maxEvents) {
      await this.trip("due_rate", { due: due.length, executed_last_hour: executedLastHour, limit: this.maxEvents });
      return;
    }
    const ready = due.filter((row) => row.nextAt <= now).sort((a, b) => a.dueAt - b.dueAt || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    let dryRun = 0;
    let handed = 0;
    let failed = 0;
    for (const row of ready) {
      try {
        const result = await this.runRow(row, now);
        dryRun += result.dryRun;
        handed += result.handed;
        failed += result.failed;
      } catch {
        failed++;
        console.warn(`[account-deletion-feed] row_failed event=${row.id}`);
      }
    }
    if (dryRun + handed + failed > 0) {
      console.log(`[account-deletion-feed] run_due mode=${this.execute ? "execute" : "dry_run"} would_erase_events=${dryRun} handed_addresses=${handed} failed=${failed}`);
    }
  }

  private async runRow(row: FeedEventRow, now: number): Promise<{ dryRun: number; handed: number; failed: number }> {
    if (!this.execute) {
      if (row.dryRunAt !== null) return { dryRun: 0, handed: 0, failed: 0 };
      await this.save({ ...row, dryRunAt: now });
      return { dryRun: 1, handed: 0, failed: 0 };
    }
    let current = row;
    let handed = 0;
    let failed = 0;
    for (const address of row.addresses) {
      if (current.done[address] !== undefined) continue;
      try {
        let outcome: FeedAddressOutcome;
        if ((await this.kv.get(feedCancelKey(row.id))) !== null) {
          await this.erase.writeSkipReceipt(address, row.id, "cancelled");
          outcome = "cancelled";
        } else if (this.alreadyErased(address, row)) {
          await this.erase.writeSkipReceipt(address, row.id, "already_erased");
          outcome = "skipped";
        } else {
          await this.erase.eraseAddress(address, { eventId: row.id });
          outcome = "handed";
          handed++;
        }
        current = { ...current, done: { ...current.done, [address]: outcome }, executedAt: outcome === "handed" ? (current.executedAt ?? now) : current.executedAt };
        await this.save(current);
      } catch {
        failed++;
        console.warn(`[account-deletion-feed] erase_failed event=${row.id} aid=${tag(address)}`);
      }
    }
    if (failed > 0) {
      const attempts = current.attempts + 1;
      await this.save({ ...current, attempts, nextAt: now + purgeBackoffMs(attempts) });
    } else {
      const outcomes: Record<FeedAddressOutcome, number> = { handed: 0, skipped: 0, cancelled: 0 };
      for (const outcome of Object.values(current.done)) outcomes[outcome]++;
      // The row stays as the redelivery marker, without the addresses.
      await this.save({ ...current, addresses: [], done: {}, closedAt: now, outcomes });
    }
    return { dryRun: 0, handed, failed };
  }

  /** An erase at or after the event already covers it. An older one does not: the account may have come back and been deleted again. */
  private alreadyErased(address: string, row: FeedEventRow): boolean {
    const erasedAt = this.erase.erasedAt(address);
    return erasedAt !== null && erasedAt >= row.eventAt;
  }

  /** Drops closed rows after the feed's own retention, and dry-run rows that outlived it without ever being run. */
  private async prune(now: number): Promise<void> {
    for (const row of [...this.rows.values()]) {
      const expiredClosed = row.closedAt !== null && row.closedAt + FEED_RETENTION_MS < now;
      const expiredDryRun = !this.execute && row.closedAt === null && row.dueAt + FEED_RETENTION_MS < now;
      if (!expiredClosed && !expiredDryRun) continue;
      try {
        await this.kv.delete(feedEventKey(row.id));
        this.rows.delete(row.id);
      } catch {
        console.warn("[account-deletion-feed] prune_failed");
        return;
      }
    }
  }
}
