import { browserTokenPayload, type CalendarAutojoinConnection, type CalendarLinkRelease } from "../services/calendar-autojoin-connection.js";
import { randomBytes } from "node:crypto";
import { Router } from "express";
import { HOME_WEB_ORIGIN, TINYCHAT_WEB_ORIGIN, TINYCLOUD_ONE_WEB_ORIGIN, frontendOriginsFromEnv } from "../cors-origins.js";
import type { NextFunction, Request, Response } from "express";

import {
  GoogleOAuthClient,
  GoogleOAuthError,
  googleOAuthConfigFromEnv,
  googleOAuthNativeReturnEnabled,
  googleDesktopClientId,
  googleDesktopClientSecret,
  validDesktopRedirectUri,
  type GoogleOAuthConfig,
  type GoogleOAuthPort,
} from "../services/google-oauth.js";

/**
 * WP-A — the Google Meet OAuth proxy routes (gmeet-connector plan §4.1, §6 WP-A).
 *
 * Intended mount: `/api/connectors/google/oauth/*`, wired by `index.ts` INSIDE the arming flag so
 * dark = no mount = 404. The split of middleware is the mount's job, not this file's (the house
 * router idiom — `connector-webhooks.ts`'s companion router takes none either):
 *
 *  - `GET /start` and `GET /callback` mount WITHOUT `authMiddleware`. The callback is a top-level
 *    browser navigation from Google and carries no Bearer; global CSRF exempts GET. The
 *    anti-forgery control is the `state` param, minted by and validated in the SPA.
 *  - `GET /desktop/start` and `POST /exchange|/refresh|/revoke` mount BEHIND
 *    `authMiddleware` (global CSRF covers the unsafe methods automatically).
 *
 * Browser-only exchanges never take custody. When autojoin is wired, reconnect first disables
 * unattended access and revocation removes its server credential. Only `{ code, state }`
 * transits `postMessage`, to a pinned origin; tokens stay in authenticated responses.
 *
 * The Exo native app (TC-521) has no popup and no opener, and Google refuses consent inside its
 * WebView. It runs the same flow in the system browser and tags its `state` as `native.<nonce>`;
 * for that tag only, `/callback` 302s `{ code, state }` to a FIXED app deep link instead of
 * rendering the postMessage page. See "Native (Exo app) return" below.
 */

/** Log shapes and statuses only — never a code, a verifier or a token. */
function logGoogleOAuth(fields: string): void {
  console.log(`[google-oauth] ${fields} t=${new Date().toISOString()}`);
}

// ── Param shape validation ───────────────────────────────────────────
//
// These are attacker-influenced query params on an UNAUTHENTICATED GET, and `/start` turns them
// into a 302 the browser follows. Shape checks run before anything else; an absurd length is a
// 400, never a redirect.

/** SPA-minted anti-forgery nonce: base64url/unreserved characters, bounded. */
const STATE_PATTERN = /^[A-Za-z0-9._~-]{16,512}$/;
/** RFC 7636: the S256 challenge is 43-128 unreserved characters. */
const CHALLENGE_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
/** Google authorization codes carry `/` and `%`; only a length bound is defensible here. */
const MAX_CODE_LENGTH = 2048;
const MAX_VERIFIER_LENGTH = 128;
const MAX_TOKEN_LENGTH = 4096;

export function isValidOAuthState(value: unknown): value is string {
  return typeof value === "string" && STATE_PATTERN.test(value);
}

export function isValidPkceChallenge(value: unknown): value is string {
  return typeof value === "string" && CHALLENGE_PATTERN.test(value);
}

function isBoundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function firstQueryValue(value: unknown): unknown {
  // Express gives an ARRAY for a repeated param (`?state=a&state=b`); take neither, so a
  // duplicated param cannot smuggle a second value past a check that saw the first.
  return Array.isArray(value) ? undefined : value;
}

/** The optional `purpose` of a flow: undefined when absent, null for anything but one `calendar-link`. */
function calendarLinkPurpose(value: unknown): "calendar-link" | undefined | null {
  return value === undefined ? undefined : value === "calendar-link" ? value : null;
}

// ── Native (Exo app) return ──────────────────────────────────────────
//
// WHICH CLIENT a flow returns to is an explicit tag the client puts in its own `state`, because
// `state` is the one value that survives the Google round trip unchanged and this proxy persists
// nothing. It is never inferred from a header, a user agent or an Origin. Grammar:
//
//   `<nonce>`          — the web SPA (base64url, so it never contains a `.`): the postMessage page,
//                        byte-for-byte what it has always been, pinned to the web return origin.
//   `native.<nonce>`   — the Exo native app: a 302 to NATIVE_OAUTH_RETURN_URL.
//   `tab.<path>.<nonce>` — web popup fallback: a 302 to the web return origin and path.
//   `home.<nonce>`     — the TinyCloud Home site (HOME_WEB_ORIGIN): the postMessage page, pinned to
//                        that fixed origin.
//   `hometab.<path>.<nonce>` — the Home site's same-tab fallback: a 302 to HOME_WEB_ORIGIN and the
//                        path, validated exactly as `tab.` paths are.
//   `one.<nonce>`      — the Home app on tinycloud.one (TINYCLOUD_ONE_WEB_ORIGIN): the postMessage
//                        page, pinned to that fixed origin.
//   `onetab.<path>.<nonce>` — its same-tab fallback: a 302 to TINYCLOUD_ONE_WEB_ORIGIN and the path.
//   `<anything>.<…>`   — an unknown tag: refused at /start and at /callback. Never defaulted.
//
// The SPA tags every flow it starts on HOME_WEB_ORIGIN or TINYCLOUD_ONE_WEB_ORIGIN, so an untagged or `tab.` flow was started
// elsewhere. Its WEB RETURN ORIGIN is FRONTEND_URL, except when FRONTEND_URL is HOME_WEB_ORIGIN or
// TINYCLOUD_ONE_WEB_ORIGIN: then it is TINYCHAT_WEB_ORIGIN, where visitors with unsynced local work stay
// (tc_hold, `?legacy=1`), so their flows still finish on tinycloud.chat. Every return origin must be in the FRONTEND_ORIGINS
// allowlist (`frontendOriginsFromEnv`); a tag whose origin is not is refused like an unknown tag.
//
// The deep-link TARGET is a constant: nothing in the request chooses where the browser goes, only
// the `code`/`state` values carried there, URL-encoded. It is a private-use scheme (RFC 8252 §7.1,
// the app's original reverse-DNS id; the app id is now xyz.tinycloud.home) rather than a claimed
// https link because App Links / Universal Links need assetlinks.json / AASA published for the
// app's signing identity, which does not exist
// yet. Another app claiming the scheme can receive a code from a flow Exo started but not redeem
// it (RFC 8252 §8.1): PKCE keeps the verifier inside Exo and the app re-checks the `state` it
// minted. It does NOT stop a flow the other app STARTS itself (§8.6): that app mints its own state
// and verifier, the victim consents on Google's real screen, the private-use scheme hands the code
// to that app, and `/exchange` accepts ANY signed-in session (it is not bound to who consented), so
// the code is redeemed into the attacker's account. Only a claimed https return (App Links /
// Universal Links) closes that, which is why the native return is OFF until it is configured
// (`GOOGLE_OAUTH_NATIVE_RETURN`, see `googleOAuthNativeReturnEnabled`): with it off, `native.`
// states are refused at `/start` and `/callback` never sends a code to the deep link.

/** The `state` tag of the Exo phone app (Android and iOS). */
export const NATIVE_OAUTH_CLIENT = "native";

/** Where a native-tagged flow returns. Must match `CFBundleURLSchemes` and the Android intent-filter. */
export const NATIVE_OAUTH_RETURN_URL = "xyz.tinycloud.exo://oauth/google";

/** The only `error` value a native return carries. Google's own error text is never forwarded. */
export const NATIVE_OAUTH_NOT_COMPLETED = "not_completed";

/** The `state` tag of the TinyCloud Home site's popup flow. */
export const HOME_OAUTH_CLIENT = "home";

/** The `state` tag of the tinycloud.one popup flow. */
export const ONE_OAUTH_CLIENT = "one";

/** The nonce after the tag: base64url, the alphabet the app mints it in. */
const NATIVE_STATE_NONCE_PATTERN = /^[A-Za-z0-9_-]{16,}$/;

export type OAuthReturnClient = "web" | "native" | "tab" | "home" | "hometab" | "one" | "onetab";

/**
 * The client a (shape-valid) `state` selects, or `null` for a tag no client mints. Callers check
 * `isValidOAuthState` first; this only reads the tag.
 */
export function oauthReturnClient(state: string): OAuthReturnClient | null {
  const separator = state.indexOf(".");
  if (separator === -1) return "web";
  if (state.startsWith("tab.")) return tabReturnPath(state) ? "tab" : null;
  if (state.startsWith("hometab.")) return tabReturnPath(state) ? "hometab" : null;
  if (state.startsWith("onetab.")) return tabReturnPath(state) ? "onetab" : null;
  if (state.slice(0, separator) === ONE_OAUTH_CLIENT) {
    return NATIVE_STATE_NONCE_PATTERN.test(state.slice(separator + 1)) ? "one" : null;
  }
  if (state.slice(0, separator) === HOME_OAUTH_CLIENT) {
    return NATIVE_STATE_NONCE_PATTERN.test(state.slice(separator + 1)) ? "home" : null;
  }
  if (state.slice(0, separator) !== NATIVE_OAUTH_CLIENT) return null;
  return NATIVE_STATE_NONCE_PATTERN.test(state.slice(separator + 1)) ? "native" : null;
}

function tabReturnPath(state: string): string | null {
  const match = /^(?:home|one)?tab\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{16,})$/.exec(state);
  if (!match) return null;
  const path = Buffer.from(match[1], "base64url").toString("utf8");
  return path.startsWith("/") && !path.startsWith("//") && !/[\\#\p{Cc}]/u.test(path) &&
    !path.includes("?") && path.length <= 256 ? path : null;
}

/** The fixed deep link with `{ code, state }` or `{ error, state }` as its only query. */
export function nativeOAuthReturnUrl(
  params: { code: string; state: string } | { error: typeof NATIVE_OAUTH_NOT_COMPLETED; state: string },
): string {
  return `${NATIVE_OAUTH_RETURN_URL}?${new URLSearchParams(params).toString()}`;
}

// ── The callback page ────────────────────────────────────────────────

/**
 * JSON, then HTML-neutralised. `JSON.stringify` alone is NOT enough inside a `<script>`: a `code`
 * containing `</script>` closes the block and everything after it becomes markup. The four
 * escapes below are the standard set — `<`/`>`/`&` so no tag or entity can form, and U+2028/2029
 * because they are literal line terminators in JS source but legal inside a JSON string.
 */
export function encodeForScript(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * The tiny self-contained page Google's redirect lands on. It runs in the popup, hands
 * `{ code, state }` to the opener at the PINNED app origin, and closes itself.
 *
 * The nonce'd CSP is what makes the inline script both permitted and singular: `default-src
 * 'none'` means the page can load nothing, fetch nothing and frame nothing, and only the one
 * script carrying this response's nonce executes — so an escaping bug that did somehow inject
 * markup still could not run injected script.
 */
export function renderCallbackPage(input: {
  code: string;
  state: string;
  appOrigin: string;
  nonce: string;
}): string {
  const payload = `{"code":${encodeForScript(input.code)},"state":${encodeForScript(input.state)}}`;
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Google Meet connected</title></head>
<body>
<p>You can close this window.</p>
<script nonce="${input.nonce}">
(function () {
  var payload = ${payload};
  try {
    if (window.opener) window.opener.postMessage(payload, ${encodeForScript(input.appOrigin)});
  } catch (e) {}
  window.close();
})();
</script>
</body>
</html>
`;
}

/** The no-code page: a denial or a malformed return. It postMessages NOTHING. */
function renderCancelledPage(): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Google Meet not connected</title></head>
<body>
<p>The Google Meet connection was not completed. You can close this window and try again.</p>
</body>
</html>
`;
}

/**
 * FRONTEND_URL: the web app origin. It picks the web return origin of untagged and `tab.` flows
 * (see "Native (Exo app) return"); `home.`/`hometab.` flows return to the fixed `HOME_WEB_ORIGIN`, and
 * `one.`/`onetab.` flows to the fixed `TINYCLOUD_ONE_WEB_ORIGIN`.
 * Both must be in the FRONTEND_ORIGINS allowlist, which always contains FRONTEND_URL. Exo's fixed
 * Tauri and Capacitor origins are also allowed to call the API, but the callback page postMessages
 * only to one of these web origins. The Exo apps return through the fixed native deep link instead
 * (`native.` states).
 */
export const APP_ORIGIN_ENV = "FRONTEND_URL";

export function googleAppOriginFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = (env[APP_ORIGIN_ENV] ?? "").trim();
  if (raw.length === 0) {
    throw new Error(
      `[startup] FATAL: ${APP_ORIGIN_ENV} is required when GOOGLE_MEET_OAUTH_ENABLED=true ` +
        "(it pins the OAuth callback postMessage target origin)",
    );
  }
  return normalizeAppOrigin(raw);
}

/**
 * `new URL(...).origin`, and it must be a real one. A wildcard, a bare host or anything that does
 * not parse THROWS here, at wiring time: a target origin that silently degraded to `"*"` is the
 * exact defect this pin exists to prevent.
 */
export function normalizeAppOrigin(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "*") {
    throw new Error("google oauth callback origin must not be \"*\"");
  }
  let origin: string;
  try {
    origin = new URL(trimmed).origin;
  } catch {
    throw new Error(`google oauth callback origin is not a valid URL: ${trimmed}`);
  }
  if (origin === "null" || origin.length === 0) {
    throw new Error(`google oauth callback origin is not a valid URL: ${trimmed}`);
  }
  return origin;
}

// ── Router ───────────────────────────────────────────────────────────

export interface GoogleOAuthRouterOptions {
  /** The upstream port. Defaults to a real client built from `config`. */
  oauth?: GoogleOAuthPort;
  /** Defaults to `googleOAuthConfigFromEnv()` — which throws when armed-but-unregistered. */
  config?: GoogleOAuthConfig;
  /** Defaults to `googleAppOriginFromEnv()` (FRONTEND_URL). Picks the untagged/`tab.` return origin. */
  appOrigin?: string;
  /** Defaults to `frontendOriginsFromEnv(appOrigin)`. Every return origin must be in this list. */
  frontendOrigins?: readonly string[];
  autojoin?: CalendarAutojoinConnection;
  /**
   * Return `native.` flows to the Exo app's deep link. Defaults to `googleOAuthNativeReturnEnabled()`
   * (off). Off: `native.` states are refused at `/start` and get the no-code page at `/callback`.
   */
  nativeReturn?: boolean;
  desktopClientId?: string;
  desktopClientSecret?: string;
  desktopOAuth?: (redirectUri: string) => GoogleOAuthPort;
}

export function createGoogleOAuthRouter(
  options: GoogleOAuthRouterOptions = {},
): Router {
  const config = options.config ?? googleOAuthConfigFromEnv();
  const oauth = options.oauth ?? new GoogleOAuthClient(config);
  const appOrigin = normalizeAppOrigin(
    options.appOrigin ?? googleAppOriginFromEnv(),
  );
  const frontendOrigins = options.frontendOrigins ?? frontendOriginsFromEnv(appOrigin);
  const webOrigin = appOrigin === HOME_WEB_ORIGIN || appOrigin === TINYCLOUD_ONE_WEB_ORIGIN ? TINYCHAT_WEB_ORIGIN : appOrigin;
  const webReturn = frontendOrigins.includes(webOrigin) ? webOrigin : null;
  const homeReturn = frontendOrigins.includes(HOME_WEB_ORIGIN) ? HOME_WEB_ORIGIN : null;
  const oneReturn = frontendOrigins.includes(TINYCLOUD_ONE_WEB_ORIGIN) ? TINYCLOUD_ONE_WEB_ORIGIN : null;
  /** Where a web-family flow returns, or `null` when that origin is not allowlisted. */
  const returnOrigins: Record<"web" | "tab" | "home" | "hometab" | "one" | "onetab", string | null> = {
    web: webReturn, tab: webReturn, home: homeReturn, hometab: homeReturn, one: oneReturn, onetab: oneReturn,
  };
  const nativeReturn = options.nativeReturn ?? googleOAuthNativeReturnEnabled();
  const desktopClientId = options.desktopClientId ?? googleDesktopClientId();
  const desktopClientSecret = options.desktopClientSecret ?? googleDesktopClientSecret();
  const desktopOAuth = (redirectUri: string): GoogleOAuthPort =>
    options.desktopOAuth?.(redirectUri) ?? new GoogleOAuthClient({
      ...config, clientId: desktopClientId, clientSecret: desktopClientSecret, redirectUri,
    });

  const router = Router();
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });

  /**
   * Helmet's app-wide default `Cross-Origin-Opener-Policy: same-origin` severs `window.opener`
   * for the popup the SPA opens: the `/start` 302 is the popup's first document-bearing response
   * and already carries the header, the browser swaps browsing-context groups, and the callback
   * page's `postMessage` can never reach the app (live-verified 2026-08-18 — the SPA reads the
   * silent close as "cancelled"). These routes exist to be a popup — the opener relationship IS
   * the feature — so they opt out; every other route keeps the helmet default.
   */
  router.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Cross-Origin-Opener-Policy", "unsafe-none");
    next();
  });

  /**
   * `GET /start?state=…&challenge=…[&purpose=calendar-link]` → 302 to Google.
   *
   * The SPA holds the verifier; the server only ever sees the challenge, so this route cannot
   * complete an exchange on its own and there is nothing here to persist.
   */
  router.get("/start", (req: Request, res: Response) => {
    const state = firstQueryValue(req.query.state);
    const challenge = firstQueryValue(req.query.challenge);
    const purpose = calendarLinkPurpose(req.query.purpose);
    const client = isValidOAuthState(state) ? oauthReturnClient(state) : null;
    if (
      !isValidOAuthState(state) ||
      // An unknown client tag would dead-end at /callback AFTER the user consented; refuse it now.
      client === null ||
      // The native return is off (see "Native (Exo app) return"): refuse before Google is asked.
      (client === "native" && !nativeReturn) ||
      // A web flow whose return origin is not allowlisted has nowhere to land.
      (client !== "native" && returnOrigins[client] === null) ||
      !isValidPkceChallenge(challenge) ||
      purpose === null
    ) {
      logGoogleOAuth("op=start result=invalid_request");
      res.status(400).json({ error: "invalid_request" });
      return;
    }
    logGoogleOAuth("op=start result=redirect");
    // 302, and `Location` only — the params are already in the URL the client is sent to.
    res.redirect(302, oauth.authorizeUrl({ state, challenge, ...(purpose ? { purpose } : {}) }));
  });

  /** Authenticated desktop client: exact loopback URI, ephemeral port, mandatory S256 challenge. */
  router.get("/desktop/start", (req: Request, res: Response) => {
    const state = firstQueryValue(req.query.state);
    const challenge = firstQueryValue(req.query.challenge);
    const redirectUri = firstQueryValue(req.query.redirectUri);
    const purpose = calendarLinkPurpose(req.query.purpose);
    if (!desktopClientId) { res.status(503).json({ error: "desktop_client_unconfigured" }); return; }
    if (!isValidOAuthState(state) || oauthReturnClient(state) !== "web" ||
        !isValidPkceChallenge(challenge) || !validDesktopRedirectUri(redirectUri) || purpose === null) {
      res.status(400).json({ error: "invalid_request" }); return;
    }
    res.status(200).json({ authorizationUrl: desktopOAuth(redirectUri).authorizeUrl({ state, challenge, ...(purpose ? { purpose } : {}) }) });
  });

  /**
   * `GET /callback?code=…&state=…` — the popup's landing page. Unauthenticated by necessity
   * (a top-level navigation from Google carries no Bearer) and harmless: it holds no session,
   * reads no store, and hands the code to exactly one fixed destination: the allowlisted return
   * origin the state's tag selects, or, for a `native.` state, the constant app deep link.
   */
  router.get("/callback", (req: Request, res: Response) => {
    const code = firstQueryValue(req.query.code);
    const state = firstQueryValue(req.query.state);

    res.setHeader("Cache-Control", "no-store");
    // The `code` is in this page's URL — never let it ride a Referer to Google or anywhere else.
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", "text/html; charset=utf-8");

    if (nativeReturn && isValidOAuthState(state) && oauthReturnClient(state) === "native") {
      // The Exo app's return: a system browser has no opener to postMessage to, so hand the
      // values to the app's FIXED deep link. A denial or a malformed code still returns, with
      // the constant error and no code, so the app can leave "Waiting for Google" at once.
      const completed = isBoundedString(code, MAX_CODE_LENGTH);
      logGoogleOAuth(`op=callback client=native result=${completed ? "redirected" : "no_code"}`);
      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
      res.setHeader(
        "Location",
        nativeOAuthReturnUrl(
          completed ? { code, state } : { error: NATIVE_OAUTH_NOT_COMPLETED, state },
        ),
      );
      res.status(302).end();
      return;
    }

    const validState = isValidOAuthState(state) ? state : null;
    const returnClient = validState === null ? null : oauthReturnClient(validState);
    const returnOrigin = returnClient === null || returnClient === "native" ? null : returnOrigins[returnClient];
    if (validState !== null && returnOrigin !== null && (returnClient === "tab" || returnClient === "hometab" || returnClient === "onetab")) {
      const path = tabReturnPath(validState)!;
      const params = new URLSearchParams({ state: validState });
      if (isBoundedString(code, MAX_CODE_LENGTH)) params.set("google_oauth_code", code);
      else params.set("google_oauth_error", "not_completed");
      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
      res.redirect(302, `${returnOrigin}${path}?${params}`);
      return;
    }

    if (
      !isBoundedString(code, MAX_CODE_LENGTH) ||
      !isValidOAuthState(state) ||
      // A tag no client mints is not "the web": it gets the no-code page, never a postMessage.
      (returnClient !== "web" && returnClient !== "home" && returnClient !== "one") ||
      returnOrigin === null
    ) {
      // A denial (`?error=access_denied`) or a malformed return. NOTHING is postMessaged: the
      // SPA reads a popup that closed without a message as "cancelled", which is what happened.
      logGoogleOAuth("op=callback result=no_code");
      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
      res.status(400).send(renderCancelledPage());
      return;
    }

    const nonce = randomBytes(16).toString("base64");
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    );
    logGoogleOAuth("op=callback result=posted");
    res.status(200).send(
      renderCallbackPage({ code, state, appOrigin: returnOrigin, nonce }),
    );
  });

  /**
   * `POST /exchange { code, verifier, purpose? }` — authed at the mount. Returns Google's payload.
   * A `calendar-link` exchange leaves autojoin and the Meet browser binding as they are; it adds
   * the `grant` binding the browser sends back on revoke, when the Google subject was verified.
   */
  router.post("/exchange", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const code = body.code;
    const verifier = body.verifier;
    const desktopRedirectUri = body.desktopRedirectUri;
    const purpose = calendarLinkPurpose(body.purpose);
    if (
      !isBoundedString(code, MAX_CODE_LENGTH) ||
      !isBoundedString(verifier, MAX_VERIFIER_LENGTH) ||
      !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
      (desktopRedirectUri !== undefined && (!desktopClientId || !validDesktopRedirectUri(desktopRedirectUri))) ||
      purpose === null
    ) {
      logGoogleOAuth("op=exchange result=invalid_request");
      res.status(400).json({ error: "invalid_request" });
      return;
    }
    try {
      const tenant = req.user?.address;
      if (options.autojoin && !tenant) { res.status(401).json({ error: "unauthorized" }); return; }
      const payload = await (desktopRedirectUri ? desktopOAuth(desktopRedirectUri) : oauth).exchangeCode({ code, verifier });
      const tokens = [payload.access_token, payload.refresh_token].filter((token): token is string => !!token);
      // Compare after success against the latest binding, including a rebind during exchange.
      if (options.autojoin && !purpose) await options.autojoin.browserReconnect(tenant!.toLowerCase(), payload.subject, tokens);
      const grant = purpose && options.autojoin && payload.subject
        ? options.autojoin.calendarLinkGrant(payload.subject, tokens) : undefined;
      logGoogleOAuth(
        `op=exchange result=ok refresh_token=${payload.refresh_token === undefined ? "absent" : "present"}`,
      );
      res.status(200).json({ ...browserTokenPayload(payload), ...(grant ? { grant } : {}) });
    } catch (error) {
      respondUpstreamError(res, "exchange", error);
    }
  });

  /** `POST /refresh { refreshToken }` — the per-sync access-token mint. Persists nothing. */
  router.post("/refresh", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const refreshToken = body.refreshToken;
    const desktop = body.client === "desktop";
    if (!isBoundedString(refreshToken, MAX_TOKEN_LENGTH) ||
        (body.client !== undefined && !desktop) || (desktop && !desktopClientId)) {
      logGoogleOAuth("op=refresh result=invalid_request");
      res.status(400).json({ error: "invalid_request" });
      return;
    }
    try {
      const payload = await (desktop ? desktopOAuth("http://127.0.0.1:1/oauth/google") : oauth).refresh(refreshToken);
      logGoogleOAuth("op=refresh result=ok");
      res.status(200).json(browserTokenPayload(payload));
    } catch (error) {
      respondUpstreamError(res, "refresh", error);
    }
  });

  /**
   * `POST /revoke { token }` — upstream revocation. A failure is surfaced, never swallowed.
   *
   * With `purpose: "calendar-link"` it never touches autojoin, and Google is asked only when no
   * other feature is known to hold the same grant. `calendarLinkConnected: true` on the Meet
   * disconnect is the reverse: linking still holds the grant, so no token is revoked upstream.
   */
  router.post("/revoke", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const token = body.token;
    const purpose = calendarLinkPurpose(body.purpose);
    if (purpose === null || (purpose && !isBoundedString(token, MAX_TOKEN_LENGTH))) {
      logGoogleOAuth("op=revoke result=invalid_request");
      res.status(400).json({ error: "invalid_request" });
      return;
    }
    if (purpose) {
      const linkToken = token as string;
      const connectorConnected = body.connectorConnected === true;
      try {
        let result: CalendarLinkRelease;
        if (options.autojoin) result = await options.autojoin.releaseCalendarLink(linkToken, body.grant, connectorConnected);
        else if (connectorConnected) result = { status: "disconnected", upstreamRevoked: "kept", reason: "connector_holder" };
        else {
          // No autojoin here: nothing on this server holds a Google grant.
          result = { status: "disconnected", upstreamRevoked: "ok", reason: "last_holder" };
          try { await oauth.revoke(linkToken); } catch (error) {
            if (!(error instanceof GoogleOAuthError && error.error === "invalid_token")) result.upstreamRevoked = "failed";
          }
        }
        logGoogleOAuth(`op=revoke purpose=calendar-link result=${result.upstreamRevoked} reason=${result.reason}`);
        res.status(result.upstreamRevoked === "failed" ? 502 : 200).json(result);
      } catch (error) { respondUpstreamError(res, "revoke", error); }
      return;
    }
    const calendarLinkConnected = body.calendarLinkConnected === true;
    if (options.autojoin && (token === undefined || isBoundedString(token, MAX_TOKEN_LENGTH))) {
      const tenant = req.user?.address;
      if (!tenant) { res.status(401).json({ error: "unauthorized" }); return; }
      try {
        const result = await options.autojoin.disconnect(tenant.toLowerCase(), token as string | undefined, { calendarLinkConnected });
        res.status(result.upstreamRevoked === "failed" ? 502 : 200).json(result);
      } catch (error) { respondUpstreamError(res, "revoke", error); }
      return;
    }
    if (!isBoundedString(token, MAX_TOKEN_LENGTH)) {
      logGoogleOAuth("op=revoke result=invalid_request");
      res.status(400).json({ error: "invalid_request" });
      return;
    }
    if (calendarLinkConnected) {
      logGoogleOAuth("op=revoke result=kept reason=calendar_link_holder");
      res.status(200).json({ status: "disconnected", upstreamRevoked: "not_applicable" });
      return;
    }
    try {
      await oauth.revoke(token);
      logGoogleOAuth("op=revoke result=ok");
      res.status(200).json({ status: "revoked" });
    } catch (error) {
      respondUpstreamError(res, "revoke", error);
    }
  });

  return router;
}

/**
 * Google's structured failure, forwarded rather than flattened (plan §6 WP-A — Listen discarded
 * it and could not tell reconnect from no-access from slow-down).
 *
 * A 4xx from Google is answered with the SAME status, so `invalid_grant` (400/401 ⇒ reconnect),
 * `PERMISSION_DENIED` (403 ⇒ not your meeting) and `slow_down` (429 ⇒ back off) each arrive at
 * the UI as themselves. Anything else — a Google 5xx, a timeout, an unparseable body — is a 502:
 * the proxy could not complete the call, and the client should retry rather than re-consent.
 */
function respondUpstreamError(
  res: Response,
  operation: string,
  error: unknown,
): void {
  if (res.headersSent) return;
  if (error instanceof GoogleOAuthError) {
    const status =
      error.status >= 400 && error.status < 500 ? error.status : 502;
    // Fields, not the message: the message is assembled from the same two fields anyway, and
    // this keeps the response shape stable for the SPA's error formatter.
    logGoogleOAuth(
      `op=${operation} result=upstream_error status=${error.status} error=${error.error}`,
    );
    res.status(status).json({
      error: error.error,
      ...(error.errorDescription === undefined
        ? {}
        : { error_description: error.errorDescription }),
      upstream_status: error.status,
    });
    return;
  }
  // Not a GoogleOAuthError: the cause is ours, and its message is not guaranteed token-free.
  logGoogleOAuth(`op=${operation} result=internal_error`);
  res.status(500).json({ error: "internal_error" });
}
