// A card's brief, as the feed reads it from `payload.brief` (card guide v2). Only what an open card needs to decide
// whether it has a brief lives here; the sheet that shows one (BriefSheet.tsx) loads from its own chunk (TC-2882).

/** A card's brief: `markdown`, sanitized `html` (or TinyCloud `htmlKey`), or `url`, a .md or .html page on this app's own origin. */
export interface Brief {
  title: string;
  markdown?: string;
  html?: string;
  htmlKey?: string;
  url?: string;
}

// Past this a brief is no longer one page, and rendering it would stall the sheet.
export const MAX_MARKDOWN = 100_000;
export const MAX_BRIEF_HTML = 262_144;
const MAX_BRIEF_HTML_KEY = 512;

/**
 * The page a brief's `url` names, when the sheet can open it: a page on this app's own origin (a path, or an absolute
 * address on this origin), ending .md or .html. Nothing off-host: another host would learn the owner's address and
 * when they read the card, and could track or phish inside the frame (Bobbie's review, #680). Inline Markdown is the
 * preferred way to send a brief.
 */
export function briefPage(value: string): { href: string; format: "markdown" | "html" } | undefined {
  if (value.length > 2048) return undefined;
  const here = typeof window === "undefined" ? undefined : window.location.href;
  const onThisHost = value.startsWith("/") && !value.startsWith("//");
  let url: URL;
  try {
    // A path can only be resolved in the browser; elsewhere (tests, the server render) a placeholder host parses it.
    url = new URL(value, here ?? "https://this-host.invalid");
  } catch {
    return undefined;
  }
  const sameOrigin = onThisHost || (here !== undefined && url.origin === new URL(here).origin);
  if (!sameOrigin) return undefined;
  const path = url.pathname.toLowerCase();
  const format = /\.(md|markdown)$/.test(path) ? "markdown" : /\.html?$/.test(path) ? "html" : undefined;
  return format && { href: here ? url.href : value, format };
}

function trimmed(value: unknown, max: number): string | undefined {
  if (typeof value !== "string" || value.length > max) return undefined;
  const s = value.trim();
  return s || undefined;
}

/** Reject URL schemes, leading slashes, path traversal, backslashes, or control/whitespace in KV keys. */
export const isSafeKvKey = (key: string): boolean =>
  key.length > 0 &&
  key.length <= MAX_BRIEF_HTML_KEY &&
  !/^\/|\.\.|\\|:/.test(key) &&
  ![...key].some((ch) => ch <= " ");

/** A card payload's brief, if it carries a well-formed one (`payload.brief`). Markdown wins when both are given. */
export function briefOf(payload: Record<string, unknown> | undefined): Brief | undefined {
  const value = payload?.brief;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { title, markdown, html, htmlKey, url } = value as Record<string, unknown>;
  const t = trimmed(title, 200);
  if (!t) return undefined;
  const md = trimmed(markdown, MAX_MARKDOWN);
  if (md) return { title: t, markdown: typeof markdown === "string" ? markdown : md };
  const h = trimmed(html, MAX_BRIEF_HTML);
  if (h) return { title: t, html: typeof html === "string" ? html : h };
  const hk = trimmed(htmlKey, MAX_BRIEF_HTML_KEY);
  if (hk && isSafeKvKey(hk)) return { title: t, htmlKey: hk };
  if (typeof url === "string" && briefPage(url)) return { title: t, url };
  return undefined;
}
