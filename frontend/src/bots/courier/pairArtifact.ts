const DIRECT_PREFIX_RE = /^(?:https?:\/\/|courier:\/\/|\{|courier-pair:|tc-pair:)/i;
const BASE64_LIKE_RE = /^[A-Za-z0-9+/_-]+=*$/;

function decodeBase64Utf8(input: string): string | null {
  try {
    const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.length % 4 === 0
      ? normalized
      : normalized + "=".repeat(4 - (normalized.length % 4));
    let bytes: Uint8Array;
    if (typeof atob === "function") {
      const binary = atob(padded);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    } else if (typeof Buffer !== "undefined") {
      bytes = new Uint8Array(Buffer.from(padded, "base64"));
    } else {
      return null;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
    return text || null;
  } catch {
    return null;
  }
}

/**
 * Accepts either a normal Courier pair URL/artifact OR a base64/base64url-encoded pair code.
 * If base64 decoding yields a URL or JSON artifact, returns the decoded value; otherwise returns
 * the trimmed original string untouched so opaque native artifacts still work.
 */
export function normalizeCourierPairArtifact(raw: string): string {
  const trimmed = raw.trim().replace(/^`+|`+$/g, "").trim();
  if (!trimmed) return "";
  if (DIRECT_PREFIX_RE.test(trimmed)) return trimmed;

  const compact = trimmed.replace(/\s+/g, "");
  if (compact.length >= 16 && BASE64_LIKE_RE.test(compact)) {
    const decoded = decodeBase64Utf8(compact);
    if (decoded && DIRECT_PREFIX_RE.test(decoded)) {
      return decoded;
    }
  }
  return trimmed;
}
