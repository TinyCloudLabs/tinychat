import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { buildPtxUploadOrigin, createPrivateCloudApi, PrivateCloudError } from "@/lib/privateCloud";
import { captureAccountContext, isAccountContextCurrent, isAccountWorkAllowed } from "./accountContext";
import { createHeldResultStore } from "./heldResults";
import { createVoiceNoteCloudForBuild, localStorageVoiceNotePendingStore,
  transcribeVoiceNote, voiceNoteErrorCode, type PendingVoiceNoteJob, type VoiceNotePendingStore,
  type VoiceNoteTranscriber } from "./voiceNoteTranscription";
import type { VoiceNoteRecoverySession } from "./voiceNoteRecovery";
import { loadVoiceNoteAudio } from "./voiceNoteStore";

/** A durable space claim is authoritative; this in-memory store only carries that key through one PTX run. */
function claimedPending(sourceId: string, attemptId: string, transcriptionId: string | null): VoiceNotePendingStore {
  let pending: PendingVoiceNoteJob | null = { attemptId, transcriptionId };
  return {
    allowKeyRotation: false,
    read: (id) => id === sourceId ? pending : null,
    write: (id, value) => {
      if (id !== sourceId) return;
      if (value.attemptId !== attemptId) throw new PrivateCloudError("idempotency_conflict", "The durable recovery claim has a different key");
      pending = value;
    },
    clear: (id) => { if (id === sourceId) pending = null; },
    sourceIds: () => pending ? [sourceId] : [],
  };
}

/** Per-owner session adapter. An unknown PTX result never authorizes a second create. */
export function createVoiceNoteRecoverySession(tcw: TinyCloudWeb, backendUrl: string,
  sessionStore: SessionStore, transcriber: VoiceNoteTranscriber): VoiceNoteRecoverySession {
  const account = captureAccountContext(tcw);
  const api = createPrivateCloudApi(backendUrl, { sessionStore });
  const local = localStorageVoiceNotePendingStore(tcw.did);
  const held = createHeldResultStore(tcw.did);
  return {
    consented: () => buildPtxUploadOrigin() !== null && transcriber.snapshot().consented
      && transcriber.snapshot().availability === "available"
      && transcriber.snapshot().capabilities?.admission === "open",
    hasLocalJob: (sourceId) => {
      const job = transcriber.snapshot().jobs.get(sourceId);
      const pending = local.read(sourceId);
      return (pending !== null && pending.failure === undefined)
        || job?.kind === "active" || job?.kind === "done" || job?.kind === "held";
    },
    listJobs: (limit) => api.list(limit),
    async findByKey(attemptId) {
      try { return await api.byIdempotencyKey(attemptId); }
      catch (error) {
        if (error instanceof PrivateCloudError && error.code === "transcription_not_found") return null;
        throw error;
      }
    },
    async run(sourceId, attemptId, jobId, current, explicit) {
      const allowed = () => isAccountContextCurrent(account, tcw) && isAccountWorkAllowed(tcw)
        && (current?.() ?? true) && transcriber.snapshot().consented;
      if (!allowed()) return "unknown";
      const capabilities = transcriber.snapshot().capabilities;
      if (!capabilities || !transcriber.snapshot().consented) return "busy";
      const cloud = createVoiceNoteCloudForBuild(backendUrl, sessionStore, tcw.did,
        claimedPending(sourceId, attemptId, jobId ?? null));
      if (!cloud) return "busy";
      try {
        // A new paid job uses the verified space copy, not a device-local sidecar.
        const stored = jobId === undefined
          ? await loadVoiceNoteAudio(tcw, sourceId, { maxBytes: capabilities.max_bytes })
          : null;
        if (stored !== null && !stored.ok) return "failed";
        if (!allowed()) return "unknown";
        await transcribeVoiceNote({ tcw, cloud, held, capabilities, sourceId,
          ...(stored?.ok ? { audio: stored.data } : {}),
          ...(explicit ? { explicit: true } : {}),
          account: { did: account.did, generation: account.generation },
          allowed,
          report: () => {} });
        return "done";
      } catch (error) {
        if (voiceNoteErrorCode(error) === "active_transcription_exists") return "busy";
        return "failed";
      }
    },
  };
}
