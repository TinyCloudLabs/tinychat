export const GET_WHISPER_NO_SETTINGS = "Open Capture settings on the Capture page to get a local model.";
export type SettingsTarget = "models" | "all";

let host: ((target: SettingsTarget) => void) | null = null;
let openState = false;
const openListeners = new Set<() => void>();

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

export function isCaptureSettingsOpen(): boolean {
  return openState;
}

export function subscribeCaptureSettingsOpen(listener: () => void): () => void {
  openListeners.add(listener);
  return () => {
    openListeners.delete(listener);
  };
}

export function setCaptureSettingsOpen(open: boolean): void {
  if (openState === open) return;
  openState = open;
  for (const listener of [...openListeners]) {
    try {
      listener();
    } catch (error) {
      console.error("[openCaptureSettings] A listener failed", error);
    }
  }
}
