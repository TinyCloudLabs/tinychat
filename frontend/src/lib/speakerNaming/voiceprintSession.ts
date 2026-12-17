import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { currentStorageAccountDid, isStorageAccountScopeCurrent, storageScopeFor } from "../storageStatus";
import { clearVault, withVaultLock } from "./voiceprintVault";

// A non-secret fence, not a credential. Removing it also makes a leftover
// Keychain item unusable after WebView data loss. Sign-out must change it
// synchronously, even if a different tab is inside the rotation lock.
const FENCE = "one.voiceprint.generation";
export const VAULT_UNAVAILABLE = "Protected voiceprint storage is unavailable. Check this device’s storage and try again.";

export function generation(): string | null {
  try { return localStorage.getItem(FENCE); }
  catch { throw new Error(VAULT_UNAVAILABLE); }
}

export function setGeneration(value: string): void {
  try { localStorage.setItem(FENCE, value); }
  catch { throw new Error(VAULT_UNAVAILABLE); }
}

export function voiceprintAccount(tcw: TinyCloudWeb): string | null {
  const scope = storageScopeFor(tcw);
  if (!isStorageAccountScopeCurrent(scope)) return null;
  try {
    const did = currentStorageAccountDid()?.toLowerCase();
    return did && /^did:pkh:eip155:1:0x[0-9a-f]{40}$/.test(did) && tcw.did?.toLowerCase() === did ? did : null;
  } catch { return null; } // Another tab changed accounts.
}

let forget: (() => void) | undefined;
export function onDisconnect(listener: () => void): void {
  forget = listener;
  if (typeof window !== "undefined") window.addEventListener?.("storage", event => {
    if (!event.key || event.key === FENCE) listener();
  });
}

export function fenceConnection(): string {
  const fence = `off:${crypto.randomUUID()}`;
  forget?.();
  setGeneration(fence);
  return fence;
}

/** No remote revocation: even a revoked refresh token sent to /revoke can
 * revoke another device's credentials for the same public client. */
export async function disconnectVoiceprints(): Promise<boolean> {
  forget?.();
  let fence: string | undefined;
  try {
    if (!generation()) return true;
    fence = fenceConnection();
  } catch {
    // A full store may allow removal but not replacement. Never leave a
    // still-readable generation just because its replacement failed.
    try { localStorage.removeItem(FENCE); } catch { /* Still erase the vault below. */ }
  }
  try {
    await withVaultLock(async () => {
      // A concurrent tab could have finished Connect between its last
      // comparison and our synchronous fence. Sign-out wins that race.
      if (fence && generation() !== fence) fenceConnection();
      await clearVault();
    });
    return true;
  } catch {
    return false;
  }
}
