const ELECTRON_UA_RE = /\bElectron\/\d/i;

export interface OpenKeyPasskeyEnv {
  hasTauriInternals?: boolean;
  userAgent?: string;
  electronVersion?: string;
  hasPublicKeyCredential?: boolean;
  hasCredentialsGet?: boolean;
}

/**
 * Whether this app's own text may mention a passkey: false in the Tauri desktop
 * app, in Electron, and where the WebAuthn APIs (`PublicKeyCredential` or
 * `navigator.credentials.get`) are missing. It only chooses words. OpenKey's
 * screens decide for themselves which ways to sign in and confirm they offer.
 */
export function openkeyPasskeysSupported(env?: OpenKeyPasskeyEnv): boolean {
  const hasTauriInternals = env?.hasTauriInternals
    ?? (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window);
  if (hasTauriInternals) return false;

  const electronVersion = env?.electronVersion
    ?? (globalThis as { process?: { versions?: { electron?: string } } }).process?.versions?.electron;
  if (typeof electronVersion === "string" && electronVersion.length > 0) return false;

  if (!env && typeof window === "undefined") return true;

  const userAgent = env?.userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
  if (ELECTRON_UA_RE.test(userAgent)) return false;

  const hasPublicKeyCredential = env?.hasPublicKeyCredential
    ?? (typeof PublicKeyCredential !== "undefined");
  if (!hasPublicKeyCredential) return false;

  const hasCredentialsGet = env?.hasCredentialsGet
    ?? (typeof navigator !== "undefined" && typeof navigator.credentials?.get === "function");
  if (!hasCredentialsGet) return false;

  return true;
}
