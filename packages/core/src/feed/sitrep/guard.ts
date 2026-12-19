// Two text rules every board record follows: nothing that looks like a real secret, bearer URL,
// query secret/code, Share fragment, or unslotted OpenKey one-tap link may be posted (normal links
// and consent/delegation pages without secret query parameters pass through), and every Linear
// issue number (TC-123) gets its link (Sam: "when u tell me numbers you have to give me links or
// context"). The one exception to the first rule is the `url` of an approval record, and only for
// an allowlisted consent or request page (approvalUrlKind).

export interface SecretFinding {
  /** Dotted path of the offending field, e.g. "links.0.url". */
  path: string;
  /** What it looked like. Never the value itself. */
  reason: string;
}

const PATTERNS: ReadonlyArray<[reason: string, pattern: RegExp]> = [
  ["a JWT", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/],
  ["a private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["an API key (sk-…)", /\bsk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{16,}/],
  ["a Stripe key", /\b[rsp]k_(?:live|test)_[A-Za-z0-9]{16,}/],
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["an AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["a Google API key", /\bAIza[0-9A-Za-z_-]{35}/],
  ["a Linear API key", /\blin_(?:api|oauth)_[A-Za-z0-9]{20,}/],
  ["a GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}/],
  ["an npm token", /\bnpm_[A-Za-z0-9]{30,}/],
  ["a Tailscale key", /\btskey-[A-Za-z0-9-]{10,}/],
  ["a hex private key", /\b0x[0-9a-fA-F]{64}\b/],
  ["a bearer token", /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i],
  // `(?:\b|_)`: GITHUB_TOKEN=… and OPENAI_API_KEY=… have no word boundary before the keyword (the underscore is a word character).
  ["a credential assignment", /(?:\b|_)(?:api[_-]?key|secret|passw(?:or)?d|token|client[_-]?secret)\s*[:=]\s*["']?[^\s"']{8,}/i],
  ["a URL with a password in it (scheme://user:password@host)", /:\/\/[^/\s:@]+:[^/\s@]+@/],
  // Links that are themselves the bearer secret: whoever holds the URL can post or read with it.
  ["a Slack webhook URL", /\bhooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9_/-]{8,}/i],
  ["a Discord webhook URL", /\b(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9_-]{8,}/i],
  ["a Telegram bot token URL", /\bapi\.telegram\.org\/(?:file\/)?bot\d+:[A-Za-z0-9_-]{20,}/i],
  ["a signed storage URL", /[?&#]x-goog-signature=/i],
  // URL query secrets, unslotted OpenKey one-tap bearer links, and Share fragments carry read/bearer authority.
  ["a URL carrying a code or token", /[?&#](?:code|token|access_token|id_token|refresh_token|client_secret|api_key|apikey|key|password|user_code|sig|signature|x-amz-signature)=/i],
  // OpenKey's one-tap approval link carries its bearer key in the fragment, which none of the patterns above see. No card field may hold one.
  ["an OpenKey one-tap approval link", /\bopenkey\.so\/a\/[A-Za-z0-9]/i],
  ["a Share link (its fragment is the read authority)", /#(?:tc1=|v=\d+&p=|v=\d+&(?:[^#\s&]+&)*k=|k=[^#\s&]+&(?:[^#\s&]+&)*v=\d+)/],
];

// What a browser opens is the parsed URL, not the text it was written as: `:443`, `/./`, backslashes, a fullwidth or
// ideographic dot, a soft hyphen, `%2E` in the host, and a tab or newline inside the link all parse to the same
// address. So each link in a string is tested in its parsed form too, and an OpenKey one-tap path is refused on the
// parsed host whatever follows `/a/`. The page's link chips and the raw `href`s both go through findSecrets, which makes
// this the one place that enforces it.
const LINK_IN_TEXT = /\bhttps?:[\\/]{2}[^\s<>"'`]+/gi;

/**
 * Whether the URL parser can take `text` on its own, with no base: it must start with a scheme. The parser first strips
 * leading control characters and spaces, and tabs and newlines anywhere, so those may stand before or inside it. Almost
 * every string of a card is plain words, and a refused parse costs a thrown error each.
 */
const ABSOLUTE_URL = /^[\u0000-\u0020]*[a-z][a-z0-9+.\-\t\n\r]*:/i;

function parsedLinks(text: string): string[] {
  const out: string[] = [];
  const add = (candidate: string) => {
    try {
      out.push(new URL(candidate).href);
    } catch {
      // not a link
    }
  };
  if (ABSOLUTE_URL.test(text)) add(text);
  for (const match of text.matchAll(LINK_IN_TEXT)) add(match[0].replace(/[.,;:!?)\]}]+$/, ""));
  return out;
}

/**
 * An OpenKey one-tap approval link: any openkey.so host whose first path segment is `a`, however the path is spelled. The
 * path is percent-decoded before it is split (a router decodes it), so `/%61/`, `/a%2F` and an empty first segment
 * (`//a/`) are the same address. A path that does not decode is treated as one: it cannot be told apart from a spelling.
 */
function isOneTapLink(href: string): boolean {
  const url = new URL(href), host = url.hostname.replace(/\.+$/, "");
  if (host !== "openkey.so" && !host.endsWith(".openkey.so")) return false;
  let path: string;
  try { path = decodeURIComponent(url.pathname); } catch { return true; }
  return path.split("/").find((segment) => segment !== "")?.toLowerCase() === "a";
}

function textReason(text: string): string | undefined {
  for (const [reason, pattern] of PATTERNS) if (pattern.test(text)) return reason;
  return undefined;
}

const HTML_NAMED_ENTITIES: Record<string, string> = {
  amp: "&", sol: "/", colon: ":", period: ".", num: "#", quest: "?", equals: "=", percnt: "%", lt: "<", gt: ">", quot: '"', apos: "'",
};
const DECODE_ROUNDS_MAX = 4;

/** One round of the decodings a browser or a redirect applies to a link: HTML character references and %XX escapes. */
function decodeOnce(text: string): string {
  const unentitied = text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));?/gi, (whole, hex?: string, dec?: string, name?: string) => {
    if (hex || dec) {
      const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec!, 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return name ? (HTML_NAMED_ENTITIES[name.toLowerCase()] ?? whole) : whole;
  });
  return unentitied.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-9a-f]{2})/gi, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    }
  });
}

/**
 * `text` and each distinct decoded form of it, so percent-encoded URLs and HTML character references are scanned in
 * decoded form. Bounded rounds.
 */
function decodedLayers(text: string): string[] {
  const layers = [text];
  let current = text;
  for (let round = 0; round < DECODE_ROUNDS_MAX; round++) {
    const next = decodeOnce(current);
    if (next === current) break;
    layers.push(next);
    current = next;
  }
  return layers;
}

/** True only for well-formed https:// URLs. */
export function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/** Every string in the record that looks like a real secret, bearer URL, or unslotted one-tap link, by field path. */
export function findSecrets(value: unknown, path = ""): SecretFinding[] {
  if (typeof value === "string") {
    for (const layer of decodedLayers(value)) {
      const reason = textReason(layer);
      if (reason) return [{ path: path || "(value)", reason }];
      for (const href of parsedLinks(layer)) {
        const parsed = textReason(href) ?? (isOneTapLink(href) ? "an OpenKey one-tap approval link" : undefined);
        if (parsed) return [{ path: path || "(value)", reason: parsed }];
      }
    }
    return [];
  }
  if (Array.isArray(value)) return value.flatMap((item, index) => findSecrets(item, path ? `${path}.${index}` : String(index)));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) => findSecrets(item, path ? `${path}.${key}` : key));
  }
  return [];
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+/gi;

/**
 * Whether `text` names an OpenKey or Secret Manager consent page, with or without a query or fragment
 * added. Kept exported for consent-page URL classification; `findSecrets` does not reject bare consent links.
 */
export function consentUrlIn(text: string): boolean {
  for (const match of text.matchAll(URL_IN_TEXT)) {
    const token = match[0].replace(/[.,;:!?)\]}]+$/, "");
    if (approvalUrlKind(token) !== null) return true;
    let url: URL;
    try {
      url = new URL(token);
    } catch {
      continue;
    }
    url.search = "";
    url.hash = "";
    if (approvalUrlKind(url.href) !== null) return true;
  }
  return false;
}

const OPENKEY_CONSENT_PATHS: Record<string, true> = { "/delegate": true, "/device": true, "/oauth/consent": true };
const OPENKEY_ONE_TAP_RE = /^https:\/\/openkey\.so\/a\/([a-z2-7]{26})#v=4&k=([A-Za-z0-9_-]{43})&c=(bafkrei[a-z2-7]{52})$/;

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_VAL = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE64URL_ALPHABET.length; i++) BASE64URL_VAL[BASE64URL_ALPHABET.charCodeAt(i)] = i;

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const BASE32_VAL = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE32_ALPHABET.length; i++) BASE32_VAL[BASE32_ALPHABET.charCodeAt(i)] = i;

/** Strict 32-byte canonical unpadded base64url check (43 chars with zero trailing bits). */
function isCanonicalBase64Url32(key: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) return false;
  const last = BASE64URL_VAL[key.charCodeAt(42)] ?? -1;
  return last >= 0 && (last & 0x03) === 0;
}

/** Strict canonical lowercase CIDv1/raw/sha2-256 check matching share-envelope's isCanonicalRawCid. */
function isCanonicalRawCid(cid: string): boolean {
  if (!/^bafkrei[a-z2-7]{52}$/.test(cid)) return false;
  const body = cid.slice(1);
  if (body.length !== 58) return false;
  const last = BASE32_VAL[body.charCodeAt(57)] ?? -1;
  if (last < 0 || (last & 0x03) !== 0) return false;
  const bytes = new Uint8Array(36);
  let bits = 0;
  let value = 0;
  let out = 0;
  for (let i = 0; i < body.length; i++) {
    const v = BASE32_VAL[body.charCodeAt(i)] ?? -1;
    if (v < 0) return false;
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[out++] = (value >>> bits) & 0xff;
    }
  }
  if (out !== 36 || bits !== 2 || (value & 0x03) !== 0) return false;
  if (bytes[0] !== 0x01 || bytes[1] !== 0x55 || bytes[2] !== 0x12 || bytes[3] !== 0x20) return false;
  let reencoded = "b";
  bits = 0;
  value = 0;
  for (let i = 0; i < 36; i++) {
    value = (value << 8) | bytes[i]!;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      reencoded += BASE32_ALPHABET[(value >>> bits) & 0x1f]!;
    }
  }
  if (bits > 0) reencoded += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f]!;
  return reencoded === cid;
}

/** Strict canonical OpenKey one-tap request link validator. */
export function isValidOpenKeyOneTapUrl(raw: string): boolean {
  if (/\s/.test(raw)) return false;
  const match = OPENKEY_ONE_TAP_RE.exec(raw);
  if (!match) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.href !== raw) return false;
  const key = match[2]!;
  const cid = match[3]!;
  return isCanonicalBase64Url32(key) && isCanonicalRawCid(cid);
}

// The manual-redirect authorize URL that `claude setup-token` prints (Claude Code 2.1.299:
// startOAuthFlow with loginWithClaudeAi and inferenceOnly). Claude's public OAuth client, scope
// user:inference only, the code shown on platform.claude.com for pasting back, PKCE S256.
const CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CLAUDE_CODE_REDIRECT = "https://platform.claude.com/oauth/code/callback";

/** Exactly these eight parameters, each once: no login_hint, no orgUUID, nothing extra. */
function isClaudeSignIn(url: URL): boolean {
  if (url.hostname !== "claude.com" || url.pathname !== "/cai/oauth/authorize") return false;
  // A trailing "&" adds no entry to URLSearchParams, so count the raw separators too.
  if (url.search.split("&").length !== 8) return false;
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 8 || new Set(keys).size !== 8) return false;
  const p = url.searchParams;
  return p.get("code") === "true"
    && p.get("client_id") === CLAUDE_CLIENT_ID
    && p.get("response_type") === "code"
    && p.get("redirect_uri") === CLAUDE_CODE_REDIRECT
    && p.get("scope") === "user:inference"
    && p.get("code_challenge_method") === "S256"
    && /^[A-Za-z0-9_-]{43}$/.test(p.get("code_challenge") ?? "")
    && /^[A-Za-z0-9_-]{43}$/.test(p.get("state") ?? "");
}

/**
 * Which allowlisted approval/consent page this is: an OpenKey consent page (openkey.so/delegate, /device,
 * /oauth/consent), a canonical OpenKey one-tap request link (openkey.so/a/<id>#v=4&k=...&c=...), the
 * TinyCloud Secret Manager request page (secrets.tinycloud.xyz/request), or the claude.com sign-in page
 * that `claude setup-token` prints. Anything else is null.
 */
export function approvalUrlKind(raw: string): "openkey" | "openkey-one-tap" | "secrets" | "claude" | null {
  if (/\s/.test(raw)) return null;
  if (isValidOpenKeyOneTapUrl(raw)) return "openkey-one-tap";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return null;
  if (url.hostname === "openkey.so" && OPENKEY_CONSENT_PATHS[url.pathname]) return "openkey";
  if (url.hostname === "secrets.tinycloud.xyz" && url.pathname === "/request") return "secrets";
  if (isClaudeSignIn(url) && url.href === raw) return "claude";
  return null;
}

/** findSecrets for a record (or patch) of `kind`: an approval's own `url` may be an allowlisted consent or OpenKey request page. */
export function findRecordSecrets(kind: string, value: Record<string, unknown>): SecretFinding[] {
  if (kind === "approval" && typeof value.url === "string") {
    const consent = approvalUrlKind(value.url);
    if (consent === "openkey-one-tap") {
      if (value.approvalType === "openkey" && value.codeExpected !== true) {
        const { url: _oneTap, ...rest } = value;
        return findSecrets(rest);
      }
      return findSecrets(value);
    }
    if (consent) {
      const { url: _consentPage, ...rest } = value;
      return [...findSecrets(rest), ...(consent === "claude" ? claudeParamSecrets(value.url) : [])];
    }
  }
  return findSecrets(value);
}

export const REDACTED = "[link removed]";

/**
 * `text` with whatever findSecrets would refuse taken out, for words shown to the owner from a card nobody checked
 * (a connected agent's): a whole word that holds a secret or bearer link (a one-tap link carries its key after the
 * path, so the word goes, not only the matched part), then any match that spans words. Non-secret links (including
 * /device and /delegate pages) stay intact. Text with nothing in it comes back as it was. If something still matches,
 * nothing of the text is kept.
 */
export function redactSecrets(text: string): string {
  if (!findSecrets(text).length) return text;
  let out = text.split(/(\s+)/).map((part) => (part.trim() && findSecrets(part).length ? REDACTED : part)).join("");
  for (const [, pattern] of PATTERNS) out = out.replace(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`), REDACTED);
  return findSecrets(out).length ? REDACTED : out;
}

/** `value` with every string in it passed through redactSecrets; the same object when nothing changed. */
export function redactSecretsDeep<T>(value: T): T {
  if (typeof value === "string") return redactSecrets(value) as T;
  if (Array.isArray(value)) {
    const items = value.map(redactSecretsDeep);
    return items.some((item, index) => item !== value[index]) ? items as T : value;
  }
  if (value && typeof value === "object") {
    let changed = false;
    const entries = Object.entries(value).map(([key, item]) => { const next = redactSecretsDeep(item); if (next !== item) changed = true; return [key, next] as const; });
    return changed ? Object.fromEntries(entries) as T : value;
  }
  return value;
}

/**
 * The claude URL is exempt as a whole (its ?code=true and OAuth path would trip the URL patterns), so its
 * parameters are scanned one by one instead. redirect_uri is pinned by isClaudeSignIn and skipped for that reason.
 */
function claudeParamSecrets(raw: string): SecretFinding[] {
  const { redirect_uri: _pinned, ...params } = Object.fromEntries(new URL(raw).searchParams);
  return findSecrets(params);
}

export const LINEAR_ISSUE_BASE = "https://linear.app/tinycloud-labs/issue/";
/** Linear teams whose issue ids (TC-950, OPS-10) become links. Any other KEY-123 stays plain text. */
export const LINEAR_TEAM_KEYS = ["TC", "OPS"] as const;
export const isLinearTeamKey = (key: string): boolean => (LINEAR_TEAM_KEYS as readonly string[]).includes(key);
const ISSUE_RE = /\b([A-Z][A-Z0-9]*)-(\d{1,6})\b/g;

export const linearUrl = (issue: string): string => `${LINEAR_ISSUE_BASE}${issue.toUpperCase()}`;

/** Distinct Linear references (TC-123, OPS-10) in order of first appearance, for the given team keys. */
export function issueRefs(text: string, teamKeys: readonly string[] = LINEAR_TEAM_KEYS): string[] {
  const seen = new Set<string>();
  for (const match of text.matchAll(ISSUE_RE)) if (teamKeys.includes(match[1]!)) seen.add(`${match[1]}-${match[2]}`);
  return [...seen];
}

/** Adds a Linear link for each TC-123 / OPS-10 in the given texts that has no link to that issue yet. */
export function withIssueLinks<L extends { label: string; url: string }>(links: readonly L[], texts: readonly string[]): Array<L | { label: string; url: string }> {
  const out: Array<L | { label: string; url: string }> = [...links];
  for (const ref of issueRefs(texts.join("\n"))) {
    const covered = new RegExp(`/issue/${ref}(?:[/?#]|$)`, "i");
    if (!out.some((link) => covered.test(link.url))) out.push({ label: ref, url: linearUrl(ref) });
  }
  return out;
}
