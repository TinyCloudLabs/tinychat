import { addressHash, SETTLE_DELAY_MS, type EraseKv, type EraseReceipt, type EraseStepResult, type EraseStore, type PendingErase } from "./erase-store.js";
import { purgeBackoffMs } from "./transcriber-purge.js";
import { keyedLogHash } from "./webhook-tokens.js";

/**
 * TC-4416: `eraseAddress(address)` removes every server-held item of one account, keyed by the address alone, and proves it.
 *
 *  1. A pending row and a session tombstone are written first, so a crash at any later point resumes.
 *  2. Each step runs, in order; a step that fails does not stop the others.
 *  3. A read-back lists every root's prefix for the address. Any key left means not done, and the erase is retried with backoff.
 *  4. A pass that reads back clean schedules a second read-back, after the longest in-flight window. Only that one writes the
 *     receipt's completion and deletes the pending row; a key found then means the steps run again.
 *
 * Every step is idempotent, so a second run over an erased address changes nothing.
 */

export interface EraseStepContext {
  /** The results of the steps that ran earlier in this pass. */
  results: readonly EraseStepResult[];
}

export interface EraseStep {
  name: string;
  /** Resolves to a result to report something other than "ok". Throwing is a failed step. */
  run(address: string, context: EraseStepContext): Promise<{ status: EraseStepResult["status"]; code?: string } | void>;
}

/** A place the server holds data for an address, listed under each prefix for the read-back. */
export interface EraseRoot {
  name: string;
  /** Prefixes listed for the address; any key under one means the root still holds data. */
  prefixes(address: string): string[];
  /** Exact keys read for the address, for a root whose manifest entry has no `list`. */
  keys?(address: string): string[];
  /** For a root keyed by something other than the address (a document that lists the address among others): whether it still holds data. */
  held?(address: string, kv: EraseKv): Promise<boolean>;
}

export interface EraseOutcome {
  /** "complete": the read-back is clean. "pending": something remains and the retrier continues. */
  status: "complete" | "pending";
  steps: EraseStepResult[];
}

export interface EraseServiceOptions {
  store: EraseStore;
  kv: EraseKv;
  steps: EraseStep[];
  roots: EraseRoot[];
  now?: () => number;
  /** Wait between a clean pass and the second read-back. */
  settleMs?: number;
  /** How often the retrier looks at the pending rows. */
  intervalMs?: number;
}

const ADDRESS = /^0x[0-9a-f]{40}$/;
const PRUNE_EVERY_MS = 60 * 60_000;

/** The address in a log line: a keyed hash (as the connector logs use), never the raw address or an unsalted digest. */
function tag(address: string): string {
  try {
    return keyedLogHash(address.toLowerCase());
  } catch {
    // LOG_HASH_SALT unset: drop the field rather than log something that can be matched against known addresses.
    return "unavailable";
  }
}

export class EraseService {
  private readonly store: EraseStore;
  private readonly kv: EraseKv;
  private readonly steps: EraseStep[];
  private readonly roots: EraseRoot[];
  private readonly now: () => number;
  private readonly settleMs: number;
  private readonly intervalMs: number;
  private readonly inFlight = new Map<string, Promise<EraseOutcome>>();
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private lastPrune = 0;

  constructor(options: EraseServiceOptions) {
    this.store = options.store;
    this.kv = options.kv;
    this.steps = options.steps;
    this.roots = options.roots;
    this.now = options.now ?? Date.now;
    this.settleMs = options.settleMs ?? SETTLE_DELAY_MS;
    this.intervalMs = options.intervalMs ?? 60_000;
  }

  /** Loads the tombstones and the pending set. Throws when either cannot be listed: the server must not start without them. */
  async init(): Promise<void> {
    await this.store.loadTombstones();
    await this.store.listPending();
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

  /** Erases the address. Calls for the same address in flight share one run. Throws only when nothing could be recorded. */
  eraseAddress(address: string, options: { eventId?: string | null } = {}): Promise<EraseOutcome> {
    const key = address.toLowerCase();
    if (!ADDRESS.test(key)) return Promise.reject(new Error("erase_invalid_address"));
    const running = this.inFlight.get(key);
    if (running) return running;
    const run = this.advance(key, options.eventId ?? null).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, run);
    return run;
  }

  /** One retrier pass over the pending rows that are due. Also prunes expired tombstones and receipts. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      let addresses: string[] = [];
      try {
        addresses = await this.store.listPending();
      } catch {
        console.warn("[erase] pending_list_failed");
      }
      for (const address of addresses) {
        try {
          const row = await this.store.readPending(address);
          if (row === null || row.nextAt > now) continue;
          await this.eraseAddress(address, { eventId: row.eventId });
        } catch {
          console.warn(`[erase] retry_failed aid=${tag(address)}`);
        }
      }
      if (now - this.lastPrune >= PRUNE_EVERY_MS) {
        this.lastPrune = now;
        try {
          await this.store.pruneTombstones();
          await this.store.pruneReceipts();
        } catch {
          console.warn("[erase] prune_failed");
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  /** The names of the roots that still hold something for the address. Throws when a prefix cannot be listed. */
  async readBack(address: string): Promise<string[]> {
    const remaining: string[] = [];
    for (const root of this.roots) {
      let held = false;
      for (const prefix of root.prefixes(address)) {
        if ((await this.kv.list(prefix)).length > 0) held = true;
      }
      for (const key of root.keys?.(address) ?? []) {
        if ((await this.kv.get(key)) !== null) held = true;
      }
      if (!held && (await root.held?.(address, this.kv))) held = true;
      if (held) remaining.push(root.name);
    }
    return remaining;
  }

  private async advance(address: string, eventId: string | null): Promise<EraseOutcome> {
    let row = await this.store.readPending(address);
    if (row === null) {
      const now = this.now();
      row = { v: 1, receiptId: this.store.newReceiptId(), eventId, startedAt: now, attempts: 0, nextAt: now, settleAt: null, steps: [] };
      // Durable before anything is deleted: a crash after this point resumes, and sessions issued earlier are refused.
      await this.store.writePending(address, row);
      await this.store.writeTombstone(address, now);
    } else if (this.store.deletedAt(address) === null) {
      await this.store.writeTombstone(address, row.startedAt);
    }
    if (row.settleAt !== null) {
      let remaining: string[] | null = null;
      try {
        remaining = await this.readBack(address);
      } catch {
        console.warn(`[erase] read_back_failed aid=${tag(address)}`);
      }
      if (remaining !== null && remaining.length === 0) {
        if (this.now() >= row.settleAt) await this.finish(address, row);
        return { status: "complete", steps: row.steps };
      }
      // Something is there, or it cannot be listed: not settled. Run the steps again.
    }
    return this.pass(address, row);
  }

  private async pass(address: string, row: PendingErase): Promise<EraseOutcome> {
    const results: EraseStepResult[] = [];
    for (const step of this.steps) {
      try {
        const outcome = await step.run(address, { results });
        results.push({ step: step.name, status: outcome?.status ?? "ok", ...(outcome?.code ? { code: outcome.code } : {}) });
      } catch {
        console.warn(`[erase] step_failed step=${step.name} aid=${tag(address)}`);
        results.push({ step: step.name, status: "failed", code: "error" });
      }
    }
    try {
      const remaining = await this.readBack(address);
      results.push(remaining.length === 0 ? { step: "read-back", status: "ok" } : { step: "read-back", status: "failed", code: remaining.join(",") });
    } catch {
      results.push({ step: "read-back", status: "failed", code: "listing_unavailable" });
    }
    const clean = results.every((result) => result.status !== "failed");
    const now = this.now();
    const attempts = row.attempts + 1;
    const next: PendingErase = {
      ...row,
      attempts,
      steps: results,
      settleAt: clean ? now + this.settleMs : null,
      nextAt: clean ? now + this.settleMs : now + purgeBackoffMs(attempts),
    };
    await this.store.writePending(address, next);
    await this.store.writeReceipt(row.receiptId, this.receipt(address, next, null));
    return { status: clean ? "complete" : "pending", steps: results };
  }

  private async finish(address: string, row: PendingErase): Promise<void> {
    await this.store.writeReceipt(row.receiptId, this.receipt(address, row, this.now()));
    await this.store.deletePending(address);
  }

  private receipt(address: string, row: PendingErase, completedAt: number | null): EraseReceipt {
    return {
      v: 1,
      addressHash: addressHash(address),
      eventId: row.eventId,
      startedAt: row.startedAt,
      completedAt,
      attempts: row.attempts,
      steps: row.steps,
    };
  }
}
