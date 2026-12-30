// Background-safe sovereign state KV delegation renewal: silently attenuate the owner's existing `threads/`
// permission to `xyz.tinycloud.tinychat/threads/bots/state/v1/<botId>/` (`get`, `put`) with `forceWalletSign: false`.
// Never opens an OpenKey approval prompt and stays strictly disjoint from `threads/bots/v1/` history batches.

import type { PermissionEntry, TinyCloudWeb } from "@tinycloud/web-sdk";
import { DEFAULT_REQUEST_HEADER_NAME, DEFAULT_REQUEST_HEADER_VALUE } from "@tinyboilerplate/client";
import { BOT_STATE_PREFIX, botStatePrefixFor } from "@tinyboilerplate/core/tcap";
import { getAppSessionStore } from "../lib/androidSessionStore";
import { serializePortableDelegation, toPortableDelegation } from "../lib/agentDelegation";
import { PRIMARY_READ_GRANT_MAX_MS, sessionAuthorityEnd } from "./botGrantLifetime";
import { isBotKey, SIBLING_BOT_KEY } from "./botHistoryPath";

export { BOT_STATE_PREFIX };

function grantPermissions(path: string): PermissionEntry[] {
  return [{ service: "tinycloud.kv", space: "applications", skipPrefix: true, path, actions: ["get", "put"] }];
}

function grantLifetime(siwe: string, bearer: string | null): number {
  const lifetime = Math.min(PRIMARY_READ_GRANT_MAX_MS, sessionAuthorityEnd(siwe, bearer) - Date.now());
  if (!Number.isFinite(lifetime) || lifetime < 60_000) throw new Error("state_session_expired");
  return lifetime;
}

const base = import.meta.env.VITE_BACKEND_URL || `${globalThis.location?.protocol ?? "http:"}//localhost:3014`;
const currentSession = () => getAppSessionStore();
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");

/** Exact per-bot sovereign state directory under `xyz.tinycloud.tinychat/threads/bots/state/v1/<botId>/`. */
export async function botStateDirectory(address: string, botKey: string = "main"): Promise<string> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("state_owner_invalid");
  if (!isBotKey(botKey)) throw new Error("state_bot_key_invalid");
  const owner = `did:pkh:eip155:1:${address.toLowerCase()}`;
  const input = botKey === "main" ? owner : `${owner}\n${botKey}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return botStatePrefixFor(hex(digest));
}

interface StateGrantCache {
  owner: string;
  token: string;
  sessionKey: string | undefined;
  untilByBot: Map<string, number>;
  stored?: Promise<string>;
  pending: Map<string, Promise<void>>;
}

const STORED_STATE_GRANTS_KEY = "tinychat:bot-state-grants:v1";
let active: StateGrantCache | undefined;
let statusRead: { token: string; response: Promise<{ found: boolean; backendDid?: string }> } | undefined;

export function __resetBotStateGrantCacheForTests(): void {
  active = undefined;
  statusRead = undefined;
}

function storedGrants(): { session: string; until: Record<string, number> } | null {
  try {
    const saved: unknown = JSON.parse(globalThis.localStorage?.getItem(STORED_STATE_GRANTS_KEY) ?? "null");
    if (!saved || typeof saved !== "object") return null;
    const { session, until } = saved as { session?: unknown; until?: unknown };
    if (typeof session !== "string" || !until || typeof until !== "object") return null;
    return { session, until: until as Record<string, number> };
  } catch {
    return null;
  }
}

function grantCache(owner: string, token: string, sessionKey: string | undefined): StateGrantCache {
  if (active?.owner !== owner || active.token !== token || active.sessionKey !== sessionKey) {
    const cache: StateGrantCache = { owner, token, sessionKey, untilByBot: new Map(), pending: new Map() };
    cache.stored = crypto.subtle
      .digest("SHA-256", new TextEncoder().encode(`${owner}\u0000${token}\u0000${sessionKey ?? ""}`))
      .then(hex)
      .then(session => {
        const saved = storedGrants();
        if (saved?.session === session) {
          for (const [bot, until] of Object.entries(saved.until)) {
            if (typeof until === "number" && until > Date.now() && !cache.untilByBot.has(bot)) {
              cache.untilByBot.set(bot, until);
            }
          }
        }
        return session;
      })
      .catch(() => "");
    active = cache;
  }
  return active;
}

async function grantUntil(cache: StateGrantCache, bot: string): Promise<number> {
  await cache.stored;
  return cache.untilByBot.get(bot) ?? 0;
}

async function saveGrant(cache: StateGrantCache, bot: string, until: number): Promise<void> {
  cache.untilByBot.set(bot, until);
  const session = await cache.stored;
  if (!session || active !== cache) return;
  const now = Date.now();
  const kept = Object.fromEntries([...cache.untilByBot].filter(([, value]) => value > now));
  try {
    globalThis.localStorage?.setItem(STORED_STATE_GRANTS_KEY, JSON.stringify({ session, until: kept }));
  } catch {
    /* Kept for this page session only. */
  }
}

function stateStatus(token: string): Promise<{ found: boolean; backendDid?: string }> {
  if (statusRead?.token === token) return statusRead.response;
  const headers = { authorization: `Bearer ${token}`, [DEFAULT_REQUEST_HEADER_NAME]: DEFAULT_REQUEST_HEADER_VALUE };
  const response = fetch(`${base}/api/bots/state/status`, {
    headers,
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  }).then(async res => {
    if (res.status === 404) return { found: false };
    if (res.status === 401) throw new Error("state_signed_out");
    if (!res.ok) throw new Error("state_unavailable");
    const { backendDid } = (await res.json()) as { backendDid?: unknown };
    return { found: true, ...(typeof backendDid === "string" ? { backendDid } : {}) };
  });
  const read = { token, response };
  statusRead = read;
  response.catch(() => {
    if (statusRead === read) statusRead = undefined;
  });
  return response;
}

async function renewBotStateGrant(tcw: TinyCloudWeb, token: string, address: string, botKey: string): Promise<number | undefined> {
  const headers = { authorization: `Bearer ${token}`, [DEFAULT_REQUEST_HEADER_NAME]: DEFAULT_REQUEST_HEADER_VALUE };
  const status = await stateStatus(token);
  if (!status.found) return undefined;
  const backendDid = status.backendDid ?? "";
  if (!/^did:pkh:eip155:1:0x[a-fA-F0-9]{40}$/.test(backendDid)) throw new Error("state_signer_invalid");

  const session = tcw.session?.();
  if (
    !session?.siwe
    || !session.signature
    || typeof session.address !== "string"
    || session.address.toLowerCase() !== address
    || session.chainId !== 1
  ) {
    throw new Error("state_session_missing");
  }
  const lifetime = grantLifetime(session.siwe, token);

  const permissions = grantPermissions(await botStateDirectory(address, botKey));
  // Verify the active session already holds threads/ authority before calling delegateTo so OpenKey never prompts.
  if (!tcw.hasPermissions?.(permissions)) throw new Error("state_authority_missing");
  const result = await tcw.delegateTo(backendDid, permissions, { expiry: lifetime, forceWalletSign: false });
  if (result.prompted) throw new Error("state_unexpected_approval");

  const host = tcw.hosts?.[0] ?? "https://tee.node.tinycloud.xyz";
  const portable = toPortableDelegation(result.delegation, address, 1, host);
  if (currentSession().getToken() !== token || currentSession().getAddress()?.toLowerCase() !== address) {
    throw new Error("state_session_changed");
  }

  const endpoint = botKey === "main" ? `${base}/api/bots/state/grant` : `${base}/api/bots/${botKey}/state/grant`;
  const accepted = await fetch(endpoint, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({
      serialized: await serializePortableDelegation(portable),
      siwe: session.siwe,
      signature: session.signature,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (accepted.status === 401) throw new Error("state_signed_out");
  if (!accepted.ok) throw new Error("state_grant_unavailable");
  return Date.now() + Math.min(lifetime / 2, 3_600_000);
}

/** Silently ensures Main's per-bot sovereign state UCAN grant is renewed in the background (`forceWalletSign: false`). */
export async function ensureBotStateGrant(tcw: TinyCloudWeb): Promise<void> {
  return ensureGrantForBot(tcw, "main");
}

/** Silently ensures a sibling bot's per-bot sovereign state UCAN grant is renewed in the background (`forceWalletSign: false`). */
export async function ensureSiblingStateGrant(tcw: TinyCloudWeb, botKey: string): Promise<void> {
  if (!SIBLING_BOT_KEY.test(botKey)) throw new Error("state_bot_key_invalid");
  return ensureGrantForBot(tcw, botKey);
}

async function ensureGrantForBot(tcw: TinyCloudWeb, botKey: string): Promise<void> {
  const sessions = currentSession();
  const token = sessions.getToken();
  const address = sessions.getAddress()?.toLowerCase();
  if (!token || !address) throw new Error("state_signed_out");
  const sessionKey = tcw.session?.()?.sessionKey;
  const cached = grantCache(address, token, sessionKey);
  if (await grantUntil(cached, botKey) > Date.now()) return;
  let pending = cached.pending.get(botKey);
  if (!pending) {
    pending = renewBotStateGrant(tcw, token, address, botKey)
      .then(async until => {
        if (until !== undefined) await saveGrant(cached, botKey, until);
      })
      .finally(() => {
        cached.pending.delete(botKey);
      });
    cached.pending.set(botKey, pending);
  }
  return pending;
}
