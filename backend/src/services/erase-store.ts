import { createHash, randomBytes } from "node:crypto";
import { assertKvResult, isKvMissingKeyResult, withSessionRefresh } from "@tinyboilerplate/server";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { SESSION_EXPIRATION_MS } from "@tinyboilerplate/core";
import { RENEWAL_LEASE_MAX_SECONDS } from "../renewal-limits.js";
import type { BackendStorageLane } from "./backend-storage-lane.js";

/**
 * TC-4416: the state an address erase keeps in the backend's own space. Three roots, each its own prefix:
 *
 *   erased/<address>                      {deletedAt}: refuses sessions issued before it
 *   erasure/pending/<address>             an erase that is not read back clean yet; the retrier resumes it
 *   erasure/receipts/<sha256>/<id>        one receipt per erase: hashed address, event id, per-step results, times; no content
 *
 * None holds meeting content, tokens or secrets.
 */
export const ERASED_KEY_PREFIX = "erased/";
export const ERASE_PENDING_KEY_PREFIX = "erasure/pending/";
export const ERASE_RECEIPT_KEY_PREFIX = "erasure/receipts/";

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * A bearer lasts at most SESSION_EXPIRATION_MS (90 days since TC-4601; `issueSessionToken`, further capped by the signed SIWE end),
 * so every session issued before `deletedAt` is over by this age. A verify-renewal bearer lasts at most a day (`renewal-verify.ts`).
 */
export const SESSION_LIFETIME_MS = SESSION_EXPIRATION_MS;
/**
 * How long a tombstone lives: the longer of a bearer (90 days) and the longest renewal lease the backend accepts, plus a day. A
 * device restored through a lease signed before the erase can ask for a fresh bearer until that lease ends, and the tombstone is
 * what refuses it. Pruned earlier, such a device would regain access to the address.
 */
export const TOMBSTONE_RETENTION_MS = Math.max(SESSION_LIFETIME_MS, RENEWAL_LEASE_MAX_SECONDS * 1000) + DAY_MS;
/** The longest an operation that began before the erase is expected to stay in flight: the second read-back waits this long. */
export const SETTLE_DELAY_MS = 60 * 60_000;

/** The key-value operations the erase needs, on the backend's own space. A missing key is not an error. */
export interface EraseKv {
  /** The stored JSON value, or null when the key is absent. */
  get(key: string): Promise<unknown | null>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** Every key under the prefix, following the node's paging. */
  list(prefix: string): Promise<string[]>;
}

/** The backend node's KV through the one storage lane every writer in this space shares. */
export function createNodeEraseKv(node: TinyCloudNode, lane: BackendStorageLane): EraseKv {
  return {
    get: (key) =>
      lane.run(async () => {
        const result = await withSessionRefresh(node, async () => {
          const response = await node.kv.get(key);
          return isKvMissingKeyResult(response, key) ? null : assertKvResult(response);
        });
        if (result === null) return null;
        const outer = (result as { data?: unknown }).data;
        const raw = outer && typeof outer === "object" && "data" in outer ? (outer as { data?: unknown }).data : outer;
        if (raw === null || raw === undefined) return null;
        if (typeof raw !== "string") return raw;
        try {
          return JSON.parse(raw);
        } catch {
          return raw; // A sealed value is not JSON; its presence is what matters.
        }
      }),
    put: (key, value) =>
      lane.run(async () => {
        await withSessionRefresh(node, async () => {
          assertKvResult(await node.kv.put(key, value));
        });
      }),
    delete: (key) =>
      lane.run(async () => {
        await withSessionRefresh(node, async () => {
          const response = await node.kv.delete(key);
          if (!isKvMissingKeyResult(response, key)) assertKvResult(response);
        });
      }),
    list: async (prefix) => {
      const keys: string[] = [];
      let cursor: string | undefined;
      // No page cap: a prefix with more than any fixed number of pages (the tombstone list grows with every erased account)
      // would otherwise refuse to boot for ever. A cursor that comes back is a loop, and fails closed.
      const seen = new Set<string>();
      for (;;) {
        const previous = cursor;
        const data = await lane.run(async () => {
          const result = await withSessionRefresh(node, async () =>
            assertKvResult(await node.kv.list(previous === undefined ? { prefix } : { prefix, cursor: previous })),
          );
          return (result as { data?: { keys?: unknown; truncated?: unknown; nextCursor?: unknown } } | null)?.data;
        });
        if (!data || !Array.isArray(data.keys) || !data.keys.every((key) => typeof key === "string")) {
          throw new Error("erase_listing_invalid");
        }
        for (const key of data.keys as string[]) keys.push(key.startsWith(prefix) ? key : `${prefix}${key}`);
        const next = typeof data.nextCursor === "string" && data.nextCursor.length > 0 ? data.nextCursor : undefined;
        if (next === undefined) {
          // A truncated listing with no cursor cannot prove the prefix is empty: fail closed.
          if (data.truncated === true) throw new Error("erase_listing_truncated");
          return keys;
        }
        if (seen.has(next)) throw new Error("erase_listing_truncated");
        seen.add(next);
        cursor = next;
      }
    },
  };
}

export interface Tombstone {
  v: 1;
  /** Unix ms. */
  deletedAt: number;
}

export interface PendingErase {
  v: 1;
  receiptId: string;
  /** The OpenKey deletion event that asked for this erase; null for the in-app trigger. */
  eventId: string | null;
  startedAt: number;
  attempts: number;
  /** Earliest time the retrier may look at this erase again. */
  nextAt: number;
  /**
   * Set once a pass reads back clean: the time of the second read-back, after the longest in-flight window. The pending
   * row and the receipt's completion wait for it. Null while a pass has not read back clean.
   */
  settleAt: number | null;
  /** Per-step results of the latest pass; the receipt is written from them. */
  steps: EraseStepResult[];
}

export type EraseStepStatus = "ok" | "failed" | "skipped";

export interface EraseStepResult {
  step: string;
  status: EraseStepStatus;
  /** A short code, never a message or a value from the data. */
  code?: string;
}

export interface EraseReceipt {
  v: 1;
  /** sha256 of the lower-cased address, hex. */
  addressHash: string;
  eventId: string | null;
  startedAt: number;
  /** Null until a pass reads back clean. */
  completedAt: number | null;
  attempts: number;
  steps: EraseStepResult[];
}

export const addressHash = (address: string): string => createHash("sha256").update(address.toLowerCase()).digest("hex");

/** Twelve calendar months after `from` (Unix ms), in UTC. */
export function receiptExpiry(from: number): number {
  const date = new Date(from);
  date.setUTCMonth(date.getUTCMonth() + 12);
  return date.getTime();
}

const tombstoneKey = (address: string) => `${ERASED_KEY_PREFIX}${address.toLowerCase()}`;
const pendingKey = (address: string) => `${ERASE_PENDING_KEY_PREFIX}${address.toLowerCase()}`;
const receiptKey = (hash: string, id: string) => `${ERASE_RECEIPT_KEY_PREFIX}${hash}/${id}`;

function parseTombstone(raw: unknown): Tombstone | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  return value.v === 1 && typeof value.deletedAt === "number" && Number.isFinite(value.deletedAt)
    ? { v: 1, deletedAt: value.deletedAt }
    : null;
}

function parsePending(raw: unknown): PendingErase | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (
    value.v !== 1 || typeof value.receiptId !== "string" || typeof value.startedAt !== "number" ||
    typeof value.attempts !== "number" || typeof value.nextAt !== "number" ||
    !(value.eventId === null || typeof value.eventId === "string") ||
    !(value.settleAt === null || typeof value.settleAt === "number")
  ) return null;
  const steps = Array.isArray(value.steps) ? (value.steps as EraseStepResult[]) : [];
  return {
    v: 1, receiptId: value.receiptId, eventId: value.eventId, startedAt: value.startedAt, attempts: value.attempts,
    nextAt: value.nextAt, settleAt: value.settleAt, steps,
  };
}

export class EraseStore {
  /** Every tombstoned address with its `deletedAt`. Loaded at boot and kept current by this process's own writes: no read per request. */
  private readonly tombstones = new Map<string, number>();
  /** Addresses whose erase is not finished. Loaded at start and kept current by this process's own writes. */
  private readonly pending = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly kv: EraseKv, options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  // ── Tombstone ──────────────────────────────────────────────────────

  /**
   * Reads every tombstone into memory. Throws when the listing or a row cannot be read: the caller must not start serving
   * without it, or an erased address's old sessions would pass until the next restart.
   */
  async loadTombstones(): Promise<void> {
    const loaded = new Map<string, number>();
    for (const key of await this.kv.list(ERASED_KEY_PREFIX)) {
      const raw = await this.kv.get(key);
      // A row that cannot be read as a tombstone still means "erased": it blocks from now rather than not at all.
      loaded.set(key.slice(ERASED_KEY_PREFIX.length), parseTombstone(raw)?.deletedAt ?? this.now());
    }
    this.tombstones.clear();
    for (const [address, deletedAt] of loaded) this.tombstones.set(address, deletedAt);
  }

  /** `deletedAt` (Unix ms) of the address's erase, or null. */
  deletedAt(address: string): number | null {
    return this.tombstones.get(address.toLowerCase()) ?? null;
  }

  async writeTombstone(address: string, deletedAt: number): Promise<void> {
    const key = address.toLowerCase();
    await this.kv.put(tombstoneKey(key), { v: 1, deletedAt } satisfies Tombstone);
    this.tombstones.set(key, deletedAt);
  }

  /**
   * Whether a session bearer for the address is refused. `issuedAt` is the token's `iat` in Unix seconds. A bearer issued
   * before the erase is refused; one issued after it (a fresh sign-in) is not. Without an `iat`, the address is
   * blocked for 90 days (`SESSION_LIFETIME_MS`) after the erase and then released.
   */
  sessionRefused(address: string, issuedAt: number | undefined): boolean {
    const deletedAt = this.deletedAt(address);
    if (deletedAt === null) return false;
    if (issuedAt === undefined) return this.now() < deletedAt + SESSION_LIFETIME_MS;
    return issuedAt * 1000 < deletedAt;
  }

  /**
   * The erase route's own refusal: a session issued before the erase may retry it while the erase is unfinished, and is refused
   * once it is finished. Otherwise a stolen old bearer could wipe an account created after the erase.
   */
  sessionRefusedOnceFinished(address: string, issuedAt: number | undefined): boolean {
    return this.sessionRefused(address, issuedAt) && !this.isPending(address);
  }

  /** Something received at `atMs` belongs to the erased past: an erase happened at or after it. */
  erasedSince(address: string, atMs: number): boolean {
    const deletedAt = this.deletedAt(address);
    return deletedAt !== null && deletedAt >= atMs;
  }

  /** Removes tombstones older than their retention; returns how many. */
  async pruneTombstones(): Promise<number> {
    let pruned = 0;
    for (const key of await this.kv.list(ERASED_KEY_PREFIX)) {
      const address = key.slice(ERASED_KEY_PREFIX.length);
      const deletedAt = parseTombstone(await this.kv.get(key))?.deletedAt;
      if (deletedAt !== undefined && deletedAt + TOMBSTONE_RETENTION_MS > this.now()) continue;
      await this.kv.delete(key);
      this.tombstones.delete(address);
      pruned++;
    }
    return pruned;
  }

  // ── Pending ────────────────────────────────────────────────────────

  async readPending(address: string): Promise<PendingErase | null> {
    return parsePending(await this.kv.get(pendingKey(address)));
  }

  async writePending(address: string, row: PendingErase): Promise<void> {
    await this.kv.put(pendingKey(address), row);
    this.pending.add(address.toLowerCase());
  }

  async deletePending(address: string): Promise<void> {
    await this.kv.delete(pendingKey(address));
    this.pending.delete(address.toLowerCase());
  }

  /** The addresses with an unfinished erase, from the store. Also refreshes the in-process set. */
  async listPending(): Promise<string[]> {
    const addresses = (await this.kv.list(ERASE_PENDING_KEY_PREFIX)).map((key) => key.slice(ERASE_PENDING_KEY_PREFIX.length));
    this.pending.clear();
    for (const address of addresses) this.pending.add(address);
    return addresses;
  }

  /** In-process answer: is this address's erase unfinished. Used to stop work that would use what the erase is removing. */
  isPending(address: string): boolean {
    return this.pending.has(address.toLowerCase());
  }

  // ── Receipts ───────────────────────────────────────────────────────

  newReceiptId(): string {
    return `${this.now()}-${randomBytes(6).toString("hex")}`;
  }

  async writeReceipt(id: string, receipt: EraseReceipt): Promise<void> {
    await this.kv.put(receiptKey(receipt.addressHash, id), receipt);
  }

  /** Removes receipts twelve months past their start (or completion, when later); returns how many. */
  async pruneReceipts(): Promise<number> {
    let pruned = 0;
    for (const key of await this.kv.list(ERASE_RECEIPT_KEY_PREFIX)) {
      const raw = await this.kv.get(key);
      const value = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
      const started = typeof value?.startedAt === "number" ? value.startedAt : null;
      const completed = typeof value?.completedAt === "number" ? value.completedAt : null;
      const anchor = Math.max(started ?? 0, completed ?? 0);
      // A row that cannot be read as a receipt has no date to keep it for.
      if (anchor > 0 && receiptExpiry(anchor) > this.now()) continue;
      await this.kv.delete(key);
      pruned++;
    }
    return pruned;
  }
}
