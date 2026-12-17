import { appPlatform } from "../platform";

const WEB_ORIGIN = "https://tinycloud.one";

/** Exact-match "true", matching the contract of VITE_SPEAKER_NAME_SUGGESTIONS and VITE_CALENDAR_LINKING. */
export function voiceprintNamingEnabled(): boolean {
  try {
    if (import.meta.env.VITE_BIOMETRICS_VOICEPRINTS !== "true") return false;
    // Pages also serves this bundle on aliases. Never fall back to the older
    // web registration or its pending invitations on those hosts.
    return import.meta.env.VITE_BIOMETRICS_VOICEPRINT_FAMILY !== "true" ||
      appPlatform() !== "web" || location.origin === WEB_ORIGIN;
  } catch {
    return false;
  }
}

// Native betas can check availability. Web always requires an explicit build
// opt-in; previews and development callbacks never use the production client.
export function voiceprintFamilyEnabled(): boolean {
  if (!voiceprintNamingEnabled() || typeof location === "undefined") return false;
  const platform = appPlatform();
  const flag = import.meta.env.VITE_BIOMETRICS_VOICEPRINT_FAMILY;
  if (flag === undefined) {
    if (platform === "web" || import.meta.env.VITE_EXO_CHANNEL !== "beta") return false;
  } else if (flag !== "true") return false;
  const allowed = {
    web: WEB_ORIGIN,
    tauri: "tauri://localhost",
    ios: "capacitor://localhost",
    android: "https://localhost",
  };
  // Custom WebView schemes may serialize location.origin as "null".
  return `${location.protocol}//${location.host}` === allowed[platform];
}

// Keep the OAuth registration and its private result queue paired for this
// page's lifetime. Only authenticated family discovery spans registrations.
export const voiceprintClient = appPlatform() !== "web"
  ? { id: "ok_8612b49215b1b22710ddb40f4a6d1828", path: "/native" }
  : voiceprintFamilyEnabled()
    ? { id: "ok_b7f45f3f3a0cb66ebc361bd4badfe15d", path: "/production-web" }
    : { id: "ok_ccf666bc53fea5f391fc2fac38f60d60", path: "" };
