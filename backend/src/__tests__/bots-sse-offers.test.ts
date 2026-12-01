import { describe, expect, test } from "bun:test";
import express from "express";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createBotsRouter } from "../routes/bots.js";
import { listedHost, parseAccessOffers, sanitizeSseBlock } from "../web-host.js";

const OWNER = "0x" + "55".repeat(20);

describe("Backend SSE AccessOffer validator and secret_call action proxy", () => {
  test("listedHost and parseAccessOffers reject shared hosts, IP literals, local suffixes, telegram, and >4 offers", () => {
    expect(listedHost("docs.example.com")).toBe("docs.example.com");
    expect(listedHost("me.github.io")).toBe("me.github.io");
    expect(listedHost("github.io")).toBeUndefined();
    expect(listedHost("co.uk")).toBeUndefined();
    expect(listedHost("127.0.0.1")).toBeUndefined();
    expect(listedHost("localhost")).toBeUndefined();
    expect(listedHost("intranet.internal")).toBeUndefined();
    expect(listedHost("router.home.arpa")).toBeUndefined();
    expect(listedHost("portal.intranet")).toBeUndefined();
    expect(listedHost("pages.dev")).toBeUndefined();
    expect(listedHost("app.pages.dev")).toBe("app.pages.dev");

    expect(parseAccessOffers([
      { kind: "read_area", area: "telegram", reason: "off" },
      { kind: "read_area", area: "meetings", reason: "off" },
      { kind: "read_area", area: "meetings", reason: "ended" }, // duplicate area key
      { kind: "web_site", host: "github.io" },
      { kind: "web_site", host: "127.0.0.1" },
      { kind: "web_site", host: "docs.example.com", outside: true },
      { kind: "web_off", host: "api.example.org" },
      { kind: "web_off" },
      { kind: "web_site", host: "fifth.example.com" },
    ])).toEqual([
      { kind: "read_area", area: "meetings", reason: "off" },
      { kind: "web_site", host: "docs.example.com", outside: true },
      { kind: "web_off", host: "api.example.org" },
      { kind: "web_off" },
    ]);
  });

  test("sanitizeSseBlock passes non-done events unchanged and strips invalid offers on done", () => {
    expect(sanitizeSseBlock('event: delta\ndata: {"text":"hi"}')).toBe('event: delta\ndata: {"text":"hi"}\n\n');
    const dirtyDone = 'event: done\ndata: {"messageId":"b-1","offers":[{"kind":"read_area","area":"telegram","reason":"off"},{"kind":"web_site","host":"github.io"},{"kind":"web_site","host":"docs.example.com","outside":true}],"extra":"drop"}';
    expect(sanitizeSseBlock(dirtyDone)).toBe('event: done\ndata: {"messageId":"b-1","offers":[{"kind":"web_site","host":"docs.example.com","outside":true}]}\n\n');
    const allInvalidDone = 'event: done\ndata: {"messageId":"b-2","offers":[{"kind":"read_area","area":"telegram","reason":"off"}]}';
    expect(sanitizeSseBlock(allInvalidDone)).toBe('event: done\ndata: {"messageId":"b-2"}\n\n');
    expect(sanitizeSseBlock('event: done\ndata: {malformed')).toBe("");
  });

  test("SSE stream proxy discards unterminated trailing done fragments at EOF instead of forwarding raw bytes", async () => {
    const upstreamSse = [
      'event: delta\ndata: {"text":"partial"}\n\n',
      'event: done\ndata: {"messageId":"b-eof","offers":[{"kind":"web_site","host":"portal.intranet"}]}',
    ].join("");
    const app = express();
    app.use(express.json());
    app.use("/api/bots", createBotsRouter({
      config: {
        serviceUrl: "http://bots.local",
        serviceSecret: "s".repeat(32),
        accountAllowed: () => true,
        postTimeoutMs: 10_000,
        fetchImpl: (async () => new Response(upstreamSse, { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch,
      },
      authMiddleware: (req, _res, next) => {
        req.user = { address: OWNER, sessionId: "s" };
        next();
      },
    }));
    const server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/bots/main/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hi" }),
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toBe('event: delta\ndata: {"text":"partial"}\n\n');
      expect(text).not.toContain("portal.intranet");
      expect(text).not.toContain("b-eof");
    } finally {
      server.close();
    }
  });

  test("SSE stream proxy validates split chunks on done, supports continuation turns, and validates secret_call requests", async () => {
    const forwardedBodies: unknown[] = [];
    const upstreamSse = [
      'event: status\ndata: {"state":"working"}\n\n',
      'event: delta\ndata: {"text":"Allow access?"}\n\n',
      'event: done\ndata: {"messageId":"b-9","offers":[{"kind":"read_area","area":"telegram","reason":"off"},{"kind":"web_site","host":"github.io"},{"kind":"read_area","area":"meetings","reason":"off","outside":false}]}\n\n',
    ].join("");
    const secretRequest = {
      id: "a".repeat(24),
      kind: "action",
      action: "secret_call",
      state: "pending",
      askedAt: "2026-12-01T12:00:00.000Z",
      expiresAt: "2026-12-02T12:00:00.000Z",
      outside: true,
      targets: [],
      binding: "b".repeat(64),
      secretCall: {
        secretName: "OPENAI_API_KEY",
        method: "POST",
        host: "api.openai.com",
        path: "/v1/audio",
        bodyPreview: '{"ok":1}',
      },
    };

    const app = express();
    app.use(express.json());
    app.use("/api/bots", createBotsRouter({
      config: {
        serviceUrl: "http://bots.local",
        serviceSecret: "s".repeat(32),
        accountAllowed: () => true,
        postTimeoutMs: 10_000,
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
          if (href.endsWith("/requests")) {
            return Response.json({ requests: [secretRequest] });
          }
          if (href.endsWith("/messages")) {
            forwardedBodies.push(JSON.parse(String(init?.body ?? "{}")));
            // Split SSE into small arbitrary chunks (including mid-line) to verify streaming parser.
            const encoder = new TextEncoder();
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                for (let i = 0; i < upstreamSse.length; i += 17) {
                  controller.enqueue(encoder.encode(upstreamSse.slice(i, i + 17)));
                }
                controller.close();
              },
            });
            return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
          }
          return new Response(null, { status: 404 });
        }) as typeof fetch,
      },
      authMiddleware: (req, _res, next) => {
        req.user = { address: OWNER, sessionId: "s" };
        next();
      },
    }));

    const server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      // Continuation turn sends { continuation: true } (never text) and receives sanitized SSE offers.
      const sseRes = await fetch(`http://127.0.0.1:${port}/api/bots/main/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ continuation: true, text: "ignored" }),
      });
      expect(sseRes.status).toBe(200);
      const text = await sseRes.text();
      expect(text).toContain('event: delta\ndata: {"text":"Allow access?"}\n\n');
      expect(text).toContain('event: done\ndata: {"messageId":"b-9","offers":[{"kind":"read_area","area":"meetings","reason":"off","outside":false}]}\n\n');
      expect(text).not.toContain("telegram");
      expect(text).not.toContain("github.io");
      expect(forwardedBodies).toEqual([{ continuation: true }]);

      // secret_call action request passes backend validation cleanly.
      const reqsRes = await fetch(`http://127.0.0.1:${port}/api/bots/main/requests`);
      expect(reqsRes.status).toBe(200);
      const reqsBody = await reqsRes.json() as { requests: unknown[] };
      expect(reqsBody.requests).toEqual([secretRequest]);
    } finally {
      server.close();
    }
  });
});
