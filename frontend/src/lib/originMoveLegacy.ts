import { UPLOAD_PENDING_STORAGE_KEY } from "./audioUpload";
import { currentStorageAccountSpace } from "./storageStatus";
import { hasVerifiedSpaceCopy } from "./voiceNotes/audioPlaybackCache";
import { readExistingHeldResults } from "./voiceNotes/heldResults";
import { hasLocalWorkInProgress } from "./voiceNotes/localWork";
import type { LocalTranscript, OutboxEntry, VoiceNoteRecording } from "./voiceNotes/nativeVoiceNotes";
import { RECORDING_NOTE_LOCAL_PREFIX, RECORDING_NOTES_DB, RECORDING_NOTES_STORE, unsyncedStoredNote } from "./voiceNotes/recordingNotes";
import { isAutomaticRetryableCode } from "./voiceNotes/retryableVoiceNoteErrors";
import { VOICE_NOTE_PENDING_JOBS_KEY } from "./voiceNotes/sourcePins";
import { STORES, WEB_SEAL_KEY_ID } from "./voiceNotes/web/idb";
import { unsealVoiceNotesStoreRow } from "./voiceNotes/web/webStore";
import type { WebSealKeyRecord } from "./localFirst/webSeal";
import {
  NO_LOCAL_WORK,
  storedAnswerWork,
  type LocalRecordingWork,
  type OriginMoveEnv,
} from "./originMove";

const VOICE_NOTES_DB = "exo-voice-notes";
const UNKNOWN_WORK: LocalRecordingWork = { ...NO_LOCAL_WORK, saving: Number.POSITIVE_INFINITY };
const NO_ROWS = new Map<string, unknown[]>();

async function openExisting(factory: IDBFactory, name: string): Promise<IDBDatabase | null> {
  if (typeof factory.databases === "function") {
    try {
      const known = await factory.databases();
      if (!known.some((info) => info.name === name)) return null;
    } catch {
      // Fall through to open/onupgradeneeded abort probe when databases() throws.
    }
  }
  return new Promise<IDBDatabase | null>((resolve, reject) => {
    let created = false;
    const open = factory.open(name);
    open.onupgradeneeded = () => {
      created = true;
      open.transaction?.abort();
    };
    open.onsuccess = () => {
      if (created) { open.result.close(); resolve(null); return; }
      open.result.onversionchange = () => open.result.close();
      resolve(open.result);
    };
    open.onerror = (event) => {
      if (created) { event.preventDefault(); resolve(null); return; }
      reject(open.error ?? new Error(`Could not open ${name}`));
    };
  });
}

function readAll<T>(db: IDBDatabase, names: readonly string[]): Promise<Map<string, T[]>> {
  const present = names.filter((name) => db.objectStoreNames.contains(name));
  if (present.length === 0) return Promise.resolve(new Map());
  return new Promise<Map<string, T[]>>((resolve, reject) => {
    const rows = new Map<string, T[]>();
    const tx = db.transaction(present, "readonly");
    for (const name of present) {
      const req = tx.objectStore(name).getAll();
      req.onsuccess = () => rows.set(name, req.result as T[]);
    }
    tx.oncomplete = () => resolve(rows);
    tx.onerror = () => reject(tx.error ?? new Error("Could not read local recordings"));
    tx.onabort = () => reject(tx.error ?? new Error("Local recordings read aborted"));
  });
}

async function readExisting<T>(factory: IDBFactory, name: string, stores: readonly string[]): Promise<Map<string, T[]>> {
  const db = await openExisting(factory, name);
  if (!db) return new Map();
  try {
    return await readAll<T>(db, stores);
  } finally {
    db.close();
  }
}

type VoiceNotesReadableStore =
  | typeof STORES.kv
  | typeof STORES.sessions
  | typeof STORES.quarantine
  | typeof STORES.notes
  | typeof STORES.outbox
  | typeof STORES.transcripts;

async function readExistingVoiceNotes(
  factory: IDBFactory,
  stores: readonly VoiceNotesReadableStore[],
  onUnreadable?: () => void,
): Promise<Map<string, unknown[]>> {
  const db = await openExisting(factory, VOICE_NOTES_DB);
  if (!db) return new Map();
  let sealedSchema: boolean;
  let rawVoice: Map<string, unknown[]>;
  try {
    const hasKeys = db.objectStoreNames.contains(STORES.keys);
    sealedSchema = db.version >= 2 || hasKeys;
    const readStores: readonly string[] = sealedSchema ? [STORES.keys, ...stores] : stores;
    rawVoice = await readAll<unknown>(db, readStores);
  } finally {
    db.close();
  }
  if (!sealedSchema) return rawVoice;
  const sealRow = (rawVoice.get(STORES.keys) ?? []).find(
    (k): k is WebSealKeyRecord => !!k && typeof k === "object" && (k as Partial<WebSealKeyRecord>).id === WEB_SEAL_KEY_ID,
  ) ?? null;
  const voice = new Map<string, unknown[]>();
  for (const storeName of stores) {
    const raws = rawVoice.get(storeName) ?? [];
    const decoded = await Promise.all(raws.map((row) => unsealVoiceNotesStoreRow(sealRow, storeName, row)));
    if (onUnreadable && decoded.includes(null)) onUnreadable();
    voice.set(storeName, decoded.filter((item): item is unknown => item !== null));
  }
  return voice;
}

function parseJson(raw: string | null): unknown {
  try {
    return JSON.parse(raw ?? "null");
  } catch {
    return null;
  }
}

function isUnsavedUpload(job: unknown): boolean {
  if (!job || typeof job !== "object") return false;
  return !("saved" in job && job.saved === true) && !("discarding" in job && job.discarding === true);
}

function privateJobsInFlight(jobs: unknown): string[] {
  if (!jobs || typeof jobs !== "object" || Array.isArray(jobs)) return [];
  return Object.entries(jobs).flatMap(([sourceId, job]: [string, unknown]) => {
    if (!job || typeof job !== "object" || !("attemptId" in job) || typeof job.attemptId !== "string") return [];
    const failure = "failure" in job && typeof job.failure === "string" ? job.failure : null;
    return "held" in job && job.held !== undefined || failure === null || isAutomaticRetryableCode(failure) ? [sourceId] : [];
  });
}

function readLocalStorage(storage: Pick<Storage, "length" | "key" | "getItem">) {
  const notes: { value: unknown; key: string }[] = [];
  const privateJobs: string[] = [];
  let uploads = 0;
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key) continue;
    if (key.startsWith(`${UPLOAD_PENDING_STORAGE_KEY}:`)) {
      if (isUnsavedUpload(parseJson(storage.getItem(key)))) uploads++;
    } else if (key.startsWith(RECORDING_NOTE_LOCAL_PREFIX)) {
      notes.push({ value: parseJson(storage.getItem(key)), key: key.slice(RECORDING_NOTE_LOCAL_PREFIX.length) });
    } else if (key.startsWith(`${VOICE_NOTE_PENDING_JOBS_KEY}:`)) {
      privateJobs.push(...privateJobsInFlight(parseJson(storage.getItem(key))));
    }
  }
  return { notes, privateJobs, uploads };
}

export async function countLocalOnlyRecordingWorkLegacy(env: OriginMoveEnv = {}): Promise<LocalRecordingWork> {
  const factory = env.factory !== undefined ? env.factory : typeof indexedDB === "undefined" ? null : indexedDB;
  try {
    const storage = env.storage !== undefined ? env.storage : globalThis.localStorage ?? null;
    const saving = new Set<string>();
    const keptHere = new Set<string>();
    const [voice, heldRows, notes] = factory
      ? await Promise.all([
        readExistingVoiceNotes(factory,
          [STORES.kv, STORES.sessions, STORES.quarantine, STORES.notes, STORES.outbox, STORES.transcripts]),
        readExistingHeldResults(factory),
        readExisting<unknown>(factory, RECORDING_NOTES_DB, [RECORDING_NOTES_STORE]),
      ])
      : [NO_ROWS, [], NO_ROWS];
    const local = storage ? readLocalStorage(storage) : { notes: [], privateJobs: [], uploads: 0 };

    const recordings = new Map<string, VoiceNoteRecording>();
    const capturing = new Set<string>();
    for (const row of (voice.get(STORES.sessions) ?? []) as { id: string }[]) capturing.add(row.id);
    for (const row of (voice.get(STORES.quarantine) ?? []) as { id: string }[]) capturing.add(row.id);
    for (const id of capturing) saving.add(id);
    for (const entry of (voice.get(STORES.outbox) ?? []) as OutboxEntry[]) {
      const at = entry.entryId.indexOf(":");
      saving.add(at < 0 ? entry.entryId : entry.entryId.slice(0, at));
    }
    for (const note of (voice.get(STORES.notes) ?? []) as VoiceNoteRecording[]) {
      recordings.set(note.id, note);
      if (note.ledger?.audio.state !== "saved" || hasLocalWorkInProgress(note)) saving.add(note.id);
      else if (!hasVerifiedSpaceCopy(note)) keptHere.add(note.id);
    }
    for (const row of (voice.get(STORES.transcripts) ?? []) as { id: string; transcript: LocalTranscript }[]) {
      if (row.transcript.engine === "assemblyai") continue;
      const sync = recordings.get(row.id)?.ledger?.transcriptSync;
      if (sync?.state !== "saved" || sync.rev < row.transcript.rev) saving.add(row.id);
    }
    for (const row of heldRows) {
      saving.add(row.sourceId);
    }
    const storedNotes = (notes.get(RECORDING_NOTES_STORE) ?? []).map((value) => {
      const row = value && typeof value === "object" ? value as { storageId?: unknown; recordingId?: unknown } : {};
      const key = typeof row.storageId === "string" ? row.storageId : typeof row.recordingId === "string" ? row.recordingId : "";
      return { value, key };
    });
    for (const { value, key } of [...storedNotes, ...local.notes]) {
      const note = unsyncedStoredNote(value, key);
      if (note && (note.owner !== undefined || recordings.has(note.recordingId))) saving.add(note.recordingId);
    }
    for (const id of local.privateJobs) saving.add(id);
    const capture = (voice.get(STORES.kv) ?? []).find((row) => row && typeof row === "object" && "key" in row && row.key === "capture");
    const signedIn = capture && typeof capture === "object" && "status" in capture && capture.status === "signed_in"
      && "defaults" in capture && capture.defaults && typeof capture.defaults === "object" && "accountDid" in capture.defaults
      && typeof capture.defaults.accountDid === "string" && capture.defaults.accountDid !== "" ? capture.defaults.accountDid : null;
    for (const id of saving) {
      const owner = recordings.get(id)?.owner;
      if (!capturing.has(id) && recordings.has(id) && (!owner || owner !== signedIn)) {
        saving.delete(id);
        keptHere.add(id);
      } else keptHere.delete(id);
    }
    const localAudio: string[] = [];
    let unclaimed = 0;
    let otherAccount = 0;
    for (const id of keptHere) {
      const owner = recordings.get(id)?.owner;
      if (!owner) unclaimed++;
      else if (owner !== signedIn) otherAccount++;
      else localAudio.push(id);
    }
    localAudio.sort();
    const space = env.space !== undefined ? env.space : currentStorageAccountSpace();
    return {
      saving: saving.size + local.uploads, localAudio, unclaimed, otherAccount, signedIn: signedIn !== null,
      ...(storage ? storedAnswerWork(storage, space) : { heldAnswers: 0, unsentAnswers: 0, postDrafts: 0, otherAccountAnswers: 0 }),
    };
  } catch (error) {
    console.warn("[originMove] Could not check local recordings; staying on this origin", error);
    return UNKNOWN_WORK;
  }
}

export async function readAccountLocalRecordingInventoryLegacy(input: {
  did: string | null;
  factory?: IDBFactory | null;
  storage?: Pick<Storage, "length" | "key" | "getItem"> | null;
}): Promise<{ count: number; ids?: readonly string[]; recordingIds: readonly string[]; uploads: number; uncheckedWork: boolean }> {
  if (!input.did) return { count: 0, ids: [], recordingIds: [], uploads: 0, uncheckedWork: false };
  const normDid = input.did.toLowerCase();
  const sameAccountDid = (value: unknown): boolean => typeof value === "string" && value.toLowerCase() === normDid;
  const factory = input.factory !== undefined ? input.factory : typeof indexedDB === "undefined" ? null : indexedDB;
  const storage = input.storage !== undefined ? input.storage : globalThis.localStorage ?? null;

  let uncheckedWork = false;
  const [voice, notes] = factory
    ? await Promise.all([
      readExistingVoiceNotes(factory,
        [STORES.sessions, STORES.quarantine, STORES.notes, STORES.outbox, STORES.transcripts],
        () => { uncheckedWork = true; }),
      readExisting<unknown>(factory, RECORDING_NOTES_DB, [RECORDING_NOTES_STORE]),
    ])
    : [NO_ROWS, NO_ROWS];

  const ids = new Set<string>();
  const recordingIds: string[] = [];
  const localWork = (id: string, owner: string | null | undefined) => {
    if (owner && !sameAccountDid(owner)) return;
    if (owner) ids.add(id);
    // Don't infer ownership of unclaimed work or count it as an approved recording.
    uncheckedWork = true;
  };
  for (const session of (voice.get(STORES.sessions) ?? []) as { id: string; owner?: string | null }[]) {
    localWork(session.id, session.owner);
  }
  for (const parked of (voice.get(STORES.quarantine) ?? []) as { id: string; session?: { owner?: string | null } }[]) {
    localWork(parked.id, parked.session?.owner);
  }
  for (const entry of (voice.get(STORES.outbox) ?? []) as OutboxEntry[]) {
    if (entry.state === "done") continue;
    const at = entry.entryId.indexOf(":");
    localWork(at < 0 ? entry.entryId : entry.entryId.slice(0, at), entry.did);
  }
  const recordings = (voice.get(STORES.notes) ?? []) as VoiceNoteRecording[];
  const notesById = new Map(recordings.map((note) => [note.id, note]));
  for (const note of recordings) {
    if (!sameAccountDid(note.owner)) {
      if (!note.owner && !hasVerifiedSpaceCopy(note)) uncheckedWork = true;
      continue;
    }
    const spaceCopy = hasVerifiedSpaceCopy(note);
    if (!spaceCopy) {
      recordingIds.push(note.id);
      ids.add(note.id);
    } else if (note.ledger?.audio.state !== "saved" || hasLocalWorkInProgress(note)) {
      localWork(note.id, note.owner);
    }
  }
  for (const row of (voice.get(STORES.transcripts) ?? []) as { id: string; transcript: LocalTranscript }[]) {
    if (row.transcript.engine === "assemblyai") continue;
    const note = notesById.get(row.id);
    if (note?.owner && !sameAccountDid(note.owner)) continue;
    const sync = note?.ledger?.transcriptSync;
    if (sync?.state !== "saved" || sync.rev < row.transcript.rev) localWork(row.id, note?.owner);
  }

  // For sign-out, a malformed note is not evidence that there is no local work.
  // Use the persisted key for ownership before interpreting either storage format.
  const inspectNote = (key: string, raw: unknown, fromLocalStorage = false) => {
    let id = key;
    let owner: string | null | undefined;
    if (key.startsWith("[")) {
      const pair = parseJson(key);
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[1] !== "string" || !pair[1]
        || (pair[0] !== null && (typeof pair[0] !== "string" || !pair[0].trim()))) {
        uncheckedWork = true;
        return;
      }
      [owner, id] = pair;
    } else {
      owner = notesById.get(key)?.owner;
    }
    if (owner && !sameAccountDid(owner)) return;
    const value = fromLocalStorage ? parseJson(typeof raw === "string" ? raw : null) : raw;
    const note = value as { recordingId?: unknown; md?: unknown; revision?: unknown; syncedRevision?: unknown; deleted?: unknown } | null;
    if (!id || !note || typeof note !== "object" || note.recordingId !== id) {
      uncheckedWork = true;
      return;
    }
    if (note.deleted === true) return;
    const { md, revision, syncedRevision } = note;
    if ("deleted" in note || typeof md !== "string" || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0
      || (syncedRevision !== undefined && (typeof syncedRevision !== "number" || !Number.isSafeInteger(syncedRevision)
        || syncedRevision < 0 || syncedRevision > revision))) {
      uncheckedWork = true;
    } else if (md.trim() && syncedRevision !== revision) {
      localWork(id, owner);
    }
  };
  for (const value of notes.get(RECORDING_NOTES_STORE) ?? []) {
    const row = value && typeof value === "object" ? value as { storageId?: unknown; recordingId?: unknown } : {};
    const key = "storageId" in row ? row.storageId : row.recordingId;
    inspectNote(typeof key === "string" ? key : "", value);
  }
  let uploads = 0;
  if (storage) {
    const uploadPrefix = `${UPLOAD_PENDING_STORAGE_KEY}:`;
    const jobsPrefix = `${VOICE_NOTE_PENDING_JOBS_KEY}:`;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key) continue;
      if (key.startsWith(uploadPrefix)) {
        if (sameAccountDid(key.slice(uploadPrefix.length)) && isUnsavedUpload(parseJson(storage.getItem(key)))) uploads++;
      } else if (key.startsWith(RECORDING_NOTE_LOCAL_PREFIX)) {
        inspectNote(key.slice(RECORDING_NOTE_LOCAL_PREFIX.length), storage.getItem(key), true);
      } else if (key.startsWith(jobsPrefix)) {
        if (sameAccountDid(key.slice(jobsPrefix.length))) {
          const raw = storage.getItem(key);
          const jobs = parseJson(raw);
          if (raw !== null && (!jobs || typeof jobs !== "object" || Array.isArray(jobs)
            || Object.values(jobs).some((job) => typeof job?.attemptId !== "string"))) uncheckedWork = true;
          for (const sourceId of privateJobsInFlight(jobs)) localWork(sourceId, input.did);
        }
      }
    }
  }
  return { count: ids.size + uploads, ids: uploads === 0 ? [...ids] : undefined, recordingIds, uploads, uncheckedWork };
}
