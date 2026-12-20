import { whenVoiceNoteSavesIdle } from "../lib/voiceNotes/recorderSaves";

let recovery: (() => Promise<void>) | null = null;

/** Keep the mounted saver available to renewal without remounting the view. */
export function registerPendingVoiceNotesRecovery(run: () => Promise<void>): () => void {
  recovery = run;
  return () => { if (recovery === run) recovery = null; };
}

/** A forced native session swap can abort a save without remounting this component. */
export function schedulePendingVoiceNotesRecovery(): void {
  void whenVoiceNoteSavesIdle().then(() => recovery?.());
}
