import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import express, { type Request, type Response as ExpressResponse } from "express";
import type Stripe from "stripe";
import { createAgentChatHandler, type AgentChatConfig } from "../routes/agent-chat.js";
import { mockMcpChatWiring } from "./mcp-test-helpers.js";
import { createChatRouter } from "../routes/chat.js";
import { _resetCatalogCache } from "../billing/catalog.js";
import { _resetCache, _setStripeClient } from "../billing/stripe.js";
import { _resetUsage, getUsage, recordUsage } from "../billing/usage.js";
import { TIERS } from "../billing/tiers.js";

const address = "0xturn-budget-local";
const model = "z-ai/glm-5.2";
const budget = 1000;
const encoder = new TextEncoder();
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
let info: ReturnType<typeof spyOn>;
let error: ReturnType<typeof spyOn>;

beforeEach(() => {
  process.env.PAYWALL_ENABLED = "true";
  process.env.STRIPE_SECRET_KEY = "sk_local_test";
  process.env.REDPILL_API_KEY = "local_catalog_test";
  process.env.LEDGER_CREDIT_GATE_ENABLED = "false";
  process.env.CREDIT_BUDGET_FREE = String(budget);
  delete process.env.AGENT_CHAT_BUDGET_STOP_MODE;
  delete process.env.AGENT_CHAT_BUDGET_PREFLIGHT;
  _resetUsage(); _resetCache(); _resetCatalogCache();
  _setStripeClient({ customers: { search: async () => ({ data: [] }) } } as unknown as Stripe);
  globalThis.fetch = (async (input: unknown) => {
    if (!String(input).endsWith("/models")) throw new Error("Unexpected global network request");
    return Response.json({ data: [{ id: model, context_length: 100_000, pricing: { prompt: "0.000001", completion: "0.000001" } }] });
  }) as typeof fetch;
  info = spyOn(console, "info").mockImplementation(() => {});
  error = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  process.env = { ...originalEnv };
  globalThis.fetch = originalFetch;
  info.mockRestore(); error.mockRestore();
  _setStripeClient(null); _resetCache(); _resetUsage(); _resetCatalogCache();
});

// Seeds today's free-tier usage so the remaining budget is exactly `remaining`.
function seedRemaining(remaining: number) {
  _resetUsage();
  if (budget - remaining > 0) recordUsage(address, TIERS.free, budget - remaining);
}

function browser(onEnd?: () => Promise<void>) {
  const chunks: string[] = [];
  let jsonBody: unknown = undefined;
  let status = 200;
  const req = Object.assign(new EventEmitter(), { user: { address }, body: { model, messages: [{ role: "user", content: "Hello" }] } }) as Request;
  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    statusCode: 200,
    status(value: number) { status = value; this.statusCode = value; return this; },
    json(value: unknown) { jsonBody = value; return this; },
    setHeader() { return this; },
    flushHeaders() {},
    write(value: Uint8Array | string) { chunks.push(typeof value === "string" ? value : new TextDecoder().decode(value)); return true; },
    end() {
      // A client may send its next request before the server's finish event.
      if (onEnd) void onEnd().finally(() => this.emit("finish"));
      else this.emit("finish");
      return this;
    },
    destroy() { this.destroyed = true; this.emit("close"); return this; },
  }) as unknown as ExpressResponse;
  return { req, res, chunks, json: () => jsonBody, status: () => status };
}

function fixture() {
  const calls: string[] = [];
  const fetchImpl = (async (input: unknown) => {
    const url = String(input); calls.push(url);
    return new Response(
      frame({ id: "provider-final-only", choices: [{ delta: { content: "Hello" }, finish_reason: "stop" }] }) +
      frame({ choices: [], usage: { prompt_tokens: 17, completion_tokens: 5 } }) +
      "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } },
    );
  }) as typeof fetch;
  const config: AgentChatConfig = {
    agentId: "92361e74-91ed-43a2-9656-5cc37ff3a07a", entityIdFor: () => "8ed637c2-9747-4d8e-a36f-803e1c24bc10",
    streamPolicy: { heartbeatMs: 1000, turnTimeoutMs: 5000, drainGraceMs: 100 },
    redpillApiKey: "unused", redpillBaseUrl: "https://provider.test/v1",
    defaultModel: () => model, isModelOffered: value => value === model, redpillFetch: fetchImpl, fetchImpl,
    ...mockMcpChatWiring(),
    streamRuntime: { now: () => performance.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>), log: () => {} },
    flusher: { enqueue() {} } as unknown as AgentChatConfig["flusher"],
  };
  return { config, calls };
}

describe("agent chat turn budget", () => {
  test("enforce pre-flight rejects a turn one credit below the minimum before any provider call starts", async () => {
    process.env.AGENT_CHAT_BUDGET_PREFLIGHT = "enforce";
    seedRemaining(89);
    const run = fixture();
    const local = browser();
    await createAgentChatHandler(run.config)(local.req, local.res, () => {});
    expect(local.status()).toBe(402);
    expect(local.json()).toMatchObject({ error: "credit_budget_exceeded" });
    expect(run.calls).toEqual([]);
  });

  test("enforce pre-flight admits a turn exactly at the minimum", async () => {
    process.env.AGENT_CHAT_BUDGET_PREFLIGHT = "enforce";
    seedRemaining(90);
    const run = fixture();
    const local = browser();
    await createAgentChatHandler(run.config)(local.req, local.res, () => {});
    expect(local.status()).toBe(200);
    expect(run.calls.some(url => url.endsWith("/chat/completions"))).toBe(true);
  });

  test("default log pre-flight admits a turn below the minimum", async () => {
    seedRemaining(89);
    const run = fixture();
    const local = browser();
    await createAgentChatHandler(run.config)(local.req, local.res, () => {});
    expect(local.status()).toBe(200);
    expect(run.calls.some(url => url.endsWith("/chat/completions"))).toBe(true);
  });

  test("records an agent charge before stream end so an immediate /api/chat is denied", async () => {
    process.env.CREDIT_BUDGET_FREE = "500";
    const run = fixture();
    run.config.fetchImpl = (async (input: unknown) => {
      expect(String(input)).toBe("https://provider.test/v1/chat/completions");
      return new Response(
        frame({ id: "legacy-completion", choices: [{ delta: { content: "Hello" }, finish_reason: "stop" }] }) +
        frame({ choices: [], usage: { prompt_tokens: 60_000, completion_tokens: 22_000 } }) +
        "data: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }) as typeof fetch;
    run.config.redpillFetch = run.config.fetchImpl;
    const catalogFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith("/chat/completions")) {
        return new Response(
          frame({ choices: [{ delta: { content: "follow-up admitted" }, finish_reason: "stop" }] }) +
          frame({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0 } }) +
          "data: [DONE]\n\n",
        );
      }
      return catalogFetch(input as RequestInfo, init);
    }) as typeof fetch;

    const app = express();
    app.use(express.json());
    app.use("/api/chat", (req, _res, next) => { req.user = { address }; next(); }, createChatRouter({ redpillFetch: (input, init) => globalThis.fetch(input, init) }));
    const server = await new Promise<Server>(resolve => {
      const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    });
    let followUpStatus: number | undefined;
    let followUpBody: unknown;
    let usageAtEnd = -1;
    const local = browser(async () => {
      usageAtEnd = getUsage(address, TIERS.free).used;
      const { port } = server.address() as { port: number };
      const response = await originalFetch(`http://127.0.0.1:${port}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "follow-up" }] }),
      });
      followUpStatus = response.status;
      const body = await response.text();
      followUpBody = response.status === 402 ? JSON.parse(body) : body;
    });
    try {
      expect(getUsage(address, TIERS.free).used).toBe(0);
      await createAgentChatHandler(run.config)(local.req, local.res, () => {});
      expect(local.chunks.join("")).toBe(
        ": keepalive\n\n" +
        frame({ choices: [{ delta: { content: "Hello" } }] }) +
        frame({ id: "legacy-completion" }) +
        frame({ choices: [], usage: { prompt_tokens: 60_000, completion_tokens: 22_000 } }) +
        frame({ receipt_verification: { status: "verified" } }) +
        "data: [DONE]\n\n",
      );
      expect(followUpStatus).toBe(402);
      expect(followUpBody).toMatchObject({
        error: "credit_budget_exceeded", tier: "free", usage: { used: 500, limit: 500 },
      });
      expect(usageAtEnd).toBe(500);
      expect(getUsage(address, TIERS.free).used).toBe(500);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  });

  for (const [failure, code] of [
    ["provider error", "upstream_failed"],
    ["truncated SSE", "upstream_incomplete"],
  ] as const) {
    // TC-2601 (D1): a provider failure after content is ours, so the reply is free and the follow-up is admitted.
    test(`charges nothing for the ${failure} terminal after content, so an immediate /api/chat is admitted`, async () => {
      process.env.CREDIT_BUDGET_FREE = "500";
      const run = fixture();
      const entries: unknown[] = [];
      run.config.flusher = { enqueue: entry => { entries.push(entry); } } as AgentChatConfig["flusher"];
      run.config.fetchImpl = (async (input: unknown) => {
        expect(String(input)).toBe("https://provider.test/v1/chat/completions");
        return new Response(
          frame({ choices: [{ delta: { content: "Partial answer" } }] }) +
          frame({ choices: [], usage: { prompt_tokens: 60_000, completion_tokens: 22_000 } }) +
          (failure === "provider error" ? frame({ error: { message: "synthetic provider failure" } }) : ""),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }) as typeof fetch;
      run.config.redpillFetch = run.config.fetchImpl;
      const catalogFetch = globalThis.fetch;
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        if (String(input).endsWith("/chat/completions")) {
          return new Response(
            frame({ choices: [{ delta: { content: "follow-up admitted" }, finish_reason: "stop" }] }) +
            frame({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0 } }) +
            "data: [DONE]\n\n",
          );
        }
        return catalogFetch(input as RequestInfo, init);
      }) as typeof fetch;
      const app = express();
      app.use(express.json());
      app.use("/api/chat", (req, _res, next) => { req.user = { address }; next(); }, createChatRouter({ redpillFetch: (input, init) => globalThis.fetch(input, init) }));
      const server = await new Promise<Server>(resolve => {
        const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
      });
      let usageAtEnd = -1;
      let followUpStatus: number | undefined;
      let followUpBody: unknown;
      const local = browser(async () => {
        usageAtEnd = getUsage(address, TIERS.free).used;
        const { port } = server.address() as { port: number };
        const response = await originalFetch(`http://127.0.0.1:${port}/api/chat`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, messages: [{ role: "user", content: "follow-up" }] }),
        });
        followUpStatus = response.status;
        const body = await response.text();
        followUpBody = response.status === 402 ? JSON.parse(body) : body;
      });
      try {
        expect(getUsage(address, TIERS.free).used).toBe(0);
        await createAgentChatHandler(run.config)(local.req, local.res, () => {});
        const stream = local.chunks.join("");
        expect(stream).toContain(`"stream_error":{"code":"${code}"}`);
        expect(stream.match(/"stream_error":/g)).toHaveLength(1);
        expect(stream.match(/data: \[DONE\]/g)).toHaveLength(1);
        expect(followUpStatus).toBe(200);
        expect(followUpBody).toContain("follow-up admitted");
        expect(usageAtEnd).toBe(0);
        expect(getUsage(address, TIERS.free).used).toBe(0);
        expect(entries).toEqual([]);
      } finally {
        await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      }
    });
  }
});
