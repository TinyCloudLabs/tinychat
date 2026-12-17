import {
  ensureSealKey,
  hmacHex,
  isSealedEnvelope,
  sealBytes,
  sealJsonPayload,
  unsealBytes,
  unsealJsonPayload,
  type SealedBytesEnvelope,
  type SealedJsonEnvelope,
  type WebSealKeyRecord,
} from "@/lib/localFirst/webSeal";
import { failure, request, STORES, transact, WEB_SEAL_KEY_ID, type IdbEnv } from "./idb";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";

/**
 * Where a recording's bytes live. webStore never assumes IndexedDB: the Tauri
 * build supplies an implementation backed by files on disk (TC-880).
 *
 * Reconcile rule for every implementation. The blob store's `size()` is the truth
 * about what is durable; the session journal (bytes, audioMs) only describes it.
 * When a store cannot append and journal in one transaction (`transactional` is
 * absent), the journal write can fail, or the tab can die, after `append` resolved.
 * Then webStore trusts `size()`: it never deletes durable bytes, it commits the
 * recording at the size the store reports, and it re-derives the duration from it
 * (journaled audioMs scaled by size / journaled bytes, or the decoded duration when
 * the journal never saw a byte). A journal failure is surfaced, never swallowed.
 */
export interface PreparedAudioAppend {
  size: number;
  chunkRow: SealedChunkRow | null;
  metaRow: SealedMetaRow | null;
}

export interface AudioBlobStore {
  /**
   * Set only when the audio shares the session journal's IndexedDB database. webStore
   * then appends inside the journal's own transaction, so a chunk's bytes and the
   * session's progress become durable together or not at all.
   */
  readonly transactional?: {
    /** Every object store `appendIn` / `putPreparedIn` writes. */
    readonly stores: readonly string[];
    appendIn(tx: IDBTransaction, id: string, chunk: Uint8Array): Promise<number>;
    prepareAppend?(id: string, chunk: Uint8Array): Promise<PreparedAudioAppend>;
    putPreparedIn?(tx: IDBTransaction, prepared: PreparedAudioAppend): number;
    deleteIn(tx: IDBTransaction, id: string): void;
    hashIn(tx: IDBTransaction, id: string): Promise<{ sha256: string; size: number }>;
  };
  /** Appends to the end of the recording's bytes; resolves with the new total size once durable. */
  append(id: string, chunk: Uint8Array): Promise<number>;
  /** Bytes stored so far (0 when nothing was ever appended). */
  size(id: string): Promise<number>;
  /** Exactly min(length, size - offset) bytes from `offset`; empty at or past the end. */
  read(id: string, offset: number, length: number): Promise<Uint8Array>;
  /** Seals the recording (no more appends) and resolves with its final size. */
  finalize(id: string): Promise<number>;
  /** Removes every byte of the recording; a missing recording is not an error. */
  delete(id: string): Promise<void>;
}

interface LegacyChunkRow { id: string; offset: number; bytes: ArrayBuffer }
interface LegacyMetaRow { id: string; size: number; finalized: boolean }
export interface SealedChunkRow { id: string; offset: number; payload: SealedBytesEnvelope }
export interface SealedMetaRow { id: string; payload: SealedJsonEnvelope }

const metaAad = (id: string) => `exo-voice-notes:v2:audioMeta:${id}`;
const chunkAad = (id: string, offset: number) => `exo-voice-notes:v2:audioChunk:${id}:${offset}`;

export function createIdbAudioBlobStore(
  db: IDBDatabase,
  env: IdbEnv,
  getSeal?: () => Promise<WebSealKeyRecord>,
): AudioBlobStore {
  const names = [STORES.audioChunks, STORES.audioMeta];
  let fallbackSeal: Promise<WebSealKeyRecord> | null = null;
  const resolveSeal = getSeal ?? (() => {
    if (!fallbackSeal) fallbackSeal = ensureSealKey(db, STORES.keys, WEB_SEAL_KEY_ID);
    return fallbackSeal;
  });

  const macIdFor = (seal: WebSealKeyRecord, id: string) => hmacHex(seal.macKey, `audio:${id}`);

  let writeChain: Promise<void> = Promise.resolve();
  const withWriteLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = writeChain.then(fn, fn);
    writeChain = run.then(() => undefined, () => undefined);
    return run;
  };

  const readMetaWithSeal = async (
    seal: WebSealKeyRecord,
    id: string,
    macId: string,
  ): Promise<LegacyMetaRow | undefined> => {
    const raw = await transact(db, [STORES.audioMeta], "readonly", async (tx) => {
      const store = tx.objectStore(STORES.audioMeta);
      return (await request(store.get(macId))) ?? (await request(store.get(id)));
    });
    if (!raw || typeof raw !== "object") return undefined;
    if ("payload" in raw && isSealedEnvelope((raw as SealedMetaRow).payload)) {
      return await unsealJsonPayload<LegacyMetaRow>(seal.encKey, (raw as SealedMetaRow).payload, metaAad(id));
    }
    return raw as LegacyMetaRow;
  };

  const prepareAppend = async (id: string, chunk: Uint8Array): Promise<PreparedAudioAppend> => {
    const seal = await resolveSeal();
    const macId = await macIdFor(seal, id);
    const meta = (await readMetaWithSeal(seal, id, macId)) ?? { id, size: 0, finalized: false };
    if (meta.finalized) throw failure("audio_finalized", `Recording ${id} is sealed.`);
    if (chunk.byteLength === 0) return { size: meta.size, chunkRow: null, metaRow: null };
    const offset = meta.size;
    const size = offset + chunk.byteLength;
    const [chunkPayload, metaPayload] = await Promise.all([
      sealBytes(seal.encKey, chunk, chunkAad(id, offset)),
      sealJsonPayload(seal.encKey, { id, size, finalized: false } satisfies LegacyMetaRow, metaAad(id)),
    ]);
    return {
      size,
      chunkRow: { id: macId, offset, payload: chunkPayload },
      metaRow: { id: macId, payload: metaPayload },
    };
  };

  const putPreparedIn = (tx: IDBTransaction, prepared: PreparedAudioAppend): number => {
    if (prepared.chunkRow) tx.objectStore(STORES.audioChunks).put(prepared.chunkRow);
    if (prepared.metaRow) tx.objectStore(STORES.audioMeta).put(prepared.metaRow);
    return prepared.size;
  };

  const appendIn = async (tx: IDBTransaction, id: string, chunk: Uint8Array): Promise<number> => {
    const meta = (await request(tx.objectStore(STORES.audioMeta).get(id)) as LegacyMetaRow | undefined) ?? { id, size: 0, finalized: false };
    if (meta.finalized) throw failure("audio_finalized", `Recording ${id} is sealed.`);
    if (chunk.byteLength === 0) return meta.size;
    const row: LegacyChunkRow = { id, offset: meta.size, bytes: chunk.slice().buffer };
    tx.objectStore(STORES.audioChunks).put(row);
    const size = meta.size + chunk.byteLength;
    tx.objectStore(STORES.audioMeta).put({ id, size, finalized: false } satisfies LegacyMetaRow);
    return size;
  };

  const deleteKeysIn = (tx: IDBTransaction, keyId: string) => {
    tx.objectStore(STORES.audioChunks).delete(env.keyRange.bound([keyId, 0], [keyId, Number.MAX_SAFE_INTEGER]));
    tx.objectStore(STORES.audioMeta).delete(keyId);
  };

  const hashIn = (tx: IDBTransaction, id: string): Promise<{ sha256: string; size: number }> => new Promise((resolve, reject) => {
    const hash = sha256.create();
    let size = 0;
    let expectedOffset = 0;
    const cursor = tx.objectStore(STORES.audioChunks).openCursor(env.keyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
    cursor.onsuccess = () => {
      const current = cursor.result;
      if (!current) return resolve({ sha256: bytesToHex(hash.digest()), size });
      const row = current.value as LegacyChunkRow;
      if (row.offset !== expectedOffset) return reject(failure("audio_corrupt"));
      const bytes = new Uint8Array(row.bytes);
      hash.update(bytes);
      size += bytes.byteLength;
      expectedOffset = size;
      current.continue();
    };
    cursor.onerror = () => reject(cursor.error);
  });

  return {
    transactional: { stores: names, appendIn, prepareAppend, putPreparedIn, deleteIn: deleteKeysIn, hashIn },

    append: (id, chunk) => withWriteLock(async () => {
      const prepared = await prepareAppend(id, chunk);
      return transact(db, names, "readwrite", (tx) => putPreparedIn(tx, prepared));
    }),

    async size(id) {
      const seal = await resolveSeal();
      const macId = await macIdFor(seal, id);
      const meta = await readMetaWithSeal(seal, id, macId);
      return meta?.size ?? 0;
    },

    async read(id, offset, length) {
      const seal = await resolveSeal();
      const macId = await macIdFor(seal, id);
      const meta = await readMetaWithSeal(seal, id, macId);
      const size = meta?.size ?? 0;
      const want = Math.max(0, Math.min(length, size - offset));
      const out = new Uint8Array(want);
      if (want === 0) return out;

      type RawChunk = SealedChunkRow | LegacyChunkRow;
      const collected = await transact(db, [STORES.audioChunks], "readonly", async (tx) => {
        const chunks = tx.objectStore(STORES.audioChunks);
        const scanFor = async (keyId: string): Promise<RawChunk[]> => {
          const first = await new Promise<RawChunk | null>((resolve, reject) => {
            const cursor = chunks.openCursor(env.keyRange.bound([keyId, 0], [keyId, offset]), "prev");
            cursor.onsuccess = () => resolve(cursor.result ? (cursor.result.value as RawChunk) : null);
            cursor.onerror = () => reject(cursor.error);
          });
          if (!first) return [];
          const rows: RawChunk[] = [];
          await new Promise<void>((resolve, reject) => {
            const cursor = chunks.openCursor(env.keyRange.bound([keyId, first.offset], [keyId, offset + want], false, true));
            cursor.onsuccess = () => {
              const at = cursor.result;
              if (!at) return resolve();
              rows.push(at.value as RawChunk);
              at.continue();
            };
            cursor.onerror = () => reject(cursor.error);
          });
          return rows;
        };

        const sealedRows = await scanFor(macId);
        if (sealedRows.length > 0) return sealedRows;
        return scanFor(id);
      });

      if (collected.length === 0) {
        throw failure("audio_corrupt", `Recording ${id} has no bytes at ${offset}.`);
      }

      let filled = 0;
      for (const row of collected) {
        const bytes = "payload" in row && isSealedEnvelope(row.payload)
          ? await unsealBytes(seal.encKey, row.payload, chunkAad(id, row.offset))
          : new Uint8Array((row as LegacyChunkRow).bytes);
        const from = Math.max(0, offset - row.offset);
        const part = bytes.subarray(from, Math.min(bytes.byteLength, from + (want - filled)));
        out.set(part, filled);
        filled += part.byteLength;
        if (filled >= want) break;
      }
      if (filled !== want) {
        throw failure("audio_corrupt", `Recording ${id} is missing bytes (${filled} of ${want} at ${offset}).`);
      }
      return out;
    },

    finalize: (id) => withWriteLock(async () => {
      const seal = await resolveSeal();
      const macId = await macIdFor(seal, id);
      const meta = (await readMetaWithSeal(seal, id, macId)) ?? { id, size: 0, finalized: false };
      const sealedMeta = await sealJsonPayload(seal.encKey, { ...meta, finalized: true } satisfies LegacyMetaRow, metaAad(id));
      await transact(db, [STORES.audioMeta], "readwrite", async (tx) => {
        tx.objectStore(STORES.audioMeta).put({ id: macId, payload: sealedMeta } satisfies SealedMetaRow);
      });
      return meta.size;
    }),

    delete: (id) => withWriteLock(async () => {
      const seal = await resolveSeal();
      const macId = await macIdFor(seal, id);
      await transact(db, names, "readwrite", (tx) => {
        deleteKeysIn(tx, macId);
        deleteKeysIn(tx, id);
      });
    }),
  };
}
