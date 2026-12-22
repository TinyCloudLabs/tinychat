export const GET_WHISPER_NO_SETTINGS = "Open Capture settings on the Capture page to get a local model.";
export type SettingsTarget = "models" | "all";

let host: ((target: SettingsTarget) => void) | null = null;

/** Only the shell dialog can accept requests. A mounted gear may be hidden or behind a modal. */
export function onOpenCaptureSettings(open: (target: SettingsTarget) => void): () => void {
  host = open;
  return () => { if (host === open) host = null; };
}

export function openCaptureSettings(target: SettingsTarget = "models"): boolean {
  if (!host) return false;
  host(target);
  return true;
}
