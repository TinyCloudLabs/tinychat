import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { KvResultError, assertKvResult, isKvMissingKeyResult, withSessionRefresh } from "@tinyboilerplate/server";
import type { BackendStorageLane } from "./backend-storage-lane.js";
import { BackendStorageLane as StorageLane, REQUEST_LANE_WAIT_MS } from "./backend-storage-lane.js";
import { TranscriptionApiError, type IdempotencyLookup, type TranscriptionApiClient } from "./transcription-api.js";

export const TRANSCRIBER_INDEX_KEY_PREFIX = "transcriber/index/";
export const CACHE_TTL_MS = 5 * 60_000;
const CACHE_LIMIT = 10_000;
const MAX_GENERATION_ENTRIES = 4_096;
const MAX_WRITE_ATTEMPTS = 3;
const MAX_PENDING = 20;
const MISSING_INTENT_GRACE_MS = 15 * 60_000;
const MAX_SYNC_PAGES = 50;

/**
 * Why a meeting someone else's bot captured is in this address's list (TC-581). Backend-only:
 * the owner's identity never reaches the browser. `title` and `scheduledStart` come from the
 * recipient's own calendar occurrence.
 */
export interface ShareProvenance {
  ownerTenant: string;
  ownerOccurrenceId: string;
  recipientOccurrenceId: string;
  checkedAt: number;
  title: string;
  scheduledStart: string;
}

export interface PendingTranscriberCreate {
  key: string;
  hash: string;
  createdAt: number;
}

/** A removal whose provider-side purge is not yet confirmed (TC-3136). `nextAt` is epoch ms. */
export interface PurgeState { since: number; attempts: number; nextAt: number }

export interface TranscriberIndexEntries {
  ids: string[];
  shared: Record<string, ShareProvenance>;
  /** Present only while a removal's provider-side purge is unconfirmed. */
  purging?: Record<string, PurgeState>;
}

function pendingPurges(row: IndexRecord): { purging?: Record<string, PurgeState> } {
  return row.purging && Object.keys(row.purging).length > 0 ? { purging: row.purging } : {};
}

/** The stored document. A legacy `{ ids }` document has no shares and no pending creates. */
interface IndexRecord {
  ids: string[];
  shared?: Record<string, ShareProvenance>;
  pending?: PendingTranscriberCreate[];
  purging?: Record<string, PurgeState>;
}

/**
 * Which transcription meetings belong to which signed-in address, including meetings shared
 * into it (TC-581) and not-yet-reconciled manual creates (TC-641).
 *
 * The private transcription API (SPEC.md V1) has no list endpoint and one project key for the
 * whole app, so ownership lives HERE: the tenant is always the session address, and a meeting id
 * this address did not create is simply not found. Newest first.
 */
export interface TranscriberIndexStore {
  list(address: string): Promise<string[]>;
  add(address: string, meetingId: string): Promise<void>;
  remove(address: string, meetingId: string): Promise<void>;
  /** Idempotent: dedupes the id and overwrites its provenance. */
  addShared(address: string, meetingId: string, provenance: ShareProvenance): Promise<void>;
  /** Shared meeting ids for this address, with their provenance. */
  shares(address: string): Promise<Record<string, ShareProvenance>>;
  /** Ids and shares from ONE read of the document, so ownership and sharing can never disagree. */
  entries(address: string): Promise<TranscriberIndexEntries>;
  /**
   * TC-3136: the owner removed this recording but the capture provider's copy is not yet confirmed
   * gone. The entry stays in the list as "deleting" and the purge sweeper retries it; nothing
   * drops it until the provider read-back says not-found. Idempotent.
   */
  markPurging(address: string, meetingId: string): Promise<void>;
  /** Records one failed purge attempt and when the sweeper may try again. */
  notePurgeAttempt(address: string, meetingId: string, nextAt: number): Promise<void>;
  listAddresses(): Promise<string[]>;
  /** Adds the durable intent and returns ownership from the same lane read/write. */
  beginCreate(address: string, intent: PendingTranscriberCreate): Promise<TranscriberIndexEntries>;
  completeCreate(address: string, key: string, meetingId: string): Promise<void>;
  abandonCreate(address: string, key: string): Promise<void>;
  listPending(address: string): Promise<PendingTranscriberCreate[]>;
}

export class TooManyPendingCreatesError extends Error {
  constructor() {
    super("too_many_pending_creates");
  }
}

export class DuplicateCreateIntentError extends Error {
  constructor() {
    super("duplicate_create_intent");
    this.name = "DuplicateCreateIntentError";
  }
}

export interface JsonKvChangesPage {
  changes: Array<{ key: string; deleted: boolean }>;
  cursor: string;
  more: boolean;
}

export class KvSyncResetError extends Error {
  constructor() {
    super("kv_sync_reset_required");
    this.name = "KvSyncResetError";
  }
}

export class KvPreconditionFailedError extends Error {
  constructor() {
    super("kv_precondition_failed");
    this.name = "KvPreconditionFailedError";
  }
}

export interface JsonKvEntry<T> {
  value: T | null;
  etag?: string;
}

export interface JsonKv {
  get<T>(key: string): Promise<T | null>;
  put(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
  keys(prefix: string): Promise<string[]>;
  /** Optional incremental change feed. Returns null when unavailable or not granted. */
  changes?(prefix: string, cursor?: string): Promise<JsonKvChangesPage | null>;
  /** Optional ETag-aware read for conditional updates across backend instances. */
  getWithEtag?<T>(key: string): Promise<JsonKvEntry<T>>;
  /** Optional compare-and-swap write. Throws KvPreconditionFailedError on precondition mismatch. */
  putConditional?(
    key: string,
    value: unknown,
    condition: { ifMatch?: string; ifNoneMatch?: "*" },
  ): Promise<string | undefined>;
}

function strongEtag(container: unknown): string | undefined {
  if (!container || typeof container !== "object" || !("headers" in container)) return undefined;
  const headers = (container as { headers?: unknown }).headers;
  if (!headers || typeof headers !== "object" || !("etag" in headers)) return undefined;
  const etag = (headers as { etag?: unknown }).etag;
  return typeof etag === "string" && etag !== "" && !etag.startsWith("W/") ? etag : undefined;
}

const normalizeSpaceAddress = (space: string): string => {
  const match = /^(tinycloud:pkh:eip155:\d+:)(0x[0-9a-fA-F]{40})(:.+)$/.exec(space);
  return match === null ? space : `${match[1]}${match[2].toLowerCase()}${match[3]}`;
};

const shortSpaceName = (space: string): string => {
  if (!space.startsWith("tinycloud:")) return space;
  const lastColon = space.lastIndexOf(":");
  return lastColon === -1 || lastColon === space.length - 1 ? space : space.slice(lastColon + 1);
};

function syncSpaceMatches(entrySpace: string | undefined, primarySpace: string | undefined): boolean {
  if (entrySpace === undefined || entrySpace === "") return true;
  if (!primarySpace) return entrySpace === "applications";
  if (entrySpace.startsWith("tinycloud:") && primarySpace.startsWith("tinycloud:")) {
    return normalizeSpaceAddress(entrySpace) === normalizeSpaceAddress(primarySpace);
  }
  return shortSpaceName(entrySpace) === shortSpaceName(primarySpace);
}

/** A TinyCloud KV adapter; no network calls are made outside the store's storage lane. */
export class KvJsonKv implements JsonKv {
  private syncUnavailable = false;
  constructor(private readonly node: TinyCloudNode) {}

  async get<T>(key: string): Promise<T | null> {
    return (await this.getWithEtag<T>(key)).value;
  }

  async getWithEtag<T>(key: string): Promise<JsonKvEntry<T>> {
    const result = await withSessionRefresh(this.node, async () => {
      const response = await this.node.kv.get(key);
      return isKvMissingKeyResult(response, key) ? null : assertKvResult(response);
    });
    if (result === null) return { value: null };
    if (!result || typeof result !== "object" || !("data" in result)) {
      throw new Error("transcriber_index_invalid");
    }
    const outer = result.data;
    const etag = strongEtag(outer);
    const raw = outer && typeof outer === "object" && "data" in outer ? outer.data : outer;
    if (raw === null || raw === undefined) throw new Error("transcriber_index_invalid");
    return {
      value: (typeof raw === "string" ? JSON.parse(raw) : raw) as T,
      ...(etag ? { etag } : {}),
    };
  }

  async put(key: string, value: unknown): Promise<void> {
    await withSessionRefresh(this.node, async () => {
      assertKvResult(await this.node.kv.put(key, value));
    });
  }

  async putConditional(
    key: string,
    value: unknown,
    condition: { ifMatch?: string; ifNoneMatch?: "*" },
  ): Promise<string | undefined> {
    const result = await withSessionRefresh(this.node, async () => {
      const response = await this.node.kv.put(key, value, condition);
      if (!response.ok && response.error.code === "KV_PRECONDITION_FAILED") {
        throw new KvPreconditionFailedError();
      }
      return assertKvResult(response);
    });
    return result && typeof result === "object" && "data" in result ? strongEtag(result.data) : undefined;
  }

  /** Atomically enroll a new durable marker. An existing marker is never overwritten. */
  async putIfAbsent(key: string, value: unknown): Promise<boolean> {
    return withSessionRefresh(this.node, async () => {
      const result = await this.node.kv.put(key, value, { ifNoneMatch: "*" });
      if (!result.ok && result.error.code === "KV_PRECONDITION_FAILED") return false;
      assertKvResult(result);
      return true;
    });
  }

  // Needs `del` on transcriber/ in the backend manifest (startup.ts); the sweeper's index removal and the account erase use it.
  async remove(key: string): Promise<void> {
    await withSessionRefresh(this.node, async () => {
      const response = await this.node.kv.delete(key);
      if (!isKvMissingKeyResult(response, key)) assertKvResult(response);
    });
  }

  async keys(prefix: string): Promise<string[]> {
    const result = await withSessionRefresh(this.node, async () => assertKvResult(await this.node.kv.list({ prefix })));
    if (!result || typeof result !== "object" || !("data" in result)
      || !result.data || typeof result.data !== "object" || !("keys" in result.data)
      || !Array.isArray(result.data.keys) || !result.data.keys.every(key => typeof key === "string")) {
      throw new Error("transcriber_index_listing_invalid");
    }
    return result.data.keys.map(key => key.startsWith(prefix) ? key : `${prefix}${key}`);
  }

  async changes(prefix: string, cursor?: string): Promise<JsonKvChangesPage | null> {
    if (this.syncUnavailable || typeof this.node.kv.changes !== "function") return null;
    if (typeof this.node.getVerifiedSessionCapabilities === "function") {
      const caps = this.node.getVerifiedSessionCapabilities();
      if (caps.length > 0) {
        const canSync = caps.some((entry) =>
          entry.service === "tinycloud.kv" &&
          entry.actions.includes("tinycloud.kv/sync") &&
          syncSpaceMatches(entry.space, this.node.spaceId) &&
          (entry.path === "" || entry.path === "/" || entry.path === prefix || (entry.path.endsWith("/") && prefix.startsWith(entry.path))));
        if (!canSync) {
          this.syncUnavailable = true;
          return null;
        }
      }
    }
    let response: Awaited<ReturnType<TinyCloudNode["kv"]["changes"]>>;
    try {
      response = await withSessionRefresh(this.node, async () => {
        const result = await this.node.kv.changes({ prefix, cursor });
        if (!result.ok) {
          const status = typeof result.error.meta?.status === "number" ? result.error.meta.status : undefined;
          const code = result.error.code;
          const refreshable =
            code === "AUTH_REQUIRED" ||
            code === "AUTH_EXPIRED" ||
            status === 401 ||
            (code === "AUTH_UNAUTHORIZED" && status !== 403);
          if (refreshable) assertKvResult(result);
        }
        return result;
      });
    } catch (error) {
      if (
        error instanceof KvResultError &&
        (error.status === 401 ||
          error.status === 403 ||
          error.status === 404 ||
          error.status === 501 ||
          error.code === "AUTH_REQUIRED" ||
          error.code === "AUTH_EXPIRED" ||
          error.code === "AUTH_UNAUTHORIZED")
      ) {
        this.syncUnavailable = true;
        return null;
      }
      throw error;
    }
    if (!response.ok) {
      const status = typeof response.error.meta?.status === "number" ? response.error.meta.status : undefined;
      if (response.error.code === "KV_SYNC_RESET_REQUIRED" || status === 410) {
        throw new KvSyncResetError();
      }
      if (response.error.code === "AUTH_UNAUTHORIZED" || status === 401 || status === 403 || status === 404 || status === 501) {
        this.syncUnavailable = true;
        return null;
      }
      assertKvResult(response);
      throw new Error("transcriber_index_sync_failed");
    }
    const page = response.data;
    return {
      changes: page.changes.map(entry => ({
        key: entry.key.startsWith(prefix) ? entry.key : `${prefix}${entry.key}`,
        deleted: entry.deleted,
      })),
      cursor: page.cursor,
      more: page.more,
    };
  }
}

const indexKey = (address: string) => `${TRANSCRIBER_INDEX_KEY_PREFIX}${address.toLowerCase()}`;

/** A garbled provenance entry still marks its id as shared; its fields fall back to empty values. */
function sanitizeProvenance(raw: unknown): ShareProvenance {
  const value = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const text = (key: string) => (typeof value[key] === "string" ? (value[key] as string) : "");
  return {
    ownerTenant: text("ownerTenant"),
    ownerOccurrenceId: text("ownerOccurrenceId"),
    recipientOccurrenceId: text("recipientOccurrenceId"),
    checkedAt: typeof value.checkedAt === "number" ? value.checkedAt : 0,
    title: text("title"),
    scheduledStart: text("scheduledStart"),
  };
}

function parseRecord(value: unknown): IndexRecord {
  if (value === null) return { ids: [] };
  if (!value || typeof value !== "object" || !("ids" in value)
    || !Array.isArray(value.ids) || !value.ids.every(id => typeof id === "string")) {
    throw new Error("transcriber_index_invalid");
  }
  const pending = "pending" in value ? value.pending : undefined;
  if (pending !== undefined && (!Array.isArray(pending) || !pending.every(
    intent => intent && typeof intent === "object"
      && "key" in intent && typeof intent.key === "string"
      && "hash" in intent && typeof intent.hash === "string"
      && "createdAt" in intent && typeof intent.createdAt === "number",
  ))) throw new Error("transcriber_index_invalid");
  const shared = "shared" in value ? value.shared : undefined;
  // Fail closed: an unreadable share map must never turn a shared id into an owned one.
  if (shared !== undefined && (shared === null || typeof shared !== "object" || Array.isArray(shared))) {
    throw new Error("transcriber_index_invalid");
  }
  const purging = "purging" in value ? value.purging : undefined;
  if (purging !== undefined && (purging === null || typeof purging !== "object" || Array.isArray(purging)
    || !Object.values(purging).every(state => state && typeof state === "object"
      && "since" in state && typeof state.since === "number"
      && "attempts" in state && typeof state.attempts === "number"
      && "nextAt" in state && typeof state.nextAt === "number"))) {
    throw new Error("transcriber_index_invalid");
  }
  return {
    ids: [...value.ids],
    ...(shared === undefined ? {} : {
      shared: Object.fromEntries(Object.entries(shared).map(([id, raw]) => [id, sanitizeProvenance(raw)])),
    }),
    ...(pending === undefined ? {} : { pending: [...pending] }),
    ...(purging === undefined ? {} : { purging: structuredClone(purging) as Record<string, PurgeState> }),
  };
}

function withId(row: IndexRecord, meetingId: string): IndexRecord {
  return { ...row, ids: [meetingId, ...row.ids.filter(id => id !== meetingId)] };
}

function withoutId(row: IndexRecord, meetingId: string): IndexRecord {
  const next: IndexRecord = { ...row, ids: row.ids.filter(id => id !== meetingId) };
  if (row.shared && meetingId in row.shared) {
    const { [meetingId]: _removed, ...rest } = row.shared;
    next.shared = rest;
  }
  if (row.purging && meetingId in row.purging) {
    const { [meetingId]: _removed, ...rest } = row.purging;
    next.purging = rest;
  }
  return next;
}

function withShare(row: IndexRecord, meetingId: string, provenance: ShareProvenance): IndexRecord {
  return { ...withId(row, meetingId), shared: { ...row.shared, [meetingId]: structuredClone(provenance) } };
}

type EtagState =
  | { kind: "missing" }
  | { kind: "match"; etag: string }
  | { kind: "none" };

interface CachedIndexEntry {
  row: IndexRecord;
  until: number;
  gen: number;
  etagState?: EtagState;
}

/** Every write keeps the whole document, so no write drops another id's provenance or intent. */
export class JsonTranscriberIndexStore implements TranscriberIndexStore {
  private readonly cache = new Map<string, CachedIndexEntry>();
  private readonly cacheGeneration = new Map<string, number>();
  private readonly inFlightReads = new Map<string, Promise<IndexRecord>>();
  private readonly cacheTtlMs: number;
  private readonly maxGenerationEntries: number;
  private nextGeneration = 0;
  private generationFloor = 0;
  private syncCursor: string | undefined;
  private lastSyncAt = 0;
  private syncInFlight: Promise<boolean> | undefined;
  private syncDisabled = false;

  constructor(
    private readonly json: JsonKv,
    private readonly lane: BackendStorageLane,
    options?: { cacheTtlMs?: number; maxGenerationEntries?: number },
  ) {
    this.cacheTtlMs = options?.cacheTtlMs ?? CACHE_TTL_MS;
    this.maxGenerationEntries = options?.maxGenerationEntries ?? MAX_GENERATION_ENTRIES;
  }

  private get supportsConditional(): boolean {
    return typeof this.json.getWithEtag === "function" && typeof this.json.putConditional === "function";
  }

  private currentGeneration(key: string): number {
    return this.cacheGeneration.get(key) ?? this.generationFloor;
  }

  private pruneGenerations(keepKey?: string): void {
    if (this.cacheGeneration.size < this.maxGenerationEntries) return;
    for (const [key, gen] of [...this.cacheGeneration]) {
      if (key === keepKey || this.cache.has(key) || this.inFlightReads.has(key)) continue;
      this.generationFloor = Math.max(this.generationFloor, gen);
      this.cacheGeneration.delete(key);
    }
  }

  private bumpGeneration(key: string): number {
    this.pruneGenerations(key);
    const next = ++this.nextGeneration;
    this.cacheGeneration.set(key, next);
    return next;
  }

  private evict(key: string): void {
    this.cache.delete(key);
    this.inFlightReads.delete(key);
    this.bumpGeneration(key);
  }

  private remember(key: string, row: IndexRecord, expectedGen?: number, etagState?: EtagState): void {
    if (expectedGen !== undefined && this.currentGeneration(key) !== expectedGen) return;
    this.cache.delete(key);
    this.cache.set(key, {
      row,
      until: Date.now() + this.cacheTtlMs,
      gen: this.currentGeneration(key),
      ...(etagState !== undefined ? { etagState } : {}),
    });
    if (this.cache.size > CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value!;
      this.cache.delete(oldest);
      const evictedGen = this.cacheGeneration.get(oldest);
      if (evictedGen !== undefined) {
        this.generationFloor = Math.max(this.generationFloor, evictedGen);
        this.cacheGeneration.delete(oldest);
      }
    }
  }

  private freshEntry(key: string): CachedIndexEntry | undefined {
    const cached = this.cache.get(key);
    if (!cached) return undefined;
    // Leave expired entries in place so kv.changes() can confirm them unchanged and extend their TTL.
    if (cached.until <= Date.now()) return undefined;
    this.cache.delete(key);
    this.cache.set(key, cached);
    return cached;
  }

  private fresh(key: string): IndexRecord | undefined {
    return this.freshEntry(key)?.row;
  }

  /**
   * Uses `kv.changes()` when supported to invalidate only changed/deleted keys and extend
   * unchanged cached entries without re-reading them. Falls back to full refresh on reset/error.
   */
  private async syncChangesIfDue(): Promise<void> {
    if (this.syncDisabled || typeof this.json.changes !== "function") return;
    const now = Date.now();
    if (this.syncCursor !== undefined && now - this.lastSyncAt < this.cacheTtlMs) return;
    if (this.syncCursor === undefined && this.lastSyncAt > 0 && now - this.lastSyncAt < this.cacheTtlMs) return;
    if (this.syncInFlight) {
      await this.syncInFlight;
      return;
    }
    const changesFn = this.json.changes.bind(this.json);
    const run = (async () => {
      const hadCursor = this.syncCursor !== undefined;
      const entryGens = new Map<string, number>();
      for (const [k, v] of this.cache) entryGens.set(k, v.gen);
      const syncStartedAt = Date.now();
      let cursor = this.syncCursor;
      const changedKeys = new Set<string>();
      try {
        for (let pageIndex = 0; pageIndex < MAX_SYNC_PAGES; pageIndex++) {
          const page = await changesFn(TRANSCRIBER_INDEX_KEY_PREFIX, cursor);
          if (page === null) {
            this.syncDisabled = true;
            return false;
          }
          for (const change of page.changes) changedKeys.add(change.key);
          cursor = page.cursor;
          if (!page.more) {
            this.syncCursor = cursor;
            this.lastSyncAt = Date.now();
            if (hadCursor) {
              for (const [cachedKey, entry] of [...this.cache]) {
                if (entry.gen !== entryGens.get(cachedKey)) continue;
                if (changedKeys.has(cachedKey)) {
                  this.cache.delete(cachedKey);
                  this.bumpGeneration(cachedKey);
                } else {
                  entry.until = Math.max(entry.until, syncStartedAt + this.cacheTtlMs);
                }
              }
            } else {
              for (const [cachedKey, entry] of [...this.cache]) {
                if (entry.gen === entryGens.get(cachedKey)) {
                  this.cache.delete(cachedKey);
                  this.bumpGeneration(cachedKey);
                }
              }
            }
            return true;
          }
        }
        throw new Error("transcriber_index_sync_page_limit");
      } catch {
        this.syncCursor = undefined;
        this.lastSyncAt = Date.now();
        // Reset invalidated cache entries (unless written locally during sync) so callers fall back to full reads.
        for (const [cachedKey, entry] of [...this.cache]) {
          if (entry.gen === entryGens.get(cachedKey)) {
            this.cache.delete(cachedKey);
            this.bumpGeneration(cachedKey);
          }
        }
        return false;
      }
    })();
    this.syncInFlight = run;
    try {
      await run;
    } finally {
      if (this.syncInFlight === run) this.syncInFlight = undefined;
    }
  }

  private async readEntry(key: string, options?: { bypassCache?: boolean; requireEtag?: boolean }): Promise<{ row: IndexRecord; etagState?: EtagState }> {
    if (!options?.bypassCache) {
      const cached = this.freshEntry(key);
      if (cached && (!options?.requireEtag || cached.etagState !== undefined)) {
        return { row: cached.row, etagState: cached.etagState };
      }
      if (!options?.requireEtag) {
        await this.syncChangesIfDue();
        const revalidated = this.freshEntry(key);
        if (revalidated) return { row: revalidated.row, etagState: revalidated.etagState };
      }
    }
    const gen = this.currentGeneration(key);
    let row: IndexRecord;
    let etagState: EtagState | undefined;
    if (this.supportsConditional) {
      const entry = await this.json.getWithEtag!<IndexRecord>(key);
      row = parseRecord(entry.value);
      etagState = entry.value === null
        ? { kind: "missing" }
        : entry.etag !== undefined
          ? { kind: "match", etag: entry.etag }
          : { kind: "none" };
    } else {
      row = parseRecord(await this.json.get<IndexRecord>(key));
    }
    this.remember(key, row, gen, etagState);
    return { row, etagState };
  }

  private async read(key: string): Promise<IndexRecord> {
    return (await this.readEntry(key)).row;
  }

  private async writeRow(key: string, next: IndexRecord, etagState: EtagState | undefined): Promise<void> {
    let nextEtagState: EtagState | undefined = etagState;
    if (this.supportsConditional && etagState && etagState.kind !== "none") {
      const condition = etagState.kind === "missing" ? { ifNoneMatch: "*" as const } : { ifMatch: etagState.etag };
      const newEtag = await this.json.putConditional!(key, next, condition);
      nextEtagState = newEtag !== undefined ? { kind: "match", etag: newEtag } : undefined;
    } else {
      await this.json.put(key, next);
    }
    this.inFlightReads.delete(key);
    const gen = this.bumpGeneration(key);
    this.remember(key, next, gen, nextEtagState);
  }

  /**
   * Request-path reads (TC-1006). A fresh cached document is answered without queueing on the
   * shared storage lane: the cache is only filled and replaced inside lane jobs after a committed
   * read or write, so a hit is what a queued read would have returned for every write this caller
   * has awaited. Concurrent callers on the same missing/expired key share a single-flight refresh.
   * A miss waits at most REQUEST_LANE_WAIT_MS to start, then rejects (the routes answer 503)
   * instead of outwaiting the client.
   */
  private view<T>(address: string, project: (row: IndexRecord) => T): Promise<T> {
    const key = indexKey(address);
    const cached = this.fresh(key);
    if (cached) return Promise.resolve(project(cached));
    const existing = this.inFlightReads.get(key);
    if (existing) return existing.then(project);
    const promise = this.lane.run(async () => this.read(key), { waitTimeoutMs: REQUEST_LANE_WAIT_MS });
    this.inFlightReads.set(key, promise);
    const cleanup = () => {
      if (this.inFlightReads.get(key) === promise) this.inFlightReads.delete(key);
    };
    promise.then(cleanup, cleanup);
    return promise.then(project);
  }

  private async update(address: string, change: (current: IndexRecord) => IndexRecord): Promise<void> {
    const key = indexKey(address);
    await this.lane.run(async () => {
      for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
        const { row, etagState } = await this.readEntry(key, {
          bypassCache: attempt > 0,
          requireEtag: this.supportsConditional,
        });
        const next = change(row);
        try {
          await this.writeRow(key, next, etagState);
          return;
        } catch (error) {
          this.evict(key);
          if (error instanceof KvPreconditionFailedError && attempt + 1 < MAX_WRITE_ATTEMPTS) continue;
          throw error;
        }
      }
    });
  }

  list(address: string): Promise<string[]> {
    return this.view(address, row => [...row.ids]);
  }

  listPending(address: string): Promise<PendingTranscriberCreate[]> {
    return this.view(address, row => row.pending?.map(intent => ({ ...intent })) ?? []);
  }

  shares(address: string): Promise<Record<string, ShareProvenance>> {
    return this.view(address, row => structuredClone(row.shared ?? {}));
  }

  entries(address: string): Promise<TranscriberIndexEntries> {
    return this.view(address, row => structuredClone({ ids: row.ids, shared: row.shared ?? {}, ...pendingPurges(row) }));
  }

  markPurging(address: string, meetingId: string): Promise<void> {
    return this.update(address, row => {
      if (!row.ids.includes(meetingId) || row.purging?.[meetingId]) return row;
      return { ...row, purging: { ...row.purging, [meetingId]: { since: Date.now(), attempts: 0, nextAt: 0 } } };
    });
  }

  notePurgeAttempt(address: string, meetingId: string, nextAt: number): Promise<void> {
    return this.update(address, row => {
      const state = row.purging?.[meetingId];
      if (!state) return row;
      return { ...row, purging: { ...row.purging, [meetingId]: { ...state, attempts: state.attempts + 1, nextAt } } };
    });
  }

  async listAddresses(): Promise<string[]> {
    return this.lane.run(async () => (await this.json.keys(TRANSCRIBER_INDEX_KEY_PREFIX))
      .filter(key => key.startsWith(TRANSCRIBER_INDEX_KEY_PREFIX))
      .map(key => key.slice(TRANSCRIBER_INDEX_KEY_PREFIX.length)));
  }

  /** Account erase: deletes the address's index row and drops its cached copy, so a cached document cannot be written back. */
  async forget(address: string): Promise<void> {
    const key = indexKey(address);
    this.evict(key);
    await this.lane.run(async () => {
      await this.json.remove(key);
      this.evict(key);
    });
  }

  add(address: string, meetingId: string): Promise<void> {
    return this.update(address, row => withId(row, meetingId));
  }

  remove(address: string, meetingId: string): Promise<void> {
    return this.update(address, row => withoutId(row, meetingId));
  }

  addShared(address: string, meetingId: string, provenance: ShareProvenance): Promise<void> {
    return this.update(address, row => withShare(row, meetingId, provenance));
  }

  beginCreate(address: string, intent: PendingTranscriberCreate): Promise<TranscriberIndexEntries> {
    const key = indexKey(address);
    return this.lane.run(async () => {
      for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
        const { row, etagState } = await this.readEntry(key, {
          bypassCache: attempt > 0,
          requireEtag: this.supportsConditional,
        });
        const existing = row.pending?.find(candidate => candidate.key === intent.key);
        if (existing && existing.hash !== intent.hash) throw new DuplicateCreateIntentError();
        if (!existing && (row.pending?.length ?? 0) >= MAX_PENDING) throw new TooManyPendingCreatesError();
        const next = existing ? row : { ...row, pending: [...(row.pending ?? []), { ...intent }] };
        if (!existing) {
          try {
            await this.writeRow(key, next, etagState);
          } catch (error) {
            this.evict(key);
            if (error instanceof KvPreconditionFailedError && attempt + 1 < MAX_WRITE_ATTEMPTS) continue;
            throw error;
          }
        }
        return structuredClone({ ids: next.ids, shared: next.shared ?? {}, ...pendingPurges(next) });
      }
      throw new KvPreconditionFailedError();
    });
  }

  completeCreate(address: string, key: string, meetingId: string): Promise<void> {
    return this.update(address, row => {
      if (!row.pending?.some(intent => intent.key === key)) {
        // A GET/sweep can finish this intent while the original POST awaits the lookup.
        if (row.ids.includes(meetingId)) return row;
        throw new Error("create_intent_missing");
      }
      return {
        ...withId(row, meetingId),
        pending: row.pending.filter(intent => intent.key !== key),
      };
    });
  }

  abandonCreate(address: string, key: string): Promise<void> {
    return this.update(address, row => ({
      ...row, pending: row.pending?.filter(intent => intent.key !== key),
    }));
  }
}

export class MemoryTranscriberIndexStore extends JsonTranscriberIndexStore {
  constructor() {
    const rows = new Map<string, unknown>();
    super({
      async get<T>(key: string) { return structuredClone(rows.get(key) ?? null) as T | null; },
      async put(key, value) { rows.set(key, structuredClone(value)); },
      async remove(key) { rows.delete(key); },
      async keys(prefix) { return [...rows.keys()].filter(key => key.startsWith(prefix)); },
    }, new StorageLane());
  }
}

/** The index in the backend's own KV, one key per address, through the shared write lane. */
export class KvTranscriberIndexStore extends JsonTranscriberIndexStore {
  constructor(node: TinyCloudNode, lane: BackendStorageLane) {
    super(new KvJsonKv(node), lane);
  }
}

/** Validate ptx's persisted request, not the untrusted response body from POST. */
export function matchingCreateLookup(
  address: string,
  intent: PendingTranscriberCreate,
  lookup: IdempotencyLookup,
): boolean {
  const id = lookup.meeting?.id;
  return lookup.requestHash === intent.hash
    && lookup.meeting?.metadata?.tinychat_address === address.toLowerCase()
    && typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

/** A lookup may create ownership only when both the original request and tenant match. */
export async function resolvePendingCreates(
  address: string,
  api: Pick<TranscriptionApiClient, "lookupMeetingByIdempotencyKey">,
  index: TranscriberIndexStore,
  options: {
    now?: () => number;
    beforeIndexWrite?: () => Promise<void>;
    onResolved?: (id: string) => void;
    maxLookups?: number;
    onlyKey?: string;
  } = {},
): Promise<number> {
  const owner = address.toLowerCase();
  let attempted = 0;
  for (const intent of await index.listPending(owner)) {
    if (options.onlyKey !== undefined && intent.key !== options.onlyKey) continue;
    if (attempted >= (options.maxLookups ?? Infinity)) break;
    attempted++;
    let lookup: IdempotencyLookup | null;
    try {
      lookup = await api.lookupMeetingByIdempotencyKey(intent.key);
    } catch (error) {
      if (error instanceof TranscriptionApiError && error.status === 404) lookup = null;
      else continue; // A temporary upstream failure leaves the durable intent in place.
    }
    if (!lookup) {
      if ((options.now?.() ?? Date.now()) - intent.createdAt >= MISSING_INTENT_GRACE_MS) {
        await options.beforeIndexWrite?.();
        await index.abandonCreate(owner, intent.key);
      }
      continue;
    }
    if (!matchingCreateLookup(owner, intent, lookup)) {
      console.warn("[transcriber] lookup_identity_mismatch");
      await options.beforeIndexWrite?.();
      await index.abandonCreate(owner, intent.key);
      continue;
    }
    const id = lookup.meeting.id;
    await options.beforeIndexWrite?.();
    await index.completeCreate(owner, intent.key, id);
    options.onResolved?.(id);
  }
  return attempted;
}
