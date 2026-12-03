import { describe, expect, test } from "bun:test";
import type { VoiceNoteTranscriptionProps } from "@/capture/recorder/transcriptionProps";
import { notePipeline } from "./notePipeline";
import { buildNotePipelineInput, runPipelineAction, transcriptRetryTarget, type NotePipelineFacts, type PipelineActionEnv } from "./useNotePipeline";
import { Database } from "bun:sqlite";
import { CONNECTOR_SCHEMA } from "@tinyboilerplate/core";
import { audioManifestKey } from "../audio/audioStore";
import { TRANSCRIPT_TABLE_DDL } from "./voiceNoteRows";
import { voiceNoteAudioKvKey } from "./voiceNoteStore";
import { retryStaleVoiceNote, type VoiceNoteRecoverySession } from "./voiceNoteRecovery";

const id = "saved-note";
const attemptId = crypto.randomUUID();

function retryEnv(marker: "needs_attention" | "deferred" | null, provider: "assemblyai" | "private-cloud", calls: string[]): PipelineActionEnv {
  const rowMetadata = {
    audio_stored: 1,
    audio_kv_key: `audio/${id}`,
    transcription_outcome: "failed",
    transcription_recovery_attempt_id: attemptId,
    ...(marker === null ? {} : { transcription_recovery_state: marker }),
  };
  const facts: NotePipelineFacts = {
    id, device: "phone", online: true, saved: true, rowMetadata, localNote: null,
    native: { transcriber: provider, stt: null, transcriptSync: null, transcriptOutcome: null },
    capture: { finalizing: false, issue: null }, pending: null, lane: { busy: false, depth: 0 },
    onDeviceStatus: null, transcriptSync: null, cloudJob: null,
    noteSync: { syncing: false, failed: false, skip: null, syncedAt: null, attempting: false },
  };
  const input = buildNotePipelineInput(facts);
  const transcription = {
    availability: "available", consented: true, maxSeconds: 1, maxBytes: 1, jobs: new Map(),
    onTranscribe: () => { calls.push("ordinary hosted create"); },
    onTranscribePrivately: () => { calls.push("ordinary private create"); return null; },
    onRetryStoredNote: async (sourceId: string) => {
      expect(sourceId).toBe(id);
      // The recovery implementation uses the persisted key to rejoin the claimed PTX job.
      expect(rowMetadata.transcription_recovery_attempt_id).toBe(attemptId);
      calls.push("rejoin by key");
      return null;
    },
    onConsent: () => {}, onTurnOff: () => {}, onRecheck: () => {},
  } as VoiceNoteTranscriptionProps;
  return {
    id, tcw: null, pipeline: notePipeline(input), input, native: facts.native,
    transcription, latestTranscription: () => transcription, saveNow: () => {}, signIn: null,
    reread: () => {}, recoveryAttemptId: attemptId,
  };
}

describe("saved-audio recovery action", () => {
  for (const marker of ["needs_attention", "deferred"] as const) {
    for (const provider of ["assemblyai", "private-cloud"] as const) {
      test(`${marker} ${provider} transcript retry rejoins the claimed job without an ordinary create`, async () => {
        const calls: string[] = [];
        const env = retryEnv(marker, provider, calls);
        expect(env.pipeline.current).toBe("transcript");
        expect(transcriptRetryTarget(env.input)).toBe("private-cloud");
        expect(await runPipelineAction("retry", env)).toBeNull();
        expect(calls).toEqual(["rejoin by key"]);
      });
    }
  }
  test("a durable claim routes transcript retry to recovery even without a state marker", async () => {
    const calls: string[] = [];
    const env = retryEnv(null, "assemblyai", calls);
    env.pipeline = { ...env.pipeline, current: "transcript" };
    expect(await runPipelineAction("retry", env)).toBeNull();
    expect(calls).toEqual(["rejoin by key"]);
  });
});

test("activity and stepper Retry rejoin a claimed PTX job without an ordinary create", async () => {
  const sqlite = new Database(":memory:");
  for (const { sql } of CONNECTOR_SCHEMA) sqlite.exec(sql);
  sqlite.exec(TRANSCRIPT_TABLE_DDL);
  const started = "2026-12-01T10:00:00.000Z";
  sqlite.query(`INSERT INTO connector_meeting
    (id,source,source_id,started_at,duration_secs,metadata,created_at,updated_at)
    VALUES ('vn-saved-note','exo-voice-note',?,?,1800,?,?,?)`).run(id, started, JSON.stringify({
      transcription_outcome: "pending", transcription_recovery_attempt_id: attemptId, transcription_recovery_state: "needs_attention",
      capture: { version: 2, source: "in_app", options: { transcriber: "private-cloud" } },
      audio: { stored: true }, audio_kv_key: voiceNoteAudioKvKey(id), audio_bytes: 32,
    }), started, started);
  const manifest = JSON.stringify({ v: 1, mimeType: "audio/mpeg", fileName: "audio.mp3", size: 32,
    partSize: 32, sha256: null, createdAt: started, parts: [{ size: 32, etag: null }] });
  const tcw = { did: "did:test:voice", spaceId: "test-space", sql: { db: () => ({
    query: async (sql: string, params: unknown[] = []) => ({ ok: true, data: { rows: sqlite.query(sql).values(...(params as never[])) } }),
    execute: async (sql: string, params: unknown[] = []) => ({ ok: true, data: { changes: sqlite.query(sql).run(...(params as never[])).changes } }),
  }) }, kv: { get: async (key: string) => key === audioManifestKey(voiceNoteAudioKvKey(id))
    ? { ok: true, data: { data: manifest } } : { ok: false, error: { code: "KV_NOT_FOUND", message: "not found" } } } } as never;
  const calls: string[] = [];
  const worker: VoiceNoteRecoverySession = {
    consented: () => true, hasLocalJob: () => false,
    listJobs: async () => { throw new Error("A known PTX job never needs an inventory"); },
    findByKey: async (key) => {
      expect(key).toBe(attemptId);
      return { id: "trn_01J8Z3K4M5N6P7Q8R9S0T1V2W3", status: "completed" };
    },
    run: async (_sourceId, key, jobId) => {
      calls.push(`${key}:${jobId}`);
      return "done";
    },
  };
  const env = retryEnv("needs_attention", "private-cloud", calls);
  env.transcription!.onRetryStoredNote = (sourceId) => retryStaleVoiceNote(tcw, worker, sourceId);
  expect(await runPipelineAction("retry", env)).toBeNull();
  expect(calls).toEqual([`${attemptId}:trn_01J8Z3K4M5N6P7Q8R9S0T1V2W3`]);
});
