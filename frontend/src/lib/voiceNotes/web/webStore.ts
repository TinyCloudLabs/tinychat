import { claimRecordingNote, deleteSyncedNote, deleteNote as deleteRecordingNote } from "../recordingNotes";
import { readableError } from "@/lib/readableError";
import {
  ensureSealKey,
  generateSealKeyRecord,
  hmacHex,
  isSealedEnvelope,
  sealBytes,
  sealJsonPayload,
  unsealJsonPayload,
  type SealedJsonEnvelope,
  type WebSealKeyRecord,
} from "@/lib/localFirst/webSeal";
// IndexedDB persistence for the whole VoiceNotes protocol on the web: capture sessions
// and their audio, committed recordings and their ledger, account state, remote-op
// receipts, the outbox, transcripts and the recovery quarantine. The semantics mirror
// the Android RecordingLibrary and the repo's fake plugin; webVoiceNotes composes this
// with the browser capture engine into a VoiceNotesPlugin.
//
// All records and audio chunks in `exo-voice-notes` (schema v2) are sealed with a
// non-extractable WebCrypto AES-GCM + HMAC key stored in the `keys` object store.
//
// Audio bytes sit behind AudioBlobStore (see audioBlobStore.ts), so a build whose
// audio lives in files (Tauri, TC-880) reuses everything else unchanged.

import type {
  AccountStatus, AudioInput, CaptureDefaults, CaptureOptions, CaptureSource, LocalTranscript,
  MissingAudioSpan, NoteLedger, NoteSttState, OutboxEntry, RemoteOpReceipt, VoiceNoteAudioChunk, VoiceNoteRecording,
  VoiceNotesPlugin,
} from "../nativeVoiceNotes";
import { bytesToBase64 } from "../voiceNoteAudio";
import { createIdbAudioBlobStore, type AudioBlobStore } from "./audioBlobStore";
import {
  browserDecodeCheck, DECODE_WINDOW_MAX_BYTES, DECODE_WINDOW_MS, DECODE_WINDOW_SOFT_BYTES, DecodeCheckError, type DecodeCheck,
} from "./decodeCheck";
import { browserIdbEnv, failure, openWebDb, request, STORES, transact, WEB_SEAL_KEY_ID, type IdbEnv } from "./idb";

export { failure, DecodeCheckError };
export type { AudioBlobStore, DecodeCheck };

/** One native call never moves more than this much audio (matches the shells). */
export const MAX_READ_CHUNK_BYTES = 4 * 1024 * 1024;
/** One read of a playback Blob (readNoteAudioBlob): the size of an upload part. */
export const PLAYBACK_PART_BYTES = 1024 * 1024;
export const MAX_RECOVERY_ATTEMPTS = 3;
/** Quarantine reason of a recovered prefix the browser cannot decode. */
export const UNDECODABLE_REASON = "undecodable_audio";
/** Recovery could not run its decoder; the recording is untouched and recovery is retried. */
export const DECODER_UNAVAILABLE_REASON = "decoder_unavailable";
export const RECORDING_LOCK = "exo-voice-note-recording";
export const sessionLock = (id: string) => `exo-voice-note-session:${id}`;
/** Per-note mutex for file-backed audio writers that add local work. */
export const noteWorkLock = (id: string) => `exo-voice-note-work:${id}`;

/** A named persistence step; `hooks.beforeOp` lets tests kill the "tab" at that exact boundary. */
export type StoreOp =
  | "session:begin" | "audio:append" | "session:progress" | "session:update" | "audio:finalize" | "note:commit"
  | "tombstone" | "audio:delete" | "recovery:attempt" | "quarantine:write";

export interface SessionRecord {
  id: string;
  channels?: 1 | 2;
  startedAt: number;
  source: CaptureSource;
  owner: string | null;
  transitionGen: number;
  options: CaptureOptions;
  mimeType: string;
  input: AudioInput | null;
  maxDurationMs: number;
  intent: "recording" | "paused";
  /** Recorded time whose bytes were durable when the journal was last written. */
  audioMs: number;
  /** Audio bytes the journal had seen. The audio store is the truth for the size. */
  bytes: number;
  pausedMs: number;
  pauseStartedAt: number | null;
  /** Closed spans plus at most one open one (endedAt null). */
  spans: MissingAudioSpan[];
  firstAudioAt: number | null;
  lastHeartbeatAt: number;
  recoveryAttempts: number;
  /**
   * Where the prefix decode of a long recording ends: the first chunk boundary at which the recording
   * reached DECODE_WINDOW_MS of audio (or DECODE_WINDOW_SOFT_BYTES). Set once, in the same transaction as
   * the chunk that closes it. Absent while the recording is still shorter than that.
   */
  decodeWindow?: { bytes: number; audioMs: number };
}

export type SessionInit = Omit<SessionRecord, "audioMs" | "bytes" | "pausedMs" | "pauseStartedAt" | "spans" | "firstAudioAt"
  | "lastHeartbeatAt" | "recoveryAttempts" | "intent" | "decodeWindow">;

/** Lets a tab mark a session live so another tab's recovery does not adopt it. */
export interface SessionLocks {
  /** Resolves a release function, or null when another holder already has `name`. */
  hold(name: string): Promise<(() => void) | null>;
  /** Waits until `name` is free, then holds it. Only for short sections that never await another holder of `name`. */
  wait(name: string): Promise<() => void>;
}

export function webLocks(): SessionLocks {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) throw failure("unsupported", "This browser has no Web Locks, so TinyCloud One cannot tell which recordings belong to this tab.");
  return {
    hold: (name) => new Promise((resolve, reject) => {
      locks.request(name, { ifAvailable: true }, async (lock) => {
        if (!lock) return void resolve(null);
        await new Promise<void>((release) => resolve(() => release()));
      }).catch(reject);
    }),
    wait: (name) => new Promise((resolve, reject) => {
      locks.request(name, () => new Promise<void>((release) => resolve(() => release()))).catch(reject);
    }),
  };
}

/** In-memory locks for tests; `releaseAll` models every holder (a tab) dying. Waiters are served in arrival order. */
export function memoryLocks(): SessionLocks & { releaseAll(): void } {
  const held = new Set<string>();
  const waiting = new Map<string, ((release: () => void) => void)[]>();
  const releaserFor = (name: string): (() => void) => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = waiting.get(name)?.shift();
      if (next) next(releaserFor(name));
      else held.delete(name);
    };
  };
  return {
    async hold(name) {
      if (held.has(name)) return null;
      held.add(name);
      return releaserFor(name);
    },
    wait(name) {
      if (!held.has(name)) {
        held.add(name);
        return Promise.resolve(releaserFor(name));
      }
      let resolve!: (release: () => void) => void;
      const promise = new Promise<() => void>((done) => { resolve = done; });
      const line = waiting.get(name) ?? [];
      line.push(resolve);
      waiting.set(name, line);
      return promise;
    },
    releaseAll() {
      held.clear();
      for (const [name, line] of waiting) {
        const next = line.shift();
        if (next) { held.add(name); next(releaserFor(name)); }
      }
    },
  };
}

export interface WebStoreOptions {
  dbName?: string;
  env?: IdbEnv;
  /** Replaces the IndexedDB audio store (the Tauri build passes a file-backed one). */
  audio?: (db: IDBDatabase, env: IdbEnv) => AudioBlobStore;
  locks?: SessionLocks;
  /** Validates a bounded window of a recovered recording before it is published. Default: the browser's decoder; null skips validation (tests). */
  decodeCheck?: DecodeCheck | null;
  now?: () => number;
  hooks?: { beforeOp?(op: StoreOp, id: string): void | Promise<void> };
}

export interface RecoveryResult {
  recovered: VoiceNoteRecording[];
  failed: { id: string; reason: string; error: string }[];
}

type KvRow = { key: string };
type CaptureRow = KvRow & { key: "capture"; defaults: CaptureDefaults; status: AccountStatus; revokedOwnerDid?: string | null };
type TombstoneRow = { id: string; at: number; audioPending: boolean; owner?: string | null; recordingNotePending?: boolean; recordingNoteSyncedOnly?: boolean };
type ReceiptResult = { destination: "ledger" | "outbox"; handle: string | null; handleExpiresAt: number | null;
  outcome: "created" | "failed" | "unknown" };
/** Set when an own_create that created its job retires this own_upload; deletion then skips it. */
type ReceiptRow = { key: string; receipt: RemoteOpReceipt; result: ReceiptResult | null; retired?: true };
type QuarantineRow = { id: string; reason: string; error: string; sizeBytes: number; session: SessionRecord };
type TranscriptRow = { id: string; transcript: LocalTranscript };

type JsonStoreName =
  | typeof STORES.kv
  | typeof STORES.sessions
  | typeof STORES.notes
  | typeof STORES.tombstones
  | typeof STORES.transcripts
  | typeof STORES.receipts
  | typeof STORES.outbox
  | typeof STORES.quarantine;

type SealedRecord = { payload: SealedJsonEnvelope } & Record<string, unknown>;

type PluginProtocol = Pick<VoiceNotesPlugin,
  "readAudioChunk" | "deleteAudio" | "evictCachedAudio" | "listPending" | "getCaptureDefaults" | "setCaptureDefaults"
  | "beginRemoteOp" | "recordRemoteResult" | "claim" | "updateLedger" | "putTranscript" | "getTranscript"
  | "listQuarantine" | "discardFailedRecording" | "deleteQuarantined" | "listOutbox" | "completeOutbox">;

export interface WebStore extends PluginProtocol {
  setAccountState(options: { status: AccountStatus; accountDid: string | null; transitionGen: number; revoked?: boolean }): Promise<void>;
  /** Marks the currently suspended/revoked account owner so another account signing in tombstones and wipes its kept data. */
  markAccountRevoked(did: string): Promise<void>;
  /** Tombstones and removes all stored recordings, sessions, transcripts, receipts, outbox entries, and audio belonging to `did`. */
  wipeAccountData(did: string): Promise<{ deletedNotes: number; deletedSessions: number }>;
  assertAccess(id: string): Promise<void>;
  readonly audio: AudioBlobStore;
  readonly locks: SessionLocks;
  /** Desktop Whisper job status stored with the note, including signed-out notes. */
  updateStt(id: string, stt: NoteSttState): Promise<void>;
  putTranscriptForOwner(options: { id: string; owner: string | null; transcript: LocalTranscript }): Promise<{ transcript: LocalTranscript }>;
  beginSession(init: SessionInit, bindCurrentAccount?: boolean): Promise<SessionRecord>;
  getSession(id: string): Promise<SessionRecord | null>;
  /**
   * Appends the chunk and journals `progress` (plus the new byte total); both are durable when this
   * resolves. With a transactional blob store they commit as one transaction: a failure leaves neither.
   * With any other store the bytes are durable first; if the journal write then fails, the error carries
   * `durableBytes` (see journalFailure) and the bytes are kept: the blob store's size is the truth.
   */
  appendChunk(id: string, bytes: Uint8Array, progress: Partial<SessionRecord>): Promise<void>;
  updateSession(id: string, patch: Partial<SessionRecord>): Promise<void>;
  /**
   * Seals the audio and turns the session into a pending recording in one transaction. `build` runs inside
   * that transaction on the session as journaled right then (so an owner claimed by another tab is kept);
   * `progress` is what the caller knows to be durable and the journal may lag behind on. Null if the id was
   * discarded meanwhile.
   */
  commitSession(id: string, build: (session: SessionRecord, sizeBytes: number) => VoiceNoteRecording,
    progress?: Pick<SessionRecord, "audioMs" | "bytes" | "firstAudioAt">): Promise<VoiceNoteRecording | null>;
  /** Desktop only: the native stop journal owns durable sources while audio is preparing. */
  commitPreparingSession(id: string, build: (session: SessionRecord) => VoiceNoteRecording): Promise<VoiceNoteRecording | null>;
  completePreparingAudio(id: string): Promise<VoiceNoteRecording>;
  failPreparingAudio(id: string, error: string): Promise<void>;
  retryPreparingAudio(id: string): Promise<void>;
  /** The whole audio of a pending recording, for playback. */
  readNoteAudio(id: string): Promise<{ bytes: Uint8Array; mimeType: string }>;
  /**
   * The audio of a pending recording as one Blob for playback, read in parts of PLAYBACK_PART_BYTES. Each part
   * becomes a Blob of its own as it arrives, so this page never holds more than one part of the recording.
   */
  readNoteAudioBlob(id: string): Promise<Blob>;
  /** Drops a session that captured nothing (no tombstone: there is nothing to protect). Rejects `audio_not_empty` rather than delete durable bytes. */
  dropEmptySession(id: string): Promise<void>;
  /** Durably marks a live session discarded before native capture is stopped. */
  tombstoneSession(id: string): Promise<void>;
  hasTombstone(id: string): Promise<boolean>;
  /** Discards a session and its audio and tombstones the id. */
  discardSession(id: string): Promise<void>;
  /** Quarantines a native segment failure while retaining every durable byte. */
  quarantineInterrupted(id: string, reason: string, error: string): Promise<RecoveryResult["failed"][number]>;
  /** Commits every session whose tab died before it was committed. */
  recoverInterruptedSessions(): Promise<RecoveryResult>;
  /** Finishes audio deletes a crash interrupted. */
  sweepTombstones(): Promise<void>;
  /** Moves a quarantined (or decoder_unavailable) recording back to the recovery queue; call recoverInterruptedSessions after. */
  rearmQuarantined(id: string): Promise<void>;
  /** Who owns a recording that failed recovery (a session or a quarantine row): its owner DID, null if unclaimed, undefined if it is gone. */
  recoveryOwner(id: string): Promise<string | null | undefined>;
  close(): void;
}

export const emptyLedger = (): NoteLedger => ({
  spaceId: null,
  audio: { state: "pending", rowId: null, at: null },
  transcript: { state: "pending", outcome: null, reason: null, attempts: 0, nextAttemptAt: null },
  transcriptSync: { state: "pending", rev: 0, at: null },
  landed: { state: "none", eventId: null },
  remote: [],
});

const INITIAL_CAPTURE: Omit<CaptureRow, "key"> = {
  defaults: { accountDid: null, transitionGen: 0, transcriber: "on-device", identifySpeakers: false },
  status: "signed_out",
  revokedOwnerDid: null,
};

/** The recording a session becomes at `endedAt`. Spans still open are closed there. */
export function recordingFromSession(
  s: SessionRecord,
  sizeBytes: number,
  o: { endedAt: number; durationMs: number; recovered: boolean; endedUnexpectedly: boolean; exitReason: string | null },
): VoiceNoteRecording {
  const spans = s.spans.map((span) => span.endedAt === null
    ? { ...span, endedAt: o.endedAt, audioMs: span.kind === "silenced" ? Math.max(0, o.durationMs - span.atAudioMs) : 0 }
    : { ...span });
  const silenced = spans.filter((span) => span.kind === "silenced");
  return {
    id: s.id, startedAt: s.startedAt, durationMs: o.durationMs, mimeType: s.mimeType, sizeBytes,
    ...(s.channels ? { channels: s.channels } : {}),
    silencedMs: silenced.reduce((total, span) => total + span.audioMs, 0), silencedEvents: silenced.length, noSignalMs: 0,
    version: 2, rev: 1, wallMs: Math.max(0, o.endedAt - s.startedAt),
    pausedMs: s.pausedMs + (s.pauseStartedAt === null ? 0 : Math.max(0, o.endedAt - s.pauseStartedAt)),
    spans, firstAudioAt: s.firstAudioAt, captureStoppedAt: o.endedAt,
    recovered: o.recovered, endedUnexpectedly: o.endedUnexpectedly, lastHeartbeatAt: s.lastHeartbeatAt, exitReason: o.exitReason,
    legacyImport: false, ownerUnknown: false, source: s.source, owner: s.owner, transitionGen: s.transitionGen,
    options: s.options, input: s.input, ledger: emptyLedger(),
    stt: { state: "waiting_for_model", pack: null, engine: null, segmentsDone: 0, windowsDone: 0, error: null },
  };
}

const clone = <T>(value: T): T => structuredClone(value);

/** A journal write failed after the blob store had already made `durableBytes` durable. */
export function journalFailure(error: unknown, durableBytes: number): Error & { durableBytes: number } {
  const base = error instanceof Error ? error : new Error(readableError(error));
  return Object.assign(base, { durableBytes });
}
export const durableBytesOf = (error: unknown): number | null =>
  typeof (error as { durableBytes?: unknown } | null)?.durableBytes === "number" ? (error as { durableBytes: number }).durableBytes : null;

function reconciledDurationMs(session: SessionRecord, actualBytes: number, decodedMs: number): number {
  if (actualBytes === session.bytes) return session.audioMs;
  if (session.bytes > 0) return Math.round(session.audioMs * actualBytes / session.bytes);
  if (decodedMs === 0) console.warn("[webStore] A recovered recording has no journaled duration and no decoder measured it", session.id);
  return decodedMs;
}

function outboxEntryFor(
  receipt: RemoteOpReceipt,
  result: { handle?: string; uploadId?: string; uploadUrl?: string; jobId?: string; handleExpiresAt?: number;
    outcome: "created" | "failed" | "unknown" },
  old: OutboxEntry | undefined,
): OutboxEntry | null {
  if (result.outcome === "failed") return null;
  const entryId = `${receipt.id}:${receipt.opId}`;
  const job = result.jobId ?? (receipt.kind === "hosted_submit" || receipt.kind === "own_create" || receipt.kind === "ptx_create" ? result.handle : undefined)
    ?? (old?.kind === "transcript" || old?.kind === "ptx_job" ? old.handle ?? undefined : undefined);
  const upload = result.uploadId ?? (receipt.kind === "hosted_create" ? result.handle : undefined)
    ?? (old?.kind === "hosted_upload" || old?.kind === "hosted_submit" ? old.handle ?? undefined : undefined);
  const url = result.uploadUrl ?? (receipt.kind === "own_upload" ? result.handle : undefined)
    ?? (old?.kind === "own_upload_lookup" ? old.handle ?? undefined : undefined);
  const kind: OutboxEntry["kind"] = receipt.kind === "ptx_create" ? "ptx_job"
    : receipt.kind === "hosted_create" ? "hosted_upload"
    : receipt.kind === "hosted_submit" ? job ? "transcript" : upload ? "hosted_submit" : "unknown"
    : receipt.kind === "own_upload" ? "own_upload_lookup"
    : job ? "transcript" : url ? "own_upload_lookup" : "unknown";
  const handle = kind === "transcript" || kind === "ptx_job" ? job ?? old?.handle ?? null
    : kind === "hosted_upload" || kind === "hosted_submit" ? upload ?? old?.handle ?? null
    : kind === "own_upload_lookup" ? url ?? old?.handle ?? null : null;
  const state: OutboxEntry["state"] = kind === "unknown" ? "unknown"
    : kind === "hosted_submit" || kind === "own_upload_lookup" ? handle ? "lookup" : "unknown"
    : handle ? "pending" : "unknown";
  return { entryId, did: receipt.did, provider: receipt.provider, mode: receipt.mode, kind, receiptKind: receipt.kind, handle,
    handleExpiresAt: result.handleExpiresAt ?? old?.handleExpiresAt ?? null, state, createdAt: receipt.startedAt,
    attempts: old?.attempts ?? 0 };
}

function sameDid(a: string | null | undefined, b: string | null | undefined): boolean {
  return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}

function sameReceipt(a: RemoteOpReceipt, b: RemoteOpReceipt): boolean {
  return a.id === b.id && sameDid(a.did, b.did) && a.opId === b.opId && a.provider === b.provider && a.mode === b.mode
    && a.kind === b.kind && a.fingerprint === b.fingerprint && a.startedAt === b.startedAt;
}

const JSON_STORES: readonly JsonStoreName[] = [
  STORES.kv,
  STORES.sessions,
  STORES.notes,
  STORES.tombstones,
  STORES.transcripts,
  STORES.receipts,
  STORES.outbox,
  STORES.quarantine,
];

function keyFieldFor(store: JsonStoreName): string {
  if (store === STORES.kv || store === STORES.receipts) return "key";
  if (store === STORES.outbox) return "entryId";
  return "id";
}

function aadFor(store: JsonStoreName): string {
  return `exo-voice-notes:v2:${store}`;
}

export async function unsealVoiceNotesStoreRow<T>(
  seal: WebSealKeyRecord | null,
  store: JsonStoreName,
  raw: unknown,
): Promise<T | null> {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as { payload?: unknown };
  if (isSealedEnvelope(candidate.payload)) {
    if (!seal) return null;
    return await unsealJsonPayload<T>(seal.encKey, candidate.payload, aadFor(store));
  }
  return raw as T;
}

export async function openWebStore(options: WebStoreOptions = {}): Promise<WebStore> {
  const env = options.env ?? browserIdbEnv();
  const now = options.now ?? (() => Date.now());
  const hooks = options.hooks;
  const before = async (op: StoreOp, id: string) => { await hooks?.beforeOp?.(op, id); };
  const db = await openWebDb(env, options.dbName ?? "exo-voice-notes");
  let currentSeal = await ensureSealKey(db, STORES.keys, WEB_SEAL_KEY_ID);

  // Leaf lock protecting read-seal-write sequences within this store. Never held across before(...), decodeCheck, or finishAudioDelete.
  let writeChain: Promise<void> = Promise.resolve();
  const withWriteLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = writeChain.then(fn, fn);
    writeChain = run.then(() => undefined, () => undefined);
    return run;
  };
  const afterWrites = async <T>(fn: () => Promise<T>): Promise<T> => {
    const pending = writeChain;
    await pending;
    return fn();
  };

  const macFor = (store: JsonStoreName, rawKey: string, seal = currentSeal) => hmacHex(seal.macKey, `${store}:${rawKey}`);

  const packRow = async (store: JsonStoreName, rawKey: string, value: unknown, seal = currentSeal): Promise<SealedRecord> => {
    const [mac, payload] = await Promise.all([
      macFor(store, rawKey, seal),
      sealJsonPayload(seal.encKey, value, aadFor(store)),
    ]);
    return { [keyFieldFor(store)]: mac, payload } as SealedRecord;
  };

  const unpackRow = async <T>(store: JsonStoreName, raw: unknown, seal = currentSeal): Promise<T | undefined> => {
    if (!raw || typeof raw !== "object") return undefined;
    const candidate = raw as { payload?: unknown };
    if (isSealedEnvelope(candidate.payload)) {
      return await unsealJsonPayload<T>(seal.encKey, candidate.payload, aadFor(store));
    }
    return raw as T;
  };

  // Silent v1 -> v2 migration: seals any pre-upgrade plaintext rows and audio chunks without data loss.
  async function migrateLegacyPlaintext(): Promise<void> {
    const scanStores = [...JSON_STORES, STORES.audioMeta, STORES.audioChunks];
    const snapshot = await transact(db, scanStores, "readonly", async (tx) => {
      const result = new Map<string, unknown[]>();
      for (const name of scanStores) {
        result.set(name, (await request(tx.objectStore(name).getAll())) as unknown[]);
      }
      return result;
    });

    const jsonPlans: { store: JsonStoreName; oldKey: IDBValidKey; sealed: SealedRecord }[] = [];
    for (const storeName of JSON_STORES) {
      const keyField = keyFieldFor(storeName);
      for (const raw of snapshot.get(storeName) ?? []) {
        if (!raw || typeof raw !== "object") continue;
        if (isSealedEnvelope((raw as { payload?: unknown }).payload)) continue;
        const oldKey = (raw as Record<string, unknown>)[keyField];
        if (typeof oldKey !== "string" || !oldKey) continue;
        jsonPlans.push({ store: storeName, oldKey, sealed: await packRow(storeName, oldKey, raw) });
      }
    }

    const metaPlans: { oldKey: string; row: { id: string; payload: SealedJsonEnvelope } }[] = [];
    for (const raw of snapshot.get(STORES.audioMeta) ?? []) {
      if (!raw || typeof raw !== "object") continue;
      if (isSealedEnvelope((raw as { payload?: unknown }).payload)) continue;
      const meta = raw as { id?: unknown; size?: number; finalized?: boolean };
      if (typeof meta.id !== "string" || !meta.id) continue;
      const macId = await hmacHex(currentSeal.macKey, `audio:${meta.id}`);
      const payload = await sealJsonPayload(currentSeal.encKey, meta, `exo-voice-notes:v2:audioMeta:${meta.id}`);
      metaPlans.push({ oldKey: meta.id, row: { id: macId, payload } });
    }

    const chunkPlans: { oldKey: [string, number]; row: { id: string; offset: number; payload: unknown } }[] = [];
    for (const raw of snapshot.get(STORES.audioChunks) ?? []) {
      if (!raw || typeof raw !== "object") continue;
      if (isSealedEnvelope((raw as { payload?: unknown }).payload)) continue;
      const chunk = raw as { id?: unknown; offset?: unknown; bytes?: ArrayBuffer };
      if (typeof chunk.id !== "string" || typeof chunk.offset !== "number" || !chunk.bytes) continue;
      const macId = await hmacHex(currentSeal.macKey, `audio:${chunk.id}`);
      const payload = await sealBytes(
        currentSeal.encKey,
        new Uint8Array(chunk.bytes),
        `exo-voice-notes:v2:audioChunk:${chunk.id}:${chunk.offset}`,
      );
      chunkPlans.push({ oldKey: [chunk.id, chunk.offset], row: { id: macId, offset: chunk.offset, payload } });
    }

    if (jsonPlans.length === 0 && metaPlans.length === 0 && chunkPlans.length === 0) return;

    const touched = new Set<string>();
    for (const item of jsonPlans) touched.add(item.store);
    if (metaPlans.length > 0) touched.add(STORES.audioMeta);
    if (chunkPlans.length > 0) touched.add(STORES.audioChunks);

    await transact(db, [...touched], "readwrite", (tx) => {
      for (const item of jsonPlans) {
        const os = tx.objectStore(item.store);
        os.delete(item.oldKey);
        os.put(item.sealed);
      }
      for (const item of metaPlans) {
        const os = tx.objectStore(STORES.audioMeta);
        os.delete(item.oldKey);
        os.put(item.row);
      }
      for (const item of chunkPlans) {
        const os = tx.objectStore(STORES.audioChunks);
        os.delete(item.oldKey);
        os.put(item.row);
      }
    });
  }

  await migrateLegacyPlaintext();

  const audio = options.audio ? options.audio(db, env) : createIdbAudioBlobStore(db, env, () => Promise.resolve(currentSeal));
  const locks = options.locks ?? webLocks();

  const withNoteWork = async <T>(id: string, run: () => Promise<T>): Promise<T> => {
    if (audio.transactional) return run();
    const release = await locks.wait(noteWorkLock(id));
    try { return await run(); } finally { release(); }
  };
  const decodeCheck = options.decodeCheck === undefined ? browserDecodeCheck() : options.decodeCheck;

  const readRawOne = async (store: JsonStoreName, rawKey: string): Promise<{ raw: unknown; mac: string }> => {
    const mac = await macFor(store, rawKey);
    const raw = await transact(db, [store], "readonly", async (tx) => {
      const os = tx.objectStore(store);
      return (await request(os.get(mac))) ?? (await request(os.get(rawKey)));
    });
    return { raw, mac };
  };

  const readOne = async <T>(store: JsonStoreName, rawKey: string): Promise<T | undefined> => {
    const { raw } = await readRawOne(store, rawKey);
    return unpackRow<T>(store, raw);
  };

  const readAllRows = async <T>(store: JsonStoreName): Promise<T[]> => {
    const raws = await transact(db, [store], "readonly", (tx) => request(tx.objectStore(store).getAll()) as Promise<unknown[]>);
    const decoded = await Promise.all((raws ?? []).map((raw) => unpackRow<T>(store, raw)));
    const out: T[] = [];
    for (const row of decoded) {
      if (row !== undefined) out.push(row as T);
    }
    return out;
  };

  const readMultipleAll = async (stores: readonly JsonStoreName[]): Promise<Map<JsonStoreName, unknown[]>> => {
    const rawMap = await transact(db, stores, "readonly", async (tx) => {
      const out = new Map<JsonStoreName, unknown[]>();
      for (const s of stores) {
        out.set(s, (await request(tx.objectStore(s).getAll())) as unknown[]);
      }
      return out;
    });
    const out = new Map<JsonStoreName, unknown[]>();
    for (const s of stores) {
      const rows = await Promise.all((rawMap.get(s) ?? []).map((raw) => unpackRow<unknown>(s, raw)));
      out.set(s, rows.filter((row) => row !== undefined));
    }
    return out;
  };

  const writeOne = async (store: JsonStoreName, rawKey: string, value: unknown): Promise<void> => {
    const sealed = await packRow(store, rawKey, value);
    await transact(db, [store], "readwrite", (tx) => {
      tx.objectStore(store).put(sealed);
    });
  };

  const deleteOne = async (store: JsonStoreName, rawKey: string): Promise<void> => {
    const mac = await macFor(store, rawKey);
    await transact(db, [store], "readwrite", (tx) => {
      const os = tx.objectStore(store);
      os.delete(mac);
      os.delete(rawKey);
    });
  };

  const readCapture = async (): Promise<CaptureRow> =>
    (await readOne<CaptureRow>(STORES.kv, "capture")) ?? { key: "capture", ...clone(INITIAL_CAPTURE) };

  const ownerMatchesCapture = (row: CaptureRow, owner: string | null | undefined): boolean =>
    !owner || (row.status === "signed_in" && sameDid(row.defaults.accountDid, owner));

  const assertOwnerRow = (row: CaptureRow, owner: string | null | undefined) => {
    if (!ownerMatchesCapture(row, owner)) throw failure("owner_mismatch");
  };

  const readCheckedNote = async (id: string, access = true): Promise<VoiceNoteRecording> => {
    const [capMac, tombMac, noteMac] = await Promise.all([
      macFor(STORES.kv, "capture"),
      macFor(STORES.tombstones, id),
      macFor(STORES.notes, id),
    ]);
    const raw = await transact(db, [STORES.kv, STORES.notes, STORES.tombstones], "readonly", async (tx) => ({
      cap: (await request(tx.objectStore(STORES.kv).get(capMac))) ?? (await request(tx.objectStore(STORES.kv).get("capture"))),
      tomb: (await request(tx.objectStore(STORES.tombstones).get(tombMac))) ?? (await request(tx.objectStore(STORES.tombstones).get(id))),
      note: (await request(tx.objectStore(STORES.notes).get(noteMac))) ?? (await request(tx.objectStore(STORES.notes).get(id))),
    }));
    const tomb = await unpackRow<TombstoneRow>(STORES.tombstones, raw.tomb);
    if (tomb) throw failure("tombstoned");
    const note = await unpackRow<VoiceNoteRecording>(STORES.notes, raw.note);
    if (!note) throw failure("not_found");
    if (access) {
      const cap = (await unpackRow<CaptureRow>(STORES.kv, raw.cap)) ?? { key: "capture", ...clone(INITIAL_CAPTURE) };
      assertOwnerRow(cap, note.owner);
    }
    return note;
  };

  const finishAudioDelete = async (id: string) => {
    await before("audio:delete", id);
    await audio.delete(id);
    const tombstone = await readOne<TombstoneRow>(STORES.tombstones, id);
    if (tombstone?.recordingNotePending) {
      if (tombstone.recordingNoteSyncedOnly) await deleteSyncedNote(id, tombstone.owner ?? null);
      else await deleteRecordingNote(id, tombstone.owner ?? null);
    }
    await withWriteLock(async () => {
      const latest = await readOne<TombstoneRow>(STORES.tombstones, id);
      if (!latest) return;
      await writeOne(STORES.tombstones, id, {
        ...latest,
        audioPending: false,
        ...(latest.recordingNotePending ? { recordingNotePending: false } : {}),
      } satisfies TombstoneRow);
    });
  };

  /**
   * Removes all data belonging to `did`, writes tombstones for its recordings/sessions/quarantine rows,
   * and rotates the DB seal key when no user data remains in `exo-voice-notes`.
   * Caller must hold `withWriteLock`. Returns recording/session ids whose audio must still be deleted.
   */
  const wipeAccountDataUnlocked = async (did: string): Promise<{ deletedIds: string[]; deletedNotes: number; deletedSessions: number }> => {
    const snap = await readMultipleAll([
      STORES.kv, STORES.notes, STORES.sessions, STORES.quarantine, STORES.transcripts, STORES.receipts, STORES.outbox, STORES.tombstones,
    ]);
    const notes = snap.get(STORES.notes) as VoiceNoteRecording[];
    const sessions = snap.get(STORES.sessions) as SessionRecord[];
    const quarantineRows = snap.get(STORES.quarantine) as QuarantineRow[];
    const receipts = snap.get(STORES.receipts) as ReceiptRow[];
    const outbox = snap.get(STORES.outbox) as OutboxEntry[];
    const kvRows = snap.get(STORES.kv) as KvRow[];
    const tombstones = snap.get(STORES.tombstones) as TombstoneRow[];

    const targetNotes = notes.filter((n) => sameDid(n.owner, did));
    const targetSessions = sessions.filter((s) => sameDid(s.owner, did));
    const targetQuarantine = quarantineRows.filter((q) => sameDid(q.session.owner, did));
    const targetReceipts = receipts.filter((r) => sameDid(r.receipt.did, did));
    const targetOutbox = outbox.filter((e) => sameDid(e.did, did));

    const targetIds = new Set<string>();
    for (const n of targetNotes) targetIds.add(n.id);
    for (const s of targetSessions) targetIds.add(s.id);
    for (const q of targetQuarantine) targetIds.add(q.id);

    const remainingNotes = notes.filter((n) => !sameDid(n.owner, did));
    const remainingSessions = sessions.filter((s) => !sameDid(s.owner, did));
    const remainingQuarantine = quarantineRows.filter((q) => !sameDid(q.session.owner, did));
    const remainingOutbox = outbox.filter((e) => !sameDid(e.did, did));
    const remainingReceipts = receipts.filter((r) => !sameDid(r.receipt.did, did));
    const rotateAll = remainingNotes.length === 0
      && remainingSessions.length === 0
      && remainingQuarantine.length === 0
      && remainingOutbox.length === 0;

    if (rotateAll) {
      // Nothing belonging to any account remains: generate freshSeal, pre-seal survivors, and commit
      // key rotation + clearing all empty stores (including IDB audio stores) in one atomic tx.
      const freshSeal = await generateSealKeyRecord(WEB_SEAL_KEY_ID);
      const audioStores = audio.transactional ? audio.transactional.stores.filter((s) => db.objectStoreNames.contains(s)) : [];
      const audioClearedInTx = audioStores.length > 0;
      const nextTombstones = new Map<string, TombstoneRow>();
      for (const existing of tombstones) nextTombstones.set(existing.id, existing);
      for (const id of targetIds) {
        const existingTombstone = nextTombstones.get(id);
        const tomb: TombstoneRow = existingTombstone
          ? { ...existingTombstone, audioPending: !audioClearedInTx, owner: did, recordingNotePending: true }
          : { id, at: now(), audioPending: !audioClearedInTx, owner: did, recordingNotePending: true };
        nextTombstones.set(id, tomb);
      }
      const nextKv = kvRows.map((entry) =>
        entry.key === "capture" && sameDid((entry as CaptureRow).revokedOwnerDid, did)
          ? ({ ...(entry as CaptureRow), revokedOwnerDid: null } satisfies CaptureRow)
          : entry,
      );
      const [resealedKv, resealedTombs, resealedReceipts] = await Promise.all([
        Promise.all(nextKv.map((r) => packRow(STORES.kv, r.key, r, freshSeal))),
        Promise.all([...nextTombstones.values()].map((t) => packRow(STORES.tombstones, t.id, t, freshSeal))),
        Promise.all(remainingReceipts.map((r) => packRow(STORES.receipts, r.key, r, freshSeal))),
      ]);
      const clearStores: string[] = [
        STORES.kv, STORES.tombstones, STORES.receipts, STORES.notes, STORES.sessions,
        STORES.transcripts, STORES.outbox, STORES.quarantine,
        ...audioStores,
      ];
      await transact(db, [STORES.keys, ...clearStores], "readwrite", (tx) => {
        for (const s of clearStores) tx.objectStore(s).clear();
        tx.objectStore(STORES.keys).put(freshSeal);
        for (const row of resealedKv) tx.objectStore(STORES.kv).put(row);
        for (const row of resealedTombs) tx.objectStore(STORES.tombstones).put(row);
        for (const row of resealedReceipts) tx.objectStore(STORES.receipts).put(row);
      });
      currentSeal = freshSeal;
    } else {
      const puts: { store: JsonStoreName; rawKey: string; sealed: SealedRecord }[] = [];
      const deletes: { store: JsonStoreName; rawKey: string; macKey: string }[] = [];

      for (const id of targetIds) {
        const existingTombstone = tombstones.find((t) => t.id === id);
        const tomb: TombstoneRow = existingTombstone
          ? { ...existingTombstone, audioPending: true, owner: did, recordingNotePending: true }
          : { id, at: now(), audioPending: true, owner: did, recordingNotePending: true };
        puts.push({ store: STORES.tombstones, rawKey: id, sealed: await packRow(STORES.tombstones, id, tomb) });
        deletes.push(
          { store: STORES.notes, rawKey: id, macKey: await macFor(STORES.notes, id) },
          { store: STORES.sessions, rawKey: id, macKey: await macFor(STORES.sessions, id) },
          { store: STORES.quarantine, rawKey: id, macKey: await macFor(STORES.quarantine, id) },
          { store: STORES.transcripts, rawKey: id, macKey: await macFor(STORES.transcripts, id) },
        );
      }
      for (const r of targetReceipts) {
        deletes.push({ store: STORES.receipts, rawKey: r.key, macKey: await macFor(STORES.receipts, r.key) });
      }
      for (const e of targetOutbox) {
        deletes.push({ store: STORES.outbox, rawKey: e.entryId, macKey: await macFor(STORES.outbox, e.entryId) });
      }

      const captureRow = kvRows.find((r): r is CaptureRow => r.key === "capture");
      if (captureRow && sameDid(captureRow.revokedOwnerDid, did)) {
        const clearedCapture: CaptureRow = { ...captureRow, revokedOwnerDid: null };
        puts.push({ store: STORES.kv, rawKey: "capture", sealed: await packRow(STORES.kv, "capture", clearedCapture) });
      }

      if (puts.length > 0 || deletes.length > 0) {
        const touched = new Set<JsonStoreName>();
        for (const p of puts) touched.add(p.store);
        for (const d of deletes) touched.add(d.store);
        await transact(db, [...touched], "readwrite", (tx) => {
          for (const d of deletes) {
            const os = tx.objectStore(d.store);
            os.delete(d.macKey);
            os.delete(d.rawKey);
          }
          for (const p of puts) {
            tx.objectStore(p.store).put(p.sealed);
          }
        });
      }
    }

    return {
      deletedIds: [...targetIds],
      deletedNotes: targetNotes.length,
      deletedSessions: targetSessions.length + targetQuarantine.length,
    };
  };

  const store: WebStore = {
    audio,
    locks,
    async assertAccess(id) {
      await afterWrites(() => readCheckedNote(id));
    },

    async beginSession(init, bindCurrentAccount = false) {
      await before("session:begin", init.id);
      return withWriteLock(async () => {
        const record: SessionRecord = {
          ...clone(init), intent: "recording", audioMs: 0, bytes: 0, pausedMs: 0,
          pauseStartedAt: null, spans: [], firstAudioAt: null, lastHeartbeatAt: now(), recoveryAttempts: 0,
        };
        const snap = await readMultipleAll([STORES.kv, STORES.tombstones]);
        const tomb = (snap.get(STORES.tombstones) as TombstoneRow[]).find((t) => t.id === init.id);
        if (tomb) throw failure("tombstoned");
        const row = (snap.get(STORES.kv) as KvRow[]).find((k): k is CaptureRow => k.key === "capture")
          ?? { key: "capture", ...clone(INITIAL_CAPTURE) };
        if (bindCurrentAccount) {
          if (init.transitionGen !== row.defaults.transitionGen) throw failure("stale_transition");
          record.owner = row.status === "signed_out" ? null : row.defaults.accountDid;
        }
        await writeOne(STORES.sessions, init.id, record);
        return clone(record);
      });
    },

    async getSession(id) {
      const row = await afterWrites(() => readOne<SessionRecord>(STORES.sessions, id));
      return row ? clone(row) : null;
    },

    async appendChunk(id, bytes, progress) {
      await before("audio:append", id);
      const joint = audio.transactional;
      if (joint) {
        await withWriteLock(async () => {
          const [row, prepared] = await Promise.all([
            readOne<SessionRecord>(STORES.sessions, id),
            joint.prepareAppend(id, bytes),
          ]);
          if (!row) throw failure("not_found", `Session ${id} is gone.`);
          const bytesNow = prepared.size;
          const closesWindow = row.decodeWindow === undefined
            && ((progress.audioMs ?? row.audioMs) >= DECODE_WINDOW_MS || bytesNow >= DECODE_WINDOW_SOFT_BYTES);
          const nextSession: SessionRecord = {
            ...row, ...clone(progress), id, bytes: bytesNow, lastHeartbeatAt: now(),
            ...(closesWindow ? { decodeWindow: { bytes: bytesNow, audioMs: progress.audioMs ?? row.audioMs } } : {}),
          };
          const sealedSession = await packRow(STORES.sessions, id, nextSession);
          await transact(db, [STORES.sessions, ...joint.stores], "readwrite", async (tx) => {
            joint.putPreparedIn(tx, prepared);
            await before("session:progress", id);
            tx.objectStore(STORES.sessions).put(sealedSession);
          });
        });
        return;
      }
      const bytesNow = await audio.append(id, bytes);
      try {
        await before("session:progress", id);
        await withWriteLock(async () => {
          const row = await readOne<SessionRecord>(STORES.sessions, id);
          if (!row) throw failure("not_found", `Session ${id} is gone.`);
          const closesWindow = row.decodeWindow === undefined
            && ((progress.audioMs ?? row.audioMs) >= DECODE_WINDOW_MS || bytesNow >= DECODE_WINDOW_SOFT_BYTES);
          await writeOne(STORES.sessions, id, {
            ...row, ...clone(progress), id, bytes: bytesNow, lastHeartbeatAt: now(),
            ...(closesWindow ? { decodeWindow: { bytes: bytesNow, audioMs: progress.audioMs ?? row.audioMs } } : {}),
          });
        });
      } catch (error) {
        throw journalFailure(error, bytesNow);
      }
    },

    async updateSession(id, patch) {
      await before("session:update", id);
      await withWriteLock(async () => {
        const row = await readOne<SessionRecord>(STORES.sessions, id);
        if (!row) throw failure("not_found", `Session ${id} is gone.`);
        await writeOne(STORES.sessions, id, { ...row, ...clone(patch), id });
      });
    },

    async commitSession(id, build, progress) {
      await before("audio:finalize", id);
      const sizeBytes = await audio.finalize(id);
      await before("note:commit", id);
      const recording = await withWriteLock(async () => {
        const [sessionMac, tombMac] = await Promise.all([macFor(STORES.sessions, id), macFor(STORES.tombstones, id)]);
        const raw = await transact(db, [STORES.sessions, STORES.tombstones], "readonly", async (tx) => ({
          session: (await request(tx.objectStore(STORES.sessions).get(sessionMac))) ?? (await request(tx.objectStore(STORES.sessions).get(id))),
          tomb: (await request(tx.objectStore(STORES.tombstones).get(tombMac))) ?? (await request(tx.objectStore(STORES.tombstones).get(id))),
        }));
        const session = await unpackRow<SessionRecord>(STORES.sessions, raw.session);
        if (!session) return null;
        const tomb = await unpackRow<TombstoneRow>(STORES.tombstones, raw.tomb);
        if (tomb) {
          await deleteOne(STORES.sessions, id);
          return null;
        }
        const built = build(clone({ ...session, ...progress }), sizeBytes);
        const sealedNote = await packRow(STORES.notes, id, built);
        await transact(db, [STORES.sessions, STORES.notes], "readwrite", (tx) => {
          tx.objectStore(STORES.sessions).delete(sessionMac);
          tx.objectStore(STORES.sessions).delete(id);
          tx.objectStore(STORES.notes).put(sealedNote);
        });
        return built;
      });
      return recording ? clone(recording) : null;
    },

    async commitPreparingSession(id, build) {
      await before("note:commit", id);
      const recording = await withWriteLock(async () => {
        const [sessionMac, tombMac] = await Promise.all([macFor(STORES.sessions, id), macFor(STORES.tombstones, id)]);
        const raw = await transact(db, [STORES.sessions, STORES.tombstones], "readonly", async (tx) => ({
          session: (await request(tx.objectStore(STORES.sessions).get(sessionMac))) ?? (await request(tx.objectStore(STORES.sessions).get(id))),
          tomb: (await request(tx.objectStore(STORES.tombstones).get(tombMac))) ?? (await request(tx.objectStore(STORES.tombstones).get(id))),
        }));
        const session = await unpackRow<SessionRecord>(STORES.sessions, raw.session);
        if (!session) return null;
        const tomb = await unpackRow<TombstoneRow>(STORES.tombstones, raw.tomb);
        if (tomb) return null;
        const built = build(clone(session));
        built.ledger = { ...(built.ledger ?? emptyLedger()), localAudio: { state: "preparing", error: null } };
        const sealedNote = await packRow(STORES.notes, id, built);
        await transact(db, [STORES.sessions, STORES.notes], "readwrite", (tx) => {
          tx.objectStore(STORES.notes).put(sealedNote);
          tx.objectStore(STORES.sessions).delete(sessionMac);
          tx.objectStore(STORES.sessions).delete(id);
        });
        return built;
      });
      return recording ? clone(recording) : null;
    },

    async completePreparingAudio(id) {
      const sizeBytes = await audio.finalize(id);
      return withWriteLock(async () => {
        const note = await readCheckedNote(id, false);
        const ready: VoiceNoteRecording = {
          ...note, sizeBytes,
          ledger: { ...(note.ledger ?? emptyLedger()), localAudio: { state: "ready", error: null } },
        };
        await writeOne(STORES.notes, id, ready);
        return clone(ready);
      });
    },

    async failPreparingAudio(id, error) {
      await withWriteLock(async () => {
        const note = await readCheckedNote(id, false);
        await writeOne(STORES.notes, id, {
          ...note,
          ledger: { ...(note.ledger ?? emptyLedger()), localAudio: { state: "failed", error } },
        });
      });
    },

    async retryPreparingAudio(id) {
      await withWriteLock(async () => {
        const note = await readCheckedNote(id, false);
        if (note.ledger?.localAudio?.state !== "failed") throw failure("not_failed_recording");
        await writeOne(STORES.notes, id, {
          ...note,
          ledger: { ...note.ledger, localAudio: { state: "preparing", error: null } },
        });
      });
    },

    async readNoteAudio(id) {
      const note = await afterWrites(() => readCheckedNote(id));
      if (note.ledger?.localAudio?.state !== undefined && note.ledger.localAudio.state !== "ready") {
        throw failure(note.ledger.localAudio.state === "failed" ? "audio_preparation_failed" : "audio_preparing");
      }
      const size = await audio.size(id);
      if (size === 0) throw failure("not_found");
      const bytes = await audio.read(id, 0, size);
      await store.assertAccess(id);
      return { bytes, mimeType: note.mimeType };
    },

    async readNoteAudioBlob(id) {
      const note = await afterWrites(() => readCheckedNote(id));
      if (note.ledger?.localAudio?.state !== undefined && note.ledger.localAudio.state !== "ready") {
        throw failure(note.ledger.localAudio.state === "failed" ? "audio_preparation_failed" : "audio_preparing");
      }
      const size = await audio.size(id);
      if (size === 0) throw failure("not_found");
      const parts: Blob[] = [];
      for (let offset = 0; offset < size;) {
        const length = Math.min(PLAYBACK_PART_BYTES, size - offset);
        const bytes = await audio.read(id, offset, length);
        if (bytes.byteLength !== length) throw failure("audio_read_failed", `Read ${bytes.byteLength} of ${length} bytes at ${offset}.`);
        parts.push(new Blob([bytes as BlobPart]));
        offset += length;
      }
      await store.assertAccess(id);
      return new Blob(parts, { type: note.mimeType });
    },

    async dropEmptySession(id) {
      if ((await audio.size(id)) > 0) throw failure("audio_not_empty", `Recording ${id} has durable audio; it is not dropped.`);
      await before("audio:delete", id);
      await audio.delete(id);
      await withWriteLock(() => deleteOne(STORES.sessions, id));
    },

    async tombstoneSession(id) {
      await before("tombstone", id);
      await withWriteLock(async () => {
        const [sessionMac, noteMac, transcriptMac, sealedTomb] = await Promise.all([
          macFor(STORES.sessions, id),
          macFor(STORES.notes, id),
          macFor(STORES.transcripts, id),
          packRow(STORES.tombstones, id, { id, at: now(), audioPending: true } satisfies TombstoneRow),
        ]);
        await transact(db, [STORES.sessions, STORES.tombstones, STORES.notes, STORES.transcripts], "readwrite", (tx) => {
          tx.objectStore(STORES.tombstones).put(sealedTomb);
          for (const [s, mac] of [[STORES.sessions, sessionMac], [STORES.notes, noteMac], [STORES.transcripts, transcriptMac]] as const) {
            tx.objectStore(s).delete(mac);
            tx.objectStore(s).delete(id);
          }
        });
      });
    },

    hasTombstone: (id) => afterWrites(async () => !!(await readOne<TombstoneRow>(STORES.tombstones, id))),

    async discardSession(id) {
      await store.tombstoneSession(id);
      await finishAudioDelete(id);
    },

    quarantineInterrupted: (id, reason, error) => quarantine(id, reason, error),

    async sweepTombstones() {
      const pending = (await readAllRows<TombstoneRow>(STORES.tombstones)).filter((row) => row.audioPending);
      for (const row of pending) await finishAudioDelete(row.id);
    },

    async recoverInterruptedSessions() {
      const sessions = await readAllRows<SessionRecord>(STORES.sessions);
      const result: RecoveryResult = { recovered: [], failed: [] };
      for (const listed of sessions) {
        const release = await locks.hold(sessionLock(listed.id));
        if (!release) continue;
        try {
          const outcome = await recoverOne(listed.id);
          if (outcome.recovered) {
            const cap = await readCapture();
            if (ownerMatchesCapture(cap, outcome.recovered.owner)) result.recovered.push(outcome.recovered);
          }
          if (outcome.failed && await store.recoveryOwner(listed.id) !== undefined) result.failed.push(outcome.failed);
        } finally {
          release();
        }
      }
      return result;
    },

    async rearmQuarantined(id) {
      await withWriteLock(async () => {
        const cap = await readCapture();
        const row = await readOne<QuarantineRow>(STORES.quarantine, id);
        if (row) {
          assertOwnerRow(cap, row.session.owner);
          const [qMac, sealedSession] = await Promise.all([
            macFor(STORES.quarantine, id),
            packRow(STORES.sessions, id, { ...row.session, recoveryAttempts: 0 }),
          ]);
          await transact(db, [STORES.quarantine, STORES.sessions], "readwrite", (tx) => {
            tx.objectStore(STORES.sessions).put(sealedSession);
            tx.objectStore(STORES.quarantine).delete(qMac);
            tx.objectStore(STORES.quarantine).delete(id);
          });
          return;
        }
        const session = await readOne<SessionRecord>(STORES.sessions, id);
        if (!session) throw failure("not_found");
        assertOwnerRow(cap, session.owner);
        await writeOne(STORES.sessions, id, { ...session, recoveryAttempts: 0 });
      });
    },

    recoveryOwner: (id) => afterWrites(async () => {
      const [cap, session, parked] = await Promise.all([
        readCapture(),
        readOne<SessionRecord>(STORES.sessions, id),
        readOne<QuarantineRow>(STORES.quarantine, id),
      ]);
      const found = session ?? parked?.session;
      return found && ownerMatchesCapture(cap, found.owner) ? found.owner : undefined;
    }),

    close() { db.close(); },

    async readAudioChunk({ id, offset, length }): Promise<VoiceNoteAudioChunk> {
      if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length <= 0) throw failure("invalid_argument");
      const note = await afterWrites(() => readCheckedNote(id));
      if (note.ledger?.localAudio?.state !== undefined && note.ledger.localAudio.state !== "ready") {
        throw failure(note.ledger.localAudio.state === "failed" ? "audio_preparation_failed" : "audio_preparing");
      }
      const size = await audio.size(id);
      const bytes = await audio.read(id, offset, Math.min(length, MAX_READ_CHUNK_BYTES));
      await store.assertAccess(id);
      return { id, offset, base64: bytesToBase64(bytes), bytesRead: bytes.byteLength, size, eof: offset + bytes.byteLength >= size };
    },

    async deleteAudio({ id }) {
      await before("tombstone", id);
      await withWriteLock(async () => {
        const snap = await readMultipleAll([STORES.kv, STORES.sessions, STORES.notes, STORES.tombstones, STORES.receipts, STORES.outbox]);
        const cap = (snap.get(STORES.kv) as KvRow[]).find((k): k is CaptureRow => k.key === "capture")
          ?? { key: "capture", ...clone(INITIAL_CAPTURE) };
        const note = (snap.get(STORES.notes) as VoiceNoteRecording[]).find((n) => n.id === id);
        if (note) assertOwnerRow(cap, note.owner);
        const existingSession = (snap.get(STORES.sessions) as SessionRecord[]).find((s) => s.id === id);
        if (existingSession) assertOwnerRow(cap, existingSession.owner);
        const existingTomb = (snap.get(STORES.tombstones) as TombstoneRow[]).find((t) => t.id === id);
        if (existingTomb) return;

        const outboxEntries: OutboxEntry[] = [];
        const tomb: TombstoneRow = {
          id, at: now(), audioPending: true, owner: note?.owner ?? existingSession?.owner ?? null, recordingNotePending: true,
        };
        const outbox = snap.get(STORES.outbox) as OutboxEntry[];
        const receipts = snap.get(STORES.receipts) as ReceiptRow[];
        if (note?.owner) {
          for (const remote of note.ledger?.remote ?? []) {
            if (remote.cleanup === "done" || remote.opId) continue;
            const add = (kind: OutboxEntry["kind"], handle: string) => {
              const settled = receipts.find((row) => row.result?.handle === handle)?.result;
              outboxEntries.push({
                entryId: `${id}:cleanup:${kind}:${handle}`, did: note.owner!, provider: remote.provider,
                mode: remote.mode, kind, receiptKind: null, handle, handleExpiresAt: settled?.handleExpiresAt ?? null, state: "pending",
                createdAt: now(), attempts: 0,
              });
            };
            if (remote.provider === "ptx") {
              if (remote.jobId) add("ptx_job", remote.jobId);
            } else {
              if (remote.mode === "own" && remote.stage === "submit_unknown" && remote.uploadUrl && !remote.jobId) {
                add("own_upload_lookup", remote.uploadUrl);
              } else if (remote.jobId) add("transcript", remote.jobId);
              if (remote.mode === "hosted" && remote.uploadId) add("hosted_upload", remote.uploadId);
            }
          }
        }
        const outboxNow = [...outbox, ...outboxEntries];
        for (const row of receipts) {
          const { receipt, result } = row;
          if (receipt.id !== id) continue;
          if (row.retired) continue;
          if (outboxNow.some((entry) => entry.entryId === `${id}:${receipt.opId}`)) continue;
          if (result?.outcome === "failed") continue;
          if (result?.handle && outboxNow.some((entry) => sameDid(entry.did, receipt.did) && entry.handle === result.handle)) continue;
          const stored = note?.ledger?.remote.find((entry) => entry.opId === receipt.opId);
          const entry = outboxEntryFor(receipt, {
            outcome: result?.outcome ?? "unknown", handleExpiresAt: result?.handleExpiresAt ?? undefined,
            uploadId: stored?.uploadId ?? undefined, uploadUrl: stored?.uploadUrl ?? undefined, jobId: stored?.jobId ?? undefined,
          }, undefined);
          if (entry) { outboxEntries.push(entry); outboxNow.push(entry); }
        }

        const [sealedTomb, sealedOutbox, noteMac, transcriptMac] = await Promise.all([
          packRow(STORES.tombstones, id, tomb),
          Promise.all(outboxEntries.map((e) => packRow(STORES.outbox, e.entryId, e))),
          macFor(STORES.notes, id),
          macFor(STORES.transcripts, id),
        ]);

        await transact(db, [STORES.tombstones, STORES.outbox, STORES.notes, STORES.transcripts], "readwrite", (tx) => {
          tx.objectStore(STORES.tombstones).put(sealedTomb);
          for (const e of sealedOutbox) tx.objectStore(STORES.outbox).put(e);
          tx.objectStore(STORES.notes).delete(noteMac);
          tx.objectStore(STORES.notes).delete(id);
          tx.objectStore(STORES.transcripts).delete(transcriptMac);
          tx.objectStore(STORES.transcripts).delete(id);
        });
      });
      await finishAudioDelete(id);
    },

    async evictCachedAudio({ id }) {
      await readCheckedNote(id);
      throw failure("audio_in_use");
    },

    async listPending() {
      const [row, notes] = await afterWrites(() => Promise.all([readCapture(), readAllRows<VoiceNoteRecording>(STORES.notes)]));
      return {
        recordings: clone(notes.filter((note) => !note.owner || (row.status === "signed_in" && sameDid(note.owner, row.defaults.accountDid)))),
      };
    },

    async getCaptureDefaults() {
      const row = await afterWrites(() => readCapture());
      return {
        ...clone(row.defaults),
        accountDid: row.status !== "signed_out" ? row.defaults.accountDid : null,
        transcriber: row.status === "signed_in" ? row.defaults.transcriber : "on-device",
        status: row.status,
      };
    },

    async setCaptureDefaults(next) {
      let deletedAudioIds: string[] = [];
      await withWriteLock(async () => {
        const row = await readCapture();
        if (next.transitionGen < row.defaults.transitionGen) throw failure("stale_transition");
        const sameGeneration = next.transitionGen === row.defaults.transitionGen;
        const effectiveDid = row.status === "signed_in" ? row.defaults.accountDid : null;
        if (sameGeneration && (next.accountDid || effectiveDid ? !sameDid(next.accountDid, effectiveDid) : false)) throw failure("stale_transition");
        if (!sameGeneration) row.status = next.accountDid ? "signed_in" : "signed_out";
        row.defaults = {
          ...next,
          accountDid: sameGeneration ? row.defaults.accountDid : next.accountDid,
          transcriber: row.status === "signed_in" ? next.transcriber : "on-device",
        };
        let toWipeDid: string | null = null;
        if (next.accountDid && row.revokedOwnerDid) {
          if (sameDid(row.revokedOwnerDid, next.accountDid)) {
            row.revokedOwnerDid = null;
          } else {
            toWipeDid = row.revokedOwnerDid;
          }
        }
        await writeOne(STORES.kv, "capture", row);
        if (toWipeDid) {
          deletedAudioIds = (await wipeAccountDataUnlocked(toWipeDid)).deletedIds;
        }
      });
      for (const id of deletedAudioIds) await finishAudioDelete(id);
      if (deletedAudioIds.length > 0) await store.sweepTombstones();
      return { claimed: [] };
    },

    async setAccountState(next) {
      try {
        const removed: string[] = [];
        let wipedFromRevocation: string[] = [];
        await withWriteLock(async () => {
          const snap = await readMultipleAll([STORES.kv, STORES.notes, STORES.transcripts, STORES.receipts]);
          const row = (snap.get(STORES.kv) as KvRow[]).find((k): k is CaptureRow => k.key === "capture")
            ?? { key: "capture", ...clone(INITIAL_CAPTURE) };
          if (next.transitionGen < row.defaults.transitionGen) throw failure("stale_transition");

          const notes = snap.get(STORES.notes) as VoiceNoteRecording[];
          const transcripts = snap.get(STORES.transcripts) as TranscriptRow[];
          const receipts = snap.get(STORES.receipts) as ReceiptRow[];

          const tombstonesToPut: { id: string; tomb: TombstoneRow }[] = [];
          const receiptKeysToDel: string[] = [];
          const previousDid = row.defaults.accountDid;

          if (next.status === "signed_out") {
            for (const note of notes) {
              const receipt = note.ledger?.audio.verifiedInSpace;
              const local = transcripts.find((t) => t.id === note.id);
              const syncedTranscript = note.ledger?.transcriptSync?.state === "saved" &&
                (!local || note.ledger.transcriptSync.rev === local.transcript.rev);
              const activeLocalWork = note.stt?.state === "queued" || note.stt?.state === "running" ||
                note.ledger?.localAudio?.state === "preparing";
              if (note.owner && sameDid(note.owner, previousDid) && note.ledger?.audio.state === "saved" && note.ledger.audio.rowId && receipt &&
                  /^[0-9a-f]{64}$/.test(receipt.sha256) && Number.isSafeInteger(receipt.size) && receipt.size > 0 &&
                  receipt.size === note.sizeBytes && syncedTranscript && !activeLocalWork) {
                tombstonesToPut.push({
                  id: note.id,
                  tomb: { id: note.id, at: now(), audioPending: true, owner: note.owner ?? null, recordingNotePending: true, recordingNoteSyncedOnly: true },
                });
                for (const entry of receipts) {
                  if (entry.receipt.id === note.id) receiptKeysToDel.push(entry.key);
                }
                removed.push(note.id);
              }
            }
            if (next.revoked === true && previousDid) {
              row.revokedOwnerDid = previousDid;
            }
          }

          let toWipeDid: string | null = null;
          if (next.status === "signed_in" && next.accountDid && row.revokedOwnerDid) {
            if (sameDid(row.revokedOwnerDid, next.accountDid)) {
              row.revokedOwnerDid = null;
            } else {
              toWipeDid = row.revokedOwnerDid;
            }
          }

          row.defaults = {
            ...row.defaults, accountDid: next.accountDid, transitionGen: next.transitionGen,
            transcriber: next.status === "signed_in" ? row.defaults.transcriber : "on-device",
          };
          row.status = next.status;

          const [sealedCapture, sealedTombs, noteMacs, transcriptMacs, receiptMacs] = await Promise.all([
            packRow(STORES.kv, "capture", row),
            Promise.all(tombstonesToPut.map((item) => packRow(STORES.tombstones, item.id, item.tomb))),
            Promise.all(removed.map((id) => macFor(STORES.notes, id))),
            Promise.all(removed.map((id) => macFor(STORES.transcripts, id))),
            Promise.all(receiptKeysToDel.map((k) => macFor(STORES.receipts, k))),
          ]);

          await transact(db, [STORES.kv, STORES.notes, STORES.transcripts, STORES.tombstones, STORES.receipts], "readwrite", (tx) => {
            for (let i = 0; i < removed.length; i++) {
              const id = removed[i]!;
              tx.objectStore(STORES.notes).delete(noteMacs[i]!);
              tx.objectStore(STORES.notes).delete(id);
              tx.objectStore(STORES.transcripts).delete(transcriptMacs[i]!);
              tx.objectStore(STORES.transcripts).delete(id);
              tx.objectStore(STORES.tombstones).put(sealedTombs[i]!);
            }
            for (let i = 0; i < receiptKeysToDel.length; i++) {
              tx.objectStore(STORES.receipts).delete(receiptMacs[i]!);
              tx.objectStore(STORES.receipts).delete(receiptKeysToDel[i]!);
            }
            tx.objectStore(STORES.kv).put(sealedCapture);
          });

          if (toWipeDid) {
            wipedFromRevocation = (await wipeAccountDataUnlocked(toWipeDid)).deletedIds;
          }
        });

        for (const id of [...removed, ...wipedFromRevocation]) await finishAudioDelete(id);
        if (next.status === "signed_out" || wipedFromRevocation.length > 0) await store.sweepTombstones();
      } catch (error) {
        if ((error as { code?: string }).code === "stale_transition") throw error;
        throw Object.assign(failure("account_state_write_failed"), { cause: error });
      }
    },

    async markAccountRevoked(did) {
      await withWriteLock(async () => {
        const row = await readCapture();
        await writeOne(STORES.kv, "capture", { ...row, revokedOwnerDid: did } satisfies CaptureRow);
      });
    },

    async wipeAccountData(did) {
      const outcome = await withWriteLock(() => wipeAccountDataUnlocked(did));
      for (const id of outcome.deletedIds) await finishAudioDelete(id);
      if (outcome.deletedIds.length > 0) await store.sweepTombstones();
      return { deletedNotes: outcome.deletedNotes, deletedSessions: outcome.deletedSessions };
    },

    async beginRemoteOp(receipt) {
      await withNoteWork(receipt.id, () => withWriteLock(async () => {
        const key = `${receipt.id}:${receipt.opId}`;
        const snap = await readMultipleAll([STORES.kv, STORES.notes, STORES.tombstones, STORES.receipts, STORES.outbox]);
        const receipts = snap.get(STORES.receipts) as ReceiptRow[];
        const existing = receipts.find((r) => r.key === key);
        if (existing && !sameReceipt(existing.receipt, receipt)) throw failure("receipt_conflict");
        const nextReceipt: ReceiptRow = {
          key, receipt: clone(receipt), result: existing?.result ?? null,
          ...(existing?.retired ? { retired: true as const } : {}),
        };
        const sealedReceipt = await packRow(STORES.receipts, key, nextReceipt);

        if (existing?.retired) {
          await transact(db, [STORES.receipts], "readwrite", (tx) => { tx.objectStore(STORES.receipts).put(sealedReceipt); });
          return;
        }

        const row = (snap.get(STORES.kv) as KvRow[]).find((k): k is CaptureRow => k.key === "capture")
          ?? { key: "capture", ...clone(INITIAL_CAPTURE) };
        const note = (snap.get(STORES.notes) as VoiceNoteRecording[]).find((n) => n.id === receipt.id);
        const tombstoned = (snap.get(STORES.tombstones) as TombstoneRow[]).some((t) => t.id === receipt.id);
        const outbox = snap.get(STORES.outbox) as OutboxEntry[];

        let sealedOutbox: SealedRecord | null = null;
        let sealedNote: SealedRecord | null = null;
        if (tombstoned || !note || !sameDid(note.owner, receipt.did) || row.status !== "signed_in" || !sameDid(row.defaults.accountDid, receipt.did)) {
          if (!outbox.some((e) => e.entryId === key)) {
            const entry = outboxEntryFor(receipt, { outcome: "unknown" }, undefined);
            if (entry) sealedOutbox = await packRow(STORES.outbox, entry.entryId, entry);
          }
        } else if (!(note.ledger?.remote ?? []).some((entry) => entry.opId === receipt.opId)) {
          note.ledger ??= emptyLedger();
          note.ledger.remote.push({
            opId: receipt.opId, provider: receipt.provider, mode: receipt.mode,
            kind: receipt.kind, fingerprint: receipt.fingerprint, startedAt: receipt.startedAt,
            stage: receipt.kind === "hosted_submit" ? "submit_unknown" : "create_unknown",
            uploadId: null, uploadUrl: null, jobId: null, handleExpiresAt: null, cleanup: "none",
          });
          note.rev = (note.rev ?? 0) + 1;
          sealedNote = await packRow(STORES.notes, receipt.id, note);
        }

        await transact(db, [STORES.receipts, STORES.outbox, STORES.notes], "readwrite", (tx) => {
          tx.objectStore(STORES.receipts).put(sealedReceipt);
          if (sealedOutbox) tx.objectStore(STORES.outbox).put(sealedOutbox);
          if (sealedNote) tx.objectStore(STORES.notes).put(sealedNote);
        });
      }));
    },

    async recordRemoteResult({ id, did, opId, result }) {
      return withWriteLock(async () => {
        const key = `${id}:${opId}`;
        const snap = await readMultipleAll([STORES.notes, STORES.tombstones, STORES.receipts, STORES.outbox]);
        const receipts = snap.get(STORES.receipts) as ReceiptRow[];
        const row = receipts.find((r) => r.key === key);
        if (!row || !sameDid(row.receipt.did, did)) throw failure("receipt_not_found");
        const { receipt } = row;
        const tombstoned = (snap.get(STORES.tombstones) as TombstoneRow[]).some((t) => t.id === id);
        const handle = result.handle ?? result.jobId ?? result.uploadId ?? result.uploadUrl ?? null;
        const previous = row.result;
        const completesOwnCreate = receipt.kind === "own_create" && result.outcome === "created" && previous?.outcome !== "created";
        if (previous?.outcome === result.outcome && previous.handle === handle &&
            previous.handleExpiresAt === (result.handleExpiresAt ?? null)) {
          return { destination: (tombstoned ? "outbox" : previous.destination) as "ledger" | "outbox" };
        }

        const notes = snap.get(STORES.notes) as VoiceNoteRecording[];
        const note = notes.find((n) => n.id === id);
        const outbox = snap.get(STORES.outbox) as OutboxEntry[];

        const outboxPuts: SealedRecord[] = [];
        const outboxDelMacs: { mac: string; raw: string }[] = [];
        const receiptUpdates: SealedRecord[] = [];

        const retireUploads = async () => {
          for (const entry of outbox) {
            if (entry.receiptKind === "own_upload" && entry.entryId.startsWith(`${id}:`)) {
              outboxDelMacs.push({ mac: await macFor(STORES.outbox, entry.entryId), raw: entry.entryId });
            }
          }
          for (const r of receipts) {
            if (r.receipt.id === id && r.receipt.kind === "own_upload" && !r.retired) {
              receiptUpdates.push(await packRow(STORES.receipts, r.key, { ...r, retired: true } satisfies ReceiptRow));
            }
          }
        };

        if (!note || tombstoned || !sameDid(note.owner, did)) {
          const old = outbox.find((e) => e.entryId === key);
          const entry = row.retired ? null : outboxEntryFor(receipt, result, old);
          if (entry) outboxPuts.push(await packRow(STORES.outbox, entry.entryId, entry));
          else outboxDelMacs.push({ mac: await macFor(STORES.outbox, key), raw: key });
          if (completesOwnCreate) await retireUploads();
          receiptUpdates.push(await packRow(STORES.receipts, key, {
            ...row,
            result: { destination: "outbox", handle: handle ?? previous?.handle ?? null, handleExpiresAt: result.handleExpiresAt ?? null, outcome: result.outcome },
          } satisfies ReceiptRow));
          await transact(db, [STORES.outbox, STORES.receipts], "readwrite", (tx) => {
            for (const d of outboxDelMacs) { tx.objectStore(STORES.outbox).delete(d.mac); tx.objectStore(STORES.outbox).delete(d.raw); }
            for (const p of outboxPuts) tx.objectStore(STORES.outbox).put(p);
            for (const r of receiptUpdates) tx.objectStore(STORES.receipts).put(r);
          });
          return { destination: "outbox" as const };
        }

        note.ledger ??= emptyLedger();
        const entry = note.ledger.remote.find((remote) => remote.opId === opId);
        if (entry) {
          if (result.outcome === "failed") note.ledger.remote.splice(note.ledger.remote.indexOf(entry), 1);
          else {
            entry.stage = result.outcome !== "created"
              ? receipt.kind === "hosted_submit" ? "submit_unknown" : "create_unknown"
              : receipt.kind === "hosted_create" ? "uploading" : receipt.kind === "own_upload" ? "uploaded" : "submitted";
            entry.uploadId = result.uploadId ?? (receipt.kind === "hosted_create" ? result.handle : undefined) ?? entry.uploadId;
            entry.uploadUrl = result.uploadUrl ?? (receipt.kind === "own_upload" ? result.handle : undefined) ?? entry.uploadUrl;
            entry.jobId = result.jobId ?? (["hosted_submit", "own_create", "ptx_create"].includes(receipt.kind) ? result.handle : undefined) ?? entry.jobId;
            entry.handleExpiresAt = result.handleExpiresAt ?? entry.handleExpiresAt ?? null;
          }
        }
        if (completesOwnCreate) {
          note.ledger.remote = note.ledger.remote.filter((remote) => remote.kind !== "own_upload");
          await retireUploads();
        }
        note.rev = (note.rev ?? 0) + 1;
        const sealedNote = await packRow(STORES.notes, id, note);
        receiptUpdates.push(await packRow(STORES.receipts, key, {
          ...row,
          result: { destination: "ledger", handle: handle ?? previous?.handle ?? null, handleExpiresAt: result.handleExpiresAt ?? null, outcome: result.outcome },
        } satisfies ReceiptRow));
        await transact(db, [STORES.notes, STORES.outbox, STORES.receipts], "readwrite", (tx) => {
          tx.objectStore(STORES.notes).put(sealedNote);
          for (const d of outboxDelMacs) { tx.objectStore(STORES.outbox).delete(d.mac); tx.objectStore(STORES.outbox).delete(d.raw); }
          for (const r of receiptUpdates) tx.objectStore(STORES.receipts).put(r);
        });
        return { destination: "ledger" as const };
      });
    },

    async claim(opts) {
      const result = await withWriteLock(async () => {
        const { id, did, evidence } = opts;
        const note = await readCheckedNote(id);
        if (note.owner && !sameDid(note.owner, did)) throw failure("owner_mismatch");
        if (evidence === "space_row" && (typeof opts.rowId !== "string" || !opts.rowId.trim())) throw failure("row_id_required");
        const legacy = note.version !== 2 || note.ownerUnknown === true || note.legacyImport === true;
        if (legacy && evidence === "signed_out_v2") throw failure("claim_evidence_required");
        if (!legacy && evidence !== "user_choice") throw failure("claim_evidence_invalid");
        const account = await readCapture();
        if (account.status !== "signed_in" || !sameDid(account.defaults.accountDid, did)) throw failure("owner_mismatch");
        if (sameDid(note.owner, did)) {
          if (evidence === "space_row" && (note.ledger?.audio.rowId !== opts.rowId || note.ledger.audio.state !== "saved")) {
            note.ledger ??= emptyLedger();
            note.ledger.audio = { state: "saved", rowId: opts.rowId, at: now() };
            note.rev = (note.rev ?? 0) + 1;
            await writeOne(STORES.notes, id, note);
          }
          return { owner: did };
        }
        note.owner = did;
        note.ownerUnknown = false;
        note.rev = (note.rev ?? 0) + 1;
        if (evidence === "space_row") {
          note.ledger ??= emptyLedger();
          note.ledger.audio = { state: "saved", rowId: opts.rowId, at: now() };
        }
        await writeOne(STORES.notes, id, note);
        return { owner: note.owner };
      });
      if (opts.evidence === "user_choice") await claimRecordingNote(opts.id, opts.did);
      return result;
    },

    updateLedger: ({ id, did, rev, patch }) =>
      withNoteWork(id, () => withWriteLock(async () => {
        const note = await readCheckedNote(id);
        if (!sameDid(note.owner, did)) throw failure("owner_mismatch");
        if (note.rev !== rev) throw failure("rev_conflict");
        note.ledger = { ...note.ledger ?? emptyLedger(), ...clone(patch) };
        note.rev = rev + 1;
        await writeOne(STORES.notes, id, note);
        return { rev: note.rev };
      })),

    putTranscript: ({ id, transcript }) =>
      withWriteLock(async () => {
        await readCheckedNote(id);
        if (transcript.noteId !== id) throw failure("transcript_note_mismatch");
        await writeOne(STORES.transcripts, id, { id, transcript: clone(transcript) } satisfies TranscriptRow);
      }),

    putTranscriptForOwner: ({ id, owner, transcript }) =>
      withWriteLock(async () => {
        const note = await readCheckedNote(id, false);
        if (owner !== null ? !sameDid(note.owner, owner) : note.owner != null) throw failure("owner_mismatch");
        if (transcript.noteId !== id) throw failure("transcript_note_mismatch");
        await writeOne(STORES.transcripts, id, { id, transcript: clone(transcript) } satisfies TranscriptRow);
        return { transcript: clone(transcript) };
      }),

    getTranscript: ({ id }) => afterWrites(async () => {
      await readCheckedNote(id);
      const row = await readOne<TranscriptRow>(STORES.transcripts, id);
      return { transcript: row ? clone(row.transcript) : null };
    }),

    updateStt: (id, stt) =>
      withNoteWork(id, () => withWriteLock(async () => {
        const note = await readCheckedNote(id, false);
        note.stt = clone(stt);
        await writeOne(STORES.notes, id, note);
      })),

    listQuarantine: () => afterWrites(async () => {
      const [account, items] = await Promise.all([readCapture(), readAllRows<QuarantineRow>(STORES.quarantine)]);
      return {
        items: items
          .filter((row) => !row.session.owner || (account.status === "signed_in" && sameDid(row.session.owner, account.defaults.accountDid)))
          .map(({ id, reason, sizeBytes, session }) => ({ id, reason, sizeBytes, owner: session.owner })),
      };
    }),

    async discardFailedRecording({ id }) {
      const [found, healthy] = await afterWrites(() => Promise.all([
        readOne<QuarantineRow>(STORES.quarantine, id),
        readOne<VoiceNoteRecording>(STORES.notes, id),
      ]));
      if (!found) throw failure(healthy ? "not_failed_recording" : "not_found");
      await removeQuarantined(id);
    },

    async deleteQuarantined({ id }) { await removeQuarantined(id); },

    listOutbox: ({ did }) => afterWrites(async () => {
      const [row, entries] = await Promise.all([readCapture(), readAllRows<OutboxEntry>(STORES.outbox)]);
      return {
        entries: row.status === "signed_in" && sameDid(row.defaults.accountDid, did)
          ? clone(entries.filter((entry) => sameDid(entry.did, did))) : [],
      };
    }),

    completeOutbox: ({ entryId, result }) =>
      withWriteLock(async () => {
        const [cap, entry] = await Promise.all([readCapture(), readOne<OutboxEntry>(STORES.outbox, entryId)]);
        if (!entry) throw failure("not_found");
        assertOwnerRow(cap, entry.did);
        if (result === "done") await deleteOne(STORES.outbox, entryId);
        else await writeOne(STORES.outbox, entryId, { ...entry, state: result === "retry" ? "pending" : result, attempts: entry.attempts + 1 });
      }),
  };

  async function removeQuarantined(id: string) {
    await before("tombstone", id);
    const removed = await withWriteLock(async () => {
      const [cap, parked, session, note] = await Promise.all([
        readCapture(),
        readOne<QuarantineRow>(STORES.quarantine, id),
        readOne<SessionRecord>(STORES.sessions, id),
        readOne<VoiceNoteRecording>(STORES.notes, id),
      ]);
      if (!parked && !session) {
        if (note) { assertOwnerRow(cap, note.owner); throw failure("not_failed_recording"); }
        return false;
      }
      assertOwnerRow(cap, (parked?.session ?? session)!.owner);
      const [sealedTomb, qMac, sMac] = await Promise.all([
        packRow(STORES.tombstones, id, { id, at: now(), audioPending: true } satisfies TombstoneRow),
        macFor(STORES.quarantine, id),
        macFor(STORES.sessions, id),
      ]);
      await transact(db, [STORES.tombstones, STORES.quarantine, STORES.sessions], "readwrite", (tx) => {
        tx.objectStore(STORES.tombstones).put(sealedTomb);
        tx.objectStore(STORES.quarantine).delete(qMac);
        tx.objectStore(STORES.quarantine).delete(id);
        tx.objectStore(STORES.sessions).delete(sMac);
        tx.objectStore(STORES.sessions).delete(id);
      });
      return true;
    });
    if (removed) await finishAudioDelete(id);
  }

  async function recoverOne(id: string): Promise<{ recovered?: VoiceNoteRecording; failed?: RecoveryResult["failed"][number] }> {
    await before("recovery:attempt", id);
    const attempt = await withWriteLock(async () => {
      const row = await readOne<SessionRecord>(STORES.sessions, id);
      if (!row) return null;
      const next = { ...row, recoveryAttempts: row.recoveryAttempts + 1 };
      await writeOne(STORES.sessions, id, next);
      return next;
    });
    if (!attempt) return {};
    if (attempt.recoveryAttempts > MAX_RECOVERY_ATTEMPTS) return { failed: await quarantine(id, "recovery_failed", "recovery kept failing") };
    try {
      const size = await audio.size(id);
      if (size === 0) {
        await store.dropEmptySession(id);
        return {};
      }
      let decodedMs = 0;
      if (decodeCheck) {
        const whole = size <= DECODE_WINDOW_MAX_BYTES;
        const window = await audio.read(id, 0, whole ? size : decodePrefixBytes(attempt));
        try {
          const decoded = await decodeCheck(window, attempt.mimeType);
          if (whole) decodedMs = decoded.durationMs;
        } catch (error) {
          if (!(error instanceof DecodeCheckError)) throw error;
          if (error.kind === "resource") {
            console.error("[webStore] The decoder could not check a recovered recording; it stays recoverable", id, error);
            await refundAttempt(id);
            return { failed: { id, reason: DECODER_UNAVAILABLE_REASON, error: error.message } };
          }
          if (whole) {
            console.error("[webStore] A recovered recording does not decode; quarantining it", id, error);
            return { failed: await quarantine(id, UNDECODABLE_REASON, error.message) };
          }
          console.warn("[webStore] The decoder rejected the leading bytes of a long recovered recording; that is inconclusive, publishing it as recovered", id, error);
        }
      }
      const recording = await store.commitSession(id, (session, sizeBytes) => recordingFromSession(session, sizeBytes, {
        endedAt: Math.max(session.startedAt, session.lastHeartbeatAt), durationMs: reconciledDurationMs(session, sizeBytes, decodedMs),
        recovered: true, endedUnexpectedly: true, exitReason: null,
      }));
      return recording ? { recovered: recording } : {};
    } catch (error) {
      console.error("[webStore] Recovering an interrupted recording failed", id, error);
      if (attempt.recoveryAttempts >= MAX_RECOVERY_ATTEMPTS) {
        return { failed: await quarantine(id, "recovery_failed", readableError(error)) };
      }
      return { failed: { id, reason: "recovery_failed", error: readableError(error) } };
    }
  }

  function decodePrefixBytes(session: SessionRecord): number {
    return Math.min(session.decodeWindow?.bytes ?? DECODE_WINDOW_MAX_BYTES, DECODE_WINDOW_MAX_BYTES);
  }

  async function refundAttempt(id: string) {
    await withWriteLock(async () => {
      const row = await readOne<SessionRecord>(STORES.sessions, id);
      if (row && row.recoveryAttempts > 0) await writeOne(STORES.sessions, id, { ...row, recoveryAttempts: row.recoveryAttempts - 1 });
    });
  }

  /** Moves the session, as journaled right now, to the quarantine queue; its audio stays. */
  async function quarantine(id: string, reason: string, error: string) {
    await before("quarantine:write", id);
    const sizeBytes = await audio.size(id);
    await withWriteLock(async () => {
      const session = await readOne<SessionRecord>(STORES.sessions, id);
      if (!session) return;
      const [sMac, sealedQuarantine] = await Promise.all([
        macFor(STORES.sessions, id),
        packRow(STORES.quarantine, id, { id, reason, error, sizeBytes, session } satisfies QuarantineRow),
      ]);
      await transact(db, [STORES.quarantine, STORES.sessions], "readwrite", (tx) => {
        tx.objectStore(STORES.quarantine).put(sealedQuarantine);
        tx.objectStore(STORES.sessions).delete(sMac);
        tx.objectStore(STORES.sessions).delete(id);
      });
    });
    return { id, reason, error };
  }

  return store;
}
