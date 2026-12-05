import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { getAudioManifest, type StoredAudioManifest } from "@/lib/audio/audioStore";
import { logPipelineCount } from "@/lib/debugLog";
import { captureEvents } from "@/capture/captureEvents";
import { RECOVERY_JOB_LIST_LIMIT } from "@/lib/privateCloud";
import { voiceNoteAudioKvKey } from "./voiceNoteStore";
import { ensureVoiceNoteIdentity, execute, query } from "./voiceNoteRows";
import { captureAccountContext, isAccountContextCurrent, isAccountWorkAllowed, StaleAccountContext } from "./accountContext";

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;
const UPLOAD_DEADLINE_MS = 2 * HOUR_MS;
const STALE_MARGIN_MS = 30 * 60_000;

/** Age measured from the end of the recording, once the upload window and margin have passed. */
export function staleRecoveryAge(startedAt: string, durationSeconds: number, now: number): number | "manual" | null {
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started) || !Number.isFinite(durationSeconds) || durationSeconds < 0) return null;
  const ended = started + durationSeconds * 1_000;
  if (ended > now || now - ended < Math.max(UPLOAD_DEADLINE_MS, durationSeconds * 1_000) + STALE_MARGIN_MS) return null;
  return now - started > 30 * DAY_MS ? "manual" : now - ended;
}

/** PTX lists newest-first with a hard 50-row limit and no cursor; a full page is not proof of completeness. */
export function canCreateWithCompleteInventory(jobs: readonly { status: string; retention?: { transcript_expires_at?: string | null } }[], limit: number, now: number): boolean {
  if (jobs.length >= limit) return false;
  return jobs.every((job) => {
    if (job.status === "failed" || job.status === "cancelled") return true;
    if (job.status !== "completed") return false;
    const expires = job.retention?.transcript_expires_at;
    return typeof expires === "string" && Number.isFinite(Date.parse(expires)) && Date.parse(expires) < now;
  });
}

export type RecoveryResult = "done" | "failed" | "busy" | "unknown";
export interface VoiceNoteRecoverySession {
  consented(): boolean;
  hasLocalJob(sourceId: string): boolean;
  listJobs(limit: number): Promise<readonly { status: string; retention?: { transcript_expires_at?: string | null } }[]>;
  findByKey(attemptId: string): Promise<{ id: string; status: string } | null>;
  run(sourceId: string, attemptId: string, jobId?: string, current?: () => boolean, explicit?: boolean): Promise<RecoveryResult>;
}

/** Called once per owner session; all scans and writes remain in that owner's applications space. */
export async function recoverStaleVoiceNotes(tcw: TinyCloudWeb, session: VoiceNoteRecoverySession,
  now = Date.now(), current: () => boolean = () => true): Promise<void> {
  const account = captureAccountContext(tcw);
  const active = () => current() && isAccountContextCurrent(account, tcw) && isAccountWorkAllowed(tcw);
  const checkpoint = () => { if (!active()) throw new StaleAccountContext(); };
  if (!active()) return;
  const identity = await ensureVoiceNoteIdentity(tcw);
  if (identity.status !== "established" || !active()) return;
  const rows = await query(tcw, `SELECT m.source_id, m.started_at, m.duration_secs, m.metadata
    FROM connector_meeting m WHERE m.source = 'exo-voice-note'
      AND COALESCE(json_extract(m.metadata, '$.transcription_outcome'), 'pending') IN ('pending','failed')
      AND json_extract(m.metadata, '$.audio.stored') = 1
      AND typeof(json_extract(m.metadata, '$.audio_kv_key')) = 'text'
      AND json_extract(m.metadata, '$.capture.options.transcriber') = 'private-cloud'
      AND json_extract(m.metadata, '$.capture.source') = 'in_app'
      AND NOT EXISTS (SELECT 1 FROM voice_note_transcript t WHERE t.source_id = m.source_id
        AND t.outcome IN ('transcribed','no_speech'))`, [], checkpoint);
  const counts = [0, 0, 0];
  let admitted = 0;
  for (const [rawId, rawStarted, rawDuration, rawMetadata] of rows) {
    if (!active()) break;
    if (typeof rawId !== "string" || typeof rawStarted !== "string" || typeof rawDuration !== "number") continue;
    let metadata: Record<string, unknown>;
    try { metadata = typeof rawMetadata === "string" ? JSON.parse(rawMetadata) : rawMetadata; }
    catch { continue; }
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) continue;
    const age = staleRecoveryAge(rawStarted, rawDuration, now);
    if (age === null) continue;
    const ended = Date.parse(rawStarted) + rawDuration * 1_000;
    const elapsed = now - ended;
    if (elapsed >= 4 * HOUR_MS) counts[elapsed < DAY_MS ? 0 : elapsed < 7 * DAY_MS ? 1 : 2]!++;
    const sourceId = rawId;
    const base = metadata.audio_kv_key;
    if (base !== voiceNoteAudioKvKey(sourceId)) continue;
    let manifest: StoredAudioManifest | null;
    try { manifest = await getAudioManifest(tcw.kv, base); }
    catch { continue; }
    if (!active()) break;
    if (manifest === null || manifest.size !== metadata.audio_bytes) continue;
    if (session.hasLocalJob(sourceId)) continue;
    const existing = metadata.transcription_recovery_attempt_id;
    const activeAt = typeof metadata.transcription_recovery_at === "string"
      ? Date.parse(metadata.transcription_recovery_at) : NaN;
    if (metadata.transcription_recovery_state === "active" && Number.isFinite(activeAt)
      && activeAt <= now && now - activeAt < 4 * HOUR_MS) continue;
    if (age === "manual") {
      await markAttention(tcw, sourceId, typeof existing === "string" ? existing : null, now, checkpoint);
      continue;
    }
    if (metadata.transcription_recovery_state === "needs_attention") continue;
    if (admitted >= 5 || !session.consented()) {
      await markDeferred(tcw, sourceId, typeof existing === "string" ? existing : null, now, false, checkpoint);
      continue;
    }
    let attemptId: string;
    let jobId: string | undefined;
    if (typeof existing === "string") {
      if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(existing)) {
        await markAttention(tcw, sourceId, null, now, checkpoint);
        continue;
      }
      attemptId = existing;
      try {
        const job = await session.findByKey(attemptId);
        if (!active()) break;
        if (job === null || job.status === "failed" || job.status === "cancelled") {
          await markAttention(tcw, sourceId, attemptId, now, checkpoint);
          continue;
        }
        if (!["awaiting_upload", "queued", "processing", "completed"].includes(job.status)) {
          await markAttention(tcw, sourceId, attemptId, now, checkpoint);
          continue;
        }
        jobId = job.id;
      } catch {
        if (!active()) break;
        // A lost lookup cannot authorize another paid create.
        await markAttention(tcw, sourceId, attemptId, now, checkpoint);
        continue;
      }
    } else {
      // A full PTX page is not a complete account inventory. Fail closed without a durable claim.
      let safe: boolean;
      try {
        const jobs = await session.listJobs(RECOVERY_JOB_LIST_LIMIT);
        if (!active()) break;
        safe = canCreateWithCompleteInventory(jobs, RECOVERY_JOB_LIST_LIMIT, now);
      } catch { if (!active()) break; safe = false; }
      if (!safe) {
        await markDeferred(tcw, sourceId, null, now, false, checkpoint);
        continue;
      }
      attemptId = crypto.randomUUID();
      const claimed = await execute(tcw, `UPDATE connector_meeting SET
        metadata = json_set(metadata, '$.transcription_recovery_attempt_id', ?,
          '$.transcription_recovery_at', ?, '$.transcription_recovery_state', 'active'),
        updated_at = ?
        WHERE source = 'exo-voice-note' AND source_id = ?
          AND json_extract(metadata, '$.transcription_recovery_attempt_id') IS NULL
          AND COALESCE(json_extract(metadata, '$.transcription_outcome'), 'pending') IN ('pending','failed')
          AND json_extract(metadata, '$.audio.stored') = 1
          AND json_extract(metadata, '$.audio_kv_key') = ?
          AND NOT EXISTS (SELECT 1 FROM voice_note_transcript t WHERE t.source_id = connector_meeting.source_id
            AND t.outcome IN ('transcribed','no_speech'))`,
      [attemptId, new Date(now).toISOString(), new Date(now).toISOString(), sourceId, base], checkpoint);
      if (claimed !== 1) continue;
    }
    admitted++;
    let result: RecoveryResult;
    try { result = await session.run(sourceId, attemptId, jobId, active); }
    catch { result = "unknown"; }
    if (!active()) break;
    if (result === "busy") {
      await markDeferred(tcw, sourceId, attemptId, now, jobId === undefined, checkpoint);
    } else if (result !== "done") {
      await markAttention(tcw, sourceId, attemptId, now, checkpoint);
    }
  }
  for (const [index, count] of counts.entries()) {
    if (count > 0) logPipelineCount("voice_note_transcript_overdue",
      ["4h_to_24h", "1d_to_7d", "7d_plus"][index]!, count);
  }
}

/** Deferrals remain eligible on the next open; the visible warning never consumes the paid attempt. */
async function markDeferred(tcw: TinyCloudWeb, sourceId: string, attemptId: string | null, now: number,
  release = false, checkpoint: () => void = () => {}): Promise<void> {
  const changed = await execute(tcw, `UPDATE connector_meeting SET
    metadata = json_set(CASE WHEN ? THEN
      json_remove(metadata, '$.transcription_recovery_attempt_id', '$.transcription_recovery_at')
      ELSE metadata END, '$.transcription_recovery_state', 'deferred'),
    updated_at = ?
    WHERE source = 'exo-voice-note' AND source_id = ?
      AND (? IS NULL OR json_extract(metadata, '$.transcription_recovery_attempt_id') = ?)
      AND (? OR COALESCE(json_extract(metadata, '$.transcription_recovery_state'), '') <> 'deferred')
      AND COALESCE(json_extract(metadata, '$.transcription_outcome'), 'pending') IN ('pending','failed')
      AND NOT EXISTS (SELECT 1 FROM voice_note_transcript t WHERE t.source_id = connector_meeting.source_id
        AND t.outcome IN ('transcribed','no_speech'))`,
  [release ? 1 : 0, new Date(now).toISOString(), sourceId, attemptId, attemptId, release ? 1 : 0], checkpoint);
  if (changed > 0) captureEvents.emit("library-changed", { source: "exo-voice-note", sourceId });
}

async function markAttention(tcw: TinyCloudWeb, sourceId: string, attemptId: string | null, now: number,
  checkpoint: () => void = () => {}): Promise<void> {
  const changed = await execute(tcw, `UPDATE connector_meeting SET
    metadata = json_set(COALESCE(metadata,'{}'), '$.transcription_recovery_state', 'needs_attention'),
    updated_at = ?
    WHERE source = 'exo-voice-note' AND source_id = ?
      AND COALESCE(json_extract(metadata, '$.transcription_outcome'), 'pending') IN ('pending','failed')
      AND COALESCE(json_extract(metadata, '$.transcription_recovery_state'), '') <> 'needs_attention'
      AND (? IS NULL OR json_extract(metadata, '$.transcription_recovery_attempt_id') = ?)
      AND NOT EXISTS (SELECT 1 FROM voice_note_transcript t WHERE t.source_id = connector_meeting.source_id
        AND t.outcome IN ('transcribed','no_speech'))`,
  [new Date(now).toISOString(), sourceId, attemptId, attemptId], checkpoint);
  if (changed > 0) captureEvents.emit("library-changed", { source: "exo-voice-note", sourceId });
}

/** Manual Retry uses the durable key first; a new paid create requires a complete safe owner inventory. */
export async function retryStaleVoiceNote(tcw: TinyCloudWeb, session: VoiceNoteRecoverySession,
  sourceId: string, now = Date.now()): Promise<string | null> {
  const account = captureAccountContext(tcw);
  const active = () => isAccountContextCurrent(account, tcw) && isAccountWorkAllowed(tcw);
  const checkpoint = () => { if (!active()) throw new StaleAccountContext(); };
  if (!active()) return "The account changed. Open this note in its account.";
  const identity = await ensureVoiceNoteIdentity(tcw);
  if (identity.status !== "established" || !active()) return "Couldn't check this note's transcript.";
  const rows = await query(tcw, `SELECT m.metadata FROM connector_meeting m
    WHERE m.source = 'exo-voice-note' AND m.source_id = ?
      AND COALESCE(json_extract(m.metadata, '$.transcription_outcome'), 'pending') IN ('pending','failed')
      AND json_extract(m.metadata, '$.audio.stored') = 1
      AND json_extract(m.metadata, '$.capture.options.transcriber') = 'private-cloud'
      AND NOT EXISTS (SELECT 1 FROM voice_note_transcript t WHERE t.source_id = m.source_id
        AND t.outcome IN ('transcribed','no_speech'))`, [sourceId], checkpoint);
  if (rows.length !== 1) return "This note is not eligible for private transcription.";
  let metadata: Record<string, unknown>;
  try { metadata = typeof rows[0]![0] === "string" ? JSON.parse(rows[0]![0] as string) : rows[0]![0] as Record<string, unknown>; }
  catch { return "Couldn't check this note's audio."; }
  const base = metadata.audio_kv_key;
  if (base !== voiceNoteAudioKvKey(sourceId)) return "Couldn't check this note's audio.";
  try {
    const manifest = await getAudioManifest(tcw.kv, base);
    if (!manifest || manifest.size !== metadata.audio_bytes) return "Couldn't check this note's audio.";
  } catch { return "Couldn't check this note's audio."; }
  if (!active()) return "The account changed. Open this note in its account.";
  if (!session.consented()) return "Private transcription is not available or enabled.";
  if (session.hasLocalJob(sourceId)) return "A transcription on this device needs to finish first.";
  const previous = typeof metadata.transcription_recovery_attempt_id === "string"
    ? metadata.transcription_recovery_attempt_id : null;
  let knownId: string | undefined;
  if (previous !== null) {
    try {
      const job = await session.findByKey(previous);
      if (!active()) return "The account changed. Open this note in its account.";
      if (job && ["awaiting_upload", "queued", "processing", "completed"].includes(job.status)) knownId = job.id;
      else if (job && job.status !== "failed" && job.status !== "cancelled")
        return "Couldn't check the current transcription job.";
    } catch { return active() ? "Couldn't check the current transcription job." : "The account changed. Open this note in its account."; }
  }
  let attemptId = previous;
  if (knownId === undefined) {
    let jobs: Awaited<ReturnType<VoiceNoteRecoverySession["listJobs"]>>;
    try { jobs = await session.listJobs(RECOVERY_JOB_LIST_LIMIT); }
    catch { return active() ? "Couldn't check for another transcription job." : "The account changed. Open this note in its account."; }
    if (!active()) return "The account changed. Open this note in its account.";
    if (!canCreateWithCompleteInventory(jobs, RECOVERY_JOB_LIST_LIMIT, now))
      return "Another transcription may be in progress. Try later.";
    attemptId = crypto.randomUUID();
  }
  const changed = await execute(tcw, `UPDATE connector_meeting SET
    metadata = json_set(metadata, '$.transcription_recovery_attempt_id', ?,
      '$.transcription_recovery_at', ?, '$.transcription_recovery_state', 'active'),
    updated_at = ?
    WHERE source = 'exo-voice-note' AND source_id = ?
      AND COALESCE(json_extract(metadata, '$.transcription_recovery_attempt_id'), '') = COALESCE(?, '')
      AND COALESCE(json_extract(metadata, '$.transcription_recovery_state'), '') <> 'active'
      AND COALESCE(json_extract(metadata, '$.transcription_outcome'), 'pending') IN ('pending','failed')
      AND NOT EXISTS (SELECT 1 FROM voice_note_transcript t WHERE t.source_id = connector_meeting.source_id
        AND t.outcome IN ('transcribed','no_speech'))`,
  [attemptId, new Date(now).toISOString(), new Date(now).toISOString(), sourceId, previous], checkpoint);
  if (changed !== 1) return "This note is being transcribed on another device.";
  captureEvents.emit("library-changed", { source: "exo-voice-note", sourceId });
  let result: RecoveryResult;
  try { result = await session.run(sourceId, attemptId!, knownId, active, true); }
  catch { result = "unknown"; }
  if (!active()) return "The account changed. Open this note in its account.";
  if (result === "busy") await markDeferred(tcw, sourceId, attemptId, now, knownId === undefined, checkpoint);
  else if (result !== "done") await markAttention(tcw, sourceId, attemptId, now, checkpoint);
  return result === "done" ? null : result === "busy"
    ? "Another transcription is in progress. Try later."
    : "Private transcription did not finish. The audio is saved.";
}
