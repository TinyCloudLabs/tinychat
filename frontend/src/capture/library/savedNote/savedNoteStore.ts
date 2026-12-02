import { currentAccountGeneration } from "@/lib/voiceNotes/accountContext";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import {
  adoptNote,
  assertRecordingNoteAccount,
  loadNote,
  saveNote,
} from "@/lib/voiceNotes/recordingNotes";
import {
  readRecordingNoteFromSpace,
  syncRecordingNote,
} from "@/lib/voiceNotes/voiceNoteStore";

export interface SavedNoteRecord {
  md: string;
  /** ISO time of the last saved edit; null when the note has only been written during recording. */
  savedEditAt: string | null;
}

/** Where a saved recording's note is read and rewritten. The app's is the device's note store plus the space. */
export interface SavedNoteStore {
  /** The note, or null when the recording has none. Rejects when it could not be read. */
  load(id: string): Promise<SavedNoteRecord | null>;
  /** Durable on this device when the promise resolves; `synced` settles when the space has it too, and rejects if it could not. */
  save(
    id: string,
    md: string,
  ): Promise<{ record: SavedNoteRecord; synced: Promise<void> }>;
}

/** The account counter moved while a load was running. Only this error is re-run; an owner mismatch is not. */
class AccountGenerationMoved extends Error {
  constructor() { super("Recording note account changed"); }
}

/**
 * The note of a saved recording: the device's copy first, else the space's (adopted, so the first edit is a revision of
 * it), and every save through the same local-first write the recorder's note uses. `hasSpaceRow` is read when the
 * note is loaded; false keeps the load off the network.
 */
export function spaceSavedNoteStore(tcw: TinyCloudWeb, hasSpaceRow: () => boolean = () => true): SavedNoteStore {
  const generation = currentAccountGeneration();
  const guard = (pinned: number) => async () => {
    if (pinned !== currentAccountGeneration()) throw new AccountGenerationMoved();
    await assertRecordingNoteAccount(tcw.did ?? null);
  };
  /** The guard under `pinned`; a moved counter re-asks once under the current one. Returns the counter that held. */
  const settle = async (pinned: number): Promise<number> => {
    try {
      await guard(pinned)();
      return pinned;
    } catch (error) {
      if (!(error instanceof AccountGenerationMoved)) throw error;
      const current = currentAccountGeneration();
      await guard(current)();
      return current;
    }
  };
  const loadUnder = async (id: string, pinned: number) => {
    const stillCurrent = guard(pinned);
    await stillCurrent();
    let note = await loadNote(id, tcw.did ?? null);
    // A recording with no row in the space has no note there either: its note is the device's, read or not.
    if (!note && hasSpaceRow()) {
      const remote = await readRecordingNoteFromSpace(tcw, id);
      await stillCurrent();
      if (remote) note = await adoptNote(remote, tcw.did ?? null);
    }
    await stillCurrent();
    return note ? { md: note.md, savedEditAt: note.savedEditAt } : null;
  };
  return {
    async load(id) {
      try {
        return await loadUnder(id, generation);
      } catch (error) {
        // The counter moves on every session start (restore, then ready), including for the same account. Re-run
        // once under the current counter: its first step re-asks whether this account is still the active one, so a
        // real account change still rejects and nothing is read for another account.
        if (!(error instanceof AccountGenerationMoved)) throw error;
        return loadUnder(id, currentAccountGeneration());
      }
    },
    async save(id, md) {
      // The guard is re-asked once if the counter moved, before and after the write; the write itself is never
      // repeated, so one save is one revision, and another account's active session rejects ahead of any write.
      const pinned = await settle(generation);
      const note = await saveNote(id, md, { savedEdit: true, owner: tcw.did ?? null });
      await settle(pinned);
      return {
        record: { md: note.md, savedEditAt: note.savedEditAt },
        synced: syncRecordingNote(tcw, id).then(() => undefined),
      };
    },
  };
}

let override: SavedNoteStore | null = null;

/** The screenshot harness has no device note store or space to hold notes; it supplies its own. Never called by the app. */
export function __setSavedNoteStoreForTests(store: SavedNoteStore | null): void {
  override = store;
}

export const savedNoteStoreFor = (tcw: TinyCloudWeb, hasSpaceRow?: () => boolean): SavedNoteStore =>
  override ?? spaceSavedNoteStore(tcw, hasSpaceRow);
