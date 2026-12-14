import { invoke } from "@tauri-apps/api/core";

export async function authorizeVoiceprintDesktop(url: string, state: string): Promise<string> {
  try {
    return await invoke<string>("voiceprint_oauth_authorize", { url, state });
  } catch {
    throw new Error("OpenKey authorization did not complete. Please try again.");
  }
}
