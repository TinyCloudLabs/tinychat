import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { CONNECTOR_SCHEMA } from "@tinyboilerplate/core";
import { TRANSCRIPT_TABLE_DDL } from "./voiceNoteRows";
import { audioManifestKey } from "../audio/audioStore";
import { voiceNoteAudioKvKey } from "./voiceNoteStore";
import { recoverStaleVoiceNotes, retryStaleVoiceNote, type VoiceNoteRecoverySession } from "./voiceNoteRecovery";

const NOW = Date.parse("2026-12-03T14:00:00.000Z");
function space(startedAt = new Date(NOW - 24 * 60 * 60_000).toISOString()) {
  const sqlite = new Database(":memory:");
  for (const { sql } of CONNECTOR_SCHEMA) sqlite.exec(sql);
  sqlite.exec(TRANSCRIPT_TABLE_DDL);
  sqlite.exec("CREATE UNIQUE INDEX IF NOT EXISTS uq_connector_meeting_voice_note ON connector_meeting(source_id) WHERE source = 'exo-voice-note'");
  const metadata = { transcription_outcome: "pending", capture: { version: 2, source: "in_app", options: { transcriber: "private-cloud" } },
    audio: { stored: true }, audio_kv_key: voiceNoteAudioKvKey("rec-1"), audio_bytes: 32 };
  sqlite.query(`INSERT INTO connector_meeting (id,source,source_id,started_at,duration_secs,metadata,created_at,updated_at)
    VALUES ('vn-rec-1','exo-voice-note','rec-1',?,1800,?,?,?)`).run(startedAt, JSON.stringify(metadata), startedAt, startedAt);
  const manifest = JSON.stringify({ v: 1, mimeType: "audio/mpeg", fileName: "audio.mp3", size: 32, partSize: 32,
    sha256: null, createdAt: startedAt, parts: [{ size: 32, etag: null }] });
  const kv = new Map([[audioManifestKey(voiceNoteAudioKvKey("rec-1")), manifest]]);
  const tcw = { did: "did:test:voice", spaceId: "test-space", sql: { db: () => ({
    query: async (sql: string, params: unknown[] = []) => {
      try { return { ok: true, data: { rows: sqlite.query(sql).values(...(params as never[])) } }; }
      catch (error) { return { ok: false, error: { code: "SQL", message: String(error) } }; }
    },
    execute: async (sql: string, params: unknown[] = []) => {
      try { return { ok: true, data: { changes: sqlite.query(sql).run(...(params as never[])).changes } }; }
      catch (error) { return { ok: false, error: { code: "SQL", message: String(error) } }; }
    },
  }) }, kv: { get: async (key: string) => kv.has(key)
    ? { ok: true, data: { data: kv.get(key) } } : { ok: false, error: { code: "KV_NOT_FOUND", message: "not found" } } } };
  return { tcw: tcw as never, sqlite, kv };
}

function session(run: VoiceNoteRecoverySession["run"] = async () => "failed" as const): VoiceNoteRecoverySession & { creates: string[] } {
  const creates: string[] = [];
  return { creates, consented: () => true, hasLocalJob: () => false, listJobs: async () => [],
    findByKey: async () => null, run: (sourceId, attemptId, jobId) => {
      creates.push(`${sourceId}:${attemptId}:${jobId ?? "new"}`);
      return run(sourceId, attemptId, jobId);
    } };
}

test("owner-session recovery claims a saved note once across concurrent opens and leaves a visible failure on unsuccessful transcription", async () => {
  const { tcw, sqlite } = space();
  const worker = session();
  await Promise.all([recoverStaleVoiceNotes(tcw, worker, NOW), recoverStaleVoiceNotes(tcw, worker, NOW)]);
  expect(worker.creates).toHaveLength(1);
  const row = sqlite.query("SELECT metadata FROM connector_meeting WHERE source_id='rec-1'").get() as { metadata: string };
  const metadata = JSON.parse(row.metadata);
  expect(metadata.transcription_recovery_state).toBe("needs_attention");
  expect(metadata.transcription_recovery_attempt_id).toMatch(/^[a-f0-9-]{36}$/);
  await recoverStaleVoiceNotes(tcw, worker, NOW + 60_000);
  expect(worker.creates).toHaveLength(1);
});

test("a concurrent owner session does not misclassify a freshly claimed job as failed", async () => {
  const { tcw, sqlite } = space();
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const { promise: started, resolve: entered } = Promise.withResolvers<void>();
  const worker = session(async () => { entered(); await held; return "done"; });
  let lookups = 0;
  worker.findByKey = async () => { lookups++; return null; };
  const first = recoverStaleVoiceNotes(tcw, worker, NOW);
  await started;
  await recoverStaleVoiceNotes(tcw, worker, NOW + 1_000);
  const row = sqlite.query("SELECT metadata FROM connector_meeting WHERE source_id='rec-1'").get() as { metadata: string };
  expect(JSON.parse(row.metadata).transcription_recovery_state).toBe("active");
  expect(lookups).toBe(0);
  release();
  await first;
});

test("owner-session recovery does not claim an audio row without a manifest", async () => {
  const { tcw, sqlite, kv } = space();
  kv.clear();
  const worker = session();
  await recoverStaleVoiceNotes(tcw, worker, NOW);
  expect(worker.creates).toHaveLength(0);
  const row = sqlite.query("SELECT metadata FROM connector_meeting WHERE source_id='rec-1'").get() as { metadata: string };
  expect(JSON.parse(row.metadata).transcription_recovery_attempt_id).toBeUndefined();
});

test("an active account job defers automatic recovery without spending the sole attempt", async () => {
  const { tcw, sqlite } = space();
  const worker = session();
  worker.listJobs = async () => [{ status: "queued" } as never];
  await recoverStaleVoiceNotes(tcw, worker, NOW);
  expect(worker.creates).toHaveLength(0);
  const row = sqlite.query("SELECT metadata FROM connector_meeting WHERE source_id='rec-1'").get() as { metadata: string };
  expect(JSON.parse(row.metadata).transcription_recovery_attempt_id).toBeUndefined();
  expect(JSON.parse(row.metadata).transcription_recovery_state).toBe("deferred");
});

test("an active account job does not spend the one automatic attempt across owner sessions", async () => {
  const { tcw, sqlite } = space();
  const worker = session(async () => "busy");
  await recoverStaleVoiceNotes(tcw, worker, NOW);
  const firstRow = sqlite.query("SELECT metadata FROM connector_meeting WHERE source_id='rec-1'").get() as { metadata: string };
  const first = JSON.parse(firstRow.metadata);
  expect(first.transcription_recovery_attempt_id).toBeUndefined();
  expect(first.transcription_recovery_state).toBe("deferred");
  worker.run = async (sourceId, attemptId, jobId) => {
    worker.creates.push(`${sourceId}:${attemptId}:${jobId ?? "new"}`);
    return "failed";
  };
  await recoverStaleVoiceNotes(tcw, worker, NOW + 60_000);
  const nextRow = sqlite.query("SELECT metadata FROM connector_meeting WHERE source_id='rec-1'").get() as { metadata: string };
  const next = JSON.parse(nextRow.metadata);
  expect(worker.creates).toHaveLength(2);
  expect(next.transcription_recovery_state).toBe("needs_attention");
  expect(next.transcription_recovery_attempt_id).toMatch(/^[a-f0-9-]{36}$/);
});

test("notes older than 30 days receive a visible action without any automatic submission", async () => {
  const { tcw, sqlite } = space(new Date(NOW - 31 * 24 * 60 * 60_000).toISOString());
  const worker = session();
  await recoverStaleVoiceNotes(tcw, worker, NOW);
  expect(worker.creates).toHaveLength(0);
  const row = sqlite.query("SELECT metadata FROM connector_meeting WHERE source_id='rec-1'").get() as { metadata: string };
  expect(JSON.parse(row.metadata).transcription_recovery_state).toBe("needs_attention");
});

test("manual Retry rejoins the durable PTX job and never submits a second paid job", async () => {
  const { tcw, sqlite } = space();
  const attempt = "16c1090b-9fd0-4507-8458-451ddc82a509";
  sqlite.query(`UPDATE connector_meeting SET metadata=json_set(metadata,
    '$.transcription_recovery_attempt_id', ?, '$.transcription_recovery_state', 'needs_attention')`).run(attempt);
  const worker = session(async () => "done");
  worker.findByKey = async (attemptId) => attemptId === attempt ? { id: "trn_01J8Z3K4M5N6P7Q8R9S0T1V2W3", status: "completed" } : null;
  worker.listJobs = async () => { throw new Error("Inventory is irrelevant when the job key is known"); };
  expect(await retryStaleVoiceNote(tcw, worker, "rec-1", NOW)).toBeNull();
  expect(worker.creates).toEqual([`rec-1:${attempt}:trn_01J8Z3K4M5N6P7Q8R9S0T1V2W3`]);
});

test("a failed durable-key lookup keeps manual Retry from creating a second job", async () => {
  const { tcw, sqlite } = space();
  sqlite.query(`UPDATE connector_meeting SET metadata=json_set(metadata,
    '$.transcription_recovery_attempt_id', ?, '$.transcription_recovery_state', 'needs_attention')`)
    .run("16c1090b-9fd0-4507-8458-451ddc82a509");
  const worker = session();
  worker.findByKey = async () => { throw new Error("Service unavailable"); };
  expect(await retryStaleVoiceNote(tcw, worker, "rec-1", NOW)).toContain("check");
  expect(worker.creates).toHaveLength(0);
});
