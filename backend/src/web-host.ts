// Canonical public host and AccessOffer validation for the backend SSE stream validator.
// Mirrors bots/src/web-policy.ts and bots/src/access-offers.ts so gateway, backend, and frontend enforce identical rules.

const MAX_HOST_CHARS = 253;
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const LOCAL_SUFFIX = /\.(localhost|local|internal|lan|home|home\.arpa|corp|intranet)$/;

const SHARED_HOSTS = new Set([
  "github.io", "githubusercontent.com", "github.dev", "gitlab.io", "bitbucket.io", "sourceforge.io", "codeberg.page", "pages.dev",
  "workers.dev", "r2.dev", "netlify.app", "vercel.app", "now.sh", "herokuapp.com", "appspot.com", "web.app", "firebaseapp.com",
  "blogspot.com", "wordpress.com", "tumblr.com", "substack.com", "notion.site", "glitch.me", "repl.co", "replit.app", "onrender.com",
  "fly.dev", "azurewebsites.net", "cloudfront.net", "amazonaws.com", "pythonanywhere.com", "wixsite.com", "weebly.com",
  "myshopify.com", "ghost.io", "readthedocs.io", "surge.sh", "deno.dev", "hf.space", "neocities.org", "itch.io", "ngrok.io",
  "ngrok-free.app", "trycloudflare.com", "duckdns.org", "vercel.dev",
]);

const COUNTRY_SECOND_LEVELS = new Set(["co", "com", "org", "net", "gov", "edu", "ac", "or", "ne", "go", "gob", "mil", "nom", "ltd", "plc"]);

export function sharedHost(host: string): boolean {
  if (SHARED_HOSTS.has(host)) return true;
  const labels = host.split(".");
  return labels.length === 2 && labels[1]!.length === 2 && COUNTRY_SECOND_LEVELS.has(labels[0]!);
}

/**
 * Canonical public hostname an owner may allow: lowercase ASCII labels, at least two labels, no IP literal,
 * no localhost or local-only suffix, and not a shared hosting domain or country second-level suffix.
 */
export function listedHost(input: unknown): string | undefined {
  if (typeof input !== "string") return undefined;
  const host = input.trim().toLowerCase().replace(/\.$/, "");
  if (host.length < 3 || host.length > MAX_HOST_CHARS) return undefined;
  if (host === "localhost" || LOCAL_SUFFIX.test(host)) return undefined;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every(label => LABEL.test(label))) return undefined;
  if (/^[0-9]+$/.test(labels[labels.length - 1]!)) return undefined;
  if (sharedHost(host)) return undefined;
  return host;
}

export const MAX_ACCESS_OFFERS = 4;

export type AccessOffer =
  | { kind: "read_area"; area: "meetings" | "feed_chats" | "files"; reason: "off" | "ended"; outside?: boolean }
  | { kind: "web_off"; host?: string; outside?: boolean }
  | { kind: "web_site"; host: string; outside?: boolean };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function offerKey(offer: AccessOffer): string {
  switch (offer.kind) {
    case "read_area": return `read_area:${offer.area}`;
    case "web_off": return `web_off:${offer.host ?? ""}`;
    case "web_site": return `web_site:${offer.host}`;
  }
}

export function parseAccessOffer(input: unknown): AccessOffer | undefined {
  if (!isPlainObject(input) || typeof input.kind !== "string") return undefined;
  const outside = input.outside === undefined ? undefined : typeof input.outside === "boolean" ? input.outside : null;
  if (outside === null) return undefined;
  if (input.kind === "read_area") {
    if ((input.area !== "meetings" && input.area !== "feed_chats" && input.area !== "files") || (input.reason !== "off" && input.reason !== "ended")) return undefined;
    return { kind: "read_area", area: input.area, reason: input.reason, ...(outside !== undefined ? { outside } : {}) };
  }
  if (input.kind === "web_off") {
    if (input.host === undefined) return { kind: "web_off", ...(outside !== undefined ? { outside } : {}) };
    const canonical = listedHost(input.host);
    if (!canonical || canonical !== input.host) return undefined;
    return { kind: "web_off", host: canonical, ...(outside !== undefined ? { outside } : {}) };
  }
  if (input.kind === "web_site") {
    const canonical = listedHost(input.host);
    if (!canonical || canonical !== input.host) return undefined;
    return { kind: "web_site", host: canonical, ...(outside !== undefined ? { outside } : {}) };
  }
  return undefined;
}

export function parseAccessOffers(input: unknown): AccessOffer[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: AccessOffer[] = [];
  for (const item of input) {
    const offer = parseAccessOffer(item);
    if (!offer) continue;
    const key = offerKey(offer);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(offer);
    if (out.length >= MAX_ACCESS_OFFERS) break;
  }
  return out;
}

/**
 * Validates and sanitizes one raw SSE block (without trailing blank-line separator).
 * Non-`done` events pass through unchanged; `event: done` is parsed and re-serialized with strictly validated `offers`.
 */
export function sanitizeSseBlock(block: string): string {
  const lines = block.split(/\r?\n/);
  let eventName = "";
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") eventName = value;
    else if (field === "data") dataLines.push(value);
  }
  if (eventName !== "done" || dataLines.length === 0) return `${block}\n\n`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(dataLines.join("\n"));
  } catch {
    return "";
  }
  if (!isPlainObject(parsed) || typeof parsed.messageId !== "string") return "";
  const offers = parsed.offers !== undefined ? parseAccessOffers(parsed.offers) : [];
  const clean = offers.length > 0 ? { messageId: parsed.messageId, offers } : { messageId: parsed.messageId };
  return `event: done\ndata: ${JSON.stringify(clean)}\n\n`;
}
