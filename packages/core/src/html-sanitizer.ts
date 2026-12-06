// Pure TypeScript HTML5-compatible tokenizer, allowlist sanitizer, reader extractor,
// and sandboxed srcdoc builder. Zero DOM globals (`DOMParser` / `innerHTML`) so it runs
// identically in the browser, Bun tests, and the Express backend without mXSS re-parsing.

const UTF8_ENCODER = new TextEncoder();
function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

export const MAX_HTML_INPUT_BYTES = 1_048_576; // 1 MiB
export const MAX_SANITIZED_HTML_BYTES = 262_144; // 256 KiB
const MAX_TREE_DEPTH = 96;
const MAX_DATA_IMAGE_BYTES = 256_000;

export interface SanitizeHtmlOptions {
  /** Base URL used to resolve relative href/src URLs cleanly. */
  baseUrl?: string;
  /** Keep sanitized `<style>` blocks (for agent/TinyCloud HTML briefs; false for reader previews). */
  allowStyleTags?: boolean;
  /** Keep sanitized inline `style="..."` properties (false for reader previews). */
  allowInlineStyle?: boolean;
  /** Strip page navigation/layout chrome (`<nav>`, `<footer>`, `<aside>`, hidden subtrees). */
  stripChrome?: boolean;
}

export interface SanitizeHtmlResult {
  html: string;
  styles: string[];
  title?: string;
  description?: string;
  truncated: boolean;
}

export interface ReadablePreviewResult {
  title: string;
  description?: string;
  html: string;
  partial: boolean;
  textLength: number;
}

const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const RAWTEXT_ELEMENTS = new Set([
  "iframe",
  "noembed",
  "noframes",
  "noscript",
  "plaintext",
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
]);

/** Elements dropped WITH all descendant content (never rendered or re-parsed). */
const DROP_SUBTREE_ELEMENTS = new Set([
  "applet",
  "audio",
  "base",
  "button",
  "canvas",
  "datalist",
  "dialog",
  "embed",
  "fieldset",
  "frame",
  "frameset",
  "iframe",
  "input",
  "link",
  "map",
  "math",
  "meta",
  "noembed",
  "noframes",
  "noscript",
  "object",
  "optgroup",
  "option",
  "output",
  "param",
  "plaintext",
  "portal",
  "script",
  "select",
  "slot",
  "svg",
  "template",
  "textarea",
  "title",
  "track",
  "video",
  "xmp",
  "area",
]);

const CHROME_DROP_ELEMENTS = new Set(["aside", "footer", "menu", "menuitem", "nav"]);

/** Elements whose opening/closing tag is omitted while keeping inner content. */
const UNWRAP_ELEMENTS = new Set([
  "big",
  "body",
  "center",
  "font",
  "form",
  "head",
  "html",
  "label",
  "strike",
  "tt",
]);

const ALLOWED_ELEMENTS = new Set([
  "a",
  "abbr",
  "article",
  "b",
  "blockquote",
  "br",
  "caption",
  "cite",
  "code",
  "col",
  "colgroup",
  "dd",
  "del",
  "details",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "i",
  "img",
  "ins",
  "kbd",
  "li",
  "main",
  "mark",
  "ol",
  "p",
  "picture",
  "pre",
  "q",
  "s",
  "samp",
  "section",
  "small",
  "span",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "time",
  "tr",
  "u",
  "ul",
  "var",
  "wbr",
]);

const SAFE_CSS_PROPERTIES = new Set([
  "accent-color",
  "align-items",
  "align-self",
  "background",
  "background-color",
  "border",
  "border-bottom",
  "border-bottom-color",
  "border-bottom-left-radius",
  "border-bottom-right-radius",
  "border-collapse",
  "border-color",
  "border-left",
  "border-left-color",
  "border-radius",
  "border-right",
  "border-right-color",
  "border-spacing",
  "border-top",
  "border-top-color",
  "border-top-left-radius",
  "border-top-right-radius",
  "border-width",
  "box-sizing",
  "color",
  "column-gap",
  "display",
  "flex",
  "flex-basis",
  "flex-direction",
  "flex-grow",
  "flex-shrink",
  "flex-wrap",
  "font-family",
  "font-size",
  "font-style",
  "font-variant",
  "font-weight",
  "gap",
  "grid-template-columns",
  "height",
  "justify-content",
  "letter-spacing",
  "line-height",
  "list-style",
  "list-style-type",
  "margin",
  "margin-bottom",
  "margin-left",
  "margin-right",
  "margin-top",
  "max-height",
  "max-width",
  "min-height",
  "min-width",
  "opacity",
  "overflow-wrap",
  "padding",
  "padding-bottom",
  "padding-left",
  "padding-right",
  "padding-top",
  "row-gap",
  "table-layout",
  "text-align",
  "text-decoration",
  "text-transform",
  "vertical-align",
  "white-space",
  "width",
  "word-break",
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  bull: "•",
  colon: ":",
  copy: "©",
  gt: ">",
  hellip: "…",
  ldquo: "“",
  lsquo: "‘",
  lt: "<",
  mdash: "—",
  middot: "·",
  nbsp: "\u00a0",
  ndash: "–",
  newline: "\n",
  quot: '"',
  rdquo: "”",
  reg: "®",
  rsquo: "’",
  tab: "\t",
  trade: "™",
};

function decodeCodePoint(rawCode: number): string {
  if (!Number.isFinite(rawCode) || rawCode <= 0 || rawCode > 0x10ffff) return "\uFFFD";
  if (rawCode >= 0xd800 && rawCode <= 0xdfff) return "\uFFFD";
  return String.fromCodePoint(rawCode);
}

/** Decode HTML numeric and named character references without invoking any DOM parser. */
export function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]+);?/g, (full, body: string, _offset: number, _src: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      return decodeCodePoint(Number.parseInt(body.slice(2), 16));
    }
    if (body.startsWith("#")) {
      return decodeCodePoint(Number.parseInt(body.slice(1), 10));
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    // Require explicit semicolon for named entities to preserve query strings like ?a=1&copy=2.
    if (named && full.endsWith(";")) return named;
    return full;
  });
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlAttr(value: string): string {
  return escapeHtmlText(value)
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stripAsciiControls(raw: string): string {
  // HTML URL parser strips leading/trailing C0+space and internal CR/LF/TAB/DEL before scheme check,
  // while keeping normal ASCII spaces in URL paths so WHATWG URL encodes them as %20.
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) <= 0x20) start++;
  while (end > start && raw.charCodeAt(end - 1) <= 0x20) end--;
  let out = "";
  for (let idx = start; idx < end; idx++) {
    const code = raw.charCodeAt(idx);
    if (code < 0x20 || code === 0x7f) continue;
    out += raw[idx];
  }
  return out;
}

function parsedBaseUrl(baseUrl?: string): URL | undefined {
  if (!baseUrl) return undefined;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed;
  } catch {
    return undefined;
  }
  return undefined;
}

/** Linear equivalent of `/^mailto:[^\s<>"']+@[^\s<>"']+$/i` (no backtracking on runs of `@`). */
function isMailtoAddress(value: string): boolean {
  if (value.slice(0, 7).toLowerCase() !== "mailto:") return false;
  const rest = value.slice(7);
  if (/[\s<>"']/.test(rest)) return false;
  const at = rest.indexOf("@", 1);
  return at !== -1 && at <= rest.length - 2;
}

/**
 * Validate and normalize an untrusted href/cite URL.
 * Allows https:, http:, optional mailto:, and safe in-document fragment anchors.
 */
export function sanitizeExternalUrl(raw: string, baseUrl?: string, allowMailto = true): string | null {
  const decoded = decodeHtmlEntities(raw).trim();
  if (!decoded) return null;
  if (decoded.startsWith("#")) {
    return /^#[A-Za-z0-9._:-]{1,128}$/.test(decoded) ? decoded : null;
  }
  const cleaned = stripAsciiControls(decoded);
  if (!cleaned || cleaned.startsWith("//") && !baseUrl) return null;

  // Reject explicit dangerous schemes even before base resolution.
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(cleaned);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme === "mailto") {
      if (!allowMailto) return null;
      return isMailtoAddress(cleaned) ? cleaned : null;
    }
    if (scheme !== "https" && scheme !== "http") return null;
  } else if (!parsedBaseUrl(baseUrl)) {
    return null;
  }

  try {
    const base = parsedBaseUrl(baseUrl);
    const url = base ? new URL(cleaned, base) : new URL(cleaned);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Validate and normalize an image source (`https:` or bounded raster `data:image/*;base64,...`).
 * Intentionally forbids `http:` (mixed content / CSP) and `data:image/svg+xml` (script vector).
 */
export function sanitizeImageSrc(raw: string, baseUrl?: string): string | null {
  const decoded = decodeHtmlEntities(raw).trim();
  if (!decoded) return null;
  const cleaned = stripAsciiControls(decoded);
  if (!cleaned) return null;

  if (/^data:/i.test(cleaned)) {
    if (cleaned.length > MAX_DATA_IMAGE_BYTES) return null;
    if (!/^data:image\/(png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(cleaned)) {
      return null;
    }
    return cleaned;
  }

  if (cleaned.startsWith("//") && !baseUrl) return null;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(cleaned);
  if (schemeMatch && schemeMatch[1]!.toLowerCase() !== "https") return null;
  if (!schemeMatch && !parsedBaseUrl(baseUrl)) return null;

  try {
    const base = parsedBaseUrl(baseUrl);
    const url = base ? new URL(cleaned, base) : new URL(cleaned);
    if (url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Linear equivalent of `css.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\*|\*\//g, " ")`.
 * The lazy regex rescans to the end of input for every unclosed comment opener; once one opener has no
 * later terminator, no later opener can close either, so the first pass stops there and the leftover is handled by the
 * second replace exactly as before.
 */
function stripCssComments(css: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const open = css.indexOf("/*", from);
    if (open === -1) break;
    const close = css.indexOf("*/", open + 2);
    if (close === -1) break;
    out += css.slice(from, open) + " ";
    from = close + 2;
  }
  return (from === 0 ? css : out + css.slice(from)).replace(/\/\*|\*\//g, " ");
}

function hasUnsafeCssToken(value: string): boolean {
  if (value.includes("<") || value.includes(">") || value.includes("\\") || value.includes("/*") || value.includes("*/")) {
    return true;
  }
  const compact = stripCssComments(value).replace(/\s+/g, "").toLowerCase();
  return (
    compact.includes("url(") ||
    compact.includes("image-set(") ||
    compact.includes("-webkit-image-set(") ||
    compact.includes("cross-fade(") ||
    compact.includes("src(") ||
    compact.includes("element(") ||
    compact.includes("image(") ||
    compact.includes("expression(") ||
    compact.includes("javascript:") ||
    compact.includes("vbscript:") ||
    compact.includes("data:") ||
    compact.includes("http:") ||
    compact.includes("https:") ||
    compact.includes("@import") ||
    compact.includes("-moz-binding") ||
    compact.includes("behavior")
  );
}

/** Linear equivalent of `value.replace(/\s*!important\s*$/i, "")` (the regex backtracks on long whitespace runs). */
function stripImportant(value: string): string {
  const trimmed = value.trimEnd();
  if (trimmed.length < 10 || trimmed.slice(-10).toLowerCase() !== "!important") return value;
  return trimmed.slice(0, -10).trimEnd();
}

function isHidingDeclaration(prop: string, rawVal: string): boolean {
  const clean = stripImportant(rawVal).trim().toLowerCase();
  if (prop === "display" && clean === "none") return true;
  if (prop === "visibility" && clean === "hidden") return true;
  if (prop === "opacity") {
    const n = Number(clean);
    if (Number.isFinite(n) && n === 0) return true;
  }
  return false;
}

function sanitizeDeclarations(block: string): string {
  const safe: string[] = [];
  for (const decl of block.split(";")) {
    const colon = decl.indexOf(":");
    if (colon <= 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const rawVal = decl.slice(colon + 1).trim();
    if (!SAFE_CSS_PROPERTIES.has(prop)) continue;
    if (!rawVal || rawVal.length > 240 || hasUnsafeCssToken(rawVal)) continue;
    if (isHidingDeclaration(prop, rawVal)) continue;
    safe.push(`${prop}: ${rawVal}`);
  }
  return safe.join("; ");
}

function sanitizeCssStylesheet(rawCss: string): string {
  const stripped = stripCssComments(rawCss)
    .replace(/<!--|-->/g, " ")
    .replace(/[<>]/g, "");
  const out: string[] = [];
  let i = 0;
  let openIdx = -2;
  let semiIdx = -2;

  while (i < stripped.length) {
    while (i < stripped.length && (stripped[i] === ";" || /\s/.test(stripped[i]!))) i++;
    if (i >= stripped.length) break;
    // Cached: an index already behind `i` is searched again; -1 stays -1 (nothing later can match).
    if (openIdx !== -1 && openIdx < i) openIdx = stripped.indexOf("{", i);
    if (semiIdx !== -1 && semiIdx < i) semiIdx = stripped.indexOf(";", i);
    const open = openIdx;
    const semi = semiIdx;
    // Top-level at-rules without braces (e.g. `@import ...;`, `@charset ...;`) end at ';'.
    if (semi !== -1 && (open === -1 || semi < open)) {
      i = semi + 1;
      continue;
    }
    if (open === -1) break;
    const selectorRaw = stripped.slice(i, open).trim();
    const close = stripped.indexOf("}", open + 1);
    if (close === -1) break;
    const body = stripped.slice(open + 1, close);
    i = close + 1;

    if (!selectorRaw || selectorRaw.length > 240) continue;
    const lowerSel = selectorRaw.toLowerCase();
    if (
      lowerSel.startsWith("@import") ||
      lowerSel.startsWith("@charset") ||
      lowerSel.startsWith("@namespace") ||
      lowerSel.startsWith("@font-face") ||
      lowerSel.startsWith("@keyframes") ||
      lowerSel.startsWith("@media")
    ) {
      continue;
    }
    if (selectorRaw.includes("{") || !/^[A-Za-z0-9\s.,#:>+~*_-]+$/.test(selectorRaw)) {
      continue;
    }
    const cleanDecls = sanitizeDeclarations(body);
    if (cleanDecls) out.push(`${selectorRaw} { ${cleanDecls} }`);
  }
  return out.join("\n");
}

function sanitizeInlineStyle(rawStyle: string): string | null {
  const cleaned = sanitizeDeclarations(stripCssComments(decodeHtmlEntities(rawStyle)));
  return cleaned || null;
}

interface RawToken {
  kind: "start" | "end" | "text";
  name?: string;
  attrs?: Map<string, string>;
  selfClosing?: boolean;
  text?: string;
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiWhitespace(code: number): boolean {
  return code === 9 || code === 10 || code === 12 || code === 13 || code === 32;
}

function tokenizeHtml(input: string): RawToken[] {
  const tokens: RawToken[] = [];
  const len = input.length;
  let i = 0;
  let textStart = 0;
  let rawTextTag: string | null = null;

  const flushText = (endIdx: number) => {
    if (endIdx > textStart) {
      tokens.push({ kind: "text", text: input.slice(textStart, endIdx) });
    }
  };

  // Next "-->" / "--!>" positions; -1 means none remain, so later comments never rescan to the end.
  let endArrowIdx = -2;
  let bangArrowIdx = -2;

  while (i < len) {
    if (rawTextTag) {
      const closeStart = input.indexOf("</", i);
      if (closeStart === -1) {
        flushText(len);
        break;
      }
      const afterName = closeStart + 2 + rawTextTag.length;
      if (
        afterName <= len &&
        input.slice(closeStart + 2, afterName).toLowerCase() === rawTextTag
      ) {
        const delim = afterName < len ? input.charCodeAt(afterName) : 62;
        if (afterName === len || delim === 62 || delim === 47 || isAsciiWhitespace(delim)) {
          flushText(closeStart);
          // Consume until '>' while respecting quoted junk on stray end tags.
          let endPos = afterName;
          while (endPos < len && input.charCodeAt(endPos) !== 62) endPos++;
          tokens.push({ kind: "end", name: rawTextTag });
          i = endPos < len ? endPos + 1 : len;
          textStart = i;
          rawTextTag = null;
          continue;
        }
      }
      i = closeStart + 2;
      continue;
    }

    const lt = input.indexOf("<", i);
    if (lt === -1) {
      flushText(len);
      break;
    }
    if (lt + 1 >= len) {
      flushText(len);
      break;
    }

    const nextCode = input.charCodeAt(lt + 1);
    if (nextCode === 33 /* ! */) {
      flushText(lt);
      if (input.startsWith("<!--", lt)) {
        // HTML5 comment ends at first "-->" or "--!>" (handles both).
        const pos = lt + 4;
        if (endArrowIdx !== -1 && endArrowIdx < pos) endArrowIdx = input.indexOf("-->", pos);
        if (bangArrowIdx !== -1 && bangArrowIdx < pos) bangArrowIdx = input.indexOf("--!>", pos);
        const endArrow = endArrowIdx;
        const bangArrow = bangArrowIdx;
        if (endArrow !== -1 && (bangArrow === -1 || endArrow <= bangArrow)) {
          i = endArrow + 3;
        } else if (bangArrow !== -1) {
          i = bangArrow + 4;
        } else {
          i = len;
        }
      } else {
        const gt = input.indexOf(">", lt + 2);
        i = gt === -1 ? len : gt + 1;
      }
      textStart = i;
      continue;
    }

    if (nextCode === 63 /* ? */) {
      flushText(lt);
      const gt = input.indexOf(">", lt + 2);
      i = gt === -1 ? len : gt + 1;
      textStart = i;
      continue;
    }

    if (nextCode === 47 /* / */) {
      flushText(lt);
      if (lt + 2 < len && isAsciiAlpha(input.charCodeAt(lt + 2))) {
        let nameEnd = lt + 3;
        while (nameEnd < len) {
          const c = input.charCodeAt(nameEnd);
          if (isAsciiWhitespace(c) || c === 62 || c === 47) break;
          nameEnd++;
        }
        const tagName = input.slice(lt + 2, nameEnd).toLowerCase();
        let scan = nameEnd;
        while (scan < len && input.charCodeAt(scan) !== 62) {
          const c = input.charCodeAt(scan);
          if (c === 34 || c === 39) {
            const closeQuote = input.indexOf(input[scan]!, scan + 1);
            scan = closeQuote === -1 ? len : closeQuote + 1;
          } else {
            scan++;
          }
        }
        tokens.push({ kind: "end", name: tagName });
        i = scan < len ? scan + 1 : len;
      } else {
        const gt = input.indexOf(">", lt + 2);
        i = gt === -1 ? len : gt + 1;
      }
      textStart = i;
      continue;
    }

    if (!isAsciiAlpha(nextCode)) {
      // Bare '<' followed by non-alpha (e.g. "x < 5" or "<<script>") stays literal up to '<'.
      i = lt + 1;
      continue;
    }

    flushText(lt);
    let nameEnd = lt + 2;
    while (nameEnd < len) {
      const c = input.charCodeAt(nameEnd);
      if (isAsciiWhitespace(c) || c === 62 || c === 47) break;
      nameEnd++;
    }
    const tagName = input.slice(lt + 1, nameEnd).toLowerCase();
    const attrs = new Map<string, string>();
    let selfClosing = false;
    let pos = nameEnd;

    while (pos < len) {
      const c = input.charCodeAt(pos);
      if (isAsciiWhitespace(c)) {
        pos++;
        continue;
      }
      if (c === 47 /* / */) {
        selfClosing = true;
        pos++;
        continue;
      }
      if (c === 62 /* > */) {
        pos++;
        break;
      }
      selfClosing = false;

      // Read attribute name
      const attrStart = pos;
      while (pos < len) {
        const ch = input.charCodeAt(pos);
        if (isAsciiWhitespace(ch) || ch === 61 || ch === 62 || ch === 47) break;
        pos++;
      }
      const attrName = input.slice(attrStart, pos).toLowerCase();
      while (pos < len && isAsciiWhitespace(input.charCodeAt(pos))) pos++;

      let attrValue = "";
      if (pos < len && input.charCodeAt(pos) === 61 /* = */) {
        pos++;
        while (pos < len && isAsciiWhitespace(input.charCodeAt(pos))) pos++;
        if (pos < len) {
          const quote = input.charCodeAt(pos);
          if (quote === 34 || quote === 39) {
            pos++;
            const valStart = pos;
            const endQuote = input.indexOf(quote === 34 ? '"' : "'", pos);
            if (endQuote === -1) {
              attrValue = input.slice(valStart);
              pos = len;
            } else {
              attrValue = input.slice(valStart, endQuote);
              pos = endQuote + 1;
            }
          } else {
            const valStart = pos;
            while (pos < len) {
              const ch = input.charCodeAt(pos);
              if (isAsciiWhitespace(ch) || ch === 62) break;
              pos++;
            }
            attrValue = input.slice(valStart, pos);
          }
        }
      }
      // HTML5 duplicate attribute rule: first attribute wins.
      if (attrName && !attrs.has(attrName)) {
        attrs.set(attrName, attrValue);
      }
    }

    tokens.push({ kind: "start", name: tagName, attrs, selfClosing: VOID_ELEMENTS.has(tagName) ? selfClosing : false });
    textStart = pos;
    i = pos;
    if (RAWTEXT_ELEMENTS.has(tagName)) {
      rawTextTag = tagName;
    }
  }

  return tokens;
}

interface TextNode {
  kind: "text";
  text: string;
}

interface ElementNode {
  kind: "element";
  tag: string;
  attrs: [string, string][];
  children: AstNode[];
}

type AstNode = TextNode | ElementNode;

function isSmallCssDimension(value: string): boolean {
  const clean = stripImportant(value).trim().toLowerCase();
  return /^(0(\.0+)?(px|rem|em|pt|%)?|1(\.0+)?px)$/.test(clean);
}

function isTrackingPixel(attrs: Map<string, string>): boolean {
  const widthAttr = decodeHtmlEntities(attrs.get("width") ?? "").trim();
  const heightAttr = decodeHtmlEntities(attrs.get("height") ?? "").trim();
  const w = widthAttr ? Number.parseInt(widthAttr, 10) : NaN;
  const h = heightAttr ? Number.parseInt(heightAttr, 10) : NaN;
  if ((Number.isFinite(w) && w <= 1) || (Number.isFinite(h) && h <= 1)) {
    // Reject 1x1 and 0px beacons; keep valid single-dimension omission unless paired <= 1x1 or explicit 0.
    if (w === 0 || h === 0 || (w <= 1 && h <= 1)) return true;
  }
  const style = stripCssComments(decodeHtmlEntities(attrs.get("style") ?? ""));
  let cssWidth: string | undefined;
  let cssHeight: string | undefined;
  for (const decl of style.split(";")) {
    const colon = decl.indexOf(":");
    if (colon <= 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).trim();
    if (!val) continue;
    if (isHidingDeclaration(prop, val)) return true;
    if (prop === "width") cssWidth = val;
    else if (prop === "height") cssHeight = val;
  }
  if ((cssWidth && /^0(\.0+)?(px)?$/.test(stripImportant(cssWidth).trim())) ||
      (cssHeight && /^0(\.0+)?(px)?$/.test(stripImportant(cssHeight).trim()))) {
    return true;
  }
  if (cssWidth && cssHeight && isSmallCssDimension(cssWidth) && isSmallCssDimension(cssHeight)) {
    return true;
  }
  return false;
}

function hasHiddenAttr(attrs: Map<string, string>): boolean {
  if (attrs.has("hidden")) return true;
  if (attrs.get("aria-hidden")?.trim().toLowerCase() === "true") return true;
  return false;
}

function filterElementAttrs(
  tag: string,
  rawAttrs: Map<string, string>,
  options: SanitizeHtmlOptions,
): [string, string][] | null {
  const out: [string, string][] = [];

  if (tag === "img") {
    if (isTrackingPixel(rawAttrs)) return null;
    const rawSrc = rawAttrs.get("src");
    const safeSrc = rawSrc ? sanitizeImageSrc(rawSrc, options.baseUrl) : null;
    if (!safeSrc) return null;
    out.push(["src", safeSrc]);
    const alt = rawAttrs.get("alt");
    if (alt !== undefined) out.push(["alt", decodeHtmlEntities(alt).slice(0, 500)]);
    for (const dim of ["width", "height"] as const) {
      const val = rawAttrs.get(dim)?.trim();
      if (val && /^[0-9]{1,4}$/.test(val)) out.push([dim, val]);
    }
    out.push(["loading", "lazy"]);
    out.push(["decoding", "async"]);
  } else if (tag === "a") {
    const rawHref = rawAttrs.get("href");
    const safeHref = rawHref ? sanitizeExternalUrl(rawHref, options.baseUrl, true) : null;
    if (safeHref) {
      out.push(["href", safeHref]);
      if (!safeHref.startsWith("#")) {
        out.push(["target", "_blank"]);
        out.push(["rel", "noopener noreferrer"]);
      }
    }
  } else if (tag === "blockquote" || tag === "q") {
    const rawCite = rawAttrs.get("cite");
    const safeCite = rawCite ? sanitizeExternalUrl(rawCite, options.baseUrl, false) : null;
    if (safeCite && !safeCite.startsWith("#")) out.push(["cite", safeCite]);
  } else if (tag === "td" || tag === "th") {
    for (const spanAttr of ["colspan", "rowspan"] as const) {
      const v = rawAttrs.get(spanAttr)?.trim();
      const n = v ? Number.parseInt(v, 10) : NaN;
      if (Number.isInteger(n) && n >= 1 && n <= 50) out.push([spanAttr, String(n)]);
    }
    if (tag === "th") {
      const scope = rawAttrs.get("scope")?.trim().toLowerCase();
      if (scope === "col" || scope === "row" || scope === "colgroup" || scope === "rowgroup") {
        out.push(["scope", scope]);
      }
    }
  } else if (tag === "ol") {
    const start = rawAttrs.get("start")?.trim();
    if (start && /^-?[0-9]{1,4}$/.test(start)) out.push(["start", start]);
    const type = rawAttrs.get("type")?.trim();
    if (type && /^[1aAiI]$/.test(type)) out.push(["type", type]);
    if (rawAttrs.has("reversed")) out.push(["reversed", ""]);
  } else if (tag === "time") {
    const dt = rawAttrs.get("datetime")?.trim();
    if (dt && dt.length <= 64 && !/[<>]/.test(dt)) out.push(["datetime", decodeHtmlEntities(dt)]);
  } else if (tag === "details") {
    if (rawAttrs.has("open")) out.push(["open", ""]);
  }

  // Safe global attributes
  const title = rawAttrs.get("title");
  if (title !== undefined) out.push(["title", decodeHtmlEntities(title).slice(0, 300)]);
  const alt = tag !== "img" ? rawAttrs.get("alt") : undefined;
  if (alt !== undefined) out.push(["alt", decodeHtmlEntities(alt).slice(0, 300)]);
  const dir = rawAttrs.get("dir")?.trim().toLowerCase();
  if (dir === "ltr" || dir === "rtl" || dir === "auto") out.push(["dir", dir]);
  const lang = rawAttrs.get("lang")?.trim();
  if (lang && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(lang)) out.push(["lang", lang]);
  const id = rawAttrs.get("id")?.trim();
  if (id && /^[A-Za-z][A-Za-z0-9_:-]{0,63}$/.test(id)) out.push(["id", id]);
  if (options.allowStyleTags) {
    const cls = rawAttrs.get("class")?.trim();
    if (cls && /^[A-Za-z0-9 _-]{1,200}$/.test(cls)) out.push(["class", cls]);
  }
  if (options.allowInlineStyle) {
    const style = rawAttrs.get("style");
    const safeStyle = style ? sanitizeInlineStyle(style) : null;
    if (safeStyle) out.push(["style", safeStyle]);
  }

  return out;
}

interface ParsedDocument {
  root: ElementNode;
  styles: string[];
  title?: string;
  description?: string;
  truncatedInput: boolean;
}

function buildSanitizedAst(rawHtml: string, options: SanitizeHtmlOptions): ParsedDocument {
  let truncatedInput = false;
  let bounded = rawHtml;
  if (utf8ByteLength(rawHtml) > MAX_HTML_INPUT_BYTES) {
    // Slice conservatively in UTF-16 code units until UTF-8 byte length fits.
    let cut = Math.min(rawHtml.length, MAX_HTML_INPUT_BYTES);
    bounded = rawHtml.slice(0, cut);
    while (utf8ByteLength(bounded) > MAX_HTML_INPUT_BYTES && cut > 0) {
      cut = Math.floor(cut * 0.9);
      bounded = rawHtml.slice(0, cut);
    }
    truncatedInput = true;
  }

  const tokens = tokenizeHtml(bounded);
  const root: ElementNode = { kind: "element", tag: "__root__", attrs: [], children: [] };
  const openStack: ElementNode[] = [root];
  // Tags currently being dropped, plus a per-name open count so a close tag can tell in O(1)
  // whether it matches anything; matching pops are amortized against their pushes (linear total).
  const dropStack: string[] = [];
  const dropCounts = new Map<string, number>();
  const pushDrop = (dropName: string): void => {
    dropStack.push(dropName);
    dropCounts.set(dropName, (dropCounts.get(dropName) ?? 0) + 1);
  };
  const closeDrop = (closeName: string): void => {
    if (!dropCounts.get(closeName)) return;
    for (;;) {
      const popped = dropStack.pop()!;
      dropCounts.set(popped, dropCounts.get(popped)! - 1);
      if (popped === closeName) return;
    }
  };
  const styles: string[] = [];
  let inTitle = false;
  let titleBuf = "";
  let inStyle = false;
  let styleBuf = "";
  let pageTitle: string | undefined;
  let ogTitle: string | undefined;
  let description: string | undefined;

  for (const token of tokens) {
    if (token.kind === "text") {
      if (inTitle) {
        if (titleBuf.length < 300) titleBuf += token.text ?? "";
        continue;
      }
      if (inStyle) {
        if (options.allowStyleTags && styleBuf.length < 65_536) styleBuf += token.text ?? "";
        continue;
      }
      if (dropStack.length > 0) continue;
      const parent = openStack[openStack.length - 1]!;
      const decoded = decodeHtmlEntities(token.text ?? "");
      if (decoded) {
        const last = parent.children[parent.children.length - 1];
        if (last?.kind === "text") last.text += decoded;
        else parent.children.push({ kind: "text", text: decoded });
      }
      continue;
    }

    const name = token.name ?? "";
    if (!name) continue;

    if (token.kind === "end") {
      if (inTitle && name === "title") {
        inTitle = false;
        const clean = decodeHtmlEntities(titleBuf).replace(/\s+/g, " ").trim();
        if (clean && !pageTitle) pageTitle = clean;
      }
      if (inStyle && name === "style") {
        inStyle = false;
        if (options.allowStyleTags && styleBuf.trim()) {
          const cleanCss = sanitizeCssStylesheet(styleBuf);
          if (cleanCss) styles.push(cleanCss);
        }
        styleBuf = "";
      }
      if (dropStack.length > 0) {
        closeDrop(name);
        continue;
      }
      // Close matching open element on openStack (never pop root).
      for (let idx = openStack.length - 1; idx >= 1; idx--) {
        if (openStack[idx]!.tag === name) {
          openStack.length = idx;
          break;
        }
      }
      continue;
    }

    // token.kind === "start"
    const attrs = token.attrs ?? new Map<string, string>();
    if (name === "meta" && dropStack.length === 0) {
      const key = (attrs.get("property") ?? attrs.get("name") ?? "").trim().toLowerCase();
      const content = decodeHtmlEntities(attrs.get("content") ?? "").replace(/\s+/g, " ").trim();
      if (content) {
        if (key === "og:title" || key === "twitter:title") ogTitle ??= content.slice(0, 300);
        else if (key === "og:description" || key === "description" || key === "twitter:description") {
          description ??= content.slice(0, 600);
        }
      }
    }

    if (name === "title" && dropStack.length === 0 && !token.selfClosing) {
      inTitle = true;
      titleBuf = "";
      pushDrop("title");
      continue;
    }
    if (name === "style" && dropStack.length === 0 && !token.selfClosing) {
      inStyle = true;
      styleBuf = "";
      pushDrop("style");
      continue;
    }

    if (dropStack.length > 0) {
      if (!VOID_ELEMENTS.has(name) && !token.selfClosing && (DROP_SUBTREE_ELEMENTS.has(name) || dropStack[dropStack.length - 1] === name)) {
        pushDrop(name);
      }
      continue;
    }

    const shouldDropSubtree =
      DROP_SUBTREE_ELEMENTS.has(name) ||
      (options.stripChrome && (CHROME_DROP_ELEMENTS.has(name) || hasHiddenAttr(attrs)));
    if (shouldDropSubtree) {
      if (!VOID_ELEMENTS.has(name) && !token.selfClosing) pushDrop(name);
      continue;
    }

    if (UNWRAP_ELEMENTS.has(name) || !ALLOWED_ELEMENTS.has(name)) {
      continue;
    }

    // Tracking pixel `<img>` returns null -> drop silently; disallowed elements with dropped content already handled above.
    const cleanAttrs = filterElementAttrs(name, attrs, options);
    if (!cleanAttrs) continue;

    if (openStack.length >= MAX_TREE_DEPTH) continue;
    const node: ElementNode = { kind: "element", tag: name, attrs: cleanAttrs, children: [] };
    openStack[openStack.length - 1]!.children.push(node);
    if (!VOID_ELEMENTS.has(name) && !token.selfClosing) {
      openStack.push(node);
    }
  }

  return {
    root,
    styles,
    title: ogTitle || pageTitle,
    description,
    truncatedInput,
  };
}

function serializeAst(node: AstNode, maxBytes = MAX_SANITIZED_HTML_BYTES): { html: string; truncated: boolean } {
  const chunks: string[] = [];
  let bytes = 0;
  let truncated = false;

  const pushChunk = (chunk: string): boolean => {
    const chunkBytes = utf8ByteLength(chunk);
    if (bytes + chunkBytes > maxBytes) {
      truncated = true;
      return false;
    }
    chunks.push(chunk);
    bytes += chunkBytes;
    return true;
  };

  const visit = (cur: AstNode): void => {
    if (truncated) return;
    if (cur.kind === "text") {
      pushChunk(escapeHtmlText(cur.text));
      return;
    }
    if (cur.tag === "__root__") {
      for (const child of cur.children) visit(child);
      return;
    }
    const attrStr = cur.attrs
      .map(([k, v]) => (v === "" && (k === "reversed" || k === "open") ? ` ${k}` : ` ${k}="${escapeHtmlAttr(v)}"`))
      .join("");
    const openTag = `<${cur.tag}${attrStr}>`;
    if (!pushChunk(openTag)) return;
    if (VOID_ELEMENTS.has(cur.tag)) return;
    for (const child of cur.children) {
      if (truncated) break;
      visit(child);
    }
    // Always reserve closing tag cleanly even near byte ceiling.
    const closeTag = `</${cur.tag}>`;
    chunks.push(closeTag);
    bytes += utf8ByteLength(closeTag);
  };

  visit(node);
  return { html: chunks.join(""), truncated };
}

/**
 * Sanitize an HTML fragment or document into canonical safe HTML markup and styles.
 */
export function sanitizeHtml(rawHtml: string, options: SanitizeHtmlOptions = {}): SanitizeHtmlResult {
  const doc = buildSanitizedAst(rawHtml, options);
  const { html, truncated } = serializeAst(doc.root, MAX_SANITIZED_HTML_BYTES);
  return {
    html,
    styles: options.allowStyleTags ? doc.styles : [],
    ...(doc.title ? { title: doc.title } : {}),
    ...(doc.description ? { description: doc.description } : {}),
    truncated: truncated || doc.truncatedInput,
  };
}

/** Visible (non-whitespace) text length; memoized per element so nested candidates share one pass. */
function visibleTextLength(node: AstNode, cache: Map<ElementNode, number>): number {
  if (node.kind === "text") return node.text.replace(/\s+/g, "").length;
  let total = cache.get(node);
  if (total === undefined) {
    total = 0;
    for (const child of node.children) total += visibleTextLength(child, cache);
    cache.set(node, total);
  }
  return total;
}

function collectElementsByTag(node: AstNode, tag: string, found: ElementNode[]): void {
  if (node.kind === "text") return;
  if (node.tag === tag) found.push(node);
  for (const child of node.children) collectElementsByTag(child, tag, found);
}

/**
 * Extract readable main article/page HTML from an untrusted remote HTML document.
 * Strips chrome/styles/scripts cleanly and synthesizes a concise metadata summary
 * when JS-heavy SPAs contain little static HTML prose.
 */
export function extractReadablePreview(rawHtml: string, baseUrl: string): ReadablePreviewResult {
  const doc = buildSanitizedAst(rawHtml, {
    baseUrl,
    allowStyleTags: false,
    allowInlineStyle: false,
    stripChrome: true,
  });

  const articles: ElementNode[] = [];
  const mains: ElementNode[] = [];
  collectElementsByTag(doc.root, "article", articles);
  collectElementsByTag(doc.root, "main", mains);

  const lengths = new Map<ElementNode, number>();
  const textLen = (node: AstNode): number => visibleTextLength(node, lengths);
  const richestMain = mains.sort((a, b) => textLen(b) - textLen(a))[0];
  const richestArticle = articles.sort((a, b) => textLen(b) - textLen(a))[0];
  const mainLen = richestMain ? textLen(richestMain) : 0;
  const articleLen = richestArticle ? textLen(richestArticle) : 0;

  let chosen: AstNode = doc.root;
  if (richestArticle && articleLen >= 120 && articleLen >= mainLen * 0.35) {
    chosen = richestArticle;
  } else if (richestMain && mainLen >= 120) {
    chosen = richestMain;
  }

  const textLength = textLen(chosen);
  const title = doc.title || hostnameTitle(baseUrl);

  if (textLength >= 40) {
    const serialized = serializeAst(chosen, MAX_SANITIZED_HTML_BYTES);
    return {
      title,
      ...(doc.description ? { description: doc.description } : {}),
      html: serialized.html,
      partial: serialized.truncated,
      textLength,
    };
  }

  // Synthesize readable fallback summary from page title + meta description when static body is thin.
  const parts: string[] = [];
  if (doc.title) parts.push(`<h1>${escapeHtmlText(doc.title)}</h1>`);
  if (doc.description) parts.push(`<p>${escapeHtmlText(doc.description)}</p>`);
  parts.push(linkParagraph(baseUrl));

  return {
    title,
    ...(doc.description ? { description: doc.description } : {}),
    html: parts.join(""),
    partial: true,
    textLength,
  };
}

/** Preview that only links to the page; used when the page cannot be processed safely in time. */
export function buildLinkOnlyPreview(baseUrl: string): ReadablePreviewResult {
  return { title: hostnameTitle(baseUrl), html: linkParagraph(baseUrl), partial: true, textLength: 0 };
}

function hostnameTitle(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return "Page preview";
  }
}

function linkParagraph(baseUrl: string): string {
  const safeUrl = sanitizeExternalUrl(baseUrl, undefined, false);
  if (!safeUrl) return "";
  return `<p><a href="${escapeHtmlAttr(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtmlText(safeUrl)}</a></p>`;
}

const DEFAULT_READER_CSS = `:root { color-scheme: light dark; }
html.light { color-scheme: light; }
html.dark { color-scheme: dark; }
html, body { margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; font-size: 16px; line-height: 1.6; color: #18181b; background: #ffffff; word-wrap: break-word; overflow-wrap: anywhere; }
@media (prefers-color-scheme: dark) {
  html:not(.light), html:not(.light) body { color: #f4f4f5; background: #141417; }
  html:not(.light) a { color: #93c5fd; }
  html:not(.light) blockquote, html:not(.light) pre, html:not(.light) code, html:not(.light) th, html:not(.light) td { border-color: #2e2e36; }
  html:not(.light) pre, html:not(.light) code { background: #1f1f24; }
  html:not(.light) blockquote { color: #d4d4d8; }
}
html.dark, html.dark body { color: #f4f4f5; background: #141417; }
html.dark a { color: #93c5fd; }
html.dark blockquote, html.dark pre, html.dark code, html.dark th, html.dark td { border-color: #2e2e36; }
html.dark pre, html.dark code { background: #1f1f24; }
html.dark blockquote { color: #d4d4d8; }
body { max-width: 720px; margin: 0 auto; padding: 24px 20px 40px; box-sizing: border-box; }
h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin: 1.4em 0 0.6em; font-weight: 600; }
h1:first-child, p:first-child { margin-top: 0; }
p, ul, ol, blockquote, pre, table { margin: 0 0 1em; }
a { color: #2563eb; text-decoration: underline; text-underline-offset: 2px; }
img { max-width: 100%; height: auto; border-radius: 8px; }
pre { padding: 12px 14px; border-radius: 8px; background: #f4f4f5; overflow-x: auto; font-size: 0.875em; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 0.9em; background: #f4f4f5; padding: 1px 4px; border-radius: 4px; }
pre code { background: transparent; padding: 0; }
blockquote { margin-left: 0; padding-left: 14px; border-left: 3px solid #d4d4d8; color: #52525b; }
table { width: 100%; border-collapse: collapse; font-size: 0.92em; }
th, td { border: 1px solid #e4e4e7; padding: 8px 10px; text-align: left; }
hr { border: 0; border-top: 1px solid #e4e4e7; margin: 1.5em 0; }`;

/**
 * Wrap sanitized HTML inside a locked-down complete HTML document suitable for `<iframe srcDoc>`.
 * Applies a strict meta CSP (`default-src 'none'`, zero scripts, zero network requests, zero forms)
 * on top of the iframe `sandbox` attribute.
 */
export function buildSanitizedSrcdoc(
  input: string | SanitizeHtmlResult,
  options: SanitizeHtmlOptions & { title?: string; theme?: "light" | "dark" } = {},
): string {
  const sanitized = typeof input === "string" ? sanitizeHtml(input, options) : input;
  const titleText = escapeHtmlText(options.title || sanitized.title || "In-app view");
  const styles = [DEFAULT_READER_CSS, ...sanitized.styles]
    .map((block) => block.replace(/<\/style/gi, "<\\/style"))
    .join("\n");
  const htmlClassAttr = options.theme ? ` class="${options.theme}"` : "";

  return [
    "<!DOCTYPE html>",
    `<html lang="en"${htmlClassAttr}>`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src https: data:; script-src \'none\'; connect-src \'none\'; form-action \'none\'; object-src \'none\'; base-uri \'none\';">',
    `<title>${titleText}</title>`,
    `<style>${styles}</style>`,
    "</head>",
    `<body>${sanitized.html}</body>`,
    "</html>",
  ].join("");
}
