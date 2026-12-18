import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { countStoredAnswers } from "@/feed/answerOutbox";
import { settleHeldAnswersForSignOut, SIGN_OUT_FLUSH_MS } from "@/feed/feedStore";
import { countPostDrafts } from "@/feed/postAnswers";
import { countAccountLocalVoiceRecordings } from "./originMove";
import { runStorageRecoveryWork } from "./storageStatus";
import { captureEngineAvailable, captureEngineSettled } from "./voiceNotes/captureEngine";
import { countHeldResultsForAccount, createHeldResultStore } from "./voiceNotes/heldResults";
import { nativeVoiceNotesAvailable, VoiceNotes } from "./voiceNotes/nativeVoiceNotes";
import { savePendingRecordings } from "./voiceNotes/recorderSaves";
import { drainHeldVoiceNote } from "./voiceNotes/voiceNoteTranscription";
import type { IdbEnv } from "./voiceNotes/web/idb";

export interface SignOutUnsentInventory {
  feedAnswers: number;
  sendableFeedAnswers?: number;
  postDrafts: number;
  voiceRecordings: number;
  heldTranscripts: number;
  total: number;
  indeterminate?: boolean;
}

export function sendableSignOutWorkCount(inventory: SignOutUnsentInventory | null): number {
  if (!inventory) return 0;
  const sendableFeed = inventory.sendableFeedAnswers ?? inventory.feedAnswers;
  return sendableFeed + inventory.voiceRecordings + inventory.heldTranscripts;
}

export async function collectSignOutUnsentInventory(input: {
  spaceId: string | null;
  did: string | null;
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

  let voiceRecordings = 0;
  try {
    if (nativeVoiceNotesAvailable()) {
      const listed = await VoiceNotes.listPending();
      const normDid = input.did ? input.did.toLowerCase() : null;
      voiceRecordings = listed.recordings.filter(
        (rec) => !rec.owner || (normDid !== null && rec.owner.toLowerCase() === normDid),
      ).length;
    } else {
      const count = await countAccountLocalVoiceRecordings({
        did: input.did,
        ...(input.env ? { factory: input.env.factory } : {}),
        storage,
      });
      if (Number.isFinite(count)) {
        voiceRecordings = count;
      } else {
        indeterminate = true;
      }
    }
  } catch {
    voiceRecordings = 0;
    indeterminate = true;
  }

  const total = feedAnswers + postDrafts + voiceRecordings + heldTranscripts;
  return {
    feedAnswers,
    sendableFeedAnswers,
    postDrafts,
    voiceRecordings,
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
}): Promise<{ hadError: boolean }> {
  let hadError = false;
  try {
    await runStorageRecoveryWork();
  } catch {
    hadError = true;
  }
  if (input.tcw && input.spaceId) {
    try {
      await settleHeldAnswersForSignOut(input.tcw, SIGN_OUT_FLUSH_MS, { keepUnsent: true });
    } catch {
      hadError = true;
    }
  }
  if (input.tcw) {
    try {
      await captureEngineSettled();
      if (captureEngineAvailable()) {
        await savePendingRecordings(input.tcw);
      }
    } catch {
      hadError = true;
    }
  }
  if (input.tcw && input.did) {
    try {
      const held = createHeldResultStore(input.did);
      const items = await held.listHeld();
      for (const item of items) {
        try {
          const outcome = await drainHeldVoiceNote(input.tcw, held, item.sourceId, () => true);
          if (outcome === "conflict" || outcome === "lock_busy") hadError = true;
        } catch {
          hadError = true;
        }
      }
    } catch {
      hadError = true;
    }
  }
  return { hadError };
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

export function formatUnsentSummary(inventory: SignOutUnsentInventory): string {
  const parts: string[] = [];
  if (inventory.feedAnswers > 0) parts.push(plural(inventory.feedAnswers, "unsent Feed answer"));
  if (inventory.postDrafts > 0) parts.push(plural(inventory.postDrafts, "post draft"));
  if (inventory.voiceRecordings > 0) parts.push(plural(inventory.voiceRecordings, "voice recording"));
  if (inventory.heldTranscripts > 0) parts.push(plural(inventory.heldTranscripts, "unsaved transcript"));
  if (parts.length === 0) return "No unsent items on this device.";
  if (parts.length === 1) return parts[0]!;
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}
