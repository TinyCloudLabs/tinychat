import { useEffect } from "react";
import type { ClientSession, TinyCloudWeb, PermissionEntry } from "@tinycloud/web-sdk";
import { connectWallet } from "@tinyboilerplate/client";
import { APP_NAME } from "../lib/homeSite";
import { openkeyPasskeysSupported } from "../lib/openkeyPasskeys";
import { encryptionNetworkId } from "../lib/connectors/encryptionGrant";
import { rememberHomeFeature } from "../lib/homeFeatures";
import { browserRevisionStore } from "../lib/manifestRevision";
import type { RequestFeatureAccess } from "../shell/homeFeatureAccess";
import {
  BOT_HISTORY_KEY_APPROVAL_DESCRIPTION,
  BOT_HISTORY_KEY_MAX_MS,
  BOT_HISTORY_KEY_PATH,
  botHistoryKeyPermission,
  isCurrentHistorySession,
  publishBotHistoryKeyDescriptor,
  type SignedBotHistoryKeyEnvelope,
} from "./botHistoryKey";
import { botsApi } from "./botsApi";

export function botHistoryOwnerPermissions(address: string): PermissionEntry[] {
  return [botHistoryKeyPermission(address)];
}

/** The cause of an owner's decline of the encryption request. */
export const HISTORY_DECLINED = "history_approval_declined";
export const isHistoryDeclined = (cause: unknown): boolean => cause instanceof Error && cause.message === HISTORY_DECLINED;

// The owner who declined the request in this page session: no further request is made until they ask for it.
let declined: string | undefined;
/** Forgets the decline, so the next authorization asks again (the "Review request" button). */
export const clearHistoryDecline = (): void => { declined = undefined; };

// The app's in-place sign-in (the web's re-authorise in OpenKey's own window), when it has one.
let historySignIn: RequestFeatureAccess | null = null;
/**
 * Ask for the bot-history key through `request`, a sign-in in OpenKey's own window, instead of a runtime grant. Returns
 * the function that takes it away again.
 */
export function setBotHistorySignIn(request: RequestFeatureAccess): () => void {
  historySignIn = request;
  return () => { if (historySignIn === request) historySignIn = null; };
}

export interface AuthorizeBotHistoryOptions {
  /** Override descriptor POST in tests. */
  postDescriptor?: (envelope: SignedBotHistoryKeyEnvelope) => Promise<void>;
  /** Override the app's in-place sign-in in tests; null asks through a runtime grant. */
  signIn?: RequestFeatureAccess | null;
  /** Where this device's feature flags are kept. */
  store?: Pick<Storage, "getItem" | "setItem"> | null;
}

/**
 * Asks the owner for `permissions` through OpenKey, for the session `tcw` holds now. One wallet connection serves every
 * request of the returned function. Resolves with whether the owner approved; a session that changed while the owner
 * decided, or an owner who is not the signed-in one, throws.
 */
export function ownerPermissionRequester(tcw: TinyCloudWeb, session: ClientSession, connect = connectWallet) {
  const owner = session.address.toLowerCase();
  let connected: Awaited<ReturnType<typeof connectWallet>> | undefined;
  const assertSession = () => {
    if (!isCurrentHistorySession(tcw, session)) throw new Error("history_authority_missing");
  };
  return async (permissions: PermissionEntry[]): Promise<boolean> => {
    assertSession();
    if (!connected) {
      const wallet = await connect({ appName: APP_NAME, host: import.meta.env.VITE_OPENKEY_HOST || "https://openkey.so", passkeysSupported: openkeyPasskeysSupported() });
      if (wallet.address.toLowerCase() !== owner || !isCurrentHistorySession(tcw, session)) throw new Error("history_owner_changed");
      tcw.setRuntimePermissionSigner({ signMessage: async message => (await wallet.openkey.signMessage({ message })).signature });
      connected = wallet;
    }
    const expires = Date.parse(/^Expiration Time:\s*(\S+)/im.exec(session.siwe)?.[1] ?? "");
    const remainingMs = expires - Date.now();
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) throw new Error("history_session_expired");
    const result = await tcw.requestPermissions(permissions, { expiryMs: Math.min(remainingMs, BOT_HISTORY_KEY_MAX_MS) });
    assertSession();
    return result.approved;
  };
}

/**
 * Foreground only: first bot use/history read. Background renewal never calls this.
 *
 * A session whose signed approval holds the key asks nothing. On the web, a session without it signs in again in
 * OpenKey's own window with the key added (and, only when the owner has no encryption network at that moment, the
 * permission to create it), and the new session replaces this one. Where the app has no such sign-in (the desktop app,
 * whose sign-in always asks for the key), the owner is asked for a runtime grant.
 */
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
  // This device has seen bot history on: its next sign-in asks for the key with everything else. The flag only adds to
  // what the owner is asked; what the session may do is still only what it signed.
  rememberHomeFeature(options.store === undefined ? browserRevisionStore() : options.store, session.address, "botHistory");
  const networkId = encryptionNetworkId(session.address, session.chainId ?? 1);
  const exact = botHistoryOwnerPermissions(session.address);
  const networkSetup: PermissionEntry[] = [{
    service: "tinycloud.encryption", path: networkId, skipPrefix: true, actions: ["network.create"], description: BOT_HISTORY_KEY_APPROVAL_DESCRIPTION,
  }];
  const declineKey = `${owner}:${session.sessionKey}`;
  const signIn = options.signIn === undefined ? historySignIn : options.signIn;

  // The chat needs the one key and the network that holds it, nothing wider. Earlier (v1) history is read only after
  // the owner asks for it separately (earlierHistory.ts), so a decline there never reaches this.
  if (signIn) {
    const networkMissing = !(await tcw.getEncryptionNetwork(networkId));
    const extra = networkMissing && !tcw.hasPermissions(networkSetup) ? networkSetup : [];
    if (!tcw.hasPermissions(exact) || extra.length > 0) {
      if (declined === declineKey) throw new Error(HISTORY_DECLINED);
      assertSession();
      const outcome = await signIn("botHistory", extra);
      if (outcome === "declined" || outcome === "partial-history") {
        declined = declineKey;
        throw new Error(HISTORY_DECLINED);
      }
      // Granted replaced this session: the caller starts again on the new one.
      if (outcome === "granted") throw new Error("history_session_changed");
      throw new Error(outcome === "signed-out" ? "history_signed_out" : `history_access_${outcome}`);
    }
  } else {
    const request = ownerPermissionRequester(tcw, session, connect);
    const requirePermissions = async (permissions: PermissionEntry[]) => {
      if (tcw.hasPermissions(permissions)) return;
      if (declined === declineKey) throw new Error(HISTORY_DECLINED);
      if (!(await request(permissions))) {
        declined = declineKey;
        throw new Error(HISTORY_DECLINED);
      }
      if (!tcw.hasPermissions(permissions)) throw new Error("history_authority_missing");
    };
    await requirePermissions(exact);
    if (!(await tcw.getEncryptionNetwork(networkId))) await requirePermissions(networkSetup);
  }
  assertSession();
  await tcw.ensureEncryptionNetwork();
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
