import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { appPlatform } from "../platform";
import { withAbortTimeout } from "../abortTimeout";
import { voiceprintClient, voiceprintFamilyEnabled, voiceprintNamingEnabled } from "./voiceprintFeature";
import { fenceConnection, generation, onDisconnect, setGeneration, VAULT_UNAVAILABLE, voiceprintAccount } from "./voiceprintSession";
import { clearVault, readVault, withVaultLock, writeVault } from "./voiceprintVault";

// Even when a peer approves both clients, each device signs in independently.
// Mac and phone share a public PKCE client; web uses HTTPS callbacks.
const platform = appPlatform();
const CLIENT_ID = voiceprintClient.id;
const API = "https://api.openkey.so";
const ISSUER = `${API}/api/auth`;
const OAUTH = `${ISSUER}/oauth2`;
const LINKS = `${API}/api/biometrics/consent-links`;
const RETRY = "Could not reach OpenKey. Check your connection and try again.";
const WRONG_ACCOUNT = "Connect the same OpenKey account you use for TinyCloud One.";
const RECONNECT = "OpenKey authorization expired. Please reconnect.";
const request = { credentials: "omit", cache: "no-store", redirect: "error" } as const;

interface Renewal {
  issuer: string;
  client: string;
  did: string;
  generation: string;
  refresh: string;
  pending: boolean;
}
interface Access {
  token: string;
  expiresAt: number;
}
interface Connection {
  did: string;
  generation: string;
  access?: Access;
  // Only for the non-family, session-only flow.
  temporary?: string;
  refreshing?: Promise<string | null>;
}

let connection: Connection | undefined;
onDisconnect(() => { connection = undefined; });
class Denied extends Error {}
class Unavailable extends Error {}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function current(tcw: TinyCloudWeb, session: Connection): boolean {
  return voiceprintAccount(tcw) === session.did && generation() === session.generation;
}

async function openKeyJson(url: string, init: RequestInit) {
  return withAbortTimeout(15_000, async signal => {
    try {
      const response = await fetch(url, { ...request, ...init, signal });
      return { response, body: await response.json() };
    } catch {
      // Never propagate parser diagnostics: they can include token fragments.
      throw new Unavailable(RETRY);
    }
  });
}

async function exchange(params: Record<string, string>): Promise<{ access: Access; refresh: string }> {
  const started = Date.now();
  const { response, body } = await openKeyJson(`${OAUTH}/token`, {
    method: "POST", body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
  });
  if (!response.ok) {
    if ((response.status === 400 || response.status === 401) &&
        ["invalid_grant", "invalid_client", "unauthorized_client", "access_denied"].includes(body?.error)) {
      throw new Denied(RECONNECT);
    }
    throw new Unavailable(RETRY);
  }
  const { access_token, refresh_token, expires_in } = body ?? {};
  if (typeof access_token !== "string" || !access_token || !Number.isFinite(expires_in) || expires_in <= 0 ||
      typeof refresh_token !== "string" || !refresh_token) throw new Unavailable("OpenKey did not return renewable authorization.");
  return { access: { token: access_token, expiresAt: started + expires_in * 1000 }, refresh: refresh_token };
}

// openid alone does not provide a canonical wallet claim. Check the live
// OpenKey principal, even before an invite poll or an exact-client scan.
async function verifyWallet(access: Access, did: string): Promise<void> {
  const { response, body: data } = await openKeyJson(`${LINKS}/family-grants`, {
    headers: { Authorization: `Bearer ${access.token}` },
  });
  if (!response.ok) throw new Unavailable(data?.error === "terms_required"
    ? "Accept OpenKey’s terms at openkey.so to use voiceprints."
    : "OpenKey could not verify your voiceprint account. Try again.");
  if (data?.familyScope !== "tinycloud-one/v1" || typeof data.requesterDid !== "string" ||
      data.requesterDid.toLowerCase() !== did) throw new Denied(WRONG_ACCOUNT);
}

// A lost response or crash may have left a spent token on disk. Replaying
// one would invalidate every device on this client. Never guess.
async function checkPending(refresh: string): Promise<void> {
  const { response, body: result } = await openKeyJson(`${LINKS}/renewal-status`, {
    method: "POST", body: new URLSearchParams({ client_id: CLIENT_ID, refresh_token: refresh }),
  });
  if (!response.ok) throw new Unavailable(RETRY);
  if (result?.active === false) throw new Denied(RECONNECT);
  if (result?.active !== true) throw new Unavailable(RETRY);
}

async function protect<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch { throw new Unavailable(VAULT_UNAVAILABLE); }
}

// Under the rotation lock, never clear a newer connection. If the owner
// changed while the provider was spending our token, retire this one.
async function retire(session: Connection): Promise<null> {
  if (generation() === session.generation) {
    if (session.temporary) {
      if (connection === session) connection = undefined;
    } else {
      fenceConnection();
      await protect(clearVault);
    }
  }
  return null;
}

async function rotate(tcw: TinyCloudWeb, session: Connection): Promise<string | null> {
  if (!current(tcw, session)) return null;
  try {
    let saved: Renewal | undefined;
    if (voiceprintFamilyEnabled()) {
      const raw = await protect(readVault);
      if (!raw) throw new Denied(RECONNECT);
      const record: Renewal = JSON.parse(raw);
      if (record.generation !== session.generation || record.did !== session.did || record.issuer !== ISSUER ||
          record.client !== CLIENT_ID || typeof record.refresh !== "string" || !record.refresh ||
          typeof record.pending !== "boolean") return null;
      if (record.pending) await checkPending(record.refresh);
      else {
        record.pending = true;
        await protect(() => writeVault(JSON.stringify(record)));
      }
      saved = record;
    }
    const refresh = saved?.refresh ?? session.temporary;
    if (!refresh || !current(tcw, session)) return null;
    const next = await exchange({ grant_type: "refresh_token", refresh_token: refresh });
    if (!current(tcw, session)) return retire(session);
    if (saved) {
      // Commit the rotation before any further network request. A failed
      // wallet lookup must never send us back to the previous token.
      await protect(() => writeVault(JSON.stringify({ ...saved, refresh: next.refresh, pending: false })));
      await verifyWallet(next.access, session.did);
    } else session.temporary = next.refresh;
    if (!current(tcw, session)) return retire(session);
    session.access = next.access;
    return next.access.token;
  } catch (error) {
    if (error instanceof Denied || !current(tcw, session)) return retire(session);
    throw error instanceof Unavailable ? error : new Unavailable(RETRY);
  }
}

export async function getVoiceprintToken(tcw: TinyCloudWeb, api: string): Promise<string | null> {
  if (api !== API || !voiceprintNamingEnabled()) return null;
  const did = voiceprintAccount(tcw);
  if (!did) return null;
  const id = generation();
  if (!id || (id.startsWith("off:") && !connection?.temporary)) return null;
  if (connection?.generation !== id || connection.did !== did) {
    if (!voiceprintFamilyEnabled()) return null;
    connection = { did, generation: id };
  }
  const session = connection;
  if (session.access && session.access.expiresAt > Date.now() + 30_000) return session.access.token;
  session.refreshing ??= withVaultLock(() => rotate(tcw, session))
    .catch(error => { throw error instanceof Unavailable ? error : new Unavailable(VAULT_UNAVAILABLE); })
    .finally(() => { session.refreshing = undefined; });
  const token = await session.refreshing;
  return current(tcw, session) ? token : null;
}

/** Recheck after audio extraction and between peers. A 401 rejects access,
 * not necessarily renewal. A peer refusal (403/404) never disconnects One. */
export async function voiceprintFetch(tcw: TinyCloudWeb, url: string, init: RequestInit): Promise<Response> {
  if (!url.startsWith(`${API}/api/biometrics/`)) throw new Error("Unregistered OpenKey host.");
  const id = generation();
  let rejected: Response | undefined;
  for (;;) {
    const token = await getVoiceprintToken(tcw, API);
    if (!token || generation() !== id || !voiceprintAccount(tcw)) {
      if (rejected) return rejected;
      throw new Denied(RECONNECT);
    }
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    const response = await fetch(url, { ...init, ...request, headers });
    if (response.status !== 401 || rejected) return response;
    rejected = response;
    if (connection?.access?.token === token) connection.access = undefined;
  }
}

/** Called from a click, never from background matching or invite polling. */
export async function connectVoiceprints(tcw: TinyCloudWeb, api: string): Promise<void> {
  if (api !== API) throw new Error("Voiceprint authorization requires the registered OpenKey host.");
  const did = voiceprintAccount(tcw);
  if (!did || !voiceprintNamingEnabled()) throw new Error(WRONG_ACCOUNT);
  const before = { did, generation: generation() ?? fenceConnection() };
  const redirect = platform === "web" ? `${location.origin}/voiceprint-connect/`
    : platform === "tauri" ? "http://127.0.0.1:49173/oauth/voiceprints" : "xyz.tinycloud.exo://oauth/voiceprints";
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  // Open the browser popup synchronously, before user activation expires.
  const popup = platform === "web" ? window.open("about:blank", "_blank", "popup,width=500,height=720") : null;
  if (platform === "web" && !popup) throw new Error("Allow pop-ups to connect OpenKey.");
  if (popup) popup.opener = null;
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const query = new URLSearchParams({
      client_id: CLIENT_ID, response_type: "code", redirect_uri: redirect, state,
      scope: "openid offline_access", code_challenge_method: "S256", code_challenge: base64url(new Uint8Array(digest)),
    });
    const url = `${OAUTH}/authorize?${query}`;
    const code = popup ? await authorizeWeb(popup, url, state)
      : platform === "tauri" ? await (await import("./voiceprintDesktop")).authorizeVoiceprintDesktop(url, state)
      : await (await import("./voiceprintMobile")).authorizeVoiceprintMobile(url, state);
    if (!current(tcw, before)) throw new Error("Connection cancelled.");
    const credentials = await exchange({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirect });
    const durable = voiceprintFamilyEnabled();
    if (!durable) {
      // The preview-capable registration must not overwrite (or activate)
      // the production connection, even if a build changes on the same host.
      if (!current(tcw, before)) throw new Denied("Connection cancelled.");
      connection = { ...before, access: credentials.access, temporary: credentials.refresh };
      return;
    }
    await verifyWallet(credentials.access, did);
    await withVaultLock(async () => {
      if (!current(tcw, before)) throw new Denied("Connection cancelled.");
      const id = crypto.randomUUID();
      const record: Renewal = { issuer: ISSUER, client: CLIENT_ID, did, generation: id, refresh: credentials.refresh, pending: false };
      const value = JSON.stringify(record);
      await writeVault(value);
      // Some private browsers accept a CryptoKey but cannot restore it.
      if (await readVault() !== value) throw new Error(VAULT_UNAVAILABLE);
      if (!current(tcw, before)) {
        await clearVault();
        throw new Denied("Connection cancelled.");
      }
      setGeneration(id);
      connection = { did, generation: id, access: credentials.access };
    }).catch(error => { throw error instanceof Denied ? error : new Error(VAULT_UNAVAILABLE); });
  } finally {
    popup?.close();
  }
}

async function authorizeWeb(popup: Window, url: string, state: string): Promise<string> {
  const channel = new BroadcastChannel(`voiceprint:${state}`);
  let timeout: number | undefined;
  let closed: number | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      timeout = window.setTimeout(() => reject(new Error("OpenKey connection timed out. Please try again.")), 180_000);
      closed = window.setInterval(() => {
        if (popup.closed) reject(new Error("OpenKey connection cancelled."));
      }, 1000);
      channel.onmessage = ({ data }) => {
        if (data?.state !== state) return;
        if (typeof data.code === "string" && data.code) resolve(data.code);
        else reject(new Error("OpenKey authorization was not approved."));
      };
      popup.location.replace(url);
    });
  } finally {
    clearTimeout(timeout);
    clearInterval(closed);
    channel.close();
  }
}
