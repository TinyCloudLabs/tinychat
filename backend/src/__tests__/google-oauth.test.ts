import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { AddressInfo } from "node:net";

import {
  GOOGLE_AUTHORIZE_ENDPOINT,
  GOOGLE_MEET_SCOPES,
  GOOGLE_AUTOJOIN_SCOPES,
  GOOGLE_REVOKE_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
  GoogleOAuthClient,
  GoogleOAuthError,
  googleDesktopClientSecret,
  googleMeetOAuthEnabled,
  googleOAuthConfigFromEnv,
  validDesktopRedirectUri,
  type GoogleOAuthConfig,
  type GoogleOAuthPort,
  type GoogleTokenPayload,
} from "../services/google-oauth.js";
import { frontendOriginsFromEnv, HOME_WEB_ORIGIN, TINYCHAT_WEB_ORIGIN, TINYCLOUD_ONE_WEB_ORIGIN } from "../cors-origins.js";
import {
  createGoogleOAuthRouter,
  encodeForScript,
  isValidOAuthState,
  isValidPkceChallenge,
  NATIVE_OAUTH_NOT_COMPLETED,
  NATIVE_OAUTH_RETURN_URL,
  normalizeAppOrigin,
  oauthReturnClient,
  renderCallbackPage,
} from "../routes/google-oauth.js";
import { applySecurityDefaults } from "../security.js";
import { browserTokenPayload } from "../services/calendar-autojoin-connection.js";

/**
 * WP-A tests (gmeet-connector plan §8): the OAuth client's Google-specific parameters, the
 * env-config's armed-but-unregistered boot failure, the route shapes, and the two structural pins
 * the design leans on — the callback page's target-origin pinning and NO PERSISTENCE.
 *
 * Every fixture below is obviously fake. No real client id, no real secret, and no network: the
 * client takes an injected `fetchImpl` and the router takes an injected port.
 */

const CLIENT_ID = "test-client-id.apps.googleusercontent.com";
const CLIENT_SECRET = "test-client-secret";
const REDIRECT_URI = "https://api.example.test/api/connectors/google/oauth/callback";
const APP_ORIGIN = "https://app.example.test";

const TEST_CONFIG: GoogleOAuthConfig = {
  enabled: true,
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  redirectUri: REDIRECT_URI,
  scope: GOOGLE_MEET_SCOPES,
  authorizeEndpoint: GOOGLE_AUTHORIZE_ENDPOINT,
  tokenEndpoint: GOOGLE_TOKEN_ENDPOINT,
  revokeEndpoint: GOOGLE_REVOKE_ENDPOINT,
};

/** 43 chars — a real S256 challenge width. */
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const STATE = "state-0123456789abcdef";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";

interface RecordedRequest {
  url: string;
  init: RequestInit | undefined;
  body: URLSearchParams;
}

/** A `fetch` stand-in that records the form body and replies with a canned response. */
function recordingFetch(
  reply: () => Response,
): { impl: typeof fetch; calls: RecordedRequest[] } {
  const calls: RecordedRequest[] = [];
  const impl = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    calls.push({
      url: String(input),
      init,
      body: new URLSearchParams(String(init?.body ?? "")),
    });
    return reply();
  }) as unknown as typeof fetch;
  return { impl, calls };
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// ── authorizeUrl ─────────────────────────────────────────────────────

describe("authorizeUrl", () => {
  const client = new GoogleOAuthClient(TEST_CONFIG);
  const url = new URL(client.authorizeUrl({ state: STATE, challenge: CHALLENGE }));

  test("targets Google's authorize endpoint with response_type=code", () => {
    expect(`${url.origin}${url.pathname}`).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
  });

  test("carries PKCE S256", () => {
    expect(url.searchParams.get("code_challenge")).toBe(CHALLENGE);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });

  test("requests Meet/Drive/Docs scopes and OpenID account identity", () => {
    const scope = url.searchParams.get("scope") ?? "";
    expect(scope).toBe(
      "https://www.googleapis.com/auth/meetings.space.readonly " +
        "https://www.googleapis.com/auth/meetings.space.settings " +
        "https://www.googleapis.com/auth/drive.metadata.readonly " +
        "https://www.googleapis.com/auth/documents.readonly openid",
    );
    expect(scope.split(" ")).toHaveLength(5);
    expect(scope).not.toContain("calendar");
  });

  test("carries access_type=offline AND prompt=consent (no refresh token without BOTH)", () => {
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
  });

  test("uses the configured redirect_uri and passes state through", () => {
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(url.searchParams.get("state")).toBe(STATE);
  });
});

// ── exchangeCode / refresh / revoke ──────────────────────────────────

describe("exchangeCode", () => {
  test("posts code_verifier AND client_secret to Google's token endpoint", async () => {
    const { impl, calls } = recordingFetch(() =>
      jsonResponse(200, {
        access_token: "fake-access-token",
        refresh_token: "fake-refresh-token",
        expires_in: 3599,
        token_type: "Bearer",
        scope: GOOGLE_MEET_SCOPES,
      }),
    );
    const client = new GoogleOAuthClient(TEST_CONFIG, { fetchImpl: impl });
    const payload = await client.exchangeCode({
      code: "fake-auth-code",
      verifier: VERIFIER,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://oauth2.googleapis.com/token");
    const body = calls[0]?.body as URLSearchParams;
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("fake-auth-code");
    expect(body.get("code_verifier")).toBe(VERIFIER);
    expect(body.get("client_secret")).toBe(CLIENT_SECRET);
    expect(body.get("client_id")).toBe(CLIENT_ID);
    expect(body.get("redirect_uri")).toBe(REDIRECT_URI);

    expect(payload.access_token).toBe("fake-access-token");
    expect(payload.refresh_token).toBe("fake-refresh-token");
    expect(payload.expires_in).toBe(3599);
  });

  test("drops fields the browser has no business receiving (id_token)", async () => {
    const { impl } = recordingFetch(() =>
      jsonResponse(200, {
        access_token: "fake-access-token",
        id_token: "fake.id.token",
      }),
    );
    const client = new GoogleOAuthClient(TEST_CONFIG, { fetchImpl: impl, verifyIdToken: async () => ({ sub: "verified-subject" }) });
    const payload = await client.exchangeCode({
      code: "fake-auth-code",
      verifier: VERIFIER,
    });
    expect(payload).toEqual({ access_token: "fake-access-token", subject: "verified-subject" });
    expect(payload).not.toHaveProperty("id_token");
  });
});

describe("TC-1100 verified connector identity", () => {
  test("a non-autojoin exchange verifies OIDC identity with its client audience", async () => {
    const upstream = recordingFetch(() => jsonResponse(200, { access_token: "synthetic-access", id_token: "synthetic-id-token" }));
    const calls: string[][] = [];
    const client = new GoogleOAuthClient(TEST_CONFIG, { fetchImpl: upstream.impl, verifyIdToken: async (...args) => {
      calls.push(args); return { sub: "verified-google-subject" };
    } });
    expect(await client.exchangeCode({ code: "code", verifier: VERIFIER })).toEqual({ access_token: "synthetic-access", subject: "verified-google-subject" });
    expect(calls).toEqual([["synthetic-id-token", CLIENT_ID]]);
  });

  test("a legacy exchange without an ID token cannot invent a subject", async () => {
    const upstream = recordingFetch(() => jsonResponse(200, { access_token: "synthetic-access", subject: "unverified-subject" }));
    const client = new GoogleOAuthClient(TEST_CONFIG, { fetchImpl: upstream.impl });
    expect(await client.exchangeCode({ code: "code", verifier: VERIFIER })).toEqual({ access_token: "synthetic-access" });
  });

  test("an unverifiable connector ID token succeeds with an unknown subject", async () => {
    const upstream = recordingFetch(() => jsonResponse(200, { access_token: "synthetic-access", id_token: "synthetic-id-token" }));
    const client = new GoogleOAuthClient(TEST_CONFIG, { fetchImpl: upstream.impl, verifyIdToken: async () => { throw new Error("Synthetic verification failure"); } });
    expect(await client.exchangeCode({ code: "code", verifier: VERIFIER })).toEqual({ access_token: "synthetic-access" });
  });
});

describe("refresh", () => {
  test("uses grant_type=refresh_token with client id + secret", async () => {
    const { impl, calls } = recordingFetch(() =>
      jsonResponse(200, { access_token: "fresh-access-token", expires_in: 3599 }),
    );
    const client = new GoogleOAuthClient(TEST_CONFIG, { fetchImpl: impl });
    const payload = await client.refresh("fake-refresh-token");

    expect(calls[0]?.url).toBe("https://oauth2.googleapis.com/token");
    const body = calls[0]?.body as URLSearchParams;
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("fake-refresh-token");
    expect(body.get("client_id")).toBe(CLIENT_ID);
    expect(body.get("client_secret")).toBe(CLIENT_SECRET);
    expect(body.get("code_verifier")).toBeNull();
    expect(payload.access_token).toBe("fresh-access-token");
  });
});

describe("revoke", () => {
  test("posts the token to Google's revoke endpoint and tolerates an empty body", async () => {
    const { impl, calls } = recordingFetch(() => new Response("", { status: 200 }));
    const client = new GoogleOAuthClient(TEST_CONFIG, { fetchImpl: impl });
    await client.revoke("fake-refresh-token");
    expect(calls[0]?.url).toBe("https://oauth2.googleapis.com/revoke");
    expect(calls[0]?.body.get("token")).toBe("fake-refresh-token");
  });
});

// ── Structured error preservation ────────────────────────────────────

describe("google error preservation", () => {
  test("a 4xx surfaces status + error code + description", async () => {
    const { impl } = recordingFetch(() =>
      jsonResponse(400, {
        error: "invalid_grant",
        error_description: "Token has been expired or revoked.",
      }),
    );
    const client = new GoogleOAuthClient(TEST_CONFIG, { fetchImpl: impl });

    let thrown: unknown;
    try {
      await client.refresh("fake-refresh-token");
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(GoogleOAuthError);
    const error = thrown as GoogleOAuthError;
    expect(error.status).toBe(400);
    expect(error.error).toBe("invalid_grant");
    expect(error.errorDescription).toBe("Token has been expired or revoked.");
    // The distinction the UI branches on survives — and no token rides along.
    expect(error.message).not.toContain("fake-refresh-token");
    expect(error.message).not.toContain(CLIENT_SECRET);
  });

  test("a 429 slow_down keeps its status so the caller can back off", async () => {
    const { impl } = recordingFetch(() =>
      jsonResponse(429, { error: "slow_down", error_description: "Rate limited" }),
    );
    const client = new GoogleOAuthClient(TEST_CONFIG, { fetchImpl: impl });
    const error = (await client
      .refresh("fake-refresh-token")
      .catch((e: unknown) => e)) as GoogleOAuthError;
    expect(error.status).toBe(429);
    expect(error.error).toBe("slow_down");
  });

  test("an error body that echoes the request's secrets is redacted", async () => {
    const { impl } = recordingFetch(() =>
      jsonResponse(400, {
        error: "invalid_request",
        error_description: `rejected code fake-auth-code with secret ${CLIENT_SECRET}`,
      }),
    );
    const client = new GoogleOAuthClient(TEST_CONFIG, { fetchImpl: impl });
    const error = (await client
      .exchangeCode({ code: "fake-auth-code", verifier: VERIFIER })
      .catch((e: unknown) => e)) as GoogleOAuthError;

    expect(error.status).toBe(400);
    expect(error.error).toBe("invalid_request");
    expect(error.errorDescription).not.toContain(CLIENT_SECRET);
    expect(error.errorDescription).not.toContain("fake-auth-code");
    expect(error.errorDescription).toContain("[redacted]");
    expect(error.message).not.toContain(CLIENT_SECRET);
  });

  test("a network failure is status 0 / network_error and carries no request detail", async () => {
    const impl = (async () => {
      throw new Error(`connect failed for token fake-refresh-token`);
    }) as unknown as typeof fetch;
    const client = new GoogleOAuthClient(TEST_CONFIG, { fetchImpl: impl });
    const error = (await client
      .refresh("fake-refresh-token")
      .catch((e: unknown) => e)) as GoogleOAuthError;
    expect(error.status).toBe(0);
    expect(error.error).toBe("network_error");
    expect(error.message).not.toContain("fake-refresh-token");
  });

  test("a 200 with no access token is an invalid_response, body not echoed", async () => {
    const { impl } = recordingFetch(() =>
      jsonResponse(200, { unexpected: "fake-refresh-token" }),
    );
    const client = new GoogleOAuthClient(TEST_CONFIG, { fetchImpl: impl });
    const error = (await client
      .refresh("fake-refresh-token")
      .catch((e: unknown) => e)) as GoogleOAuthError;
    expect(error.error).toBe("invalid_response");
    expect(error.message).not.toContain("fake-refresh-token");
  });
});

// ── googleOAuthConfigFromEnv ─────────────────────────────────────────

describe("googleOAuthConfigFromEnv", () => {
  const ARMED = {
    GOOGLE_MEET_OAUTH_ENABLED: "true",
    GOOGLE_OAUTH_CLIENT_ID: CLIENT_ID,
    GOOGLE_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
    GOOGLE_OAUTH_REDIRECT_URI: REDIRECT_URI,
  } as unknown as NodeJS.ProcessEnv;

  test("unarmed returns a disabled config WITHOUT throwing, even with nothing else set", () => {
    const config = googleOAuthConfigFromEnv({} as NodeJS.ProcessEnv);
    expect(config.enabled).toBe(false);
    expect(config.clientId).toBe("");
    expect(config.clientSecret).toBe("");
    expect(googleMeetOAuthEnabled({} as NodeJS.ProcessEnv)).toBe(false);
  });

  test("the flag is exact-match 'true' (a stray value does not arm)", () => {
    expect(
      googleMeetOAuthEnabled({
        GOOGLE_MEET_OAUTH_ENABLED: "1",
      } as unknown as NodeJS.ProcessEnv),
    ).toBe(false);
    expect(googleOAuthConfigFromEnv({
      GOOGLE_MEET_OAUTH_ENABLED: "yes",
    } as unknown as NodeJS.ProcessEnv).enabled).toBe(false);
  });

  test("armed + complete returns an enabled config with the pinned endpoints", () => {
    const config = googleOAuthConfigFromEnv(ARMED);
    expect(config.enabled).toBe(true);
    expect(config.clientId).toBe(CLIENT_ID);
    expect(config.redirectUri).toBe(REDIRECT_URI);
    expect(config.tokenEndpoint).toBe("https://oauth2.googleapis.com/token");
    expect(config.revokeEndpoint).toBe("https://oauth2.googleapis.com/revoke");
    expect(config.scope).toBe(GOOGLE_MEET_SCOPES);
  });

  for (const missing of [
    "GOOGLE_OAUTH_CLIENT_ID",
    "GOOGLE_OAUTH_CLIENT_SECRET",
    "GOOGLE_OAUTH_REDIRECT_URI",
  ]) {
    test(`armed but missing ${missing} THROWS at boot`, () => {
      const env = { ...ARMED } as Record<string, string>;
      delete env[missing];
      expect(() =>
        googleOAuthConfigFromEnv(env as unknown as NodeJS.ProcessEnv),
      ).toThrow(missing);
    });

    test(`armed with an empty ${missing} THROWS at boot`, () => {
      const env = { ...ARMED, [missing]: "   " } as unknown as NodeJS.ProcessEnv;
      expect(() => googleOAuthConfigFromEnv(env)).toThrow(missing);
    });
  }

  test("the boot failure names the vars, never their values", () => {
    const env = { ...ARMED } as Record<string, string>;
    delete env.GOOGLE_OAUTH_CLIENT_SECRET;
    let message = "";
    try {
      googleOAuthConfigFromEnv(env as unknown as NodeJS.ProcessEnv);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("GOOGLE_OAUTH_CLIENT_SECRET");
    expect(message).not.toContain(CLIENT_ID);
    expect(message).not.toContain(REDIRECT_URI);
  });
});

// ── Param validators + script encoding ───────────────────────────────

describe("param shape validation", () => {
  test("state must be bounded unreserved characters", () => {
    expect(isValidOAuthState(STATE)).toBe(true);
    expect(isValidOAuthState("")).toBe(false);
    expect(isValidOAuthState("short")).toBe(false);
    expect(isValidOAuthState("a".repeat(513))).toBe(false);
    expect(isValidOAuthState("state with spaces!!!!!!!")).toBe(false);
    expect(isValidOAuthState(undefined)).toBe(false);
  });

  test("the PKCE challenge must be RFC 7636 shaped", () => {
    expect(isValidPkceChallenge(CHALLENGE)).toBe(true);
    expect(isValidPkceChallenge("too-short")).toBe(false);
    expect(isValidPkceChallenge("a".repeat(129))).toBe(false);
    expect(isValidPkceChallenge(`${CHALLENGE.slice(0, 42)}/`)).toBe(false);
  });
});

describe("encodeForScript", () => {
  test("neutralises a </script> breakout", () => {
    const encoded = encodeForScript("</script><img src=x onerror=alert(1)>");
    expect(encoded).not.toContain("</script>");
    expect(encoded).not.toContain("<");
    expect(encoded).not.toContain(">");
    // Still a faithful JS string literal: it parses back to the original.
    expect(JSON.parse(encoded)).toBe("</script><img src=x onerror=alert(1)>");
  });

  test("escapes the JS line terminators JSON permits raw", () => {
    const encoded = encodeForScript("a\u2028b\u2029c");
    expect(encoded).not.toContain("\u2028");
    expect(encoded).not.toContain("\u2029");
    expect(JSON.parse(encoded)).toBe("a\u2028b\u2029c");
  });
});

describe("normalizeAppOrigin", () => {
  test("reduces a URL to its origin", () => {
    expect(normalizeAppOrigin("https://app.example.test/chat?x=1")).toBe(
      "https://app.example.test",
    );
  });

  test("refuses a wildcard and anything that is not a URL", () => {
    expect(() => normalizeAppOrigin("*")).toThrow();
    expect(() => normalizeAppOrigin("app.example.test")).toThrow();
    expect(() => normalizeAppOrigin("")).toThrow();
  });
});

// ── Routes ───────────────────────────────────────────────────────────

class FakeOAuthPort implements GoogleOAuthPort {
  authorizeCalls: Array<{ state: string; challenge: string }> = [];
  exchangeCalls: Array<{ code: string; verifier: string }> = [];
  refreshCalls: string[] = [];
  revokeCalls: string[] = [];
  failWith: unknown = null;

  authorizeUrl(input: { state: string; challenge: string }): string {
    this.authorizeCalls.push(input);
    return new GoogleOAuthClient(TEST_CONFIG).authorizeUrl(input);
  }

  async exchangeCode(input: {
    code: string;
    verifier: string;
  }): Promise<GoogleTokenPayload> {
    this.exchangeCalls.push(input);
    if (this.failWith !== null) throw this.failWith;
    return { access_token: "fake-access-token", refresh_token: "fake-refresh-token" };
  }

  async refresh(refreshToken: string): Promise<GoogleTokenPayload> {
    this.refreshCalls.push(refreshToken);
    if (this.failWith !== null) throw this.failWith;
    return { access_token: "fake-access-token", expires_in: 3599 };
  }

  async revoke(token: string): Promise<void> {
    this.revokeCalls.push(token);
    if (this.failWith !== null) throw this.failWith;
  }
}

let port: FakeOAuthPort;
let server: ReturnType<express.Express["listen"]>;
let base: string;

beforeEach(async () => {
  port = new FakeOAuthPort();
  const app = express();
  app.use(express.json());
  app.use(
    "/api/connectors/google/oauth",
    createGoogleOAuthRouter({
      oauth: port,
      config: TEST_CONFIG,
      appOrigin: APP_ORIGIN,
      // On here so the native suites below exercise the return; the default (off) has its own suite.
      nativeReturn: true,
    }),
  );
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/connectors/google/oauth`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("desktop loopback OAuth", () => {
  test("Desktop token exchange sends PKCE and the exact loopback URI without a web client secret", async () => {
    let posted: URLSearchParams | null = null;
    const client = new GoogleOAuthClient({ ...TEST_CONFIG, clientId: "desktop-client.apps.googleusercontent.com",
      clientSecret: "", redirectUri: "http://127.0.0.1:49152/oauth/google" }, {
      fetchImpl: (async (_url, init) => {
        posted = new URLSearchParams(init?.body as string);
        return new Response(JSON.stringify({ access_token: "fake-access-token", refresh_token: "fake-refresh-token" }),
          { status: 200, headers: { "Content-Type": "application/json" } });
      }) as typeof fetch,
    });
    await client.exchangeCode({ code: "fake-code", verifier: VERIFIER });
    expect(posted?.get("code_verifier")).toBe(VERIFIER);
    expect(posted?.get("redirect_uri")).toBe("http://127.0.0.1:49152/oauth/google");
    expect(posted?.has("client_secret")).toBe(false);
  });

  test("accepts only exact ephemeral 127.0.0.1 callback URLs", () => {
    expect(validDesktopRedirectUri("http://127.0.0.1:49152/oauth/google")).toBe(true);
    for (const uri of ["http://localhost:49152/oauth/google", "http://127.0.0.2:49152/oauth/google",
      "http://127.0.0.1:49152/other", "http://127.0.0.1:49152/oauth/google?x=1",
      "https://127.0.0.1:49152/oauth/google", "http://127.0.0.1/oauth/google"]) {
      expect(validDesktopRedirectUri(uri)).toBe(false);
    }
  });

  test("uses the Desktop client and exact redirect URI for start and exchange", async () => {
    const desktop = new FakeOAuthPort();
    const uris: string[] = [];
    const app = express(); app.use(express.json());
    app.use("/oauth", createGoogleOAuthRouter({ oauth: port, config: TEST_CONFIG, appOrigin: APP_ORIGIN,
      desktopClientId: "desktop-client.apps.googleusercontent.com",
      desktopOAuth: (uri) => { uris.push(uri); return desktop; },
    }));
    const listener = app.listen(0);
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const local = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/oauth`;
    const redirectUri = "http://127.0.0.1:49152/oauth/google";
    try {
      const started = await fetch(`${local}/desktop/start?${new URLSearchParams({ state: STATE, challenge: CHALLENGE, redirectUri })}`);
      expect(started.status).toBe(200);
      expect(desktop.authorizeCalls).toEqual([{ state: STATE, challenge: CHALLENGE }]);
      const bad = await fetch(`${local}/desktop/start?${new URLSearchParams({ state: STATE, challenge: CHALLENGE, redirectUri: "http://evil.test/oauth/google" })}`);
      expect(bad.status).toBe(400);
      for (const tagged of ["home.abcdefghijklmnopqrstuvwx", `hometab.${Buffer.from("/chat").toString("base64url")}.abcdefghijklmnopqrstuvwx`]) {
        const refused = await fetch(`${local}/desktop/start?${new URLSearchParams({ state: tagged, challenge: CHALLENGE, redirectUri })}`);
        expect(refused.status).toBe(400);
      }
      const exchanged = await fetch(`${local}/exchange`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "fake-code", verifier: VERIFIER, desktopRedirectUri: redirectUri }) });
      expect(exchanged.status).toBe(200);
      expect(desktop.exchangeCalls).toEqual([{ code: "fake-code", verifier: VERIFIER }]);
      expect(uris).toEqual([redirectUri, redirectUri]);
      expect(port.exchangeCalls).toEqual([]);
      const badVerifier = await fetch(`${local}/exchange`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "fake-code", verifier: "short", desktopRedirectUri: redirectUri }) });
      expect(badVerifier.status).toBe(400);
      const refreshed = await fetch(`${local}/refresh`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: "desktop-refresh", client: "desktop" }) });
      expect(refreshed.status).toBe(200);
      expect(desktop.refreshCalls).toEqual(["desktop-refresh"]);
      expect(port.refreshCalls).toEqual([]);
    } finally { await new Promise<void>((resolve) => listener.close(() => resolve())); }
  });

  test("forwards desktopClientSecret (and not the web secret) on exchange and refresh, and redacts it on errors", async () => {
    expect(googleDesktopClientSecret({})).toBe("");
    expect(googleDesktopClientSecret({ GOOGLE_OAUTH_DESKTOP_CLIENT_SECRET: "  desktop-secret-value  " })).toBe("desktop-secret-value");

    const desktopId = "desktop-client.apps.googleusercontent.com";
    const desktopSecret = "desktop-secret-987654321";
    const seen: URLSearchParams[] = [];
    let nextResponse: () => Response = () =>
      new Response(JSON.stringify({ access_token: "desktop-access", refresh_token: "desktop-refresh", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === TEST_CONFIG.tokenEndpoint) {
        seen.push(new URLSearchParams(String(init?.body ?? "")));
        return nextResponse();
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const app = express(); app.use(express.json());
    app.use("/oauth", createGoogleOAuthRouter({
      oauth: port,
      config: TEST_CONFIG,
      appOrigin: APP_ORIGIN,
      desktopClientId: desktopId,
      desktopClientSecret: desktopSecret,
    }));
    const listener = app.listen(0);
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const local = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/oauth`;
    const redirectUri = "http://127.0.0.1:49152/oauth/google";
    try {
      const exchanged = await realFetch(`${local}/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "fake-code", verifier: VERIFIER, desktopRedirectUri: redirectUri }),
      });
      expect(exchanged.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.get("client_id")).toBe(desktopId);
      expect(seen[0]?.get("client_secret")).toBe(desktopSecret);
      expect(seen[0]?.get("redirect_uri")).toBe(redirectUri);

      const refreshed = await realFetch(`${local}/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: "desktop-refresh", client: "desktop" }),
      });
      expect(refreshed.status).toBe(200);
      expect(seen).toHaveLength(2);
      expect(seen[1]?.get("client_id")).toBe(desktopId);
      expect(seen[1]?.get("client_secret")).toBe(desktopSecret);

      nextResponse = () =>
        new Response(JSON.stringify({ error: "invalid_client", error_description: `bad ${desktopSecret}` }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      const failed = await realFetch(`${local}/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: "desktop-refresh", client: "desktop" }),
      });
      expect(failed.status).toBe(400);
      const body = await failed.json() as { error?: string; error_description?: string };
      expect(body.error).toBe("invalid_client");
      expect(body.error_description).not.toContain(desktopSecret);
      expect(body.error_description).toContain("[redacted]");
    } finally {
      globalThis.fetch = realFetch;
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  });
});

describe("same-tab browser return", () => {
  test("redirects only to the pinned app origin and path", async () => {
    const state = `tab.${Buffer.from("/connectors").toString("base64url")}.abcdefghijklmnopqrstuvwx`;
    const started = await fetch(`${base}/start?${new URLSearchParams({ state, challenge: CHALLENGE })}`, { redirect: "manual" });
    expect(started.status).toBe(302);
    const returned = await fetch(`${base}/callback?${new URLSearchParams({ state, code: "fake-code" })}`, { redirect: "manual" });
    expect(returned.status).toBe(302);
    const target = new URL(returned.headers.get("location")!);
    expect(target.origin).toBe(APP_ORIGIN);
    expect(target.pathname).toBe("/connectors");
    expect(target.searchParams.get("google_oauth_code")).toBe("fake-code");
    expect(target.searchParams.get("state")).toBe(state);
  });
});

describe("GET /start", () => {
  test("302s to Google with the minted params", async () => {
    const response = await fetch(
      `${base}/start?state=${STATE}&challenge=${CHALLENGE}`,
      { redirect: "manual" },
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.host).toBe("accounts.google.com");
    expect(location.searchParams.get("state")).toBe(STATE);
    expect(location.searchParams.get("code_challenge")).toBe(CHALLENGE);
    expect(location.searchParams.get("access_type")).toBe("offline");
    expect(location.searchParams.get("prompt")).toBe("consent");
  });

  for (const [label, query] of [
    ["missing both", ""],
    ["missing challenge", `?state=${STATE}`],
    ["missing state", `?challenge=${CHALLENGE}`],
    ["short state", `?state=abc&challenge=${CHALLENGE}`],
    ["absurd state", `?state=${"a".repeat(4096)}&challenge=${CHALLENGE}`],
    ["absurd challenge", `?state=${STATE}&challenge=${"a".repeat(4096)}`],
    ["challenge with a bad character", `?state=${STATE}&challenge=${"a".repeat(42)}%2F`],
    ["repeated state", `?state=${STATE}&state=${STATE}&challenge=${CHALLENGE}`],
  ] as const) {
    test(`rejects malformed params with 400 (${label})`, async () => {
      const response = await fetch(`${base}/start${query}`, {
        redirect: "manual",
      });
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
      expect(await response.json()).toEqual({ error: "invalid_request" });
    });
  }
});

describe("GET /callback", () => {
  test("returns a postMessage page pinned to the configured origin", async () => {
    const response = await fetch(
      `${base}/callback?code=fake-auth-code&state=${STATE}`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();

    expect(html).toContain("window.opener.postMessage");
    // The exact configured origin literal appears...
    expect(html).toContain(`"${APP_ORIGIN}"`);
    // ...and the wildcard target NEVER does, in any form.
    expect(html).not.toContain("*");
    expect(html).toContain("window.close()");
    expect(html).toContain("fake-auth-code");
    expect(html).toContain(STATE);
  });

  test("transits ONLY { code, state } — no token material", async () => {
    const html = await (
      await fetch(`${base}/callback?code=fake-auth-code&state=${STATE}`)
    ).text();
    const payload = html.match(/var payload = (\{.*?\});/)?.[1] ?? "";
    expect(JSON.parse(payload)).toEqual({
      code: "fake-auth-code",
      state: STATE,
    });
    expect(html).not.toContain("access_token");
    expect(html).not.toContain("refresh_token");
    expect(html).not.toContain(CLIENT_SECRET);
  });

  test("a code containing </script> cannot break out of the script block", async () => {
    const hostile = "</script><script>window.evil=1</script>";
    const html = await (
      await fetch(
        `${base}/callback?code=${encodeURIComponent(hostile)}&state=${STATE}`,
      )
    ).text();

    // Exactly ONE script element, and it is ours: the injected markup survives only as an inert
    // JS string literal (`window.evil` is present as text, and can never be present as code).
    expect(html.split("<script")).toHaveLength(2);
    expect(html.split("</script>")).toHaveLength(2);
    expect(html).toContain("\\u003c/script\\u003e");
    expect(html).not.toContain("<script>window.evil");
    const payload = html.match(/var payload = (\{.*?\});/)?.[1] ?? "";
    expect(JSON.parse(payload).code).toBe(hostile);
    // Nothing attacker-supplied reaches the document as markup: the only `<`/`>` in the page
    // belong to the static template, never to the interpolated payload.
    expect(payload).not.toContain("<");
    expect(payload).not.toContain(">");
  });

  test("a hostile state is encoded the same way", async () => {
    // Shape validation rejects it long before encoding — belt and braces on both.
    const response = await fetch(
      `${base}/callback?code=fake-auth-code&state=${encodeURIComponent("</script>")}`,
    );
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).not.toContain("postMessage");
    expect(html.split("</script>")).toHaveLength(1);
  });

  test("carries a locked-down CSP, no-store and no-referrer", async () => {
    const response = await fetch(
      `${base}/callback?code=fake-auth-code&state=${STATE}`,
    );
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'nonce-");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  test("a denial (no code) postMessages nothing", async () => {
    const response = await fetch(
      `${base}/callback?error=access_denied&state=${STATE}`,
    );
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).not.toContain("postMessage");
    expect(html).not.toContain(APP_ORIGIN);
  });

  test("an untagged state still gets exactly the postMessage page, byte for byte", async () => {
    // Every state the web SPA mints is untagged base64url. The TC-521 native branch must not
    // change one byte of what that flow receives: same status, same CSP, same document.
    const response = await fetch(
      `${base}/callback?code=fake-auth-code&state=${STATE}`,
      { redirect: "manual" },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    const csp = response.headers.get("content-security-policy") ?? "";
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1] ?? "";
    expect(nonce.length).toBeGreaterThan(0);
    expect(csp).toBe(
      `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    );
    expect(await response.text()).toBe(
      renderCallbackPage({ code: "fake-auth-code", state: STATE, appOrigin: APP_ORIGIN, nonce }),
    );
  });
});

// ── Native (Exo app) return — TC-521 ─────────────────────────────────
//
// The Exo app runs the flow in the system browser and tags its state `native.<nonce>`. For that
// tag ONLY, the callback 302s to a constant deep link; an unknown tag is refused, never defaulted.

/** A native state as the app mints it: the tag, then a 32-char base64url nonce. */
const NATIVE_STATE = "native.Q2hhbmdlTWVQbGVhc2VfMDEyMzQ1Njc4OQ";

/** The query of a native deep link, parsed; `null` if the target is not the constant. */
function nativeReturnQuery(location: string | null): URLSearchParams | null {
  if (location === null || !location.startsWith(`${NATIVE_OAUTH_RETURN_URL}?`)) return null;
  return new URLSearchParams(location.slice(NATIVE_OAUTH_RETURN_URL.length + 1));
}

describe("oauthReturnClient", () => {
  test("an untagged state (every state the web SPA mints) selects the web", () => {
    expect(oauthReturnClient(STATE)).toBe("web");
    expect(oauthReturnClient("AbC_-0123456789abcdefghijklmnopq")).toBe("web");
  });

  test("exactly `native.<base64url nonce>` selects the native app", () => {
    expect(oauthReturnClient(NATIVE_STATE)).toBe("native");
  });

  for (const [label, state] of [
    ["an unknown tag", "desktop.Q2hhbmdlTWVQbGVhc2VfMDEy"],
    ["a look-alike tag", "Native.Q2hhbmdlTWVQbGVhc2VfMDEy"],
    ["a tag with a prefix", "xnative.Q2hhbmdlTWVQbGVhc2VfMDEy"],
    ["a tag with a suffix", "native-x.Q2hhbmdlTWVQbGVhc2VfMDEy"],
    ["an empty tag", ".Q2hhbmdlTWVQbGVhc2VfMDEy"],
    ["a doubled tag", "native.native.Q2hhbmdlTWVQbGVhc2U"],
    ["a short nonce", "native.abc"],
    ["a nonce outside base64url", "native.Q2hhbmdlTWVQbGVh~c2VfMDEy"],
    ["an empty nonce", "native."],
  ] as const) {
    test(`refuses ${label}`, () => {
      expect(oauthReturnClient(state)).toBeNull();
    });
  }
});

describe("Home site return", () => {
  const NONCE = "abcdefghijklmnopqrstuvwx";
  const homeState = `home.${NONCE}`;
  const homeTabState = (path: string) => `hometab.${Buffer.from(path).toString("base64url")}.${NONCE}`;
  const start = (state: string) =>
    fetch(`${base}/start?${new URLSearchParams({ state, challenge: CHALLENGE })}`, { redirect: "manual" });
  const callback = (state: string, extra: Record<string, string> = { code: "fake-code" }) =>
    fetch(`${base}/callback?${new URLSearchParams({ state, ...extra })}`, { redirect: "manual" });

  test("a `home.` popup return postMessages the Home origin only", async () => {
    expect((await start(homeState)).status).toBe(302);
    const response = await callback(homeState);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(`"${HOME_WEB_ORIGIN}"`);
    expect(html).not.toContain(APP_ORIGIN);
    expect(html).toContain(`"state":"${homeState}"`);
    expect(html).toContain('"code":"fake-code"');
  });

  test("a `home.` return without a code postMessages nothing", async () => {
    const response = await callback(homeState, { error: "access_denied" });
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).not.toContain("postMessage");
    expect(html).not.toContain(HOME_WEB_ORIGIN);
  });

  test("a `hometab.` return redirects to the Home origin and the signed path", async () => {
    const state = homeTabState("/chat/connectors");
    expect((await start(state)).status).toBe(302);
    const returned = await callback(state);
    expect(returned.status).toBe(302);
    const target = new URL(returned.headers.get("location")!);
    expect(target.origin).toBe(HOME_WEB_ORIGIN);
    expect(target.pathname).toBe("/chat/connectors");
    expect(target.searchParams.get("google_oauth_code")).toBe("fake-code");
    expect(target.searchParams.get("state")).toBe(state);
  });

  test("a denied `hometab.` return carries the constant error back to the Home origin", async () => {
    const state = homeTabState("/chat/connectors");
    const returned = await callback(state, { error: "access_denied" });
    expect(returned.status).toBe(302);
    const target = new URL(returned.headers.get("location")!);
    expect(target.origin).toBe(HOME_WEB_ORIGIN);
    expect(target.searchParams.get("google_oauth_error")).toBe("not_completed");
    expect(target.searchParams.has("google_oauth_code")).toBe(false);
  });

  for (const [label, state] of [
    ["a protocol-relative path", homeTabState("//evil.example/x")],
    ["a path without a leading slash", homeTabState("chat")],
    ["a path with a query", homeTabState("/chat?x=1")],
    ["a path with a fragment", homeTabState("/chat#x")],
    ["a path with a backslash", homeTabState("/\\evil.example")],
    ["an over-long path", homeTabState(`/${"a".repeat(256)}`)],
    ["a path with a header-injection newline", homeTabState("/chat\r\nSet-Cookie:x")],
    ["a path with a trailing newline", homeTabState("/chat\n")],
    ["a short nonce", `hometab.${Buffer.from("/chat").toString("base64url")}.abc`],
    ["a short home nonce", "home.abc"],
    ["a home nonce outside base64url", `home.${NONCE}~`],
    ["a doubled home tag", `home.home.${NONCE}`],
    ["a look-alike tag", `Home.${NONCE}`],
    ["a prefixed tag", `xhome.${NONCE}`],
  ] as const) {
    test(`refuses ${label}`, async () => {
      // State is shape-valid (pattern allows `.`, `~`), so only the tag grammar can refuse it.
      expect(oauthReturnClient(state)).toBeNull();
      expect((await start(state)).status).toBe(400);
      const returned = await callback(state);
      expect(returned.status).toBe(400);
      expect(returned.headers.get("location")).toBeNull();
    });
  }

  test("untagged and `tab.` flows keep the configured app origin", async () => {
    const untagged = await (await callback(STATE)).text();
    expect(untagged).toContain(`"${APP_ORIGIN}"`);
    expect(untagged).not.toContain(HOME_WEB_ORIGIN);
    const tab = await callback(`tab.${Buffer.from("/connectors").toString("base64url")}.${NONCE}`);
    expect(new URL(tab.headers.get("location")!).origin).toBe(APP_ORIGIN);
  });
});

describe("both web origins (FRONTEND_URL on either site)", () => {
  const NONCE = "abcdefghijklmnopqrstuvwx";
  const tabState = (tag: "tab" | "hometab" | "onetab", path: string) => `${tag}.${Buffer.from(path).toString("base64url")}.${NONCE}`;

  async function withRouter(
    frontendUrl: string,
    env: NodeJS.ProcessEnv,
    run: (flow: {
      start: (state: string) => Promise<Response>;
      callback: (state: string, extra?: Record<string, string>) => Promise<Response>;
    }) => Promise<void>,
  ): Promise<void> {
    const app = express();
    app.use("/oauth", createGoogleOAuthRouter({
      oauth: new FakeOAuthPort(), config: TEST_CONFIG, appOrigin: frontendUrl,
      frontendOrigins: frontendOriginsFromEnv(frontendUrl, env),
    }));
    const listener = app.listen(0);
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/oauth`;
    try {
      await run({
        start: (state) => fetch(`${url}/start?${new URLSearchParams({ state, challenge: CHALLENGE })}`, { redirect: "manual" }),
        callback: (state, extra = { code: "fake-code" }) =>
          fetch(`${url}/callback?${new URLSearchParams({ state, ...extra })}`, { redirect: "manual" }),
      });
    } finally {
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  }

  for (const frontendUrl of [TINYCHAT_WEB_ORIGIN, HOME_WEB_ORIGIN]) {
    test(`with FRONTEND_URL=${frontendUrl}, a tinycloud.chat flow returns to tinycloud.chat`, async () => {
      await withRouter(frontendUrl, {}, async ({ start, callback }) => {
        expect((await start(NONCE)).status).toBe(302);
        const popup = await callback(NONCE);
        expect(popup.status).toBe(200);
        const html = await popup.text();
        expect(html).toContain(`postMessage(payload, "${TINYCHAT_WEB_ORIGIN}")`);
        expect(html).not.toContain(HOME_WEB_ORIGIN);
        const state = tabState("tab", "/chat/connectors");
        expect((await start(state)).status).toBe(302);
        const tab = new URL((await callback(state)).headers.get("location")!);
        expect(tab.origin).toBe(TINYCHAT_WEB_ORIGIN);
        expect(tab.pathname).toBe("/chat/connectors");
        expect(tab.searchParams.get("google_oauth_code")).toBe("fake-code");
      });
    });

    test(`with FRONTEND_URL=${frontendUrl}, a home.tinycloud.xyz flow returns to home.tinycloud.xyz`, async () => {
      await withRouter(frontendUrl, {}, async ({ start, callback }) => {
        expect((await start(`home.${NONCE}`)).status).toBe(302);
        const html = await (await callback(`home.${NONCE}`)).text();
        expect(html).toContain(`postMessage(payload, "${HOME_WEB_ORIGIN}")`);
        expect(html).not.toContain(TINYCHAT_WEB_ORIGIN);
        const state = tabState("hometab", "/chat/connectors");
        expect((await start(state)).status).toBe(302);
        expect(new URL((await callback(state)).headers.get("location")!).origin).toBe(HOME_WEB_ORIGIN);
      });
    });
  }

  for (const frontendUrl of [TINYCHAT_WEB_ORIGIN, HOME_WEB_ORIGIN, TINYCLOUD_ONE_WEB_ORIGIN]) {
    test(`with FRONTEND_URL=${frontendUrl}, a tinycloud.one flow returns to tinycloud.one`, async () => {
      await withRouter(frontendUrl, {}, async ({ start, callback }) => {
        expect((await start(`one.${NONCE}`)).status).toBe(302);
        const html = await (await callback(`one.${NONCE}`)).text();
        expect(html).toContain(`postMessage(payload, "${TINYCLOUD_ONE_WEB_ORIGIN}")`);
        expect(html).not.toContain(HOME_WEB_ORIGIN);
        expect(html).not.toContain(TINYCHAT_WEB_ORIGIN);
        const state = tabState("onetab", "/chat/connectors");
        expect((await start(state)).status).toBe(302);
        const tab = new URL((await callback(state)).headers.get("location")!);
        expect(tab.origin).toBe(TINYCLOUD_ONE_WEB_ORIGIN);
        expect(tab.pathname).toBe("/chat/connectors");
        expect(tab.searchParams.get("google_oauth_code")).toBe("fake-code");
      });
    });
  }

  test("a tinycloud.one flow is refused when its origin is not allowlisted, and malformed one tags are refused", async () => {
    await withRouter(HOME_WEB_ORIGIN, { FRONTEND_ORIGINS: HOME_WEB_ORIGIN }, async ({ start, callback }) => {
      for (const state of [`one.${NONCE}`, tabState("onetab", "/chat")]) {
        expect((await start(state)).status).toBe(400);
        const returned = await callback(state);
        expect(returned.status).toBe(400);
        expect(returned.headers.get("location")).toBeNull();
        expect(await returned.text()).not.toContain("postMessage");
      }
    });
    await withRouter(TINYCHAT_WEB_ORIGIN, {}, async ({ start, callback }) => {
      for (const state of ["one.short", `onetab.${Buffer.from("//evil.example").toString("base64url")}.${NONCE}`, `onetab.${Buffer.from("/chat?x=1").toString("base64url")}.${NONCE}`, `oneX.${NONCE}`]) {
        expect((await start(state)).status).toBe(400);
        const returned = await callback(state);
        expect(returned.status).toBe(400);
        expect(returned.headers.get("location")).toBeNull();
        expect(await returned.text()).not.toContain("postMessage");
      }
    });
  });

  test("an origin left out of FRONTEND_ORIGINS gets no flow and no code", async () => {
    await withRouter(HOME_WEB_ORIGIN, { FRONTEND_ORIGINS: HOME_WEB_ORIGIN }, async ({ start, callback }) => {
      for (const state of [NONCE, tabState("tab", "/chat")]) {
        expect((await start(state)).status).toBe(400);
        const returned = await callback(state);
        expect(returned.status).toBe(400);
        expect(returned.headers.get("location")).toBeNull();
        expect(await returned.text()).not.toContain("postMessage");
      }
      expect((await start(`home.${NONCE}`)).status).toBe(302);
    });
    await withRouter(TINYCHAT_WEB_ORIGIN, { FRONTEND_ORIGINS: TINYCHAT_WEB_ORIGIN }, async ({ start, callback }) => {
      for (const state of [`home.${NONCE}`, tabState("hometab", "/chat")]) {
        expect((await start(state)).status).toBe(400);
        const returned = await callback(state);
        expect(returned.status).toBe(400);
        expect(returned.headers.get("location")).toBeNull();
        expect(await returned.text()).not.toContain("postMessage");
      }
      expect((await start(NONCE)).status).toBe(302);
    });
  });
});

describe("GET /start (native)", () => {
  test("passes a native state through to Google unchanged", async () => {
    const response = await fetch(
      `${base}/start?state=${NATIVE_STATE}&challenge=${CHALLENGE}`,
      { redirect: "manual" },
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.host).toBe("accounts.google.com");
    expect(location.searchParams.get("state")).toBe(NATIVE_STATE);
    // Same registered redirect URI as the web: the native return happens AFTER our callback.
    expect(location.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
  });

  for (const state of ["desktop.Q2hhbmdlTWVQbGVhc2VfMDEy", "native.abc", "Native.Q2hhbmdlTWVQbGVhc2VfMDEy"]) {
    test(`400s an unknown or malformed client tag before Google (${state})`, async () => {
      const response = await fetch(
        `${base}/start?state=${state}&challenge=${CHALLENGE}`,
        { redirect: "manual" },
      );
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
      expect(await response.json()).toEqual({ error: "invalid_request" });
      expect(port.authorizeCalls).toEqual([]);
    });
  }
});

describe("native return OFF (the default, TC-521)", () => {
  // A private-use scheme can be claimed by any app and /exchange accepts any session, so until a
  // claimed https return exists no `native.` flow may start, and no code may leave for the deep link.
  let offBase: string;
  let offServer: ReturnType<express.Express["listen"]>;
  beforeEach(async () => {
    const app = express();
    app.use(
      "/api/connectors/google/oauth",
      createGoogleOAuthRouter({ oauth: port, config: TEST_CONFIG, appOrigin: APP_ORIGIN }),
    );
    offServer = app.listen(0);
    await new Promise<void>((resolve) => offServer.once("listening", resolve));
    offBase = `http://127.0.0.1:${(offServer.address() as AddressInfo).port}/api/connectors/google/oauth`;
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => offServer.close(() => resolve()));
  });

  test("/start refuses a native state before Google is asked", async () => {
    const response = await fetch(`${offBase}/start?state=${NATIVE_STATE}&challenge=${CHALLENGE}`, { redirect: "manual" });
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
    expect(port.authorizeCalls).toEqual([]);
  });

  test("/callback never sends a native code to the deep link (no redirect, no postMessage)", async () => {
    const response = await fetch(`${offBase}/callback?code=fake-auth-code&state=${NATIVE_STATE}`, { redirect: "manual" });
    expect(response.status).not.toBe(302);
    expect(response.headers.get("location")).toBeNull();
    const body = await response.text();
    expect(body).not.toContain("fake-auth-code");
    expect(body).not.toContain("postMessage(");
  });

  test("the web flow is unchanged with the native return off", async () => {
    const response = await fetch(`${offBase}/start?state=${STATE}&challenge=${CHALLENGE}`, { redirect: "manual" });
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("location") ?? "").searchParams.get("state")).toBe(STATE);
  });
});

describe("GET /callback (native)", () => {
  const callback = (query: string) =>
    fetch(`${base}/callback?${query}`, { redirect: "manual" });

  test("302s { code, state } to the fixed app deep link: no page, no postMessage", async () => {
    const response = await callback(`code=fake-auth-code&state=${NATIVE_STATE}`);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      `xyz.tinycloud.exo://oauth/google?code=fake-auth-code&state=${NATIVE_STATE}`,
    );
    expect(await response.text()).toBe("");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  });

  test("the target is a constant: no request parameter can choose or alter it", async () => {
    for (const extra of [
      "redirect_uri=https%3A%2F%2Fevil.example%2F",
      "return_to=https%3A%2F%2Fevil.example%2F",
      "client=evil",
      "app=evil%3A%2F%2Fsteal",
      "scheme=evil",
    ]) {
      const response = await callback(`code=fake-auth-code&state=${NATIVE_STATE}&${extra}`);
      expect(response.status).toBe(302);
      const location = response.headers.get("location");
      expect(location).not.toContain("evil");
      const query = nativeReturnQuery(location);
      expect(query).not.toBeNull();
      expect([...query!.keys()]).toEqual(["code", "state"]);
    }
  });

  test("a hostile code is URL-encoded: it adds no parameter, fragment, header or target", async () => {
    const hostile = "a&state=forged&code=second#frag/../evil://x?\r\nSet-Cookie: pwned=1</script>";
    const response = await callback(
      `code=${encodeURIComponent(hostile)}&state=${NATIVE_STATE}`,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("set-cookie")).toBeNull();
    const location = response.headers.get("location") ?? "";
    expect(location).not.toMatch(/[#\r\n<> ]/);
    const query = nativeReturnQuery(location);
    expect(query).not.toBeNull();
    expect([...query!.keys()]).toEqual(["code", "state"]);
    expect(query!.get("code")).toBe(hostile);
    expect(query!.get("state")).toBe(NATIVE_STATE);
  });

  test("a denial returns to the app with the constant error, never Google's words", async () => {
    const response = await callback(
      `error=access_denied&error_description=${encodeURIComponent("<b>phish</b>")}&state=${NATIVE_STATE}`,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      `${NATIVE_OAUTH_RETURN_URL}?error=${NATIVE_OAUTH_NOT_COMPLETED}&state=${NATIVE_STATE}`,
    );
  });

  test("an absurd code is a not-completed return too, and the code is dropped", async () => {
    const response = await callback(`code=${"a".repeat(4096)}&state=${NATIVE_STATE}`);
    expect(response.status).toBe(302);
    const query = nativeReturnQuery(response.headers.get("location"));
    expect(query?.get("error")).toBe(NATIVE_OAUTH_NOT_COMPLETED);
    expect(query?.has("code")).toBe(false);
  });

  for (const [label, state] of [
    ["an unknown client tag", "desktop.Q2hhbmdlTWVQbGVhc2VfMDEy"],
    ["a look-alike tag", "Native.Q2hhbmdlTWVQbGVhc2VfMDEy"],
    ["a short native nonce", "native.abc"],
    ["a native nonce outside base64url", "native.Q2hhbmdlTWVQbGVh~c2VfMDEy"],
    ["an overlong native state", `native.${"a".repeat(600)}`],
    ["a URL smuggled as the tag", "https://evil.example/.Q2hhbmdlTWVQbGVhc2VfMDEy"],
  ] as const) {
    test(`refuses ${label}: the no-code page, no redirect, no postMessage`, async () => {
      const response = await callback(
        `code=fake-auth-code&state=${encodeURIComponent(state)}`,
      );
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
      const html = await response.text();
      expect(html).not.toContain("postMessage");
      expect(html).not.toContain("fake-auth-code");
      expect(html).not.toContain(APP_ORIGIN);
    });
  }

  test("a repeated state never reaches the native branch", async () => {
    const response = await callback(
      `code=fake-auth-code&state=${NATIVE_STATE}&state=${NATIVE_STATE}`,
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });

  test("the native return answers through helmet with the router's headers", async () => {
    const app = express();
    applySecurityDefaults(app);
    app.use(
      "/api/connectors/google/oauth",
      createGoogleOAuthRouter({ oauth: port, config: TEST_CONFIG, appOrigin: APP_ORIGIN, nativeReturn: true }),
    );
    const helmetServer = app.listen(0);
    await new Promise<void>((resolve) => helmetServer.once("listening", resolve));
    try {
      const response = await fetch(
        `http://127.0.0.1:${(helmetServer.address() as AddressInfo).port}/api/connectors/google/oauth/callback?code=fake-auth-code&state=${NATIVE_STATE}`,
        { redirect: "manual" },
      );
      expect(response.status).toBe(302);
      expect(nativeReturnQuery(response.headers.get("location"))?.get("code")).toBe("fake-auth-code");
      expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(response.headers.get("cache-control")).toBe("no-store");
    } finally {
      await new Promise<void>((resolve) => helmetServer.close(() => resolve()));
    }
  });
});

// ── Cross-Origin-Opener-Policy ───────────────────────────────────────
//
// `applySecurityDefaults` applies helmet app-wide, and helmet 8 defaults to
// `Cross-Origin-Opener-Policy: same-origin` on EVERY response. On the popup surfaces that is not
// hardening but breakage: the `/start` 302 is the popup's first document-bearing response, the
// browser swaps browsing-context groups, `window.opener` becomes null, and the callback page's
// `postMessage` silently never fires (live-verified 2026-08-18). This harness mirrors the
// production wiring order — helmet first, the router mounted after — and pins that the router's
// exemption wins on its own routes ONLY, while every other route keeps the helmet default.

describe("Cross-Origin-Opener-Policy", () => {
  let helmetServer: ReturnType<express.Express["listen"]>;
  let helmetBase: string;

  beforeEach(async () => {
    const app = express();
    applySecurityDefaults(app);
    app.get("/health", (_req, res) => {
      res.json({ status: "ok" });
    });
    app.use(
      "/api/connectors/google/oauth",
      createGoogleOAuthRouter({
        oauth: port,
        config: TEST_CONFIG,
        appOrigin: APP_ORIGIN,
      }),
    );
    helmetServer = app.listen(0);
    await new Promise<void>((resolve) =>
      helmetServer.once("listening", resolve),
    );
    helmetBase = `http://127.0.0.1:${(helmetServer.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => helmetServer.close(() => resolve()));
  });

  test("armed /start answers its 302 with unsafe-none despite helmet running first", async () => {
    const response = await fetch(
      `${helmetBase}/api/connectors/google/oauth/start?state=${STATE}&challenge=${CHALLENGE}`,
      { redirect: "manual" },
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("cross-origin-opener-policy")).toBe(
      "unsafe-none",
    );
  });

  test("the callback page answers with unsafe-none", async () => {
    const response = await fetch(
      `${helmetBase}/api/connectors/google/oauth/callback?code=fake-auth-code&state=${STATE}`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cross-origin-opener-policy")).toBe(
      "unsafe-none",
    );
  });

  test("a non-OAuth route keeps helmet's same-origin default", async () => {
    const response = await fetch(`${helmetBase}/health`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cross-origin-opener-policy")).toBe(
      "same-origin",
    );
  });
});

describe("POST /exchange", () => {
  test("passes { code, verifier } through and returns Google's payload", async () => {
    const response = await fetch(`${base}/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "fake-auth-code", verifier: VERIFIER }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      access_token: "fake-access-token",
      refresh_token: "fake-refresh-token",
    });
    expect(port.exchangeCalls).toEqual([
      { code: "fake-auth-code", verifier: VERIFIER },
    ]);
  });

  for (const [label, body] of [
    ["no verifier", { code: "fake-auth-code" }],
    ["no code", { verifier: VERIFIER }],
    ["empty code", { code: "", verifier: VERIFIER }],
    ["non-string verifier", { code: "fake-auth-code", verifier: 7 }],
  ] as const) {
    test(`400s on a malformed body (${label})`, async () => {
      const response = await fetch(`${base}/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_request" });
      expect(port.exchangeCalls).toHaveLength(0);
    });
  }

  test("forwards Google's structured 4xx with its status", async () => {
    port.failWith = new GoogleOAuthError({
      status: 400,
      error: "invalid_grant",
      errorDescription: "Bad Request",
      operation: "exchange",
    });
    const response = await fetch(`${base}/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "fake-auth-code", verifier: VERIFIER }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "invalid_grant",
      error_description: "Bad Request",
      upstream_status: 400,
    });
  });

  test("a Google 5xx becomes a 502 (retry, not re-consent)", async () => {
    port.failWith = new GoogleOAuthError({
      status: 503,
      error: "backend_error",
      operation: "exchange",
    });
    const response = await fetch(`${base}/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "fake-auth-code", verifier: VERIFIER }),
    });
    expect(response.status).toBe(502);
    expect((await response.json()).upstream_status).toBe(503);
  });

  test("a non-Google throw becomes a bare 500 with no detail", async () => {
    port.failWith = new Error("internal detail with fake-auth-code inside");
    const response = await fetch(`${base}/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "fake-auth-code", verifier: VERIFIER }),
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal_error" });
  });
});

describe("POST /refresh", () => {
  test("passes the refresh token through and returns the access-token payload", async () => {
    const response = await fetch(`${base}/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshToken: "fake-refresh-token" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      access_token: "fake-access-token",
      expires_in: 3599,
    });
    expect(port.refreshCalls).toEqual(["fake-refresh-token"]);
  });

  test("400s without a refresh token", async () => {
    const response = await fetch(`${base}/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(400);
    expect(port.refreshCalls).toHaveLength(0);
  });
});

describe("POST /revoke", () => {
  test("revokes upstream and reports the outcome", async () => {
    const response = await fetch(`${base}/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "fake-refresh-token" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "revoked" });
    expect(port.revokeCalls).toEqual(["fake-refresh-token"]);
  });

  test("an upstream revoke failure is surfaced, never swallowed", async () => {
    port.failWith = new GoogleOAuthError({
      status: 400,
      error: "invalid_token",
      operation: "revoke",
    });
    const response = await fetch(`${base}/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "fake-refresh-token" }),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("invalid_token");
  });
});

// ── Structural pins ──────────────────────────────────────────────────

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

function importSpecifiers(relativePath: string): string[] {
  const text = readFileSync(join(SRC_DIR, relativePath), "utf8");
  return [...text.matchAll(/\bfrom\s+"([^"]+)"/g)].map((match) => match[1] ?? "");
}

describe("no persistence", () => {
  /**
   * The plan's load-bearing property: the OAuth proxy PERSISTS NOTHING (§4.1 — "no KV, no SQL,
   * no token material in logs"). An import allowlist is the cheapest durable statement of that:
   * a store, a queue, the node SDK or `node:fs` appearing here is the regression itself.
   */
  for (const file of [
    "services/google-oauth.ts",
    "routes/google-oauth.ts",
  ]) {
    test(`${file} imports no store, queue, SDK or filesystem module`, () => {
      const specifiers = importSpecifiers(file);
      for (const specifier of specifiers) {
        expect(specifier).not.toMatch(
          /store|queue|kv|sql|node-sdk|tinycloud|tinyboilerplate|node:fs|content|credential|delegation/i,
        );
      }
    });
  }

  test("the allowlist is exactly what these two modules may import", () => {
    expect(importSpecifiers("services/google-oauth.ts")).toEqual(["google-auth-library"]);
    expect(new Set(importSpecifiers("routes/google-oauth.ts"))).toEqual(
      new Set(["node:crypto", "express", "../cors-origins.js", "../services/google-oauth.js", "../services/calendar-autojoin-connection.js"]),
    );
  });

  test("neither module logs token material", () => {
    for (const file of ["services/google-oauth.ts", "routes/google-oauth.ts"]) {
      const text = readFileSync(join(SRC_DIR, file), "utf8");
      const logLines = text
        .split("\n")
        .filter((line) => /console\.(log|warn|error|info)/.test(line));
      for (const line of logLines) {
        expect(line).not.toMatch(/access_token|refresh_token|\bcode\b|verifier|secret/);
      }
    }
  });

  test("no real credential material is committed in these modules or this test", () => {
    // Assembled, never written out: a literal here would put the very pattern it forbids into
    // the file it scans (and would defeat any secret scanner reading this repo).
    const secretPrefix = ["GOC", "SPX", "-"].join("");
    const realClientNumber = [961, 979, 276, 866].join("");
    for (const file of [
      "services/google-oauth.ts",
      "routes/google-oauth.ts",
      "__tests__/google-oauth.test.ts",
    ]) {
      const text = readFileSync(join(SRC_DIR, file), "utf8");
      expect(text).not.toContain(secretPrefix);
      expect(text).not.toContain(realClientNumber);
    }
  });
});

afterAll(() => {
  // Nothing to tear down: this suite created no store, no node client and no temp file.
});


describe("autojoin OIDC exchange", () => {
  test("autojoin asks for exactly Calendar events, openid and email, and never include_granted_scopes", () => {
    const client = new GoogleOAuthClient(TEST_CONFIG);
    const url = new URL(client.authorizeUrl({ state: STATE, challenge: CHALLENGE, purpose: "autojoin", nonce: "transaction-nonce" }));
    expect(url.searchParams.get("scope")!.split(" ").sort()).toEqual([
      "email", "https://www.googleapis.com/auth/calendar.events.owned.readonly", "openid",
    ]);
    // With it Google returns the union of every earlier grant, so the held token would carry Meet/Drive/Docs.
    expect(url.searchParams.has("include_granted_scopes")).toBe(false);
    expect(url.searchParams.get("nonce")).toBe("transaction-nonce");
  });

  test("the Meet authorize URL is unchanged: Meet scopes plus openid, no nonce, no incremental authorization", () => {
    const client = new GoogleOAuthClient(TEST_CONFIG);
    const url = new URL(client.authorizeUrl({ state: STATE, challenge: CHALLENGE }));
    expect(url.searchParams.get("scope")).toBe(`${GOOGLE_MEET_SCOPES} openid`);
    expect(url.searchParams.has("nonce")).toBe(false);
    expect(url.searchParams.has("include_granted_scopes")).toBe(false);
  });

  test("validates identity against configured audience and returns only the verified subject internally", async () => {
    const calls: unknown[] = [];
    const upstream = recordingFetch(() => jsonResponse(200, { access_token: "access", refresh_token: "refresh", scope: "actual-scope", id_token: "signed-token" }));
    const client = new GoogleOAuthClient(TEST_CONFIG, { fetchImpl: upstream.impl, verifyIdToken: async (...args) => {
      calls.push(args); return { sub: "google-subject", nonce: "bound-nonce" };
    } });
    const result = await client.exchangeCode({ code: "code", verifier: VERIFIER, nonce: "bound-nonce" });
    expect(calls).toEqual([["signed-token", CLIENT_ID]]);
    expect(result).toEqual({ access_token: "access", refresh_token: "refresh", scope: "actual-scope", subject: "google-subject" });
    expect(result).not.toHaveProperty("id_token");
  });

  test("TC-581: the autojoin scope asks for email alongside openid", () => {
    expect(GOOGLE_AUTOJOIN_SCOPES.split(" ")).toEqual(expect.arrayContaining(["openid", "email"]));
  });

  test.each([
    ["verified", { email_verified: true }, "Person@Example.test"],
    ["unverified", { email_verified: false }, undefined],
    ["unverified string", { email_verified: "true" }, undefined],
    ["unstated", {}, undefined],
  ] as const)("TC-581: the internal email is set only when email_verified is true: %s", async (_name, claims, expected) => {
    const upstream = recordingFetch(() => jsonResponse(200, { access_token: "access", refresh_token: "refresh", scope: "actual-scope", id_token: "signed-token" }));
    const client = new GoogleOAuthClient(TEST_CONFIG, { fetchImpl: upstream.impl, verifyIdToken: async () =>
      ({ sub: "google-subject", nonce: "bound-nonce", email: "Person@Example.test", ...claims } as never) });
    const result = await client.exchangeCode({ code: "code", verifier: VERIFIER, nonce: "bound-nonce" });
    expect(result.subject).toBe("google-subject");
    expect(result.email).toBe(expected);
    if (expected === undefined) expect(result).not.toHaveProperty("email");
    expect(browserTokenPayload(result)).not.toHaveProperty("email");
    expect(JSON.stringify(browserTokenPayload(result))).not.toContain("Example.test");
  });

  test.each(["missing", "nonce", "signature"])("rejects invalid identity: %s", async (failure) => {
    const upstream = recordingFetch(() => jsonResponse(200, { access_token: "access", ...(failure === "missing" ? {} : { id_token: "signed-token" }) }));
    const client = new GoogleOAuthClient(TEST_CONFIG, { fetchImpl: upstream.impl, verifyIdToken: async () => {
      if (failure === "signature") throw new Error("untrusted token contents");
      return { sub: "subject", nonce: "other-nonce" };
    } });
    await expect(client.exchangeCode({ code: "code", verifier: VERIFIER, nonce: "bound-nonce" })).rejects.toMatchObject({ error: "invalid_identity" });
  });
});


describe("Google standard ID-token verification", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const publicJwk = { ...publicKey.export({ format: "jwk" }), kid: "fixture-key", alg: "RS256", use: "sig" };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const issue = (claims: Record<string, unknown>, corruptSignature: boolean) => {
    const body = `${encode({ alg: "RS256", kid: "fixture-key" })}.${encode(claims)}`;
    const signature = sign("RSA-SHA256", Buffer.from(body), privateKey);
    if (corruptSignature) signature[0] = signature[0]! ^ 255;
    return `${body}.${signature.toString("base64url")}`;
  };

  for (const failure of [null, "issuer", "audience", "expiry", "signature", "nonce"] as const) {
    test(`library verifies signature, issuer, audience, expiry and nonce: ${failure ?? "valid"}`, async () => {
      const seconds = Math.floor(Date.now() / 1000);
      const token = issue({ iss: failure === "issuer" ? "https://untrusted.example" : "https://accounts.google.com",
        aud: failure === "audience" ? "another-client" : CLIENT_ID,
        iat: seconds - 3_600, exp: failure === "expiry" ? seconds - 600 : seconds + 3_600,
        sub: "verified-subject", nonce: failure === "nonce" ? "another-transaction" : "bound-nonce" }, failure === "signature");
      const requests: string[] = [];
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const url = String(input); requests.push(url);
        if (url === TEST_CONFIG.tokenEndpoint) return jsonResponse(200, { access_token: "access", id_token: token });
        if (url.includes("/v3/certs")) return jsonResponse(200, { keys: [publicJwk] });
        if (url.includes("/certs")) return jsonResponse(200, { "fixture-key": publicPem });
        throw new Error("unexpected verification endpoint");
      }) as typeof fetch;
      const client = new GoogleOAuthClient(TEST_CONFIG, { fetchImpl });
      const result = client.exchangeCode({ code: "code", verifier: VERIFIER, nonce: "bound-nonce" });
      if (failure === null) await expect(result).resolves.toMatchObject({ subject: "verified-subject" });
      else await expect(result).rejects.toMatchObject({ error: "invalid_identity" });
      expect(requests.length).toBeGreaterThan(1);
    });
  }
});
