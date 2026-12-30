// TCAP v1 sovereign durable agent state contract and raw-secret write guard.
// Shared byte-for-byte between bots/src/tcap/ and packages/core/src/tcap/.

/**
 * Sovereign state KV prefix inside the owner's `applications` space.
 * Strictly within the already-granted `threads/` prefix and disjoint from `threads/bots/v1/` history batches.
 */
export const BOT_STATE_PREFIX = "xyz.tinycloud.tinychat/threads/bots/state/v1/" as const;

export const SOVEREIGN_STATE_FILES = [
  "manifest.json",
  "memory.md",
  "laws.md",
  "wards.json",
  "checkpoint.json",
] as const;
export type SovereignStateFile = (typeof SOVEREIGN_STATE_FILES)[number];

/** State files that only the owner may modify; sandbox edits are always discarded. */
export const OWNER_ONLY_STATE_FILES = ["laws.md"] as const;
export type OwnerOnlyStateFile = (typeof OWNER_ONLY_STATE_FILES)[number];

/** Per-file byte caps enforced on sovereign state reads and writes. */
export const SOVEREIGN_STATE_LIMITS: Readonly<Record<SovereignStateFile, number>> = {
  "manifest.json": 16 * 1024,
  "memory.md": 64 * 1024,
  "laws.md": 16 * 1024,
  "wards.json": 64 * 1024,
  "checkpoint.json": 128 * 1024,
};

export const MAX_LAWS_RULES = 20;

export const TCAP_STATE_DOCUMENT_KINDS = ["manifest", "memory", "laws", "wards", "checkpoint"] as const;
export type TcapStateDocumentKind = (typeof TCAP_STATE_DOCUMENT_KINDS)[number];

export type TcapStateCodec = "utf8" | "named-key-v2";

export interface TcapStateFileDigest {
  readonly sha256: string;
  readonly bytes: number;
  readonly updatedAt: string;
  readonly revision: number;
}

export interface TcapStateManifestV1 {
  readonly v: 1;
  readonly owner: string;
  readonly botId: string;
  readonly revision: number;
  readonly updatedAt: string;
  readonly checkpointSeq: number;
  readonly files: Readonly<Partial<Record<Exclude<SovereignStateFile, "manifest.json">, TcapStateFileDigest>>>;
}

export interface TcapStateDocumentV1 {
  readonly v: 1;
  readonly codec: TcapStateCodec;
  readonly owner: string;
  readonly botId: string;
  readonly kind: TcapStateDocumentKind;
  readonly revision: number;
  readonly updatedAt: string;
  readonly contentSha256: string;
  readonly content: string;
}

export const TCAP_WARD_STATUSES = ["active", "waiting", "paused", "done", "cancelled"] as const;
export type TcapWardStatus = (typeof TCAP_WARD_STATUSES)[number];

export interface TcapWardV1 {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly status: TcapWardStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly nextCheckAt?: string;
  readonly blocker?: string;
}

export function isSovereignStateFile(value: unknown): value is SovereignStateFile {
  return typeof value === "string" && (SOVEREIGN_STATE_FILES as readonly string[]).includes(value);
}

export function isOwnerOnlyStateFile(file: string): file is OwnerOnlyStateFile {
  return (OWNER_ONLY_STATE_FILES as readonly string[]).includes(file);
}

export function botStatePrefixFor(botId: string): string {
  return `${BOT_STATE_PREFIX}${botId}/`;
}

export function botStateKey(botId: string, file: SovereignStateFile): string {
  return `${BOT_STATE_PREFIX}${botId}/${file}`;
}

/**
 * Strictly linear-time, stateless detectors for credential material that must never be persisted in sovereign state,
 * card comments, or report cards (PEM/PGP private keys, JWTs, API keys/tokens, auth headers, Share decryption
 * fragments, OpenKey approval/one-tap links, labeled hex private keys, and credentialed connection URLs).
 * Every pattern avoids overlapping repetition so scanning untrusted inputs is guaranteed O(N).
 */
const RAW_SECRET_PATTERNS: readonly RegExp[] = [
  // PEM and PGP private key blocks
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/,
  // JWTs (three dot-separated base64url segments with JSON header and payload)
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/,
  // Common provider API keys and tokens (no trailing \b where token alphabet includes '-' or '=')
  /\bsk-(?:ant-|proj-|live-|test-|svcacct-)?[A-Za-z0-9_-]{20,}/,
  /\b(?:[sr]k_(?:live|test)_|whsec_)[A-Za-z0-9_-]{16,}/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}/,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}/,
  /\b(?:lin_(?:api|oauth)_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{30,}|hf_[A-Za-z0-9]{24,}|gsk_[A-Za-z0-9]{24,}|pplx-[A-Za-z0-9]{24,}|tvly-[A-Za-z0-9_-]{20,}|glpat-[A-Za-z0-9_-]{20,}|tskey-[A-Za-z0-9-]{16,})/,
  /\b\d{8,11}:[A-Za-z0-9_-]{35}/,
  // Authorization headers, case-insensitive Bearer tokens, and TinyCloud-Signed calls
  /\bAuthorization\s*:\s*(?:Bearer|Basic|TinyCloud-Signed)\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i,
  /\bTinyCloud-Signed\s+[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/i,
  // Production OpenKey one-tap and approval links (aligned with packages/core/src/feed/sitrep/guard.ts)
  /\bopenkey\.so\/a\/[A-Za-z0-9]/i,
  /\bopenkey\.so\/(?:approve|grant|one-tap|session|connect|authorize|r)\/[A-Za-z0-9._~+%/=-]{8,}/i,
  // TinyCloud Share decryption fragments and key-bearing URL fragments (disjoint character classes -> O(N))
  /#(?:tc1=|v=\d+&p=|v=\d+&(?:[^#\s&]+&)*k=|k=[^#\s&]+&(?:[^#\s&]+&)*v=\d+)/,
  /#(?:k|key):[A-Za-z0-9._~+/=-]{16,}/i,
  /#[A-Za-z0-9_-]{0,32}(?:key|secret|token|k)=[A-Za-z0-9._~+/=-]{16,}/i,
  // Explicitly labeled 256-bit hex private keys (avoids false positives on plain SHA-256 digests)
  /\b(?:private[_-]?key|priv[_-]?key|secret[_-]?key|wallet[_-]?key)\s*[:=]\s*["']?(?:0x)?[0-9a-fA-F]{64}\b/i,
  // Credentialed service/database URLs
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/[^/\s:@]+:[^/\s@]{8,}@[^\s]+/i,
];

const OPENKEY_SECRET_PATHS = new Set(["approve", "grant", "one-tap", "session", "connect", "authorize", "r"]);
const OPENKEY_SECRET_PARAMS = new Set(["token", "code", "grant", "approval", "sig", "signature", "secret", "k", "p", "key"]);
const SHARE_FRAGMENT_TOKEN_RE = /^[A-Za-z0-9._~+/=-]{16,}$/;
const FRAGMENT_SECRET_KEY_RE = /^[a-z0-9_-]{0,32}(?:key|secret|token|k)$/i;
const URL_TOKEN_RE = /https?:\/\/[^\s<>"'`()[\]]+/gi;

function isHostOrSubdomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function hasParamFromSet(segment: string, keys: ReadonlySet<string>): boolean {
  if (!segment) return false;
  for (const part of segment.split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (keys.has(part.slice(0, eq).toLowerCase())) return true;
  }
  return false;
}

function hasSecretFragmentParams(fragment: string): boolean {
  if (!fragment) return false;
  for (const part of fragment.split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    const val = part.slice(eq + 1);
    if (FRAGMENT_SECRET_KEY_RE.test(key) && SHARE_FRAGMENT_TOKEN_RE.test(val)) return true;
  }
  return false;
}

const TRAILING_PUNCT = new Set([".", ",", ";", ":", "!", "?", ")", "]", "}"]);

function stripTrailingPunct(token: string): string {
  let end = token.length;
  while (end > 0 && TRAILING_PUNCT.has(token[end - 1]!)) end--;
  return end === token.length ? token : token.slice(0, end);
}

/** Linear-time URL token inspection for OpenKey links and Share/key-bearing URL fragments. */
function isSecretUrlToken(rawToken: string): boolean {
  const cleaned = stripTrailingPunct(rawToken);
  let url: URL;
  try {
    url = new URL(cleaned);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  const query = url.search.startsWith("?") ? url.search.slice(1) : "";
  const fragment = url.hash.startsWith("#") ? url.hash.slice(1) : "";

  if (isHostOrSubdomain(host, "openkey.so")) {
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(url.pathname);
    } catch {
      return true;
    }
    const segments = decodedPath.split("/").filter(Boolean);
    const first = segments[0]?.toLowerCase();
    if (first === "a") return true;
    if (first && OPENKEY_SECRET_PATHS.has(first) && (segments.slice(1).join("/").length >= 8)) return true;
    if (hasParamFromSet(query, OPENKEY_SECRET_PARAMS) || hasParamFromSet(fragment, OPENKEY_SECRET_PARAMS)) return true;
  }

  if (isHostOrSubdomain(host, "share.tinycloud.xyz") || isHostOrSubdomain(host, "share.tinycloud.one")) {
    if (fragment.length > 0 && (SHARE_FRAGMENT_TOKEN_RE.test(fragment) || hasSecretFragmentParams(fragment) || fragment.includes("tc1=") || fragment.includes("k="))) {
      return true;
    }
  }

  if (fragment.length > 0 && hasSecretFragmentParams(fragment)) return true;
  return false;
}

/** Returns true when `text` appears to contain raw secret or live approval-link material. Guaranteed O(N). */
export function hasRawSecret(text: string): boolean {
  if (!text) return false;
  for (const pattern of RAW_SECRET_PATTERNS) {
    if (pattern.test(text)) return true;
  }
  if (text.includes("://")) {
    URL_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = URL_TOKEN_RE.exec(text)) !== null) {
      if (isSecretUrlToken(match[0])) return true;
    }
  }
  return false;
}
