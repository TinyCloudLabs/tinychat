import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { appPlatform } from "../platform";

// Even when a peer approves both clients, each device signs in independently.
// Mac and phone share a public PKCE client; web has its own HTTPS callbacks.
const platform = appPlatform();
const CLIENT_ID = platform === "web" ? "ok_ccf666bc53fea5f391fc2fac38f60d60" : "ok_8612b49215b1b22710ddb40f4a6d1828";
const API = "https://api.openkey.so";
const OAUTH = `${API}/api/auth/oauth2`;

interface Credentials {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  refreshing?: Promise<string | null>;
}

// Keep both tokens out of KV, URLs and persistent browser storage. A new One session must reconnect.
const sessions = new WeakMap<TinyCloudWeb, Credentials>();

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function exchange(params: Record<string, string>): Promise<Credentials> {
  const response = await fetch(`${OAUTH}/token`, {
    method: "POST",
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
  });
  if (!response.ok) throw new Error("OpenKey authorization expired. Please reconnect.");
  const { access_token, refresh_token, expires_in } = await response.json();
  if (typeof access_token !== "string" || !access_token || !Number.isFinite(expires_in) || expires_in <= 0) {
    throw new Error("Invalid token response from OpenKey.");
  }
  return {
    accessToken: access_token,
    refreshToken: typeof refresh_token === "string" ? refresh_token : params.refresh_token,
    expiresAt: Date.now() + expires_in * 1000,
  };
}

export async function getVoiceprintToken(tcw: TinyCloudWeb, api: string): Promise<string | null> {
  const current = sessions.get(tcw);
  if (api !== API || !current) return null;
  if (current.expiresAt > Date.now() + 30_000) return current.accessToken;
  if (!current.refreshToken) return null;
  // Matching and invite polling can race. A rotating refresh token can be spent only once.
  return current.refreshing ??= exchange({ grant_type: "refresh_token", refresh_token: current.refreshToken })
    .then((next) => {
      if (sessions.get(tcw) !== current) return null;
      sessions.set(tcw, next);
      return next.accessToken;
    }).catch(() => {
      if (sessions.get(tcw) === current) sessions.delete(tcw);
      return null;
    });
}

/** Called from a click, never from background matching or invite polling. */
export async function connectVoiceprints(tcw: TinyCloudWeb, api: string): Promise<void> {
  if (api !== API) throw new Error("Voiceprint authorization requires the registered OpenKey host.");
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
    const credentials = await exchange({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirect });
    sessions.set(tcw, credentials);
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
