// Build-time opt-in for Track 1 voiceprint speaker matching in the naming cascade.
// Off by default until Track 1 launch gates (TC-4612) clear; while off, the naming
// pipeline behaves identically to Kimi + Calendar alone.

/** Exact-match "true", matching the contract of VITE_SPEAKER_NAME_SUGGESTIONS and VITE_CALENDAR_LINKING. */
export function voiceprintNamingEnabled(): boolean {
  try {
    return import.meta.env.VITE_BIOMETRICS_VOICEPRINTS === "true";
  } catch {
    return false;
  }
}
