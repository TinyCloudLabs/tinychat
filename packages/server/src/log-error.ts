const INPUT_LIMIT = 2_000;

function boundedText(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.slice(0, INPUT_LIMIT);
  return value.length > INPUT_LIMIT && /\S/.test(value[INPUT_LIMIT])
    ? text.replace(/(^|\s)\S+$/, "$1")
    : text;
}

// Filters ordinary forms, not split text, already truncated addresses, or arbitrary short IDs.
function redact(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ")
    .replace(/(:\/\/|(?<![:\w/])\/\/)[^/\s<>"`?#]*@/g, "$1")
    .replace(/%(?:25)*([a-f0-9]{2})/gi, (escaped, hex: string) => {
      const byte = Number.parseInt(hex, 16);
      const char = String.fromCharCode(byte);
      return byte > 32 && byte < 127 && !"'\"<>`".includes(char) ? char : escaped;
    })
    .replace(/\b(bearer|basic)(?:\s*:\s*|\s+)(?:"[^"]*"?|'[^']*'?|[^\s<>"'`,;)\]}]+)/gi, "$1 <token>")
    .replace(/[^\s<>"`]+/g, word => {
      const suffix = word.search(/[?#]/);
      // A question mark or hash may also be part of an email's local name.
      return suffix < 0 || (word.includes("@") && !/[:/]|[?#&][\w.[\]-]+=/.test(word))
        ? word : word.slice(0, suffix);
    })
    .replace(/(?<![a-z0-9])did:[a-z0-9]+:[\w.:%-]+(?:\/[^\s<>"'`]*)?/gi, "<did>")
    .replace(/(0x[a-f0-9]{40}|(?<![a-f0-9])[a-f0-9]{40}(?![a-f0-9]))(\/[^\s<>"'`]*)?/gi,
      (_match, _address, tail) => tail ? "<address>/<meeting>" : "<address>")
    .replace(/(?<![\w-])((?:recordings|meetings)\/)[^/\s<>"'`()\]}]+/gi, "$1<meeting>")
    .replace(/(?<![\w.!#$%&'*+=?^`{|}~-])[\w.!#$%&'*+=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+/g, "<email>")
    .replace(/(?<![\w-])[\w-]+(?:\.[\w-]+)+/g, word =>
      /^(?:[\w-]*_)?(?:eyJ|ewog|ew0K|eyA)/.test(word) ? "<jwt>" : word)
    // Routing identifiers are 43-character base64url strings, even without digits.
    .replace(/[\w+-]{20,}/g, word =>
      /[0-9+]/.test(word) || (word.length === 43 && /[A-Z]/.test(word) && /[a-z]/.test(word)) ? "<redacted>" : word)
    // Keep component log fields separate from free text.
    .replace(/(^|\s)(alert|route|status|upstream_status|duration_ms|code|reason|cid)=/g, "$1$2:")
    .trim();
}

function field(value: unknown, key: PropertyKey): unknown {
  try {
    return value !== null && typeof value === "object" ? (value as Record<PropertyKey, unknown>)[key] : undefined;
  } catch {
    return undefined;
  }
}

function describe(value: unknown): string {
  if (typeof value === "function") return "Thrown function";
  if (typeof value === "bigint") return "Thrown bigint";
  if (value === null || typeof value !== "object") return redact(boundedText(String(value)));

  const name = redact(boundedText(field(value, "name"))) || "Thrown object";
  const code = field(value, "code");
  const label = redact(boundedText(typeof code === "number" ? String(code) : code));
  const status = field(value, "status") ?? field(value, "statusCode")
    ?? field(field(value, "response"), "status") ?? field(field(value, "meta"), "status");
  const http = typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? ` [HTTP ${status}]` : "";
  const message = redact(boundedText(field(value, "message")));
  return `${name}${label ? ` [${label}]` : ""}${http}${message ? `: ${message}` : ""}`;
}

/** A bounded, single-line diagnostic; never serialize a thrown object's payload. */
export function redactedErrorMessage(
  value: unknown,
  { stack = false, maxLength = stack ? 1200 : 300 }: { stack?: boolean; maxLength?: number } = {},
): string {
  if (maxLength <= 0) return "";
  const frames = stack ? boundedText(field(value, "stack")).match(/^[ \t]+at .+$/gm)?.slice(0, 5) : undefined;
  const parts: string[] = [];
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 3; depth++) {
    if (seen.has(value)) break;
    seen.add(value);
    parts.push(describe(value));
    const first = field(field(value, "errors"), 0);
    if (first !== undefined && !seen.has(first)) parts.push(describe(first));
    value = field(value, "cause");
    if (value === undefined) break;
  }
  const text = parts.join("; caused by ");
  return (frames ? `${text} | ${redact(frames.map(frame => frame.trimStart()).join(" | "))}` : text).slice(0, maxLength);
}
