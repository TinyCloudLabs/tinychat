import { appPlatform } from "../platform";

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

// Separate from the native beta default. Never offer family consent on a
// development callback, Pages preview, or unreviewed web alias. OpenKey, not
// this UI gate, verifies the OAuth client and the approved membership.
export function voiceprintFamilyEnabled(): boolean {
  if (!voiceprintNamingEnabled() || import.meta.env.VITE_BIOMETRICS_VOICEPRINT_FAMILY !== "true" ||
      typeof location === "undefined") return false;
  const allowed = {
    web: "https://tinycloud.one",
    tauri: "tauri://localhost",
    ios: "capacitor://localhost",
    android: "https://localhost",
  };
  // Custom WebView schemes may serialize location.origin as "null".
  return `${location.protocol}//${location.host}` === allowed[appPlatform()];
}
