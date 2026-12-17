import { countStoredAnswers } from "@/feed/answerOutbox";
import { countPostDrafts } from "@/feed/postAnswers";
import { countLocalOnlyRecordingWork } from "./originMove";
import { countHeldResultsForAccount } from "./voiceNotes/heldResults";
import { nativeVoiceNotesAvailable, VoiceNotes } from "./voiceNotes/nativeVoiceNotes";
import type { IdbEnv } from "./voiceNotes/web/idb";

export interface SignOutUnsentInventory {
  feedAnswers: number;
  postDrafts: number;
  voiceRecordings: number;
  heldTranscripts: number;
  total: number;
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

  let feedAnswers = 0;
  let postDrafts = 0;
  if (storage && input.spaceId) {
    try {
      feedAnswers = countStoredAnswers(storage, undefined, input.spaceId).held;
    } catch { feedAnswers = 0; }
    try {
      postDrafts = countPostDrafts(storage, undefined, input.spaceId);
    } catch { postDrafts = 0; }
  }

  let heldTranscripts = 0;
  if (input.did) {
    heldTranscripts = await countHeldResultsForAccount(input.did, input.env).catch(() => 0);
  }

  let voiceRecordings = 0;
  try {
    if (nativeVoiceNotesAvailable()) {
      const listed = await VoiceNotes.listPending();
      voiceRecordings = listed.recordings.filter((rec) => !rec.owner || rec.owner === input.did).length;
    } else {
      const work = await countLocalOnlyRecordingWork({
        ...(input.env ? { factory: input.env.factory } : {}),
        storage,
        space: input.spaceId,
      });
      if (Number.isFinite(work.saving)) {
        voiceRecordings = Math.max(0, work.saving + work.localAudio.length - heldTranscripts);
      }
    }
  } catch {
    voiceRecordings = 0;
  }

  const total = feedAnswers + postDrafts + voiceRecordings + heldTranscripts;
  return { feedAnswers, postDrafts, voiceRecordings, heldTranscripts, total };
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

export function formatUnsentSummary(inventory: SignOutUnsentInventory): string {
  const parts: string[] = [];
  if (inventory.feedAnswers > 0) parts.push(plural(inventory.feedAnswers, "unsent Feed answer"));
  if (inventory.postDrafts > 0) parts.push(plural(inventory.postDrafts, "post draft"));
  if (inventory.voiceRecordings > 0) parts.push(plural(inventory.voiceRecordings, "voice recording"));
  if (inventory.heldTranscripts > 0) parts.push(plural(inventory.heldTranscripts, "held transcript"));
  if (parts.length === 0) return "No unsent items on this device.";
  if (parts.length === 1) return parts[0]!;
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}
