// One's OpenKey step-up for a framed app's request, on One's own page (pattern: bots/historyAuthorization.ts).

import type { PermissionEntry, TinyCloudWeb } from "@tinycloud/web-sdk";
import { connectWallet } from "@tinyboilerplate/client";
import { APP_NAME } from "../lib/homeSite";
import { openkeyPasskeysSupported } from "../lib/openkeyPasskeys";
import type { renewedSessionEndMs } from "../lib/renewalReceipt";
import { bindRuntimeSigner, isOwnerDecline, ownerMessageSigner, requestPermissionsDeclared, type OpenKeySignerConnection } from "../lib/openKeySigner";
import { revokeWithOwnerSignature } from "../lib/ownerSignedRevoke";
import { isReadOnlySession } from "../lib/replication/readOnlyAccountProvider";

/** The slice of OpenKey's connect the step-up uses: the owner's address, OpenKey's key type and a byte-exact message signer. */
export type StepUpConnect = (options: Parameters<typeof connectWallet>[0]) => Promise<{ address: string } & OpenKeySignerConnection>;

/** An OpenKey connection for a session's owner, and a check that the session is still the same one. */
interface OwnerConnection {
  connected: { address: string } & OpenKeySignerConnection;
  sameSession: () => boolean;
}

/**
 * Connects OpenKey for `session`'s owner. Throws when the connected owner is not the session's, or the session changed
 * underneath. Resolves the connection and a check that the session is still the same one.
 */
async function connectOwner(
  tcw: TinyCloudWeb,
  session: NonNullable<ReturnType<TinyCloudWeb["session"]>>,
  connect: StepUpConnect,
): Promise<OwnerConnection> {
  const owner = session.address.toLowerCase();
  const { chainId, sessionKey } = session;
  const sameSession = () => {
    const current = tcw.session();
    return current?.address.toLowerCase() === owner && current.chainId === chainId && current.sessionKey === sessionKey;
  };
  const connected = await connect({ appName: APP_NAME, host: import.meta.env.VITE_OPENKEY_HOST || "https://openkey.so", passkeysSupported: openkeyPasskeysSupported() });
  if (connected.address.toLowerCase() !== owner || !sameSession()) throw new Error("one_apps_owner_changed");
  return { connected, sameSession };
}

/**
 * Connects OpenKey for `session`'s owner and binds its signer to `tcw` (see `bindRuntimeSigner`: always declared
 * OpenKey, so OpenKey handles the approval prompt). Throws when the owner or session changed underneath. Resolves a
 * check that the session is still the same one, and whether the signer was declared.
 */
export async function bindOpenKeySigner(
  tcw: TinyCloudWeb,
  session: NonNullable<ReturnType<TinyCloudWeb["session"]>>,
  connect: StepUpConnect = connectWallet,
): Promise<{ sameSession: () => boolean; declared: boolean }> {
  const { connected, sameSession } = await connectOwner(tcw, session, connect);
  return { sameSession, declared: bindRuntimeSigner(tcw, connected) };
}

/**
 * The owner's EIP-191 signer for one `ensureOwnerRegistryRecord({ signer })` call on a restored session, whose wallet
 * provider cannot sign. Nothing happens until the SDK asks for a signature: then OpenKey connects for the session's
 * owner and signs that one message. The session, its signer and its grants are not changed.
 */
export function openKeyOwnerSigner(tcw: TinyCloudWeb, connect: StepUpConnect = connectWallet): (message: string) => Promise<string> {
  return async (message) => {
    const session = tcw.session();
    if (!session) throw new Error("one_apps_owner_changed");
    const { connected } = await connectOwner(tcw, session, connect);
    return ownerMessageSigner(connected)(message);
  };
}

/**
 * `openKeyOwnerSigner` for several messages one after another (one Disconnect that revokes several grants): OpenKey
 * connects for the session's owner on the first message only, and every message is still its own OpenKey approval. A
 * connect that fails or is declined fails the later messages too, so a declined connect does not ask again.
 */
export function openKeyOwnerSignerOnce(tcw: TinyCloudWeb, connect: StepUpConnect = connectWallet): (message: string) => Promise<string> {
  let connection: Promise<OwnerConnection> | undefined;
  return async (message) => {
    if (!connection) {
      const session = tcw.session();
      if (!session) throw new Error("one_apps_owner_changed");
      connection = connectOwner(tcw, session, connect);
    }
    const { connected, sameSession } = await connection;
    if (!sameSession()) throw new Error("one_apps_owner_changed");
    return ownerMessageSigner(connected)(message);
  };
}

/**
 * Revokes the delegation `cid` as the session's owner. A session whose wallet signs (a sign-in) revokes as the SDK does,
 * with nothing asked of OpenKey. A restored session's wallet cannot sign (`isReadOnlySession`): OpenKey connects for the
 * session's owner and shows its own approval screen for the one revocation message of this `cid`, and nothing else is
 * signed (see `revokeWithOwnerSignature`). One connect and one approval per call; call it for one grant at a time.
 * `onDecline` is called when the owner closes or cancels OpenKey's screen (the SDK reports that as a failed revoke, so
 * the result alone cannot tell it from a node refusal).
 */
export async function revokeDelegationAsOwner<Revoked>(
  tcw: { revokeDelegation(cid: string): Promise<Revoked> },
  cid: string,
  connect: StepUpConnect = connectWallet,
  onDecline?: () => void,
): Promise<Revoked> {
  if (!isReadOnlySession(tcw)) return tcw.revokeDelegation(cid);
  // Only a restored client is marked, so it is the whole client here.
  const client = tcw as typeof tcw & TinyCloudWeb;
  const sign = openKeyOwnerSignerOnce(client, connect);
  return revokeWithOwnerSignature<Revoked>(client, cid, async (message) => {
    try {
      return await sign(message);
    } catch (error) {
      if (isOwnerDecline(error)) onDecline?.();
      throw error;
    }
  });
}

/**
 * Asks OpenKey for `permissions` (one `requestPermissions` call; the SDK signs once per space) and resolves true only
 * when this same session now holds all of them. Throws when the owner or session changed underneath. The grant lasts as
 * long as the session does now (a leased session outlives its first signed end), or `maxExpiryMs` when that is shorter.
 */
export async function stepUpForApp(
  tcw: TinyCloudWeb,
  permissions: PermissionEntry[],
  connect: StepUpConnect = connectWallet,
  options: { maxExpiryMs?: number; sessionEndMs?: typeof renewedSessionEndMs } = {},
): Promise<boolean> {
  const session = tcw.session();
  if (!session) return false;
  const { sameSession, declared } = await bindOpenKeySigner(tcw, session, connect);
  const signedEnd = Date.parse(/^Expiration Time:\s*(\S+)/im.exec(session.siwe)?.[1] ?? "");
  const sessionEndMs = options.sessionEndMs ?? (await import("../lib/renewalReceipt")).renewedSessionEndMs;
  const expiryMs = Math.min(((await sessionEndMs(tcw, session.address)) ?? signedEnd) - Date.now(), options.maxExpiryMs ?? Infinity);
  if (!Number.isFinite(expiryMs) || expiryMs <= 0) return false;
  const result = await requestPermissionsDeclared(tcw, permissions, { expiryMs }, declared);
  return result.approved && sameSession() && tcw.hasPermissions(permissions);
}
