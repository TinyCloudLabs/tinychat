import type { TinyCloudWeb } from "@tinycloud/web-sdk";

// Public SPA client. The SDK's oauth.connect hardcodes openid, so it cannot request a refresh token.
const CLIENT_ID = "ok_ccf666bc53fea5f391fc2fac38f60d60";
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
  const popup = window.open("about:blank", "_blank", "popup,width=500,height=720");
  if (!popup) throw new Error("Allow pop-ups to connect OpenKey.");
  popup.opener = null;
  const redirect = `${location.origin}/voiceprint-connect/`;
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const channel = new BroadcastChannel(`voiceprint:${state}`);
  let timeout: number | undefined;
  let closed: number | undefined;
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const query = new URLSearchParams({
      client_id: CLIENT_ID, response_type: "code", redirect_uri: redirect, state,
      scope: "openid offline_access", code_challenge_method: "S256", code_challenge: base64url(new Uint8Array(digest)),
    });
    // ES2022 webviews do not all support Promise.withResolvers.
    const code = await new Promise<string>((resolve, reject) => {
      timeout = window.setTimeout(() => reject(new Error("OpenKey connection timed out. Please try again.")), 180_000);
      closed = window.setInterval(() => {
        if (popup.closed) reject(new Error("OpenKey connection cancelled."));
      }, 1000);
      channel.onmessage = ({ data }) => {
        if (data?.state !== state) return;
        if (typeof data.code === "string" && data.code) resolve(data.code);
        else reject(new Error("OpenKey authorization was not approved."));
      };
      popup.location.replace(`${OAUTH}/authorize?${query}`);
    });
    const credentials = await exchange({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirect });
    sessions.set(tcw, credentials);
  } finally {
    clearTimeout(timeout);
    clearInterval(closed);
    channel.close();
    popup.close();
  }
}
