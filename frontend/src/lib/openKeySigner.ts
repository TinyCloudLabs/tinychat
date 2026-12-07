// Binding OpenKey as the signer of runtime permission grants (bot history, One Apps step-up, Canvas).

import type { PermissionEntry, TinyCloudWeb } from "@tinycloud/web-sdk";
import { openKeyFailureOf } from "./authErrors";

/**
 * What a grant signer needs from an OpenKey connection: its `signMessage` handle and optional `keyType` reported by
 * OpenKey.
 */
export interface OpenKeySignerConnection {
  keyType?: string;
  openkey: { signMessage(input: { message: string }): Promise<{ signature: string }> };
}

/** The byte-exact EIP-191 signer of `connected`'s OpenKey: one OpenKey approval per message. */
export function ownerMessageSigner(connected: OpenKeySignerConnection): (message: string) => Promise<string> {
  return async (message) => (await connected.openkey.signMessage({ message })).signature;
}

/**
 * Binds `connected`'s OpenKey signer for `tcw`'s permission grants and always declares `{ openKey: true }` regardless
 * of `keyType` (`MANAGED`, `EXTERNAL`, or omitted), so OpenKey handles the approval prompt without an extra SDK
 * permission dialog beforehand. The pinned OpenKey client takes no presentation, so none is forwarded.
 */
export function bindRuntimeSigner(tcw: TinyCloudWeb, connected: OpenKeySignerConnection): boolean {
  tcw.setRuntimePermissionSigner({ signMessage: ownerMessageSigner(connected) }, { openKey: true });
  return true;
}

function isWalletCancel(error: unknown): boolean {
  for (let current = error, depth = 0; current !== undefined && current !== null && depth < 5; depth++) {
    if (typeof current !== "object") break;
    const code = (current as { code?: unknown }).code;
    if (code === 4001 || code === "ACTION_REJECTED") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** The owner closed or cancelled OpenKey's screen (`USER_CANCELLED`, anywhere in the cause chain), or the wallet inside OpenKey rejected the request (`4001` / `ACTION_REJECTED`). */
export function isOwnerDecline(error: unknown): boolean {
  return openKeyFailureOf(error).kind === "cancelled" || isWalletCancel(error);
}

/**
 * `tcw.requestPermissions`, where a cancel on OpenKey's sign screen (OpenKey rejects with `{ code: "USER_CANCELLED" }`)
 * or a wallet cancel inside OpenKey (`4001` / `ACTION_REJECTED`) resolves as a decline when OpenKey is declared as the
 * signer (`declared`), as a decline in the SDK's dialog does. Any other failure throws.
 */
export async function requestPermissionsDeclared(
  tcw: TinyCloudWeb,
  permissions: PermissionEntry[],
  options: Parameters<TinyCloudWeb["requestPermissions"]>[1],
  declared: boolean,
): Promise<{ approved: boolean }> {
  try {
    return await tcw.requestPermissions(permissions, options);
  } catch (error) {
    if (declared && isOwnerDecline(error)) return { approved: false };
    throw error;
  }
}
