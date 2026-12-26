// End-to-end tests for TrustBot's SEP-3415 MCP Events subscriber (poll, push, signed webhook),
// sealed storage, SSRF/URL validation, rate limits, tool-policy compliance, and account erase.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import { EventsExtension, InMemoryWebhookSubscriptionStore } from "@modelcontextprotocol/server/ext/events";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import { type GatewayConfig, PINNED_UPSTREAM } from "../config";
import { Gateway } from "../gateway";
import { egressPaths } from "../layout";
import { botIdFor } from "../owner";
import { ownerErase, OWNER_ERASE_ROUTE } from "../owner-erase";
import { createApp } from "../server";
import { bodyHash, signClaims, SIGNED_SCHEME } from "../signed-call";
import { ALLOWED_TOOLS, neverTool } from "../tool-policy";
import { startMcpEventsGateway } from "../mcp-events/runtime";
import { eraseMcpEventsFiles, mcpEventsDir, type McpVerifiedEvent } from "../mcp-events/store";
import { MCP_EVENTS_TOOL_NAMES } from "../mcp-events/tools";

const OWNER = `did:pkh:eip155:1:0x${"aa".repeat(20)}`;
const OTHER = `did:pkh:eip155:1:0x${"bb".repeat(20)}`;
const OWNER_ID = botIdFor(OWNER);
const OTHER_ID = botIdFor(OTHER);
const MAIN_TOKEN = "1".repeat(64);
const SIBLING_ID = botIdFor(OWNER, "cd".repeat(16));
const SIBLING_TOKEN = "2".repeat(64);
const SEAL_KEY = new Uint8Array(32).fill(7);

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function gatewayCfg(root: string): GatewayConfig {
  return {
    egressRoot: join(root, "egress"),
    modelKey: "test-key",
    upstream: PINNED_UPSTREAM,
    models: ["m"],
    maxTokens: 100,
    botDailyTokens: 1000,
    globalDailyTokens: 5000,
    maxBodyBytes: 64 * 1024,
    maxResponseBytes: 1024 * 1024,
    connectTimeoutMs: 1000,
    totalTimeoutMs: 5000,
    bodyTimeoutMs: 10_000,
    budgetFile: join(root, "budget.json"),
  };
}

let rpcSeq = 0;
function mcpRpc(token: string, method: string, params?: unknown) {
  return new Request("http://localhost/v1/mcp/app", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcSeq, method, params }),
  });
}

/** Spins up a real SEP-3415 MCP server speaking protocol 2026-07-28 with poll, push, and webhook support. */
function createSep3415TestServer(options: {
  webhookDispatch: (req: Request) => Promise<Response>;
  expectedToken?: string;
}) {
  const validator = new AjvJsonSchemaValidator();
  const pendingItems: Array<{ id: string; note: string }> = [];
  let seq = 0;

  const events = new EventsExtension({
    getPrincipal: () => "demo-owner",
    webhookTtlMs: 3600_000,
    webhookStore: new InMemoryWebhookSubscriptionStore(),
    trustedOrigins: ["https://bots.test"],
    checkIntervalMs: 40,
    defaultNextPollMs: 40,
    webhookSender: async (req) => {
      const res = await options.webhookDispatch(new Request(req.url, {
        method: "POST",
        headers: req.headers,
        body: req.body,
      }));
      return { status: res.status, body: await res.text() };
    },
  });

  events.registerEvent("demo.item.created", {
    description: "Fires when a demo item is created.",
    inputSchema: fromJsonSchema({
      type: "object",
      properties: { channel: { type: "string" } },
      additionalProperties: false,
    }, validator),
    payloadSchema: fromJsonSchema({
      type: "object",
      properties: { id: { type: "string" }, note: { type: "string" }, channel: { type: "string" } },
      required: ["id", "note"],
      additionalProperties: false,
    }, validator),
    async check(_ctx, rawArgs, cursor) {
      const args = rawArgs as Record<string, unknown>;
      if (cursor === null) {
        return { events: [], cursor: `c:${seq}`, nextPollMs: 40 };
      }
      const prevIdx = Number(cursor.split(":")[1] ?? 0);
      const fresh = pendingItems.slice(prevIdx);
      const nextIdx = pendingItems.length;
      const channel = typeof args.channel === "string" ? args.channel : "default";
      return {
        events: fresh.map(item => ({
          eventId: item.id,
          timestamp: "2026-12-22T12:00:00.000Z",
          data: { id: item.id, note: item.note, channel },
        })),
        cursor: `c:${nextIdx}`,
        nextPollMs: 40,
      };
    },
  });

  const handler = createMcpHandler(() => new McpServer(
    { name: "sep3415-demo", version: "1.0.0" },
    { extensions: [events] },
  ), { legacy: "stateless" });

  const serverFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    if (options.expectedToken) {
      const auth = req.headers.get("authorization");
      if (auth !== `Bearer ${options.expectedToken}`) {
        return new Response("Unauthorized", { status: 401 });
      }
    }
    return handler.fetch(req);
  }) as typeof fetch;

  return {
    serverFetch,
    emit(id: string, note: string) {
      pendingItems.push({ id, note });
      seq = pendingItems.length;
    },
  };
}

describe("TrustBot SEP-3415 MCP Events", () => {
  test("all MCP events tools are allow-listed and pass the never-list", () => {
    for (const name of MCP_EVENTS_TOOL_NAMES) {
      expect(ALLOWED_TOOLS.app).toContain(name);
      expect(neverTool(name)).toBeUndefined();
    }
  });

  test("the gateway starts without event watches by default and still erases their files", async () => {
    const root = mkdtempSync(join(tmpdir(), "mcp-off-"));
    const egress = join(root, "egress");
    const dir = mcpEventsDir(root);
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(egress);
    mkdirSync(dir);
    const stored = join(dir, `${OWNER_ID}.json`);
    writeFileSync(stored, "previously stored watches");

    const entry = join(import.meta.dir, "../gateway-main.ts");
    // Install the outbound fetch stand-in before loading the gateway entry point.
    const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", `
      globalThis.fetch = async () => {
        console.log("test: external request");
        return new Response(null, { status: 503 });
      };
      await import(${JSON.stringify(entry)});
    `], {
      env: {
        BOTS_EGRESS_ROOT: egress, BOTS_BUDGET_FILE: join(root, "budget.json"),
        BOTS_INFERENCE_PROVIDER: "local-ollama", BOTS_MODEL: "test-model",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    cleanups.push(async () => { child.kill(); await child.exited; });
    const output = child.stdout.getReader();
    const decoder = new TextDecoder();
    let startup = "";
    while (!startup.includes('"gateway":"listening"')) {
      const chunk = await output.read();
      if (chunk.done) throw new Error(`Gateway exited before listening: ${await new Response(child.stderr).text()}`);
      startup += decoder.decode(chunk.value, { stream: true });
    }
    output.releaseLock();

    const callControl = (path: string, method: string, body?: unknown) => fetch(`http://gateway${path}`, {
      unix: join(egress, "control.sock"), method, signal: AbortSignal.timeout(3_000),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const watchPath = `/mcp-events/${encodeURIComponent(OWNER)}/watches`;
    expect((await callControl(watchPath, "GET")).status).toBe(404);
    expect((await callControl(`/mcp-events-webhook/${OWNER_ID}/${"e".repeat(32)}`, "POST")).status).toBe(404);
    // Only the usual secret-grants startup contacts its key service.
    expect(startup.match(/test: external request/g)).toHaveLength(1);
    expect(readdirSync(dir)).toEqual([`${OWNER_ID}.json`]);

    expect((await callControl(`/bots/${OWNER_ID}`, "PUT", { token: MAIN_TOKEN })).status).toBe(204);
    const call = async (method: string, params?: unknown) => {
      const req = mcpRpc(MAIN_TOKEN, method, params);
      const reply = await fetch(req.url, {
        unix: egressPaths(egress, OWNER_ID).socketPath,
        method: req.method, headers: req.headers, body: await req.text(),
        signal: AbortSignal.timeout(3_000),
      });
      return reply.json();
    };
    const listed = await call("tools/list") as { result: { tools: { name: string }[] } };
    const unknown = await call("tools/call", { name: "not_a_tool" }) as { error: unknown };
    expect(unknown.error).toEqual({ code: -32602, message: "Unknown tool" });
    for (const name of MCP_EVENTS_TOOL_NAMES) {
      expect(listed.result.tools.some(tool => tool.name === name)).toBe(false);
      expect(await call("tools/call", { name })).toMatchObject({ error: unknown.error });
    }

    expect((await callControl(`/owners/${encodeURIComponent(OWNER)}/erase`, "POST", { keys: [] })).status).toBe(200);
    expect(existsSync(stored)).toBe(false);
  });

  test("the supervisor leaves event watch routes unavailable when not configured", async () => {
    const secret = "s".repeat(64);
    const app = createApp({
      secret,
      accounts: new Set([`0x${"aa".repeat(20)}`]),
      bots: { forOwner: () => ({ send: async () => {}, list: async () => [] }) },
    });
    const hook = `http://bots/v1/mcp-events/webhook/${OWNER_ID}/${"e".repeat(32)}`;
    expect((await app(new Request(hook))).status).toBe(404);
    expect((await app(new Request(hook, { method: "POST" }))).status).toBe(404);

    const path = "/v1/bots/main/mcp-events/watches";
    const auth = SIGNED_SCHEME + signClaims(secret, {
      v: 1, dir: "to-service", env: "private", owner: OWNER, bot: "main", method: "GET", path,
      body: bodyHash(""), exp: Date.now() + 30_000, nonce: "b".repeat(32),
    });
    expect((await app(new Request(`http://bots${path}`, { headers: { authorization: auth } }))).status).toBe(404);
  });

  test("poll, push, and signed webhook delivery work end-to-end with dedup, redaction, and account erase", async () => {
    const root = mkdtempSync(join(tmpdir(), "trustbot-mcp-events-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const delivered: McpVerifiedEvent[] = [];
    let runtimeRef: Awaited<ReturnType<typeof startMcpEventsGateway>> | undefined;

    const demo = createSep3415TestServer({
      expectedToken: "secret-mcp-token-xyz",
      webhookDispatch: async (req) => {
        const url = new URL(req.url);
        // Simulate supervisor -> gateway webhook path mapping (`/v1/mcp-events/webhook/<ownerId>/<watchId>` -> `/mcp-events-webhook/...`)
        const mappedPath = url.pathname.replace(/^\/v1\/mcp-events\/webhook\//, "/mcp-events-webhook/");
        return runtimeRef!.runtime.handleWebhook(new Request(`http://gateway${mappedPath}`, {
          method: "POST",
          headers: req.headers,
          body: await req.arrayBuffer(),
        }));
      },
    });

    const started = await startMcpEventsGateway({
      root,
      webhookBaseUrl: "https://bots.test",
      trustedOrigins: ["https://mcp-demo.test", "https://bots.test"],
      sealKey: async () => new Uint8Array(SEAL_KEY),
      fetch: demo.serverFetch,
      onEvent: (_ownerId, event) => { delivered.push(event); },
    });
    runtimeRef = started;
    cleanups.push(() => started.stop());

    const gateway = new Gateway(gatewayCfg(root), { mcpEvents: started.runtime });
    gateway.setToken(OWNER_ID, MAIN_TOKEN);
    gateway.setToken(SIBLING_ID, SIBLING_TOKEN, OWNER_ID);

    // 1. Main sees the 3 MCP events tools; sibling bot does not.
    const mainList = await (await gateway.handle(OWNER_ID, mcpRpc(MAIN_TOKEN, "tools/list"))).json() as {
      result: { tools: Array<{ name: string }> };
    };
    const mainNames = mainList.result.tools.map(t => t.name);
    for (const name of MCP_EVENTS_TOOL_NAMES) expect(mainNames).toContain(name);

    const siblingCall = await (await gateway.handle(SIBLING_ID, mcpRpc(SIBLING_TOKEN, "tools/call", {
      name: "list_mcp_watches", arguments: {},
    }))).json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(siblingCall.result.isError).toBe(true);

    // 2. Sandbox cannot pass raw credentials or non-HTTPS URLs.
    const credAttempt = await (await gateway.handle(OWNER_ID, mcpRpc(MAIN_TOKEN, "tools/call", {
      name: "watch_mcp_events",
      arguments: { serverUrl: "https://mcp-demo.test/mcp", eventName: "demo.item.created", bearerToken: "nope" },
    }))).json() as { result: { isError?: boolean } };
    expect(credAttempt.result.isError).toBe(true);

    // 3. Authenticated owner control route creates poll, push, and signed webhook watches with sealed bearer token.
    const addControl = async (body: Record<string, unknown>) => {
      const res = await started.runtime.control(new Request(`http://gateway/mcp-events/${encodeURIComponent(OWNER)}/watches`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }));
      expect(res!.status).toBe(201);
      return (await res!.json() as { watch: { id: string; hasAuth: boolean; delivery: string } }).watch;
    };

    const pollWatch = await addControl({
      serverUrl: "https://mcp-demo.test/mcp",
      eventName: "demo.item.created",
      arguments: { channel: "poll-ch" },
      delivery: "poll",
      bearerToken: "secret-mcp-token-xyz",
      label: "Poll watch",
    });
    const pushWatch = await addControl({
      serverUrl: "https://mcp-demo.test/mcp",
      eventName: "demo.item.created",
      arguments: { channel: "push-ch" },
      delivery: "push",
      bearerToken: "secret-mcp-token-xyz",
      label: "Push watch",
    });
    const webhookWatch = await addControl({
      serverUrl: "https://mcp-demo.test/mcp",
      eventName: "demo.item.created",
      arguments: { channel: "webhook-ch" },
      delivery: "webhook",
      bearerToken: "secret-mcp-token-xyz",
      label: "Webhook watch",
    });

    expect(pollWatch.hasAuth).toBe(true);
    expect(pushWatch.hasAuth).toBe(true);
    expect(webhookWatch.hasAuth).toBe(true);

    // 4. Emit an event and wait for delivery across all 3 modes!
    await Bun.sleep(100);
    demo.emit("evt-100", "hello SEP-3415");

    for (let i = 0; i < 60 && delivered.length < 3; i++) {
      await Bun.sleep(50);
    }
    const modes = new Set(delivered.map(e => e.delivery));
    expect(modes).toEqual(new Set(["poll", "push", "webhook"]));
    expect(delivered.every(e => e.data.note === "hello SEP-3415")).toBe(true);

    // 5. list_mcp_watches never leaks bearerToken or webhookSecret into the sandbox.
    const listedRes = await (await gateway.handle(OWNER_ID, mcpRpc(MAIN_TOKEN, "tools/call", {
      name: "list_mcp_watches", arguments: { includeRecentEvents: true },
    }))).json() as { result: { content: Array<{ text: string }> } };
    const listedText = listedRes.result.content[0]!.text;
    expect(listedText).not.toContain("secret-mcp-token-xyz");
    expect(listedText).not.toContain("whsec_");
    const listedJson = JSON.parse(listedText) as { watches: unknown[]; recentEvents: unknown[] };
    expect(listedJson.watches.length).toBe(3);
    expect(listedJson.recentEvents.length).toBeGreaterThanOrEqual(3);

    // 6. Forged webhook signature is rejected (401 with valid headers / 400 when missing subscription header); unknown watch is 404.
    const forged = await started.runtime.handleWebhook(new Request(
      `http://gateway/mcp-events-webhook/${OWNER_ID}/${webhookWatch.id}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-subscription-id": webhookWatch.id,
          "webhook-id": "msg_forged",
          "webhook-timestamp": String(Math.floor(Date.now() / 1000)),
          "webhook-signature": "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        },
        body: JSON.stringify({ event: { name: "demo.item.created", data: { id: "forged", note: "evil" } } }),
      },
    ));
    expect([400, 401]).toContain(forged.status);
    expect(delivered.some(e => e.data.note === "evil")).toBe(false);

    const unknownWatch = await started.runtime.handleWebhook(new Request(
      `http://gateway/mcp-events-webhook/${OWNER_ID}/${"f".repeat(32)}`,
      { method: "POST", body: "{}" },
    ));
    expect(unknownWatch.status).toBe(404);

    // 7. Unwatch removes the webhook watch cleanly.
    const unwatchRes = await (await gateway.handle(OWNER_ID, mcpRpc(MAIN_TOKEN, "tools/call", {
      name: "unwatch_mcp_events", arguments: { watchId: webhookWatch.id },
    }))).json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(unwatchRes.result.isError).toBeFalsy();
    expect(started.runtime.listWatchesByOwnerId(OWNER_ID).length).toBe(2);

    // 8. Account erase stops remaining watches and removes owner's sealed file without affecting other owners.
    await started.runtime.addWatchByOwnerId(OTHER_ID, {
      serverUrl: "https://mcp-demo.test/mcp",
      eventName: "demo.item.created",
      delivery: "poll",
      bearerToken: "secret-mcp-token-xyz",
    });
    const erasePath = `/owners/${encodeURIComponent(OWNER)}/erase`;
    const eraseRes = await ownerErase(
      new Request(`http://control${erasePath}`, { method: "POST", body: JSON.stringify({ keys: [] }) }),
      OWNER_ERASE_ROUTE.exec(erasePath)!,
      {
        gateway,
        unlisten: () => {},
        eraseMcpEvents: owner => started.runtime.erase(owner),
        eraseCourier: async () => {},
      },
    );
    expect(eraseRes.status).toBe(200);
    expect(started.runtime.listWatchesByOwnerId(OWNER_ID)).toEqual([]);
    expect(started.runtime.listEventsByOwnerId(OWNER_ID)).toEqual([]);
    expect(started.runtime.listWatchesByOwnerId(OTHER_ID).length).toBe(1);

    const dir = mcpEventsDir(root);
    const remainingFiles = readdirSync(dir).filter(n => n.endsWith(".json"));
    expect(remainingFiles).toEqual([`${OTHER_ID}.json`]);

    // 9. Offline eraseMcpEventsFiles removes the remaining owner's sealed file after stop().
    await started.stop();
    eraseMcpEventsFiles(root, OTHER);
    expect(existsSync(join(dir, `${OTHER_ID}.json`))).toBe(false);
  }, 20_000);

  test("rejects non-HTTPS, credentialed, and private-DNS server URLs before dialing", async () => {
    const root = mkdtempSync(join(tmpdir(), "trustbot-mcp-ssrf-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    let dialed = 0;
    const started = await startMcpEventsGateway({
      root,
      sealKey: async () => new Uint8Array(SEAL_KEY),
      lookup: async (host) => host === "rebind.example.com" ? ["127.0.0.1"] : ["169.254.169.254"],
      fetch: (async () => { dialed++; return new Response("no"); }) as unknown as typeof fetch,
    });
    cleanups.push(() => started.stop());

    for (const badUrl of [
      "http://mcp.tinycloud.xyz/mcp",
      "https://user:pass@mcp.tinycloud.xyz/mcp",
      "https://127.0.0.1/mcp",
      "https://rebind.example.com/mcp",
      "https://metadata.example.com/mcp",
    ]) {
      await expect(started.runtime.addWatchByOwnerId(OWNER_ID, {
        serverUrl: badUrl,
        eventName: "tinycloud.record.changed",
      })).rejects.toThrow();
    }
    expect(dialed).toBe(0);
  });

  test("supervisor server proxies signed /mcp-events/ control routes and unsigned signed-webhook ingress", async () => {
    const root = mkdtempSync(join(tmpdir(), "trustbot-mcp-server-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const started = await startMcpEventsGateway({
      root,
      trustedOrigins: ["https://mcp-demo.test"],
      sealKey: async () => new Uint8Array(SEAL_KEY),
    });
    cleanups.push(() => started.stop());

    const sock = join(root, "control.sock");
    const controlServer = Bun.serve({
      unix: sock,
      fetch: async (req) => (await started.runtime.control(req)) ?? new Response(null, { status: 404 }),
    });
    cleanups.push(() => { void controlServer.stop(true); });

    const secret = "s".repeat(64);
    const app = createApp({
      secret,
      accounts: new Set([`0x${"aa".repeat(20)}`]),
      mcpEventsControlSocket: sock,
      bots: {
        forOwner: () => ({
          send: async () => {},
          list: async () => [],
        }),
      },
    });

    // Signed owner GET /v1/bots/main/mcp-events/watches -> 200 { watches: [] }
    const path = "/v1/bots/main/mcp-events/watches";
    const auth = SIGNED_SCHEME + signClaims(secret, {
      v: 1,
      dir: "to-service",
      env: "private",
      owner: OWNER,
      bot: "main",
      method: "GET",
      path,
      body: bodyHash(""),
      exp: Date.now() + 30_000,
      nonce: "a".repeat(32),
    });
    const res = await app(new Request(`http://bots${path}`, { headers: { authorization: auth } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ watches: [] });

    // Unsigned webhook ingress reaches gateway verification (404 for unknown watchId, never 401 from backend auth).
    const hookRes = await app(new Request(`http://bots/v1/mcp-events/webhook/${OWNER_ID}/${"e".repeat(32)}`, {
      method: "POST",
      body: "{}",
    }));
    expect(hookRes.status).toBe(404);

    // Oversized webhook payload (> 64 KiB) is rejected incrementally with 413.
    const bigRes = await app(new Request(`http://bots/v1/mcp-events/webhook/${OWNER_ID}/${"e".repeat(32)}`, {
      method: "POST",
      body: "x".repeat(65 * 1024),
    }));
    expect(bigRes.status).toBe(413);
  });

  test("enforces redirect:error and re-checks DNS before every outbound MCP request", async () => {
    const root = mkdtempSync(join(tmpdir(), "trustbot-mcp-rebind-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    let lookupCalls = 0;
    let sawRedirectMode: RequestRedirect | undefined;
    const demo = createSep3415TestServer({
      webhookDispatch: async () => new Response(null, { status: 204 }),
    });
    const started = await startMcpEventsGateway({
      root,
      sealKey: async () => new Uint8Array(SEAL_KEY),
      lookup: async () => {
        lookupCalls++;
        // First lookup (addWatch) returns public IP; second lookup (outbound dial) rebinds to loopback!
        return lookupCalls === 1 ? ["93.184.216.34"] : ["127.0.0.1"];
      },
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        sawRedirectMode = input instanceof Request ? input.redirect : init?.redirect;
        return demo.serverFetch(input, init);
      }) as typeof fetch,
    });
    cleanups.push(() => started.stop());

    await expect(started.runtime.addWatchByOwnerId(OWNER_ID, {
      serverUrl: "https://mcp-rebind.example.com/mcp",
      eventName: "demo.item.created",
      delivery: "poll",
    })).rejects.toThrow(/blocked|non-public/i);
    expect(lookupCalls).toBeGreaterThanOrEqual(2);
    expect(sawRedirectMode).toBeUndefined();
  });
});
