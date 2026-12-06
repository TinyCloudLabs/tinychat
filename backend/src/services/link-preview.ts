import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import {
  buildLinkOnlyPreview,
  MAX_HTML_INPUT_BYTES,
  type ReadablePreviewResult,
} from "@tinyboilerplate/core/html-sanitizer";

export const LINK_PREVIEW_TIMEOUT_MS = 8_000;
/** Hard CPU deadline for sanitizing one page; past it the preview degrades to a link-only result. */
export const LINK_PREVIEW_PARSE_DEADLINE_MS = 2_000;
/** Concurrent sanitizing workers; requests beyond this get the link-only preview immediately. */
export const LINK_PREVIEW_MAX_PARSE_WORKERS = 3;
export const LINK_PREVIEW_MAX_REDIRECTS = 3;
export const LINK_PREVIEW_MAX_URL_LENGTH = 2_048;

export interface LinkPreviewResponse extends ReadablePreviewResult {
  url: string;
  contentType: string;
}

export class LinkPreviewError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "LinkPreviewError";
  }
}

export interface DnsAddress {
  address: string;
  family: 4 | 6;
}

export interface TransportResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export interface LinkPreviewDeps {
  /** Overrides the sanitizing deadline (tests). */
  parseDeadlineMs?: number;
  /** Overrides the worker entry that sanitizes the page (tests). */
  parseWorkerUrl?: URL;
  lookupHost?: (hostname: string) => Promise<DnsAddress[]>;
  requestPage?: (opts: {
    url: URL;
    pinned: DnsAddress;
    signal: AbortSignal;
    maxBytes: number;
  }) => Promise<TransportResponse>;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.azure.internal",
  "instance-data",
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
  ".arpa",
  ".svc",
  ".cluster.local",
];

function parseIpv4Int(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const octet = Number.parseInt(part, 10);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function isPrivateIpv4Int(ip: number): boolean {
  const a = (ip >>> 24) & 0xff;
  const b = (ip >>> 16) & 0xff;
  const c = (ip >>> 8) & 0xff;

  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & IMDS)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (6to4 anycast)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6Hextets(raw: string): number[] | null {
  let addr = raw.toLowerCase();
  if (addr.startsWith("[") && addr.endsWith("]")) addr = addr.slice(1, -1);
  if (!addr || addr.includes("%")) return null;

  // Handle trailing dotted-quad embedded IPv4 (e.g. ::ffff:127.0.0.1, 64:ff9b::10.0.0.1).
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const ipv4 = parseIpv4Int(addr.slice(lastColon + 1));
    if (ipv4 === null) return null;
    const hi = ((ipv4 >>> 16) & 0xffff).toString(16);
    const lo = (ipv4 & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dbl = addr.split("::");
  if (dbl.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(":");
    const out: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };

  if (dbl.length === 1) {
    const hextets = parseSide(dbl[0]!);
    return hextets && hextets.length === 8 ? hextets : null;
  }

  const left = parseSide(dbl[0]!);
  const right = parseSide(dbl[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Return true if `rawIp` belongs to any loopback, private, link-local, metadata,
 * CGNAT, multicast, reserved, or embedded-IPv4 tunneled/mapped special address block.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, "");
  if (!ip || ip.includes("%")) return true;

  const v4 = parseIpv4Int(ip);
  if (v4 !== null) return isPrivateIpv4Int(v4);

  const hextets = parseIpv6Hextets(ip);
  if (!hextets) return true;

  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const trailingV4 = (((h6 << 16) | h7) >>> 0);

  // ::/128 (unspecified) and ::1/128 (loopback)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && (h7 === 0 || h7 === 1)) {
    return true;
  }
  // ::ffff:0:0/96 (IPv4-mapped) and ::/96 (IPv4-compatible)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && (h5 === 0xffff || h5 === 0)) {
    return isPrivateIpv4Int(trailingV4);
  }
  // ::ffff:0:0:0/96 (SIIT IPv4-translated addresses)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return true;
  }
  // 64:ff9b:1::/48 (NAT64 local-use)
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) {
    return true;
  }
  // 64:ff9b::/96 (NAT64 well-known)
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return isPrivateIpv4Int(trailingV4);
  }
  // 100::/64 (discard-only)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
  // 2001::/32 (Teredo), 2001:db8::/32 (documentation), and ORCHID (2001:10::/28, 2001:20::/28)
  if (
    h0 === 0x2001 &&
    (h1 === 0x0000 || h1 === 0x0db8 || (h1 & 0xfff0) === 0x0010 || (h1 & 0xfff0) === 0x0020)
  ) {
    return true;
  }
  // 2002::/16 (deprecated 6to4 tunneling)
  if (h0 === 0x2002) return true;
  // 3fff::/20 (RFC 9637 documentation prefix)
  if (h0 === 0x3fff && (h1 & 0xf000) === 0) return true;
  // 5f00::/16 (SRv6 SIDs)
  if (h0 === 0x5f00) return true;
  // fc00::/7 (Unique Local Address, includes AWS IPv6 IMDS fd00:ec2::254)
  if ((h0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-local) and fec0::/10 (deprecated site-local)
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast)
  if ((h0 & 0xff00) === 0xff00) return true;

  return false;
}

export function validatePublicTargetUrl(rawUrl: string): URL {
  if (typeof rawUrl !== "string") {
    throw new LinkPreviewError(400, "invalid_url", "URL must be a string.");
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > LINK_PREVIEW_MAX_URL_LENGTH) {
    throw new LinkPreviewError(400, "invalid_url", "URL is missing or too long.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new LinkPreviewError(400, "invalid_url", "Invalid URL format.");
  }

  if (parsed.protocol !== "https:") {
    throw new LinkPreviewError(400, "unsupported_scheme", "Only https:// links can be previewed.");
  }
  if (parsed.username || parsed.password) {
    throw new LinkPreviewError(400, "invalid_url", "URLs with embedded credentials are rejected.");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new LinkPreviewError(400, "unsupported_port", "Only standard HTTPS port 443 is permitted.");
  }

  const host = parsed.hostname.replace(/\.+$/, "").toLowerCase();
  if (!host || /\s/.test(host)) {
    throw new LinkPreviewError(400, "invalid_url", "URL hostname is invalid.");
  }
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new LinkPreviewError(422, "blocked_host", "Private or local hostnames cannot be previewed.");
  }

  const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIP(unbracketed) !== 0 && isPrivateOrReservedIp(unbracketed)) {
    throw new LinkPreviewError(422, "blocked_host", "Private or reserved IP addresses cannot be previewed.");
  }
  // Reject bare numeric single-host forms like `2130706433` or `0x7f000001` if not already normalized.
  if (!host.includes(".") && isIP(unbracketed) === 0) {
    throw new LinkPreviewError(422, "blocked_host", "Single-label hostnames cannot be previewed.");
  }

  return parsed;
}

async function defaultLookupHost(hostname: string): Promise<DnsAddress[]> {
  const unbracketed = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const literalFamily = isIP(unbracketed);
  if (literalFamily === 4 || literalFamily === 6) {
    return [{ address: unbracketed, family: literalFamily }];
  }
  const results = await dnsLookup(unbracketed, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
}

function pinnedHttpsRequest(opts: {
  url: URL;
  pinned: DnsAddress;
  signal: AbortSignal;
  maxBytes: number;
}): Promise<TransportResponse> {
  const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
    if (typeof options === "object" && options !== null && options.all) {
      callback(null, [{ address: opts.pinned.address, family: opts.pinned.family }]);
    } else {
      callback(null, opts.pinned.address, opts.pinned.family);
    }
  };

  const cleanHost = opts.url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (value: TransportResponse) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = httpsRequest(
      {
        protocol: opts.url.protocol,
        hostname: cleanHost,
        port: 443,
        path: `${opts.url.pathname}${opts.url.search}`,
        method: "GET",
        agent: false,
        ...(isIP(cleanHost) === 0 ? { servername: cleanHost } : {}),
        rejectUnauthorized: true,
        headers: {
          "User-Agent": "TinyChat-LinkPreview/1.0",
          Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
          "Accept-Encoding": "identity",
          "Accept-Language": "en-US,en;q=0.9",
          "Cache-Control": "no-store",
          Connection: "close",
        },
        // Connect ONLY to the pre-validated IP address (defeats DNS rebinding).
        lookup: pinnedLookup,
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const contentLenHeader = res.headers["content-length"];
        const declaredLen = typeof contentLenHeader === "string" ? Number.parseInt(contentLenHeader, 10) : NaN;
        if (Number.isFinite(declaredLen) && declaredLen > opts.maxBytes) {
          res.destroy();
          req.destroy();
          finishReject(new LinkPreviewError(413, "payload_too_large", "Page exceeds preview size limit."));
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on("data", (chunk: Buffer) => {
          if (settled) return;
          totalBytes += chunk.byteLength;
          if (totalBytes > opts.maxBytes) {
            res.destroy();
            req.destroy();
            finishReject(new LinkPreviewError(413, "payload_too_large", "Page exceeds preview size limit."));
            return;
          }
          chunks.push(chunk);
        });

        res.on("end", () => {
          finishResolve({
            statusCode,
            headers: res.headers as Record<string, string | string[] | undefined>,
            body: Buffer.concat(chunks),
          });
        });

        res.on("error", (err) => finishReject(err));
      },
    );

    const onAbort = () => {
      const err = new LinkPreviewError(504, "upstream_timeout", "Preview request timed out.");
      req.destroy(err);
      finishReject(err);
    };
    if (opts.signal.aborted) {
      onAbort();
      return;
    }
    opts.signal.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => {
      opts.signal.removeEventListener("abort", onAbort);
      finishReject(err);
    });
    req.on("close", () => {
      opts.signal.removeEventListener("abort", onAbort);
    });
    req.end();
  });
}

function headerFirst(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== lower) continue;
    return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

function decodeHtmlBody(body: Buffer, contentTypeHeader: string): string {
  const charsetMatch = /;\s*charset=([^;\s"']+|"[^"]+")/i.exec(contentTypeHeader);
  const rawCharset = charsetMatch?.[1]?.replace(/^"|"$/g, "").trim();
  if (rawCharset) {
    try {
      return new TextDecoder(rawCharset, { fatal: false }).decode(body);
    } catch {
      // Fall back to utf-8 below.
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(body);
}

let activeParseWorkers = 0;

/**
 * Sanitize in a worker with a hard deadline. A page that takes longer (or crashes the worker) gets the
 * link-only preview, and the worker is terminated so page content can never block the event loop.
 *
 * The deadline protects latency, not CPU: on Bun 1.4.0 `Worker.terminate()` stops a worker running
 * JavaScript but not a native regex already in flight, so a super-linear regex in the sanitizer keeps
 * its thread busy after the response. CPU safety comes from the sanitizer being linear. The worker
 * count is capped (overflow gets the link-only preview at once, no queue) to bound memory and threads.
 */
function extractPreviewWithDeadline(
  rawHtml: string,
  baseUrl: string,
  deadlineMs: number,
  workerUrl: URL,
): Promise<ReadablePreviewResult> {
  if (activeParseWorkers >= LINK_PREVIEW_MAX_PARSE_WORKERS) {
    return Promise.resolve(buildLinkOnlyPreview(baseUrl));
  }
  activeParseWorkers++;
  // The backend tsconfig library predates Promise.withResolvers, so the executor form is required here.
  return new Promise((resolve) => {
    let worker: Worker | undefined;
    let settled = false;
    const finish = (result: ReadablePreviewResult) => {
      if (settled) return;
      settled = true;
      activeParseWorkers--;
      clearTimeout(timer);
      worker?.terminate();
      resolve(result);
    };
    const fallback = () => finish(buildLinkOnlyPreview(baseUrl));
    const timer = setTimeout(fallback, deadlineMs);
    try {
      worker = new Worker(workerUrl);
      worker.onmessage = (event: MessageEvent<ReadablePreviewResult>) => finish(event.data);
      worker.onerror = fallback;
      worker.postMessage({ html: rawHtml, baseUrl });
    } catch {
      fallback();
    }
  });
}

async function lookupHostWithAbort(
  lookupHost: (hostname: string) => Promise<DnsAddress[]>,
  hostname: string,
  signal: AbortSignal,
): Promise<DnsAddress[]> {
  if (signal.aborted) {
    throw new LinkPreviewError(504, "upstream_timeout", "Preview request timed out.");
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(new LinkPreviewError(504, "upstream_timeout", "Preview request timed out."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([
      lookupHost(hostname).catch((err: unknown) => {
        if (err instanceof LinkPreviewError) throw err;
        throw new LinkPreviewError(502, "dns_failed", "Could not resolve target hostname.");
      }),
      abortPromise,
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Fetch and extract a sanitized readable preview for a public HTTPS URL.
 * Performs strict SSRF checks, pins resolved non-private DNS IPs, re-validates
 * up to 3 manual redirects, strips all caller auth/cookies, and bounds bytes + time.
 */
export async function fetchLinkPreview(
  rawUrl: string,
  deps: LinkPreviewDeps & { timeoutMs?: number } = {},
): Promise<LinkPreviewResponse> {
  const lookupHost = deps.lookupHost ?? defaultLookupHost;
  const requestPage = deps.requestPage ?? pinnedHttpsRequest;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? LINK_PREVIEW_TIMEOUT_MS);

  try {
    let currentUrl = validatePublicTargetUrl(rawUrl);

    for (let hop = 0; hop <= LINK_PREVIEW_MAX_REDIRECTS; hop++) {
      const addresses = await lookupHostWithAbort(lookupHost, currentUrl.hostname, controller.signal);
      if (!addresses.length || addresses.some((entry) => isPrivateOrReservedIp(entry.address))) {
        throw new LinkPreviewError(422, "blocked_host", "Resolved target IP is private or reserved.");
      }

      const response = await requestPage({
        url: currentUrl,
        pinned: addresses[0]!,
        signal: controller.signal,
        maxBytes: MAX_HTML_INPUT_BYTES,
      });

      if (
        response.statusCode === 301 ||
        response.statusCode === 302 ||
        response.statusCode === 303 ||
        response.statusCode === 307 ||
        response.statusCode === 308
      ) {
        const location = headerFirst(response.headers, "location");
        if (!location) {
          throw new LinkPreviewError(502, "invalid_redirect", "Upstream redirect missed Location header.");
        }
        if (hop === LINK_PREVIEW_MAX_REDIRECTS) {
          throw new LinkPreviewError(422, "too_many_redirects", "Too many redirects while loading preview.");
        }
        let nextRaw: string;
        try {
          nextRaw = new URL(location, currentUrl).toString();
        } catch {
          throw new LinkPreviewError(422, "invalid_redirect", "Invalid redirect target.");
        }
        currentUrl = validatePublicTargetUrl(nextRaw);
        continue;
      }

      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new LinkPreviewError(502, "upstream_status", `Upstream site returned HTTP ${response.statusCode}.`);
      }

      const contentType = (headerFirst(response.headers, "content-type") ?? "").trim();
      const mime = (contentType.split(";")[0] ?? "").trim().toLowerCase();
      if (mime !== "text/html" && mime !== "application/xhtml+xml") {
        throw new LinkPreviewError(415, "unsupported_content_type", "Link does not serve an HTML document.");
      }

      // The pinned transport already caps reads; re-check here so no transport can feed the sanitizer more than the cap.
      if (response.body.byteLength > MAX_HTML_INPUT_BYTES) {
        throw new LinkPreviewError(413, "payload_too_large", "Page exceeds preview size limit.");
      }
      const rawHtml = decodeHtmlBody(response.body, contentType);
      const preview = await extractPreviewWithDeadline(
        rawHtml,
        currentUrl.toString(),
        deps.parseDeadlineMs ?? LINK_PREVIEW_PARSE_DEADLINE_MS,
        deps.parseWorkerUrl ?? new URL("./link-preview-worker.ts", import.meta.url),
      );
      return {
        ...preview,
        url: currentUrl.toString(),
        contentType: mime,
      };
    }

    throw new LinkPreviewError(422, "too_many_redirects", "Too many redirects while loading preview.");
  } catch (err) {
    if (err instanceof LinkPreviewError) throw err;
    if (controller.signal.aborted) {
      throw new LinkPreviewError(504, "upstream_timeout", "Timed out fetching link preview.");
    }
    throw new LinkPreviewError(502, "upstream_error", "Could not fetch page for preview.");
  } finally {
    clearTimeout(timer);
  }
}
