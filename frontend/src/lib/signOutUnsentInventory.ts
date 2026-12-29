import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { readUntilCancelled } from "./abortTimeout";
import { countStoredAnswers } from "@/feed/answerOutbox";
import { settleHeldAnswersForSignOut, SIGN_OUT_FLUSH_MS } from "@/feed/feedStore";
import { countPostDrafts } from "@/feed/postAnswers";
import { readAccountLocalRecordingInventory } from "./originMove";
import { runStorageRecoveryWork } from "./storageStatus";
import { captureEngineAvailable, captureEngineSettled } from "./voiceNotes/captureEngine";
import { countHeldResultsForAccount, createHeldResultStore } from "./voiceNotes/heldResults";
import { nativeVoiceNotesAvailable, VoiceNotes } from "./voiceNotes/nativeVoiceNotes";
import { hasVerifiedSpaceCopy } from "./voiceNotes/audioPlaybackCache";
import type { AppPlatform } from "./platform";
import { savePendingRecordings } from "./voiceNotes/recorderSaves";
import { drainHeldVoiceNote } from "./voiceNotes/voiceNoteTranscription";
import type { IdbEnv } from "./voiceNotes/web/idb";
import type { SignOutUnsentInventory } from "./signOutInventorySummary";

export async function collectSignOutUnsentInventory(input: {
  spaceId: string | null;
  did: string | null;
  platform?: AppPlatform;
  signal?: AbortSignal;
  env?: IdbEnv;
  storage?: Pick<Storage, "length" | "key" | "getItem"> | null;
}): Promise<SignOutUnsentInventory> {
  const storage = input.storage !== undefined
    ? input.storage
    : typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;

  let indeterminate = false;
  let feedAnswers = 0;
  let sendableFeedAnswers = 0;
  let postDrafts = 0;
  if (storage && input.spaceId) {
    try {
      const stored = countStoredAnswers(storage, undefined, input.spaceId);
      sendableFeedAnswers = stored.held;
      feedAnswers = stored.held + stored.unsent;
    } catch {
      feedAnswers = 0;
      sendableFeedAnswers = 0;
      indeterminate = true;
    }
    try {
      postDrafts = countPostDrafts(storage, undefined, input.spaceId);
    } catch {
      postDrafts = 0;
      indeterminate = true;
    }
  }

  let heldTranscripts = 0;
  if (input.did) {
    try {
      heldTranscripts = await countHeldResultsForAccount(input.did, input.env, { throwOnError: true });
    } catch {
      heldTranscripts = 0;
      indeterminate = true;
    }
  }

  if (input.signal?.aborted) throw input.signal.reason;
  let voiceRecordings = 0;
  let voiceRecordingIds: readonly string[] | undefined;
  let listedIds: Set<string> | undefined;
  const phone = input.platform === "ios" || input.platform === "android" || nativeVoiceNotesAvailable();
  const engine = phone || Boolean(input.platform && captureEngineAvailable());
  if (engine && input.did) {
    try {
      const listed = await VoiceNotes.listPending();
      const normDid = input.did.toLowerCase();
      if (!phone && listed.recordings.some((rec) => !rec.owner && !hasVerifiedSpaceCopy(rec))) indeterminate = true;
      voiceRecordingIds = listed.recordings.filter((rec) =>
        (rec.owner?.toLowerCase() === normDid || phone && !rec.owner) &&
        (phone ? rec.ledger?.audio.state !== "saved" : !hasVerifiedSpaceCopy(rec)),
      ).map(({ id }) => id);
      voiceRecordings = voiceRecordingIds.length;
      listedIds = new Set(voiceRecordingIds);
      if (voiceRecordingIds.some((id) => !id) || listedIds.size !== voiceRecordings) {
        voiceRecordingIds = undefined;
        indeterminate = true;
      }
    } catch {
      indeterminate = true;
    }
  }
  if (!phone) {
    // The engine supplies audio IDs, not the Markdown, transcript or in-flight work.
    // These can belong to the same recording: never add the two counts together.
    try {
      const local = await readAccountLocalRecordingInventory({
        did: input.did,
        ...(input.env ? { factory: input.env.factory } : {}),
        storage,
      });
      if (!engine) {
        voiceRecordingIds = local.recordingIds;
        voiceRecordings = local.recordingIds.length;
      }
      if (local.uncheckedWork || (engine && local.recordingIds.some((id) => !listedIds?.has(id)))) {
        indeterminate = true;
      }
    } catch {
      indeterminate = true;
    }
  }

  if (input.signal?.aborted) throw input.signal.reason;
  const total = feedAnswers + postDrafts + voiceRecordings + heldTranscripts;
  return {
    feedAnswers,
    sendableFeedAnswers,
    postDrafts,
    voiceRecordings,
    voiceRecordingIds,
    heldTranscripts,
    total,
    ...(indeterminate ? { indeterminate: true } : {}),
  };
}

/**
 * Drain all sendable local queues before sign-out without discarding unsent items if a send fails.
 * Callers inspect the refreshed inventory afterward to confirm whether anything remains.
 */
export async function drainSendableWorkForSignOut(input: {
  tcw: TinyCloudWeb | null;
  did: string | null;
  spaceId: string | null;
  inventory: SignOutUnsentInventory;
  keepRecordings?: boolean;
  signal: AbortSignal;
  onSending: () => void;
}): Promise<{ hadError: boolean }> {
  const { tcw, did, spaceId, inventory, signal } = input;
  if (!tcw) return { hadError: true };
  const full = !inventory.indeterminate;
  let hadError = false;
  // A partial check only sends from queues it found. In particular a known transcript
  // or answer need not wait for an unrelated recording store to become readable.
  const held = did && (full || inventory.heldTranscripts > 0) ? createHeldResultStore(did) : null;
  const [items, canSaveRecordings] = await readUntilCancelled(signal, () => Promise.all([
    held?.listHeld().catch(() => { hadError = true; return []; }) ?? [],
    !input.keepRecordings && (full || inventory.voiceRecordings > 0)
      ? captureEngineSettled().then(captureEngineAvailable, () => { hadError = true; return false; })
      : false,
  ]));
  if (signal.aborted) throw signal.reason;
  // The actual writes must settle; only the preparation above is cancellable.
  input.onSending();
  if (spaceId && (full || (inventory.sendableFeedAnswers ?? inventory.feedAnswers) > 0)) {
    try {
      await settleHeldAnswersForSignOut(tcw, SIGN_OUT_FLUSH_MS, { keepUnsent: true });
    } catch {
      hadError = true;
    }
  }
  if (held) {
    for (const item of items) {
      if (signal.aborted) throw signal.reason;
      try {
        const outcome = await drainHeldVoiceNote(tcw, held, item.sourceId, () => !signal.aborted);
        if (outcome === "conflict" || outcome === "lock_busy") hadError = true;
      } catch {
        hadError = true;
      }
    }
  }
  if (signal.aborted) throw signal.reason;
  if (canSaveRecordings) {
    try {
      const result = await savePendingRecordings(tcw);
      hadError ||= result.lastError !== null;
    } catch {
      hadError = true;
    }
  }
  if (full && !signal.aborted) {
    try {
      await runStorageRecoveryWork();
    } catch {
      hadError = true;
    }
  }
  return { hadError };
}
