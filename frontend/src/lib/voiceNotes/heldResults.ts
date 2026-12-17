import { currentStorageAccountDid } from "@/lib/storageStatus";
import {
  ensureSealKey,
  hmacHex,
  isSealedEnvelope,
  loadSealKey,
  sealJsonPayload,
  sha256Hex,
  unsealJsonPayload,
  type SealedJsonEnvelope,
  type WebSealKeyRecord,
} from "@/lib/localFirst/webSeal";
import { captureEngineAvailable } from "./captureEngine";
import { registerHeldConflictPin, removeHeldConflictPin } from "./heldConflictPins";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { PrivateCloudError } from "../privateCloud";
import { VoiceNotes } from "./nativeVoiceNotes";
import { readVoiceNoteForTranscription, type VoiceNoteTranscriptSave } from "./voiceNoteStore";
import { isAccountWorkAllowed } from "./accountContext";
import { readTranscriptCommit } from "./voiceNoteCommits";
import { preserveVoiceNoteTranscriptHistory, transcriptHistoryKvKey } from "./voiceNoteTranscriptHistory";
import { transcriptHash } from "./voiceNoteRows";
import { browserIdbEnv, request, transact, type IdbEnv } from "./web/idb";

export type HeldEngine = "private-cloud" | "assemblyai";
export type HeldIntent = { kind: "rerun"; base: { rev: number; hash: string } } | { kind: "unknown" };
export interface HeldResult {
  version: 1;
  did: string;
  spaceId: string;
  sourceId: string;
  holdId: string;
  engine: HeldEngine;
  transcript: VoiceNoteTranscriptSave;
  hash: string;
  provider: { transcriptionId: string } | { handle: string } | null;
  intent: HeldIntent;
  overrideCommitted?: boolean;
  conflict?: "base_mismatch" | "rerun_lost";
  heldAt: number;
  bytes: number;
}
export type HeldSummary = Pick<HeldResult, "sourceId" | "engine" | "holdId" | "bytes" | "conflict"> & { rev: number };
export type HeldResultInput = Omit<HeldResult, "holdId" | "heldAt" | "bytes" | "hash" | "conflict">;
export type HoldReceipt = { holdId: string; rev: number; durability: "persistent" | "best-effort" };
export type SaveHeldOutcome = "committed" | "already_committed" | "discarded_superseded" | "conflict" | "lock_busy";
export interface HeldResultStore {
  /** Persisted account check for callers that must distinguish hidden rows from absent rows. */
  assertAccount?(): Promise<void>;
  hold(row: HeldResultInput): Promise<HoldReceipt>;
  readHeld(sourceId: string): Promise<HeldResult | null>;
  listHeld(): Promise<HeldSummary[]>;
  saveHeldFirst(tcw: TinyCloudWeb, sourceId: string, ops: {
    save(row: HeldResult): Promise<void>;
    /** False when only a different canonical winner superseded an unknown held result. */
    afterCommit(row: HeldResult, verifiedHeldResult: boolean): Promise<void>;
    stillCurrent?: () => boolean;
  }, mode: "automatic" | "explicit"): Promise<SaveHeldOutcome>;
  discard(tcw: TinyCloudWeb, sourceId: string, holdId: string,
    reason: "note_gone" | "committed_at_or_above" | "user_discarded"): Promise<void>;
  heldHint(sourceId: string): boolean;
  durability(): Promise<"persistent" | "best-effort" | "unavailable">;
}

export const HELD_RESULTS_DB = "exo-held-results";
export const HELD_RESULTS_DB_VERSION = 3;
export const HELD_RESULTS_STORE = "held";
export const HELD_SEALED_STORE = "held_sealed";
export const HELD_KEYS_STORE = "keys";
const HELD_META_STORE = "meta";
const HELD_BY_ACCOUNT_INDEX = "byAccount";
const HELD_AAD = "exo-held-results:v3";
const invalidations = new Map<string, number>();

interface SealedHeldRow {
  id: string;
  accountMac: string;
  bytes: number;
  payload: SealedJsonEnvelope;
}

const normDidFor = (did: string): string => did.toLowerCase();
const sameDid = (a: string | null | undefined, b: string | null | undefined): boolean =>
  typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

async function accountKeyId(did: string): Promise<string> {
  return `account:${await sha256Hex(normDidFor(did))}`;
}

async function heldRowId(seal: WebSealKeyRecord, did: string, sourceId: string): Promise<string> {
  return hmacHex(seal.macKey, `held:${normDidFor(did)}:${sourceId}`);
}

async function heldAccountMac(seal: WebSealKeyRecord, did: string): Promise<string> {
  return hmacHex(seal.macKey, `account:${normDidFor(did)}`);
}

async function packHeldRow(seal: WebSealKeyRecord, row: HeldResult): Promise<SealedHeldRow> {
  const [id, accountMac, payload] = await Promise.all([
    heldRowId(seal, row.did, row.sourceId),
    heldAccountMac(seal, row.did),
    sealJsonPayload(seal.encKey, row, HELD_AAD),
  ]);
  return { id, accountMac, bytes: row.bytes, payload };
}

function isSealedHeldRow(value: unknown): value is SealedHeldRow {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<SealedHeldRow>;
  return typeof candidate.id === "string"
    && typeof candidate.accountMac === "string"
    && typeof candidate.bytes === "number"
    && isSealedEnvelope(candidate.payload);
}

async function unsealHeldRow(
  seal: WebSealKeyRecord,
  raw: unknown,
  expectedDid?: string,
  expectedSourceId?: string,
): Promise<HeldResult | null> {
  if (!isSealedHeldRow(raw)) return null;
  const unsealed = await unsealJsonPayload<unknown>(seal.encKey, raw.payload, HELD_AAD);
  if (!isHeldResult(unsealed)) return null;
  if (expectedDid !== undefined && !sameDid(unsealed.did, expectedDid)) return null;
  if (expectedSourceId !== undefined && unsealed.sourceId !== expectedSourceId) return null;
  return unsealed;
}

const epochIn = async (tx: IDBTransaction, did: string): Promise<number> => {
  const norm = normDidFor(did);
  const store = tx.objectStore(HELD_META_STORE);
  const exact = await request(store.get(norm)) as { epoch: number } | undefined;
  if (exact) return exact.epoch;
  if (norm !== did) {
    const legacy = await request(store.get(did)) as { epoch: number } | undefined;
    if (legacy) return legacy.epoch;
  }
  return 0;
};

async function hasExistingHeldDb(factory: IDBFactory): Promise<boolean> {
  if (typeof factory.databases === "function") {
    try {
      const existing = await factory.databases();
      return existing.some((info) => info.name === HELD_RESULTS_DB);
    } catch {
      // Fall through to open/onupgradeneeded abort probe when databases() throws.
    }
  }
  return new Promise<boolean>((resolve) => {
    let created = false;
    try {
      const req = factory.open(HELD_RESULTS_DB);
      req.onupgradeneeded = () => {
        created = true;
        req.transaction?.abort();
      };
      req.onsuccess = () => {
        req.result.close();
        resolve(!created);
      };
      req.onerror = (event) => {
        if (created) event.preventDefault();
        resolve(false);
      };
      req.onblocked = () => resolve(true);
    } catch {
      resolve(false);
    }
  });
}

async function openExistingHeldDb(factory: IDBFactory): Promise<IDBDatabase | null> {
  if (!await hasExistingHeldDb(factory)) return null;
  return new Promise<IDBDatabase | null>((resolve, reject) => {
    let created = false;
    const req = factory.open(HELD_RESULTS_DB);
    req.onupgradeneeded = () => {
      created = true;
      req.transaction?.abort();
    };
    req.onsuccess = () => {
      if (created) { req.result.close(); resolve(null); return; }
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = (event) => {
      if (created) { event.preventDefault(); resolve(null); return; }
      reject(req.error);
    };
    req.onblocked = () => reject(Object.assign(new Error("blocked"), { code: "unavailable" }));
  });
}

export async function readExistingHeldResults(factory: IDBFactory): Promise<HeldResult[]> {
  const db = await openExistingHeldDb(factory);
  if (!db) return [];
  try {
    const out: HeldResult[] = [];
    const hasSealed = db.objectStoreNames.contains(HELD_SEALED_STORE);
    const hasKeys = db.objectStoreNames.contains(HELD_KEYS_STORE);
    const hasLegacy = db.objectStoreNames.contains(HELD_RESULTS_STORE);
    const readStores = [
      ...(hasKeys ? [HELD_KEYS_STORE] : []),
      ...(hasSealed ? [HELD_SEALED_STORE] : []),
      ...(hasLegacy ? [HELD_RESULTS_STORE] : []),
    ];
    if (readStores.length === 0) return [];
    const snap = await transact(db, readStores, "readonly", async (tx) => ({
      keys: hasKeys ? (await request(tx.objectStore(HELD_KEYS_STORE).getAll()) as unknown[]) : [],
      sealed: hasSealed ? (await request(tx.objectStore(HELD_SEALED_STORE).getAll()) as unknown[]) : [],
      legacy: hasLegacy ? (await request(tx.objectStore(HELD_RESULTS_STORE).getAll()) as unknown[]) : [],
    }));
    const validKeys = snap.keys.filter(
      (k): k is WebSealKeyRecord => !!k && typeof k === "object"
        && (k as Partial<WebSealKeyRecord>).version === 1
        && typeof (k as Partial<WebSealKeyRecord>).id === "string"
        && (k as Partial<WebSealKeyRecord>).encKey !== undefined
        && (k as Partial<WebSealKeyRecord>).macKey !== undefined,
    );
    for (const row of snap.sealed) {
      if (!isSealedHeldRow(row)) continue;
      for (const key of validKeys) {
        try {
          const unsealed = await unsealHeldRow(key, row);
          if (!unsealed) continue;
          if (await heldRowId(key, unsealed.did, unsealed.sourceId) === row.id) {
            out.push(unsealed);
            break;
          }
        } catch {
          // Try next account seal key.
        }
      }
    }
    for (const row of snap.legacy) {
      if (isHeldResult(row)) out.push(row);
    }
    return out;
  } finally {
    db.close();
  }
}

export async function clearHeldResultsForSignOut(did: string, env: IdbEnv = browserIdbEnv()): Promise<void> {
  if (!did) return;
  const norm = normDidFor(did);
  const db = await openHeldDb(env);
  try {
    const keyId = await accountKeyId(norm);
    const seal = await loadSealKey(db, HELD_KEYS_STORE, keyId);
    const accountMac = seal ? await heldAccountMac(seal, norm) : null;
    const unsealedToClear: HeldResult[] = [];
    if (seal && accountMac) {
      const sealedRows = await transact(db, [HELD_SEALED_STORE], "readonly", (tx) =>
        request(tx.objectStore(HELD_SEALED_STORE).index(HELD_BY_ACCOUNT_INDEX).getAll(accountMac)) as Promise<unknown[]>,
      );
      for (const raw of sealedRows ?? []) {
        try {
          const row = await unsealHeldRow(seal, raw, norm);
          if (row) unsealedToClear.push(row);
        } catch {
          // Ignore unreadable rows; crypto-shred below destroys them.
        }
      }
    }

    const legacyStores = db.objectStoreNames.contains(HELD_RESULTS_STORE) ? [HELD_RESULTS_STORE] : [];
    const txStores = [HELD_KEYS_STORE, HELD_SEALED_STORE, HELD_META_STORE, ...legacyStores];
    const clearedLegacy: HeldResult[] = [];
    const epoch = await transact(db, txStores, "readwrite", async (tx) => {
      const nextEpoch = (await epochIn(tx, norm)) + 1;
      const keysStore = tx.objectStore(HELD_KEYS_STORE);
      const sealedStore = tx.objectStore(HELD_SEALED_STORE);
      await request(keysStore.delete(keyId));
      if (accountMac) {
        const sealedKeys = await request(sealedStore.index(HELD_BY_ACCOUNT_INDEX).getAllKeys(accountMac)) as IDBValidKey[];
        for (const k of sealedKeys) await request(sealedStore.delete(k));
      }
      const remainingKeys = await request(keysStore.count());
      if (remainingKeys === 0) await request(sealedStore.clear());

      if (legacyStores.length > 0) {
        const legacyStore = tx.objectStore(HELD_RESULTS_STORE);
        const rows = await request(legacyStore.getAll()) as HeldResult[];
        for (const row of rows) {
          if (!sameDid(row.did, norm)) continue;
          await request(legacyStore.delete([row.did, row.sourceId]));
          clearedLegacy.push(row);
        }
      }

      const metaStore = tx.objectStore(HELD_META_STORE);
      await request(metaStore.put({ did: norm, epoch: nextEpoch }));
      if (norm !== did) await request(metaStore.delete(did));
      return nextEpoch;
    });

    for (const row of [...unsealedToClear, ...clearedLegacy]) {
      removeHeldConflictPin(row.did, row.sourceId);
      removeHeldConflictPin(did, row.sourceId);
      removeHeldConflictPin(norm, row.sourceId);
    }

    invalidations.set(norm, (invalidations.get(norm) ?? 0) + 1);
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(CHANNEL_NAME);
      channel.postMessage({ did: norm, cleared: true, epoch });
      channel.close();
    }
  } finally { db.close(); }
}

export async function countHeldResultsForAccount(
  did: string,
  env?: IdbEnv,
  options?: { throwOnError?: boolean },
): Promise<number> {
  if (!did) return 0;
  try {
    const targetEnv = env ?? browserIdbEnv();
    const db = await openExistingHeldDb(targetEnv.factory);
    if (!db) return 0;
    try {
      const norm = normDidFor(did);
      let count = 0;
      if (db.objectStoreNames.contains(HELD_SEALED_STORE) && db.objectStoreNames.contains(HELD_KEYS_STORE)) {
        const keyId = await accountKeyId(norm);
        const seal = await loadSealKey(db, HELD_KEYS_STORE, keyId);
        if (seal) {
          const accountMac = await heldAccountMac(seal, norm);
          count += await transact(db, [HELD_SEALED_STORE], "readonly", (tx) =>
            request(tx.objectStore(HELD_SEALED_STORE).index(HELD_BY_ACCOUNT_INDEX).count(accountMac)),
          );
        }
      }
      if (db.objectStoreNames.contains(HELD_RESULTS_STORE)) {
        const rows = await transact(db, [HELD_RESULTS_STORE], "readonly", (tx) =>
          request(tx.objectStore(HELD_RESULTS_STORE).getAll()) as Promise<HeldResult[]>,
        );
        count += (rows ?? []).filter((row) => sameDid(row?.did, norm)).length;
      }
      return count;
    } finally {
      db.close();
    }
  } catch (error) {
    if (options?.throwOnError) throw error;
    return 0;
  }
}

export const MAX_HELD_ENTRY_BYTES = 8 * 1024 * 1024;
export const MAX_HELD_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_HELD_TOTAL_ENTRIES = 200;
export const MAX_HELD_DID_BYTES = MAX_HELD_TOTAL_BYTES / 4;
export const MAX_HELD_DID_ENTRIES = MAX_HELD_TOTAL_ENTRIES / 4;
const CHANNEL_NAME = "exo-held-results";
const memoryLocks = new Map<string, Promise<void>>();

interface HeldDatabaseEnv extends IdbEnv { storage?: StorageManager }

async function migrateLegacyHeldResults(db: IDBDatabase): Promise<void> {
  if (!db.objectStoreNames.contains(HELD_RESULTS_STORE) || !db.objectStoreNames.contains(HELD_SEALED_STORE)) return;
  const legacySnap = await transact(db, [HELD_RESULTS_STORE, HELD_META_STORE], "readonly", async (tx) => ({
    rows: (await request(tx.objectStore(HELD_RESULTS_STORE).getAll())) as unknown[],
    metas: (await request(tx.objectStore(HELD_META_STORE).getAll())) as { did?: unknown; epoch?: unknown }[],
  }));
  const validRows = legacySnap.rows.filter(isHeldResult);
  const mixedMetas = legacySnap.metas.filter(
    (m): m is { did: string; epoch: number } =>
      typeof m?.did === "string" && typeof m?.epoch === "number" && m.did !== m.did.toLowerCase(),
  );
  if (validRows.length === 0 && mixedMetas.length === 0) return;

  const sealsByDid = new Map<string, WebSealKeyRecord>();
  for (const row of validRows) {
    const norm = normDidFor(row.did);
    if (!sealsByDid.has(norm)) {
      sealsByDid.set(norm, await ensureSealKey(db, HELD_KEYS_STORE, await accountKeyId(norm)));
    }
  }
  const planned = await Promise.all(
    validRows.map(async (row) => ({
      deleteKey: [row.did, row.sourceId] as [string, string],
      sealed: await packHeldRow(sealsByDid.get(normDidFor(row.did))!, row),
    })),
  );

  await transact(db, [HELD_RESULTS_STORE, HELD_SEALED_STORE, HELD_META_STORE], "readwrite", async (tx) => {
    const legacyStore = tx.objectStore(HELD_RESULTS_STORE);
    const sealedStore = tx.objectStore(HELD_SEALED_STORE);
    const metaStore = tx.objectStore(HELD_META_STORE);
    for (const item of planned) {
      const stillPresent = await request(legacyStore.get(item.deleteKey));
      if (!stillPresent) continue;
      await request(sealedStore.put(item.sealed));
      await request(legacyStore.delete(item.deleteKey));
    }
    for (const m of mixedMetas) {
      const norm = normDidFor(m.did);
      const existingNorm = await request(metaStore.get(norm)) as { epoch?: number } | undefined;
      await request(metaStore.put({ did: norm, epoch: Math.max(existingNorm?.epoch ?? 0, m.epoch) }));
      await request(metaStore.delete(m.did));
    }
  });
}

async function openHeldDb(env: IdbEnv): Promise<IDBDatabase> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = env.factory.open(HELD_RESULTS_DB, HELD_RESULTS_DB_VERSION);
    open.onupgradeneeded = () => {
      const database = open.result;
      if (!database.objectStoreNames.contains(HELD_RESULTS_STORE)) {
        database.createObjectStore(HELD_RESULTS_STORE, { keyPath: ["did", "sourceId"] });
      }
      if (!database.objectStoreNames.contains(HELD_META_STORE)) {
        database.createObjectStore(HELD_META_STORE, { keyPath: "did" });
      }
      if (!database.objectStoreNames.contains(HELD_KEYS_STORE)) {
        database.createObjectStore(HELD_KEYS_STORE, { keyPath: "id" });
      }
      if (!database.objectStoreNames.contains(HELD_SEALED_STORE)) {
        const sealed = database.createObjectStore(HELD_SEALED_STORE, { keyPath: "id" });
        sealed.createIndex(HELD_BY_ACCOUNT_INDEX, "accountMac", { unique: false });
      }
    };
    open.onsuccess = () => {
      const database = open.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(Object.assign(new Error("blocked"), { code: "unavailable" }));
  });
  try {
    await migrateLegacyHeldResults(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function fixedFailure(reason: string): PrivateCloudError {
  const safeReason = ["quota", "store_full", "too_large", "unavailable", "no_space", "io", "corrupt", "held_rev_conflict"].includes(reason)
    ? reason : "io";
  return Object.assign(new PrivateCloudError("held_result_persistence_failed", "The completed transcript could not be kept in this device's held-result store."), {
    reason: safeReason,
  });
}
function mapFailure(error: unknown): PrivateCloudError {
  const code = error && typeof error === "object" && "name" in error ? String((error as { name: unknown }).name) : "";
  const reason = error && typeof error === "object" && "reason" in error
    ? String((error as { reason: unknown }).reason)
    : error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "";
  if (code === "QuotaExceededError") return fixedFailure("quota");
  if (["unavailable", "no_space", "store_full", "too_large", "held_rev_conflict", "corrupt"].includes(reason)) return fixedFailure(reason);
  if (code === "NotFoundError" || code === "SecurityError" || code === "InvalidStateError") return fixedFailure("unavailable");
  return fixedFailure("io");
}
function assertIdentity(tcw: TinyCloudWeb, did: string, row: HeldResult): void {
  if (!sameDid(tcw.did, did) || tcw.spaceId !== row.spaceId || !isAccountWorkAllowed(tcw))
    throw new PrivateCloudError("voice_note_account_mismatch", "The active account cannot commit this held transcript.");
}
function recordBytes(row: Omit<HeldResult, "bytes">): number {
  let bytes = 0;
  for (let pass = 0; pass < 3; pass++) {
    const next = new TextEncoder().encode(JSON.stringify({ ...row, bytes })).byteLength;
    if (next === bytes) return bytes;
    bytes = next;
  }
  return new TextEncoder().encode(JSON.stringify({ ...row, bytes })).byteLength;
}
function summarize(row: HeldResult): HeldSummary {
  return { sourceId: row.sourceId, engine: row.engine, holdId: row.holdId, bytes: row.bytes,
    ...(row.conflict ? { conflict: row.conflict } : {}), rev: row.transcript.rev };
}
function isHeldResult(value: unknown): value is HeldResult {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<HeldResult>;
  return row.version === 1 && typeof row.did === "string" && typeof row.spaceId === "string"
    && typeof row.sourceId === "string" && typeof row.holdId === "string" && Number.isSafeInteger(row.transcript?.rev)
    && Array.isArray(row.transcript?.sentences) && typeof row.hash === "string" && Number.isSafeInteger(row.bytes);
}

function historyConfirmsHeldResult(value: unknown, row: HeldResult): boolean {
  let parsed: unknown;
  try {
    const text = typeof value === "string" ? value
      : value instanceof Uint8Array ? new TextDecoder().decode(value) : null;
    if (text === null) return false;
    parsed = JSON.parse(text) as unknown;
  } catch { return false; }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const record = parsed as { v?: unknown; rev?: unknown; hash?: unknown };
  return record.v === 1 && record.rev === row.transcript.rev && record.hash === row.hash;
}
async function withFallbackLock<T>(key: string, run: () => Promise<T>, wait: boolean): Promise<T | "busy"> {
  const current = memoryLocks.get(key);
  if (current && !wait) return "busy";
  let release!: () => void;
  const tail = new Promise<void>((resolve) => { release = resolve; });
  memoryLocks.set(key, tail);
  if (current) await current;
  try { return await run(); }
  finally { release(); if (memoryLocks.get(key) === tail) memoryLocks.delete(key); }
}
async function withHeldLock<T>(did: string, sourceId: string, run: () => Promise<T>, wait: boolean): Promise<T | "busy"> {
  const name = `exo-held-result:${normDidFor(did)}:${sourceId}`;
  if (typeof navigator !== "undefined" && navigator.locks) {
    return navigator.locks.request(name, { mode: "exclusive", ...(wait ? {} : { ifAvailable: true }) }, async (lock) => {
      if (!lock) return "busy";
      return run();
    });
  }
  return withFallbackLock(name, run, wait);
}

export interface HeldResultStoreOptions {
  env?: HeldDatabaseEnv;
  now?: () => number;
  newId?: () => string;
  isSignedIn?: (did: string) => Promise<boolean>;
}

export function createHeldResultStore(did: string, options: HeldResultStoreOptions = {}): HeldResultStore {
  const normDid = normDidFor(did);
  const invalidation = invalidations.get(normDid) ?? 0;
  let cleared = false;
  const env = options.env;
  const storage = env?.storage ?? (typeof navigator === "undefined" ? undefined : navigator.storage);
  const newId = options.newId ?? (() => crypto.randomUUID());
  const now = options.now ?? Date.now;
  const isSignedIn = options.isSignedIn ?? (async (accountDid) => {
    if (captureEngineAvailable()) {
      const state = await VoiceNotes.getCaptureDefaults();
      return state.status === "signed_in" && sameDid(state.accountDid, accountDid);
    }
    try { return sameDid(currentStorageAccountDid(), accountDid); }
    catch { return false; }
  });
  const assertAccount = async () => {
    if (!await isSignedIn(did))
      throw new PrivateCloudError("voice_note_account_mismatch", "The active account cannot commit this held transcript.");
  };
  const assertStoreIdentity = async (tcw: TinyCloudWeb, row: HeldResult) => {
    assertIdentity(tcw, did, row);
    if (!await isSignedIn(did))
      throw new PrivateCloudError("voice_note_account_mismatch", "The active account cannot commit this held transcript.");
  };
  const hasCommittedHistory = async (tcw: TinyCloudWeb, row: HeldResult): Promise<boolean> => {
    assertIdentity(tcw, did, row);
    await assertStoreIdentity(tcw, row);
    assertIdentity(tcw, did, row);
    try {
      const history = await tcw.kv.get(transcriptHistoryKvKey(row.sourceId, row.transcript.rev, row.hash), { source: "network" });
      return history.ok && historyConfirmsHeldResult(history.data.data, row);
    } catch { return false; } // A failed history read is absent, never proof of commit.
  };
  let dbPromise: Promise<IDBDatabase> | null = null;
  let channel: BroadcastChannel | null = null;
  const hints = new Set<string>();
  const db = () => dbPromise ??= openHeldDb(env ?? browserIdbEnv()).catch((error: unknown) => { throw mapFailure(error); });
  let cachedSealPromise: Promise<WebSealKeyRecord | null> | null = null;
  const loadAccountSeal = async (createIfMissing: boolean): Promise<WebSealKeyRecord | null> => {
    const database = await db();
    const keyId = await accountKeyId(normDid);
    if (!createIfMissing) {
      const existing = cachedSealPromise ? await cachedSealPromise : await loadSealKey(database, HELD_KEYS_STORE, keyId);
      if (existing) cachedSealPromise = Promise.resolve(existing);
      return existing;
    }
    if (!cachedSealPromise) {
      cachedSealPromise = ensureSealKey(database, HELD_KEYS_STORE, keyId).catch((error) => {
        cachedSealPromise = null;
        throw error;
      });
    }
    await cachedSealPromise;
    // Re-verify the key still exists in IDB in case another tab shredded it.
    const verified = await loadSealKey(database, HELD_KEYS_STORE, keyId);
    if (verified) return verified;
    const fresh = await ensureSealKey(database, HELD_KEYS_STORE, keyId);
    cachedSealPromise = Promise.resolve(fresh);
    return fresh;
  };
  let epochPromise: Promise<number> | null = null;
  const getEpoch = () => {
    if (!epochPromise) {
      epochPromise = Promise.resolve().then(db).then((database) =>
        transact(database, [HELD_META_STORE], "readonly", (tx) => epochIn(tx, normDid)));
      void epochPromise.catch(() => undefined);
    }
    return epochPromise;
  };
  const isCleared = () => cleared || invalidation !== (invalidations.get(normDid) ?? 0);
  const sameEpoch = async (tx: IDBTransaction, epoch: number) => {
    const matches = await epochIn(tx, normDid) === epoch;
    if (!matches) {
      cleared = true;
      cachedSealPromise = null;
      hints.clear();
    }
    return matches;
  };
  const stillCurrent = async () => {
    const epoch = await getEpoch();
    return transact(await db(), [HELD_META_STORE], "readonly", (tx) => sameEpoch(tx, epoch));
  };
  if (typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = (event: MessageEvent<unknown>) => {
      const value = event.data as { did?: unknown; sourceId?: unknown; cleared?: unknown; epoch?: unknown } | null;
      if (typeof value?.did === "string" && sameDid(value.did, normDid) && value.cleared === true && typeof value.epoch === "number") {
        const nextEpoch = value.epoch;
        if (!epochPromise) { cleared = true; cachedSealPromise = null; hints.clear(); }
        else void epochPromise.then((epoch) => {
          if (epoch < nextEpoch) { cleared = true; cachedSealPromise = null; hints.clear(); }
        }, () => { cleared = true; cachedSealPromise = null; hints.clear(); });
        return;
      }
      if (typeof value?.did === "string" && sameDid(value.did, normDid) && typeof value.sourceId === "string") hints.add(value.sourceId);
    };
  }
  const notify = (sourceId: string) => {
    hints.add(sourceId);
    channel?.postMessage({ did: normDid, sourceId });
  };
  const read = async (sourceId: string): Promise<HeldResult | null> => {
    if (isCleared() || !await isSignedIn(did)) return null;
    try {
      const seal = await loadAccountSeal(false);
      if (!seal) { hints.delete(sourceId); return null; }
      const [epoch, rowId] = await Promise.all([getEpoch(), heldRowId(seal, normDid, sourceId)]);
      const raw = await transact(await db(), [HELD_SEALED_STORE, HELD_META_STORE], "readonly", async (tx) =>
        await sameEpoch(tx, epoch) ? request(tx.objectStore(HELD_SEALED_STORE).get(rowId)) : undefined);
      if (isCleared() || raw === undefined) { hints.delete(sourceId); return null; }
      const row = await unsealHeldRow(seal, raw, normDid, sourceId);
      if (!row) throw fixedFailure("corrupt");
      if (row.conflict) await registerHeldConflictPin(did, sourceId);
      else removeHeldConflictPin(did, sourceId);
      return await stillCurrent() && await isSignedIn(did) ? row : null;
    } catch (error) { throw mapFailure(error); }
  };
  const removeIf = async (tcw: TinyCloudWeb, row: HeldResult, maxRev: number,
    authorize: (tcw: TinyCloudWeb, row: HeldResult) => Promise<void>): Promise<boolean> => {
    const database = await db();
    await authorize(tcw, row);
    assertIdentity(tcw, did, row);
    const seal = await loadAccountSeal(false);
    if (!seal) return false;
    const rowId = await heldRowId(seal, normDid, row.sourceId);
    const currentRaw = await transact(database, [HELD_SEALED_STORE], "readonly", (tx) =>
      request(tx.objectStore(HELD_SEALED_STORE).get(rowId)));
    const current = currentRaw ? await unsealHeldRow(seal, currentRaw, normDid, row.sourceId) : null;
    if (!current || !sameDid(current.did, normDid) || current.spaceId !== row.spaceId
      || current.holdId !== row.holdId || current.transcript.rev > maxRev) return false;
    const removed = await transact(database, [HELD_SEALED_STORE], "readwrite", async (tx) => {
      const objectStore = tx.objectStore(HELD_SEALED_STORE);
      const latestRaw = await request(objectStore.get(rowId));
      if (!isSealedHeldRow(latestRaw) || !isSealedHeldRow(currentRaw)) return false;
      if (latestRaw.payload.iv.length !== currentRaw.payload.iv.length
        || latestRaw.payload.ct.length !== currentRaw.payload.ct.length) return false;
      for (let i = 0; i < latestRaw.payload.iv.length; i++) {
        if (latestRaw.payload.iv[i] !== currentRaw.payload.iv[i]) return false;
      }
      for (let i = 0; i < latestRaw.payload.ct.length; i++) {
        if (latestRaw.payload.ct[i] !== currentRaw.payload.ct[i]) return false;
      }
      assertIdentity(tcw, did, row);
      objectStore.delete(rowId);
      return true;
    });
    if (removed) { hints.delete(row.sourceId); removeHeldConflictPin(did, row.sourceId); notify(row.sourceId); }
    return removed;
  };
  const store: HeldResultStore = {
    assertAccount,
    async hold(input) {
      if (isCleared() || !sameDid(input.did, normDid) || !await isSignedIn(did)) throw fixedFailure("unavailable");
      if (!input.spaceId) throw fixedFailure("no_space");
      const epoch = await getEpoch();
      const hash = await transcriptHash(input.transcript.sentences);
      const holdId = newId();
      const base = { ...input, version: 1 as const, holdId, hash, heldAt: now() };
      const bytes = recordBytes(base);
      if (bytes > MAX_HELD_ENTRY_BYTES) throw fixedFailure("too_large");
      const row: HeldResult = { ...base, bytes };
      try {
        const writeReceipt = await withFallbackLock(`held-hold:${normDid}:${input.sourceId}`, async () => {
          if (isCleared() || !await stillCurrent()) throw fixedFailure("unavailable");
          const seal = await loadAccountSeal(true);
          if (!seal) throw fixedFailure("unavailable");
          const [rowId, accountMac, packed] = await Promise.all([
            heldRowId(seal, normDid, input.sourceId),
            heldAccountMac(seal, normDid),
            packHeldRow(seal, row),
          ]);
          const database = await db();
          const existingRaw = await transact(database, [HELD_SEALED_STORE, HELD_META_STORE], "readonly", async (tx) => {
            if (isCleared() || !await sameEpoch(tx, epoch)) throw fixedFailure("unavailable");
            return request(tx.objectStore(HELD_SEALED_STORE).get(rowId));
          });
          let replacesExisting = false;
          if (existingRaw !== undefined) {
            const old = await unsealHeldRow(seal, existingRaw, normDid, input.sourceId);
            if (!old) throw fixedFailure("corrupt");
            replacesExisting = true;
            if (old.transcript.rev > input.transcript.rev) return { holdId: old.holdId, rev: old.transcript.rev };
            if (old.transcript.rev === input.transcript.rev) {
              if (old.hash !== hash) throw fixedFailure("held_rev_conflict");
              return { holdId: old.holdId, rev: old.transcript.rev };
            }
          }
          return transact(database, [HELD_SEALED_STORE, HELD_META_STORE], "readwrite", async (tx) => {
            if (isCleared() || !await sameEpoch(tx, epoch)) throw fixedFailure("unavailable");
            const objectStore = tx.objectStore(HELD_SEALED_STORE);
            const entries = (await request(objectStore.getAll())) as unknown[];
            let totalBytes = 0, didBytes = 0, didCount = 0;
            for (const entry of entries) {
              if (!isSealedHeldRow(entry)) throw fixedFailure("corrupt");
              if (entry.id === rowId) continue;
              totalBytes += entry.bytes;
              if (entry.accountMac === accountMac) {
                didBytes += entry.bytes;
                didCount += 1;
              }
            }
            if (didBytes + bytes > MAX_HELD_DID_BYTES || didCount >= MAX_HELD_DID_ENTRIES
              || totalBytes + bytes > MAX_HELD_TOTAL_BYTES
              || entries.length - Number(replacesExisting) >= MAX_HELD_TOTAL_ENTRIES)
              throw fixedFailure("store_full");
            objectStore.put(packed);
            return { holdId, rev: row.transcript.rev };
          });
        }, true);
        const receipt = writeReceipt as { holdId: string; rev: number };
        const stored = await read(input.sourceId);
        if (!stored || stored.holdId !== receipt.holdId) throw fixedFailure("io");
        notify(input.sourceId);
        const durability = await store.durability();
        if (durability === "unavailable") throw fixedFailure("unavailable");
        if (!await stillCurrent()) throw fixedFailure("unavailable");
        return { ...receipt, durability };
      } catch (error) { throw mapFailure(error); }
    },
    readHeld: read,
    async listHeld() {
      if (isCleared() || !await isSignedIn(did)) { hints.clear(); return []; }
      try {
        const seal = await loadAccountSeal(false);
        if (!seal) { hints.clear(); return []; }
        const [epoch, accountMac] = await Promise.all([getEpoch(), heldAccountMac(seal, normDid)]);
        const rawRows = await transact(await db(), [HELD_SEALED_STORE, HELD_META_STORE], "readonly", async (tx) =>
          await sameEpoch(tx, epoch)
            ? request(tx.objectStore(HELD_SEALED_STORE).index(HELD_BY_ACCOUNT_INDEX).getAll(accountMac))
            : []);
        const summaries: HeldSummary[] = [];
        hints.clear();
        for (const raw of rawRows as unknown[]) {
          const row = await unsealHeldRow(seal, raw, normDid);
          if (!row) throw fixedFailure("corrupt");
          summaries.push(summarize(row));
          if (row.conflict) await registerHeldConflictPin(did, row.sourceId);
          else removeHeldConflictPin(did, row.sourceId);
          hints.add(row.sourceId);
        }
        return await stillCurrent() && await isSignedIn(did) ? summaries : [];
      } catch (error) { throw mapFailure(error); }
    },
    async saveHeldFirst(tcw, sourceId, ops, mode) {
      const run = async (): Promise<SaveHeldOutcome> => {
        if (!await isSignedIn(did)) throw new PrivateCloudError("voice_note_account_mismatch", "The active account cannot commit this held transcript.");
        const row = await read(sourceId);
        if (!row) return "discarded_superseded";
        assertIdentity(tcw, did, row);
        if (ops.stillCurrent && !ops.stillCurrent()) throw new PrivateCloudError("account_changed", "The account changed during the held transcript commit.");
        await assertStoreIdentity(tcw, row);
        assertIdentity(tcw, did, row);
        let current = await readTranscriptCommit(tcw, sourceId);
        if (current === null || current.rev < row.transcript.rev) {
          if (row.intent.kind === "rerun") {
            if (current?.rev !== row.intent.base.rev || current.hash !== row.intent.base.hash) {
              await replaceConflict(row, "base_mismatch");
              return "conflict";
            }
            await preserveVoiceNoteTranscriptHistory(tcw, current, () => assertIdentity(tcw, did, row));
          } else if (current !== null) {
            await preserveVoiceNoteTranscriptHistory(tcw, current, () => assertIdentity(tcw, did, row));
          }
          await ops.save(row);
          assertIdentity(tcw, did, row);
          await assertStoreIdentity(tcw, row);
          assertIdentity(tcw, did, row);
          current = await readTranscriptCommit(tcw, sourceId);
          if (!current || current.rev < row.transcript.rev || current.rev === row.transcript.rev && current.hash !== row.hash)
            throw new PrivateCloudError("transcript_save_failed", "The held transcript commit could not be verified.");
          const verifiedHeldResult = current.rev === row.transcript.rev && current.hash === row.hash
            || current.rev > row.transcript.rev && await hasCommittedHistory(tcw, row);
          if (verifiedHeldResult) {
            await removeIf(tcw, row, current.rev, assertStoreIdentity);
            await ops.afterCommit(row, true);
            return "committed";
          }
          if (row.intent.kind === "rerun") {
            await replaceConflict(row, "rerun_lost");
            return "conflict";
          }
        } else {
          if (current.rev === row.transcript.rev && current.hash === row.hash) {
            assertIdentity(tcw, did, row);
            await removeIf(tcw, row, current.rev, assertStoreIdentity);
            await ops.afterCommit(row, true);
            return "already_committed";
          }
          if (row.intent.kind === "rerun" && (current.rev > row.transcript.rev || current.rev === row.transcript.rev && current.hash !== row.hash)) {
            const historyExists = await hasCommittedHistory(tcw, row);
            if (historyExists) {
              assertIdentity(tcw, did, row);
              await removeIf(tcw, row, current.rev, assertStoreIdentity);
              await ops.afterCommit(row, true);
              return "discarded_superseded";
            }
            await replaceConflict(row, "rerun_lost");
            return "conflict";
          }
          if (row.intent.kind !== "unknown" || current.rev < row.transcript.rev) return "conflict";
        }
        if (ops.stillCurrent && !ops.stillCurrent()) throw new PrivateCloudError("account_changed", "The account changed during the held transcript commit.");
        await assertStoreIdentity(tcw, row);
        assertIdentity(tcw, did, row);
        // This winner does not prove the unknown held result committed. A failed cleanup
        // retains its row and provider, whether the winner appeared before or during save.
        await ops.afterCommit(row, false);
        if (ops.stillCurrent && !ops.stillCurrent()) throw new PrivateCloudError("account_changed", "The account changed during the held transcript commit.");
        await assertStoreIdentity(tcw, row);
        assertIdentity(tcw, did, row);
        if (!await removeIf(tcw, row, current.rev, assertStoreIdentity))
          throw new PrivateCloudError("held_result_persistence_failed", "The held transcript changed before cleanup finished.");
        return "discarded_superseded";
      };
      const outcome = await withHeldLock(did, sourceId, run, mode === "explicit");
      return outcome === "busy" ? "lock_busy" : outcome;
    },
    async discard(tcw, sourceId, holdId, reason) {
      await withHeldLock(did, sourceId, async () => {
        await assertAccount();
        if (!sameDid(tcw.did, did) || !isAccountWorkAllowed(tcw))
          throw new PrivateCloudError("voice_note_account_mismatch", "The active account cannot discard this held transcript.");
        const row = await read(sourceId);
        if (!row || row.holdId !== holdId) return;
        assertIdentity(tcw, did, row);
        if (reason === "note_gone") {
          await assertStoreIdentity(tcw, row);
          assertIdentity(tcw, did, row);
          const note = await readVoiceNoteForTranscription(tcw, sourceId);
          if (!note.ok) throw new PrivateCloudError("note_unreadable", note.error.message);
          assertIdentity(tcw, did, row);
          if (note.data !== null) return;
        } else if (reason === "committed_at_or_above") {
          await assertStoreIdentity(tcw, row);
          assertIdentity(tcw, did, row);
          const winner = await readTranscriptCommit(tcw, sourceId);
          assertIdentity(tcw, did, row);
          if (!winner) return;
          let provesHeldCommit = winner.rev === row.transcript.rev && winner.hash === row.hash;
          if (!provesHeldCommit && winner.rev > row.transcript.rev) {
            assertIdentity(tcw, did, row);
            try {
              const history = await tcw.kv.get(transcriptHistoryKvKey(sourceId, row.transcript.rev, row.hash), { source: "network" });
              provesHeldCommit = history.ok && historyConfirmsHeldResult(history.data.data, row);
            } catch { /* A failed history read is not proof that the held result committed. */ }
            assertIdentity(tcw, did, row);
          }
          if (!provesHeldCommit) return;
        }
        assertIdentity(tcw, did, row);
        await removeIf(tcw, row, reason === "user_discarded" ? row.transcript.rev : Number.MAX_SAFE_INTEGER, assertStoreIdentity);
      }, false);
    },
    heldHint: (sourceId) => !isCleared() && hints.has(sourceId),
    async durability() {
      try { return await storage?.persisted?.() ? "persistent" : "best-effort"; }
      catch { return "best-effort"; }
    },
  };
  async function replaceConflict(row: HeldResult, conflict: NonNullable<HeldResult["conflict"]>): Promise<void> {
    const seal = await loadAccountSeal(false);
    if (!seal) return;
    const [epoch, rowId] = await Promise.all([getEpoch(), heldRowId(seal, normDid, row.sourceId)]);
    const database = await db();
    const existingRaw = await transact(database, [HELD_SEALED_STORE, HELD_META_STORE], "readonly", async (tx) => {
      if (!await sameEpoch(tx, epoch)) return undefined;
      return request(tx.objectStore(HELD_SEALED_STORE).get(rowId));
    });
    const current = existingRaw ? await unsealHeldRow(seal, existingRaw, normDid, row.sourceId) : null;
    if (!current || current.holdId !== row.holdId) return;
    const updated = await packHeldRow(seal, { ...current, conflict });
    await transact(database, [HELD_SEALED_STORE, HELD_META_STORE], "readwrite", async (tx) => {
      if (!await sameEpoch(tx, epoch)) return;
      await request(tx.objectStore(HELD_SEALED_STORE).put(updated));
    });
    await registerHeldConflictPin(did, row.sourceId);
    notify(row.sourceId);
  }
  return store;
}
