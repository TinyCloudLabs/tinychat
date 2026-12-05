import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { CONNECTOR_SCHEMA } from "@tinyboilerplate/core";
import { audioManifestKey } from "../audio/audioStore";
import { TRANSCRIPT_TABLE_DDL } from "./voiceNoteRows";
import { voiceNoteAudioKvKey } from "./voiceNoteStore";
import { recoverStaleVoiceNotes, retryStaleVoiceNote, type VoiceNoteRecoverySession } from "./voiceNoteRecovery";
import { PrivateCloudError, type PrivateCloudApi } from "../privateCloud";
import { createVoiceNoteCloud, type VoiceNotePendingStore } from "./voiceNoteTranscription";

const now = Date.parse("2026-12-03T14:00:00.000Z");
function fixture(sources: readonly string[] = ["rec-1"]) {
  const sqlite = new Database(":memory:");
  for (const { sql } of CONNECTOR_SCHEMA) sqlite.exec(sql);
  sqlite.exec(TRANSCRIPT_TABLE_DDL);
  const kv = new Map<string, string>();
  for (const sourceId of sources) {
    const started = new Date(now - 24 * 60 * 60_000).toISOString();
    const metadata = { transcription_outcome: "pending", capture: { version: 2, source: "in_app", options: { transcriber: "private-cloud" } },
      audio: { stored: true }, audio_kv_key: voiceNoteAudioKvKey(sourceId), audio_bytes: 32 };
    sqlite.query(`INSERT INTO connector_meeting (id,source,source_id,started_at,duration_secs,metadata,created_at,updated_at)
      VALUES (?, 'exo-voice-note', ?, ?, 1800, ?, ?, ?)`).run(`vn-${sourceId}`, sourceId, started, JSON.stringify(metadata), started, started);
    kv.set(audioManifestKey(voiceNoteAudioKvKey(sourceId)), JSON.stringify({ v: 1, mimeType: "audio/mpeg", fileName: "audio.mp3", size: 32,
      partSize: 32, sha256: null, createdAt: started, parts: [{ size: 32, etag: null }] }));
  }
  let reads = 0;
  const tcw = { did: "did:test:voice", spaceId: "test-space", sql: { db: () => ({
    query: async (sql: string, params: unknown[] = []) => ({ ok: true, data: { rows: sqlite.query(sql).values(...(params as never[])) } }),
    execute: async (sql: string, params: unknown[] = []) => ({ ok: true, data: { changes: sqlite.query(sql).run(...(params as never[])).changes } }),
  }) }, kv: { get: async (key: string) => { reads++; return kv.has(key)
    ? { ok: true, data: { data: kv.get(key) } } : { ok: false, error: { code: "KV_NOT_FOUND", message: "not found" } }; } } };
  return { tcw: tcw as never, sqlite, reads: () => reads };
}
function session(): VoiceNoteRecoverySession & { ran: string[]; listed: number } {
  const ran: string[] = [];
  return { ran, listed: 0, consented: () => true, hasLocalJob: () => false, findByKey: async () => null,
    listJobs: async function () { this.listed++; return []; },
    run: async (sourceId) => { ran.push(sourceId); return "done"; } };
}
const metadata = (sqlite: Database, sourceId: string): Record<string, unknown> => {
  const row = sqlite.query("SELECT metadata FROM connector_meeting WHERE source_id=?").get(sourceId);
  if (!row || typeof row !== "object" || !("metadata" in row) || typeof row.metadata !== "string") throw new Error("row missing");
  return JSON.parse(row.metadata);
};

test("account change during owner inventory stops claims and submissions", async () => {
  const { tcw, sqlite } = fixture();
  const worker = session();
  let current = true;
  worker.listJobs = async () => { current = false; return []; };
  await recoverStaleVoiceNotes(tcw, worker, now, () => current);
  expect(worker.ran).toEqual([]);
  expect(metadata(sqlite, "rec-1").transcription_recovery_attempt_id).toBeUndefined();
});

test("each new paid create requires a fresh complete owner inventory", async () => {
  const { tcw, sqlite } = fixture(["rec-1", "rec-2"]);
  const worker = session();
  worker.listJobs = async () => { worker.listed++; return worker.listed === 1 ? [] : [{ status: "queued" }]; };
  await recoverStaleVoiceNotes(tcw, worker, now);
  expect(worker.listed).toBe(2);
  expect(worker.ran).toEqual(["rec-1"]);
  expect(metadata(sqlite, "rec-2").transcription_recovery_attempt_id).toBeUndefined();
});

test("non-app capture source is not auto-claimed or downloaded", async () => {
  const { tcw, sqlite, reads } = fixture();
  sqlite.query(`UPDATE connector_meeting SET metadata=json_set(metadata,'$.capture.source','shortcut') WHERE source_id='rec-1'`).run();
  const worker = session();
  await recoverStaleVoiceNotes(tcw, worker, now);
  expect(worker.ran).toEqual([]);
  expect(reads()).toBe(0);
  expect(metadata(sqlite, "rec-1").transcription_recovery_state).toBeUndefined();
});

test("owner scan stops without labeling a claimed note failed on sign-out", async () => {
  const { tcw, sqlite } = fixture(["rec-1", "rec-2"]);
  const worker = session();
  let current = true;
  worker.run = async (sourceId) => { worker.ran.push(sourceId); current = false; return "unknown"; };
  await recoverStaleVoiceNotes(tcw, worker, now, () => current);
  expect(worker.ran).toEqual(["rec-1"]);
  expect(metadata(sqlite, "rec-1").transcription_recovery_state).toBe("active");
  expect(metadata(sqlite, "rec-2").transcription_recovery_attempt_id).toBeUndefined();
});

test("user-initiated retry allows a shortcut note with committed audio", async () => {
  const { tcw, sqlite } = fixture();
  sqlite.query(`UPDATE connector_meeting SET metadata=json_set(metadata,'$.capture.source','shortcut') WHERE source_id='rec-1'`).run();
  const worker = session();
  let manual = false;
  worker.run = async (_sourceId, _attemptId, _jobId, _current, explicit) => { manual = explicit === true; return "done"; };
  expect(await retryStaleVoiceNote(tcw, worker, "rec-1", now)).toBeNull();
  expect(manual).toBe(true);
});

test("a space-fenced key conflict never submits a job under an unclaimed key", async () => {
  const key = crypto.randomUUID();
  let pendingJob: { attemptId: string; transcriptionId: string | null } | null = { attemptId: key, transcriptionId: null };
  const pending: VoiceNotePendingStore = {
    allowKeyRotation: false,
    read: () => pendingJob,
    write: (_id, job) => { pendingJob = job; },
    clear: () => { pendingJob = null; },
    sourceIds: () => pendingJob ? ["rec-1"] : [],
  };
  const attempts: string[] = [];
  const cloud = createVoiceNoteCloud({
    api: { cancel: async () => {}, remove: async () => {} } as unknown as PrivateCloudApi,
    pending, origin: "https://ptx.example",
    newId: () => crypto.randomUUID(),
    create: async (request) => { attempts.push(request.attemptId); throw new PrivateCloudError("idempotency_conflict", "key conflict"); },
    put: async () => { throw new Error("No upload expected"); },
  });
  const error = await cloud.transcribe({
    sourceId: "rec-1",
    capabilities: { max_bytes: 186_000_000, max_duration_seconds: 10_800,
      content_types: ["audio/mpeg"], admission: "open" },
    loadAudio: async () => ({ mimeType: "audio/mpeg", base64: "AQIDBA==" }),
    durationSeconds: 30,
  }, () => {}).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(PrivateCloudError);
  expect(attempts).toEqual([key]);
});
