// Calendar linking's own grant. The sign-in leaves it out (see baseSignInManifest): the sign-in's signed message is sent
// whole with the transcript delegation, and the backend refuses one over its size limit. The owner who links, or who
// opens the link's vault again in a later session, approves it in place, with the same words the sign-in used to carry.

import { SECRET_STEP_UP_DEFAULT_MS } from "@tinyboilerplate/core";
import type { PermissionEntry, TinyCloudWeb } from "@tinycloud/web-sdk";
import { stepUpForApp } from "../../apps/stepUp";
import { CALENDAR_LINK_KV_DESCRIPTION, calendarLinkDecryptGrants } from "../connectors/encryptionGrant";

/** The stored token's vault entry and its key, on the owner's own spaces: nothing wider. */
export function calendarLinkPermissions(address: string): PermissionEntry[] {
  return [
    {
      service: "tinycloud.kv",
      space: "secrets",
      path: "vault/secrets/scoped/google-calendar-link/REFRESH_TOKEN",
      actions: ["get", "put", "del"],
      skipPrefix: true,
      description: CALENDAR_LINK_KV_DESCRIPTION,
    },
    ...calendarLinkDecryptGrants(address),
  ] as PermissionEntry[];
}

/**
 * False only when the session answers that it lacks the grant. A session without that check, or one that already
 * holds it (a sign-in that carried it, or an earlier approval), is covered. Never prompts.
 */
export function calendarLinkGrantMissing(tcw: Pick<TinyCloudWeb, "hasPermissions" | "address">): boolean {
  if (typeof tcw.address !== "function" || typeof tcw.hasPermissions !== "function") return false;
  try {
    const address = tcw.address();
    return address ? tcw.hasPermissions(calendarLinkPermissions(address)) === false : false;
  } catch {
    return false;
  }
}

/**
 * Asks for the grant when the session lacks it. Foreground only: it opens an OpenKey approval. TC-4601 split-secrets
 * policy: the grant reaches a secret, so it lasts SECRET_STEP_UP_DEFAULT_MS (one hour) unless the caller asks for longer
 * (OpenKey caps it), and is not renewed. Resolves true when the session holds the grant afterwards; false when the owner
 * declined or the request could not be made.
 */
export async function ensureCalendarLinkGrant(
  tcw: TinyCloudWeb,
  stepUp: typeof stepUpForApp = stepUpForApp,
  expiryMs = SECRET_STEP_UP_DEFAULT_MS,
): Promise<boolean> {
  if (!calendarLinkGrantMissing(tcw)) return true;
  try {
    return await stepUp(tcw, calendarLinkPermissions(tcw.address() ?? ""), undefined, { maxExpiryMs: expiryMs });
  } catch {
    return false;
  }
}
