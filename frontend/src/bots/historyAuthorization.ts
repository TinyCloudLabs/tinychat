import { useEffect } from "react";
import type { ClientSession, TinyCloudWeb, PermissionEntry } from "@tinycloud/web-sdk";
import { connectWallet } from "@tinyboilerplate/client";
import { SECRET_STEP_UP_DEFAULT_MS } from "@tinyboilerplate/core";
import { APP_NAME } from "../lib/homeSite";
import { openkeyPasskeysSupported } from "../lib/openkeyPasskeys";
import { bindRuntimeSigner, requestPermissionsDeclared } from "../lib/openKeySigner";
import { encryptionNetworkId } from "../lib/connectors/encryptionGrant";
import {
  BOT_HISTORY_KEY_MAX_MS,
  BOT_HISTORY_KEY_PATH,
  botHistoryKeyUrn,
  isCurrentHistorySession,
  publishBotHistoryKeyDescriptor,
  readBackendSession,
  type SignedBotHistoryKeyEnvelope,
} from "./botHistoryKey";
import { sessionAuthorityEnd } from "./botGrantLifetime";
import { botsApi } from "./botsApi";

export const BOT_HISTORY_KEY_APPROVAL_DESCRIPTION = "Unlock saved private chats for this session (up to 7 days).";

/**
 * TC-4601 split-secrets policy: the Bot History key's decrypt is never part of a sign-in. It is asked for on use, by
 * {@link authorizeBotHistory}, for SECRET_STEP_UP_DEFAULT_MS (one hour) unless the caller asks for longer, subject to
 * the SDK's seven-day secret-key cap and the session end. The SDK's runtime step-up carries no renewal lease, so it is not renewed.
 */

export function botHistoryOwnerPermissions(address: string, chainId = 1): PermissionEntry[] {
  return [{
    service: "tinycloud.encryption",
    path: botHistoryKeyUrn(address, chainId),
    skipPrefix: true,
    actions: ["key.create", "decrypt"],
    description: BOT_HISTORY_KEY_APPROVAL_DESCRIPTION,
  }];
}

/** The cause of an owner's decline of the encryption request. */
export const HISTORY_DECLINED = "history_approval_declined";
export const isHistoryDeclined = (cause: unknown): boolean => cause instanceof Error && cause.message === HISTORY_DECLINED;

// The owner who declined the request in this page session: no further request is made until they ask for it.
let declined: string | undefined;
/** Forgets the decline, so the next authorization asks again (the "Review request" button). */
export const clearHistoryDecline = (): void => { declined = undefined; };

export interface AuthorizeBotHistoryOptions {
  /** Only while waiting for the owner's decision, never on a background renewal. */
  onApproval?: (waiting: boolean) => void;
  /** Override descriptor POST in tests. */
  postDescriptor?: (envelope: SignedBotHistoryKeyEnvelope) => Promise<void>;
  /** How long the key's grant lasts; one hour when not given, never past BOT_HISTORY_KEY_MAX_MS or the session. */
  expiryMs?: number;
}

/**
 * Asks the owner for `permissions` through OpenKey, for the session `tcw` holds now. One wallet connection serves every
 * request of the returned function. Resolves with whether the owner approved; a session that changed while the owner
 * decided, or an owner who is not the signed-in one, throws.
 */
export function ownerPermissionRequester(tcw: TinyCloudWeb, session: ClientSession, connect = connectWallet, expiryMs = SECRET_STEP_UP_DEFAULT_MS) {
  const owner = session.address.toLowerCase();
  let declared: boolean | undefined;
  const assertSession = () => {
    if (!isCurrentHistorySession(tcw, session)) throw new Error("history_authority_missing");
  };
  const remainingAuthorityMs = () => {
    const remaining = sessionAuthorityEnd(session.siwe, readBackendSession()?.token ?? null) - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) throw new Error("history_session_expired");
    return remaining;
  };
  return async (permissions: PermissionEntry[], onApproval?: AuthorizeBotHistoryOptions["onApproval"]): Promise<boolean> => {
    assertSession();
    let remainingMs = remainingAuthorityMs();
    onApproval?.(true);
    try {
      if (declared === undefined) {
        const wallet = await connect({ appName: APP_NAME, host: import.meta.env.VITE_OPENKEY_HOST || "https://openkey.so", passkeysSupported: openkeyPasskeysSupported() });
        if (wallet.address.toLowerCase() !== owner || !isCurrentHistorySession(tcw, session)) throw new Error("history_owner_changed");
        // The session or its renewal can expire while the owner connects.
        remainingMs = remainingAuthorityMs();
        declared = bindRuntimeSigner(tcw, wallet);
      }
      const result = await requestPermissionsDeclared(tcw, permissions, { expiryMs: Math.min(remainingMs, expiryMs, BOT_HISTORY_KEY_MAX_MS) }, declared);
      assertSession();
      return result.approved;
    } finally {
      onApproval?.(false);
    }
  };
}

/** Foreground only: first bot use/history read. Background renewal never calls this. */
export async function authorizeBotHistory(
  tcw: TinyCloudWeb,
  connect = connectWallet,
  status = botsApi.getBotsStatus,
  options: AuthorizeBotHistoryOptions = {},
): Promise<void> {
  if (!(await status()).enabled) throw new Error("history_disabled");
  const session = tcw.session();
  if (!session) throw new Error("history_session_missing");
  const owner = session.address.toLowerCase();
  const assertSession = () => {
    if (!isCurrentHistorySession(tcw, session)) throw new Error("history_authority_missing");
  };
  const networkId = encryptionNetworkId(session.address, session.chainId ?? 1);
  const exact = botHistoryOwnerPermissions(session.address);
  const request = ownerPermissionRequester(tcw, session, connect, options.expiryMs);
  const requirePermissions = async (permissions: PermissionEntry[]) => {
    const missing = permissions.filter((entry) => !tcw.hasPermissions([entry]));
    if (missing.length === 0) return;
    if (declined === `${owner}:${session.sessionKey}`) throw new Error(HISTORY_DECLINED);
    if (!(await request(missing, options.onApproval))) {
      declined = `${owner}:${session.sessionKey}`;
      throw new Error(HISTORY_DECLINED);
    }
    if (!missing.every((entry) => tcw.hasPermissions([entry]))) throw new Error("history_authority_missing");
  };

  // The chat needs the one key and the network that holds it, nothing wider. Earlier (v1) history is read only after
  // the owner asks for it separately (earlierHistory.ts), so a decline there never reaches this.
  // Check whether the encryption network exists before prompting so new accounts approve both in one OpenKey request.
  if (!tcw.hasPermissions(exact) && declined === `${owner}:${session.sessionKey}`) {
    throw new Error(HISTORY_DECLINED);
  }
  const existingNetwork = await tcw.getEncryptionNetwork(networkId);
  assertSession();
  // A restored SDK session can be ready before its signed key grants. The
  // wallet connection below would otherwise open before the SDK gets a
  // chance to reuse an existing approval. Warm chats skip this wait.
  if (!tcw.hasPermissions(exact)) {
    await tcw.permissionsReady();
    assertSession();
  }
  const required: PermissionEntry[] = existingNetwork
    ? exact
    : [
        ...exact,
        {
          service: "tinycloud.encryption",
          path: networkId,
          skipPrefix: true,
          actions: ["network.create"],
          description: BOT_HISTORY_KEY_APPROVAL_DESCRIPTION,
        },
      ];
  await requirePermissions(required);
  assertSession();
  // The lookup above already established whether this session's default network exists.
  if (!existingNetwork) await tcw.ensureEncryptionNetwork();
  assertSession();
  const descriptor = await tcw.keys.ensureKey(BOT_HISTORY_KEY_PATH, { networkId });
  assertSession();
  await publishBotHistoryKeyDescriptor(tcw, descriptor, { post: options.postDescriptor });
}

/** Renew a descriptor using a grant already held by this session. Called on sign-in and while signed in. */
export async function refreshBotHistoryKeyDescriptor(tcw: TinyCloudWeb): Promise<void> {
  const session = tcw.session();
  if (!session || !tcw.hasPermissions(botHistoryOwnerPermissions(session.address))) return;
  const descriptor = await tcw.keys.describeKey(BOT_HISTORY_KEY_PATH, {
    networkId: encryptionNetworkId(session.address, session.chainId ?? 1),
  });
  if (!descriptor || descriptor.state !== "active" || descriptor.kind !== "deletable" || !isCurrentHistorySession(tcw, session)) return;
  await publishBotHistoryKeyDescriptor(tcw, descriptor);
}

export function useBotHistoryDescriptorRenewal(tcw: TinyCloudWeb | null): void {
  useEffect(() => {
    if (!tcw) return;
    let pending = false;
    const refresh = () => {
      if (pending) return;
      pending = true;
      void refreshBotHistoryKeyDescriptor(tcw).catch(() => {}).finally(() => { pending = false; });
    };
    const refreshWhenVisible = () => { if (!document.hidden) refresh(); };
    refresh();
    const timer = setInterval(refreshWhenVisible, 10 * 60_000);
    window.addEventListener("focus", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refreshWhenVisible);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [tcw]);
}
