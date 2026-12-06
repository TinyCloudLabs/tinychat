import { describe, expect, test } from "bun:test";
import express from "express";
import { issueSessionToken } from "@tinyboilerplate/server";
import { MAX_HTML_INPUT_BYTES } from "@tinyboilerplate/core/html-sanitizer";
import { createAuthMiddleware } from "../middleware/auth.js";
import { createLinkPreviewRouter, LINK_PREVIEW_RATE_LIMIT } from "../routes/link-preview.js";
import {
  fetchLinkPreview,
  isPrivateOrReservedIp,
  LINK_PREVIEW_MAX_PARSE_WORKERS,
  LinkPreviewError,
  validatePublicTargetUrl,
  type DnsAddress,
  type LinkPreviewDeps,
} from "../services/link-preview.js";

const SESSION_KEY = "synthetic-link-preview-test-key";

async function withServer<T>(app: express.Express, fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = await new Promise<import("node:http").Server>((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  const { port } = server.address() as { port: number };
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

describe("isPrivateOrReservedIp SSRF IP coverage", () => {
  test("blocks all IPv4 loopback, RFC1918, CGNAT, link-local/IMDS, multicast, and reserved ranges", () => {
    const blocked = [
      "0.0.0.0",
      "0.10.20.30",
      "10.0.0.1",
      "10.255.255.254",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.0.1.1",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "192.88.99.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "255.255.255.255",
    ];
    for (const ip of blocked) expect(isPrivateOrReservedIp(ip)).toBe(true);
  });

  test("blocks IPv6 loopback, ULA, IMDS, link-local, zone IDs, IPv4-mapped, NAT64, Teredo, 6to4, multicast", () => {
    const blocked = [
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:169.254.169.254",
      "::10.0.0.1",
      "64:ff9b::10.0.0.1",
      "64:ff9b:1::192.168.1.1",
      "100::1",
      "2001::1",
      "2001:db8::1",
      "2002:0a00:0001::1",
      "fc00::1",
      "fd00:ec2::254",
      "fe80::1",
      "fe80::1%eth0",
      "fec0::1",
      "ff02::1",
    ];
    for (const ip of blocked) expect(isPrivateOrReservedIp(ip)).toBe(true);
  });

  test("permits genuine public IPv4 and IPv6 addresses", () => {
    const allowed = [
      "1.1.1.1",
      "8.8.8.8",
      "93.184.216.34",
      "104.16.132.229",
      "2606:4700:4700::1111",
      "64:ff9b::1.1.1.1",
      "::ffff:93.184.216.34",
    ];
    for (const ip of allowed) expect(isPrivateOrReservedIp(ip)).toBe(false);
  });
});

describe("validatePublicTargetUrl", () => {
  test("rejects non-HTTPS, credentials, non-443 ports, metadata hosts, and local TLDs", () => {
    const bad = [
      "http://example.com",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://user:pass@github.com/org",
      "https://github.com:8443/org",
      "https://localhost/admin",
      "https://api.internal/secret",
      "https://printer.local/",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::1]/",
      "https://intranet/",
    ];
    for (const url of bad) {
      expect(() => validatePublicTargetUrl(url)).toThrow(LinkPreviewError);
    }
    expect(validatePublicTargetUrl("https://github.com/TinyCloudLabs/tinychat").hostname).toBe("github.com");
  });
});

describe("fetchLinkPreview SSRF, redirects, pinning, and sanitization", () => {
  test("blocks DNS rebinding / mixed public+private resolution records", async () => {
    const deps: LinkPreviewDeps = {
      lookupHost: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
      requestPage: async () => {
        throw new Error("should not reach network");
      },
    };
    await expect(fetchLinkPreview("https://rebind.example.com/post", deps)).rejects.toMatchObject({
      statusCode: 422,
      code: "blocked_host",
    });
  });

  test("re-validates redirects manually, blocks redirect to internal/http, and caps at 3 hops", async () => {
    const visited: string[] = [];
    const deps: LinkPreviewDeps = {
      lookupHost: async (host): Promise<DnsAddress[]> =>
        host === "evil-internal.example.com"
          ? [{ address: "10.0.0.5", family: 4 }]
          : [{ address: "93.184.216.34", family: 4 }],
      requestPage: async ({ url }) => {
        visited.push(url.toString());
        if (url.pathname === "/to-private") {
          return {
            statusCode: 302,
            headers: { location: "https://evil-internal.example.com/secret" },
            body: Buffer.alloc(0),
          };
        }
        if (url.pathname === "/to-http") {
          return {
            statusCode: 301,
            headers: { location: "http://example.com/plain" },
            body: Buffer.alloc(0),
          };
        }
        if (url.pathname.startsWith("/loop")) {
          const n = Number(url.pathname.slice(5) || "0");
          return {
            statusCode: 302,
            headers: { location: `/loop${n + 1}` },
            body: Buffer.alloc(0),
          };
        }
        if (url.pathname === "/step1") {
          return {
            statusCode: 302,
            headers: { location: "https://docs.example.com/final" },
            body: Buffer.alloc(0),
          };
        }
        return {
          statusCode: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: Buffer.from(
            "<title>Final Doc</title><main><p>This article content came across a clean HTTPS redirect safely and passes extraction with enough words to read.</p></main>",
          ),
        };
      },
    };

    await expect(fetchLinkPreview("https://example.com/to-private", deps)).rejects.toMatchObject({
      statusCode: 422,
      code: "blocked_host",
    });
    await expect(fetchLinkPreview("https://example.com/to-http", deps)).rejects.toMatchObject({
      statusCode: 400,
      code: "unsupported_scheme",
    });
    await expect(fetchLinkPreview("https://example.com/loop0", deps)).rejects.toMatchObject({
      statusCode: 422,
      code: "too_many_redirects",
    });

    const ok = await fetchLinkPreview("https://example.com/step1", deps);
    expect(ok.url).toBe("https://docs.example.com/final");
    expect(ok.title).toBe("Final Doc");
    expect(ok.html).toContain("clean HTTPS redirect");
    expect(visited).toContain("https://docs.example.com/final");
  });

  test("rejects unsupported content-types and strips scripts/styles from returned HTML", async () => {
    const pdfDeps: LinkPreviewDeps = {
      lookupHost: async () => [{ address: "93.184.216.34", family: 4 }],
      requestPage: async () => ({
        statusCode: 200,
        headers: { "content-type": "application/pdf" },
        body: Buffer.from("%PDF-1.7"),
      }),
    };
    await expect(fetchLinkPreview("https://example.com/file.pdf", pdfDeps)).rejects.toMatchObject({
      statusCode: 415,
      code: "unsupported_content_type",
    });

    const htmlDeps: LinkPreviewDeps = {
      lookupHost: async () => [{ address: "93.184.216.34", family: 4 }],
      requestPage: async () => ({
        statusCode: 200,
        headers: { "content-type": "text/html" },
        body: Buffer.from(
          `<article><h1>GitHub Issue</h1><script>fetch('/steal')</script><p>Detailed description of the bug fix and how we sanitize external HTML safely before rendering it inside a sandbox.</p></article>`,
        ),
      }),
    };
    const res = await fetchLinkPreview("https://github.com/org/repo/issues/1", htmlDeps);
    expect(res.html).not.toContain("<script");
    expect(res.html).toContain("<h1>GitHub Issue</h1>");
    expect(MAX_HTML_INPUT_BYTES).toBe(1_048_576);
  });

  test("rejects an oversized body from any transport and sanitizes adversarial markup quickly", async () => {
    const tooBig: LinkPreviewDeps = {
      lookupHost: async () => [{ address: "93.184.216.34", family: 4 }],
      requestPage: async () => ({
        statusCode: 200,
        headers: { "content-type": "text/html" },
        body: Buffer.alloc(MAX_HTML_INPUT_BYTES + 1, "a"),
      }),
    };
    await expect(fetchLinkPreview("https://example.com/big", tooBig)).rejects.toMatchObject({
      statusCode: 413,
      code: "payload_too_large",
    });

    const adversarial = "<svg>".repeat(MAX_HTML_INPUT_BYTES / 10) + "</b>".repeat(Math.floor(MAX_HTML_INPUT_BYTES / 8));
    const hostile: LinkPreviewDeps = {
      lookupHost: async () => [{ address: "93.184.216.34", family: 4 }],
      requestPage: async () => ({
        statusCode: 200,
        headers: { "content-type": "text/html" },
        body: Buffer.from(adversarial.slice(0, MAX_HTML_INPUT_BYTES)),
      }),
    };
    const start = performance.now();
    await fetchLinkPreview("https://example.com/hostile", hostile);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  test("a page that exceeds the parse deadline gets the link-only preview and never blocks the event loop", async () => {
    const deps: LinkPreviewDeps = {
      lookupHost: async () => [{ address: "93.184.216.34", family: 4 }],
      requestPage: async () => ({
        statusCode: 200,
        headers: { "content-type": "text/html" },
        body: Buffer.from("<article><p>Plenty of readable text in this article body to pass the length threshold.</p></article>"),
      }),
      parseDeadlineMs: 150,
      parseWorkerUrl: new URL("./stuck-link-preview-worker.ts", import.meta.url),
    };
    let ticks = 0;
    const ticker = setInterval(() => {
      ticks++;
    }, 10);
    const start = performance.now();
    try {
      const res = await fetchLinkPreview("https://example.com/stuck", deps);
      const elapsed = performance.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(140);
      expect(elapsed).toBeLessThan(1500);
      expect(res).toMatchObject({ title: "example.com", partial: true, textLength: 0, contentType: "text/html" });
      expect(res.html).toBe(
        '<p><a href="https://example.com/stuck" target="_blank" rel="noopener noreferrer">https://example.com/stuck</a></p>',
      );
      // A blocked event loop would have produced almost no ticks while the deadline ran down.
      expect(ticks).toBeGreaterThanOrEqual(5);
    } finally {
      clearInterval(ticker);
    }
  });

  test("caps concurrent sanitizing workers: overflow gets the link-only preview at once and slots free after the deadline", async () => {
    const body = Buffer.from("<article><p>Plenty of readable text in this article body to pass the length threshold.</p></article>");
    const base: LinkPreviewDeps = {
      lookupHost: async () => [{ address: "93.184.216.34", family: 4 }],
      requestPage: async () => ({ statusCode: 200, headers: { "content-type": "text/html" }, body }),
    };
    const stuck: LinkPreviewDeps = {
      ...base,
      parseDeadlineMs: 400,
      parseWorkerUrl: new URL("./stuck-link-preview-worker.ts", import.meta.url),
    };
    const startedAt = performance.now();
    const holders = Array.from({ length: LINK_PREVIEW_MAX_PARSE_WORKERS }, (_, i) =>
      fetchLinkPreview(`https://example.com/held-${i}`, stuck),
    );
    // Let the holders reach the worker slot before the overflow request arrives.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const overflowStart = performance.now();
    const overflow = await fetchLinkPreview("https://example.com/overflow", stuck);
    expect(performance.now() - overflowStart).toBeLessThan(150);
    expect(overflow).toMatchObject({ partial: true, textLength: 0 });
    expect(overflow.html).toContain('href="https://example.com/overflow"');

    const held = await Promise.all(holders);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(390);
    for (const res of held) expect(res).toMatchObject({ partial: true, textLength: 0 });

    // Slots are released once the deadline fires, so the next request runs normally.
    const after = await fetchLinkPreview("https://example.com/after", base);
    expect(after.html).toContain("Plenty of readable text");
    expect(after.textLength).toBeGreaterThan(40);
  });

  test("blocks SIIT ::ffff:0:0:0/96, NAT64 local-use 64:ff9b:1::/48, 3fff::/20, 5f00::/16 and aborts slow DNS lookups", async () => {
    for (const addr of ["::ffff:0:127.0.0.1", "64:ff9b:1::8.8.8.8", "3fff::1", "5f00::1"]) {
      expect(isPrivateOrReservedIp(addr)).toBe(true);
    }
    const neverResolves: LinkPreviewDeps["lookupHost"] = () => new Promise(() => {});
    await expect(
      fetchLinkPreview("https://example.com/slow-dns", { lookupHost: neverResolves, timeoutMs: 25 }),
    ).rejects.toMatchObject({ statusCode: 504, code: "upstream_timeout" });
  });
});

describe("POST /api/link-preview route", () => {
  test("requires Bearer auth, sets Cache-Control: no-store, and enforces 30 req/min per session", async () => {
    const deps: LinkPreviewDeps = {
      lookupHost: async () => [{ address: "93.184.216.34", family: 4 }],
      requestPage: async () => ({
        statusCode: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
        body: Buffer.from("<title>OK</title><main><p>Preview prose long enough to cross the readable text threshold clearly.</p></main>"),
      }),
    };

    const app = express();
    app.use(express.json());
    app.use("/api/link-preview", createAuthMiddleware(SESSION_KEY), createLinkPreviewRouter(deps));

    await withServer(app, async (base) => {
      const unauth = await fetch(`${base}/api/link-preview`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "https://example.com" }),
      });
      expect(unauth.status).toBe(401);

      const { token } = await issueSessionToken("0x1111111111111111111111111111111111111111", SESSION_KEY);
      for (let i = 0; i < LINK_PREVIEW_RATE_LIMIT; i++) {
        const res = await fetch(`${base}/api/link-preview`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ url: "https://example.com/article" }),
        });
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("no-store");
        if (i === 0) {
          const json = (await res.json()) as { title: string; html: string };
          expect(json.title).toBe("OK");
          expect(json.html).toContain("Preview prose");
        }
      }

      const throttled = await fetch(`${base}/api/link-preview`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ url: "https://example.com/article" }),
      });
      expect(throttled.status).toBe(429);
      expect(throttled.headers.get("cache-control")).toBe("no-store");
    });
  });
});
