import { __resetCaptureEngineForTests } from "@/lib/voiceNotes/captureEngine";
import { __setVoiceNotesForTests } from "@/lib/voiceNotes/nativeVoiceNotes";

/**
 * Returns the capture state every test file shares to the browser default: no capture engine installed and the
 * native VoiceNotes plugin not forced available. Bun runs every file in one process and these are module state, so a
 * file that makes the app a phone must call this when it is done, and a file that renders the browser's copy calls
 * it ahead of its first render.
 */
export function resetWebCaptureState(): void {
  __setVoiceNotesForTests(null, { available: null });
  __resetCaptureEngineForTests();
}
