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
import { LedgerFlusher, type LedgerUsageRecordInput } from "../billing/ledger-flusher.js";
import { LedgerRehydrator } from "../billing/ledger-rehydrate.js";
import { createBillingRouter } from "../routes/billing.js";
import { TIERS } from "../billing/tiers.js";
import { BILLING_PAUSED_MESSAGE } from "../billing/credit-denial.js";

const address = "0x1234567890abcdef1234567890abcdef12345678";
const model = "z-ai/glm-5.2";
const LIMIT = 1000;
const encoder = new TextEncoder();
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
let info: ReturnType<typeof spyOn>;
let error: ReturnType<typeof spyOn>;
let enqueued: LedgerUsageRecordInput[];
const flusher = { enqueue: (record: LedgerUsageRecordInput) => { enqueued.push(record); } } as unknown as LedgerFlusher;

beforeEach(() => {
  process.env.PAYWALL_ENABLED = "true";
  process.env.STRIPE_SECRET_KEY = "configured";
  process.env.REDPILL_API_KEY = "local_catalog_test";
  process.env.LEDGER_CREDIT_GATE_ENABLED = "false";
  process.env.CREDIT_BUDGET_FREE = String(LIMIT);
  process.env.AGENT_CHAT_BUDGET_STOP_MODE = "off";
  delete process.env.AGENT_CHAT_BUDGET_PREFLIGHT;
  enqueued = [];
  _resetUsage(); _resetCache(); _resetCatalogCache();
  _setStripeClient({ customers: { search: async () => ({ data: [] }) } } as unknown as Stripe);
  // 10 credits per 1K tokens each way.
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

// Leaves exactly `remaining` credits in today's free window.
function seedRemaining(remaining: number) {
  _resetUsage();
  if (LIMIT - remaining > 0) recordUsage(address, TIERS.free, LIMIT - remaining);
}
const used = () => getUsage(address, TIERS.free).used;

// A ledger that reports `committed` of the LIMIT used, independent of the local counter.
const ledgerWith = (committed: number) => ({
  rehydrateIfNeeded: async () => false,
  getEntitlement: async () => ({ credit_limit: LIMIT, committed_credits: committed, period_anchor: "utc_day", isOutage: false }),
  get unrehydratedServesCount() { return 0; },
}) as unknown as LedgerRehydrator;

function browser() {
  const chunks: string[] = [];
  const req = Object.assign(new EventEmitter(), { user: { address }, body: { model, messages: [{ role: "user", content: "Hello" }] } }) as Request;
  const res = Object.assign(new EventEmitter(), {
    destroyed: false, statusCode: 200,
    status() { return this; }, json() { return this; }, setHeader() { return this; }, flushHeaders() {},
    write(value: Uint8Array | string) { chunks.push(typeof value === "string" ? value : new TextDecoder().decode(value)); return true; },
    end() { this.emit("finish"); return this; },
    destroy() { this.destroyed = true; this.emit("close"); return this; },
  }) as unknown as ExpressResponse;
  return { req, res, stream: () => chunks.join("") };
}

function agentConfig(fetchImpl: typeof fetch, over: Partial<AgentChatConfig> = {}): AgentChatConfig {
  return {
    agentId: "92361e74-91ed-43a2-9656-5cc37ff3a07a", entityIdFor: () => "8ed637c2-9747-4d8e-a36f-803e1c24bc10",
    streamPolicy: { heartbeatMs: 1000, turnTimeoutMs: 5000, drainGraceMs: 100 },
    redpillApiKey: "unused", redpillBaseUrl: "https://provider.test/v1",
    defaultModel: () => model, isModelOffered: value => value === model, fetchImpl, redpillFetch: fetchImpl, flusher,
    streamRuntime: { now: () => performance.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>), log: () => {} },
    ...mockMcpChatWiring(),
    ...over,
  };
}

const sse = (...frames: string[]) => new Response(frames.join(""), { headers: { "Content-Type": "text/event-stream" } });
const usageFrame = (prompt: number, completion: number) => frame({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion } });
const providerRequests: Array<Record<string, unknown>> = [];
function provider(respond: () => Response) {
  providerRequests.length = 0;
  return (async (_input: unknown, init?: RequestInit) => { providerRequests.push(JSON.parse(String(init?.body))); return respond(); }) as typeof fetch;
}

describe("orchestrate path: stop at the limit, charge fairly", () => {
  test("a reply cut at the cap keeps its text, ends with one budget_exhausted and one DONE, and is charged at most the allowance", async () => {
    seedRemaining(295);
    const local = browser();
    // 100/1000*10 + 5000/1000*10 = 51 credits would fit; 60_000 completion tokens is 600.
    const config = agentConfig(provider(() => sse(frame({ id: "c", choices: [{ delta: { content: "Partial answer" }, finish_reason: "length" }] }), usageFrame(100, 60_000), "data: [DONE]\n\n")));
    await createAgentChatHandler(config)(local.req, local.res, () => {});
    const stream = local.stream();
    expect(stream).toContain("Partial answer");
    expect(stream.match(/"stream_error":/g)).toHaveLength(1);
    expect(stream).toContain('"stream_error":{"code":"budget_exhausted"}');
    expect(stream.match(/data: \[DONE\]/g)).toHaveLength(1);
    expect(providerRequests).toHaveLength(1);
    expect(typeof providerRequests[0].max_tokens).toBe("number");
    expect(providerRequests[0].max_tokens as number).toBeLessThanOrEqual(29_500);
    expect(used()).toBe(LIMIT);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0].credits).toBe(295);
    expect(enqueued[0].record_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("a provider failure before any content is free and leaves no ledger record", async () => {
    seedRemaining(500);
    const local = browser();
    const config = agentConfig(provider(() => sse(usageFrame(60_000, 22_000), frame({ error: { message: "synthetic provider failure" } }))));
    await createAgentChatHandler(config)(local.req, local.res, () => {});
    expect(local.stream()).toContain('"stream_error":{"code":"upstream_failed"}');
    expect(used()).toBe(LIMIT - 500);
    expect(enqueued).toEqual([]);
  });

  test("a provider failure after content was delivered is free: the failure is ours (TC-2601)", async () => {
    seedRemaining(500);
    const local = browser();
    const config = agentConfig(provider(() => sse(frame({ choices: [{ delta: { content: "Partial answer" } }] }), usageFrame(60_000, 22_000), frame({ error: { message: "synthetic provider failure" } }))));
    await createAgentChatHandler(config)(local.req, local.res, () => {});
    expect(used()).toBe(LIMIT - 500);
    expect(enqueued).toEqual([]);
  });

  test("a timed-out reply is charged at most the allowance it started with, even with nothing delivered", async () => {
    seedRemaining(500);
    const local = browser();
    const stalled = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode(usageFrame(60_000, 22_000))); },
    }), { headers: { "Content-Type": "text/event-stream" } });
    const config = agentConfig(provider(stalled), { streamPolicy: { heartbeatMs: 1000, turnTimeoutMs: 80, drainGraceMs: 100 } });
    await createAgentChatHandler(config)(local.req, local.res, () => {});
    expect(local.stream()).toContain('"stream_error":{"code":"turn_timeout"}');
    expect(used()).toBe(LIMIT);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0].credits).toBe(500);
  });

  // Round 1 streams content, then asks for a tool; round 2 fails at the provider. That failure is ours, so the reply is free (TC-2601).
  // `concurrent` credits are taken by another reply while this one runs; settling the free reply must not erase them.
  test.each([
    ["usage under the allowance", 10, 3, 0],
    ["usage above what the window has left, with a concurrent charge", 0, 40_000, 450],
  ])("a provider failure after a delivered round is free: %s", async (_name, prompt, completion, concurrent) => {
    seedRemaining(500);
    let round = 0;
    const fetchImpl = (async (input: unknown) => {
      if (String(input).includes("/tools/")) return Response.json({ result: { text: "tool result" } });
      if (++round > 1) return new Response("failed", { status: 503 });
      if (concurrent) recordUsage(address, TIERS.free, concurrent);
      return sse(
        frame({ choices: [{ delta: { content: "Let me check that." } }] }),
        frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "web_search", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }),
        usageFrame(prompt, completion), "data: [DONE]\n\n");
    }) as typeof fetch;
    const local = browser();
    await createAgentChatHandler(agentConfig(fetchImpl))(local.req, local.res, () => {});
    expect(local.stream()).toContain('"stream_error":{"code":"upstream_failed"}');
    expect(used()).toBe(LIMIT - 500 + concurrent);
    expect(enqueued).toEqual([]);
  });

  test("each reply is recorded under its own id", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      seedRemaining(500);
      const local = browser();
      await createAgentChatHandler(agentConfig(provider(() => sse(frame({ id: "c", choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] }), usageFrame(10, 5), "data: [DONE]\n\n"))))(local.req, local.res, () => {});
    }
    ids.push(...enqueued.map(record => record.record_id!));
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });
});

describe("/api/chat: clamp and free on early failure", () => {
  async function post(respond: () => Response, rehydrator?: LedgerRehydrator) {
    globalThis.fetch = (async (input: unknown) => {
      if (String(input).endsWith("/chat/completions")) return respond();
      return Response.json({ data: [{ id: model, context_length: 100_000, pricing: { prompt: "0.000001", completion: "0.000001" } }] });
    }) as typeof fetch;
    const app = express();
    app.use(express.json());
    app.use("/api/chat", (req, _res, next) => { req.user = { address }; next(); }, createChatRouter({ flusher, redpillFetch: (input, init) => globalThis.fetch(input, init), ...(rehydrator ? { rehydrator } : {}) }));
    const server = await new Promise<Server>(resolve => { const instance = app.listen(0, "127.0.0.1", () => resolve(instance)); });
    try {
      const { port } = server.address() as { port: number };
      const response = await originalFetch(`http://127.0.0.1:${port}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, messages: [{ role: "user", content: "Hello" }] }) });
      // The handler records synchronously after res.end(), so EOF cannot reach the client before settlement.
      await response.text().catch(() => "");
    } finally { await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())); }
  }
  // Erroring a stream discards its queued chunks, so the error is raised only once they have been read.
  const dropped = (...frames: string[]) => {
    let sent = false;
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) { controller.error(new Error("upstream reset")); return; }
        sent = true;
        for (const chunk of frames) controller.enqueue(encoder.encode(chunk));
      },
    }), { headers: { "Content-Type": "text/event-stream" } });
  };

  test("with the ledger authoritative the allowance is what the ledger has left, not the local counter's", async () => {
    process.env.LEDGER_AUTHORITATIVE = "true";
    // Ledger: 900 of 1000 committed. Local counter: 0 used, so the local window alone would allow 1000.
    await post(() => sse(frame({ choices: [{ delta: { content: "Hello" }, finish_reason: "stop" }] }), usageFrame(60_000, 22_000), "data: [DONE]\n\n"), ledgerWith(900));
    expect(used()).toBe(100);
    expect(enqueued[0].credits).toBe(100);
  });

  test("a reply above the remaining allowance is charged only what is left", async () => {
    seedRemaining(295);
    await post(() => sse(frame({ choices: [{ delta: { content: "Hello" }, finish_reason: "stop" }] }), usageFrame(60_000, 22_000), "data: [DONE]\n\n"));
    expect(used()).toBe(LIMIT);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0].credits).toBe(295);
    expect(enqueued[0].record_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("a stream that fails before any content is free", async () => {
    seedRemaining(500);
    await post(() => dropped(usageFrame(60_000, 22_000)));
    expect(used()).toBe(LIMIT - 500);
    expect(enqueued).toEqual([]);
  });

  test("a stream that fails after content is free: every /api/chat failure is ours (TC-2601)", async () => {
    seedRemaining(500);
    await post(() => dropped(frame({ choices: [{ delta: { content: "Partial" } }] }), usageFrame(60_000, 22_000)));
    expect(used()).toBe(LIMIT - 500);
    expect(enqueued).toEqual([]);
  });
});

describe("billing chooses the active window for both chat routes and status", () => {
  const day = 86_400_000;
  const start = Date.UTC(2026, 10, 4, 17, 15);
  const weeklyStart = start - 7 * day;
  const utcStart = Date.UTC(2026, 10, 4);
  const week = "anchored_week";
  const daily = "utc_day";

  type BillingState = "ok" | "no_anchor" | "unavailable" | "network" | "timeout" | "http_error" | "old" | "invalid" | "other";

  function stripeSubscriptions(...subscriptions: { status: string; price: string }[]) {
    _setStripeClient({
      customers: { search: async () => ({ data: [{ id: "customer" }] }) },
      subscriptions: { list: async () => ({
        data: subscriptions.map(({ status, price }) => ({ status, items: { data: [{ price: { id: price } }] } })),
      }) },
    } as unknown as Stripe);
  }

  async function withPlans(run: (fixture: {
    now: (ms: number) => void;
    plan: (tier: string, limit: number | null, kind: string, at: number, reset: number) => void;
    paymentFailed: () => void;
    unavailable: (state: Exclude<BillingState, "ok" | "old">) => void;
    old: () => void;
    omitEntitlementFields: (fields: readonly string[]) => void;
    holdProvider: () => { entered: Promise<void>; release: () => void };
    commitEntries: (loseResponse?: boolean) => Promise<void>;
    booked: (kind: string, start: number, credits: number) => void;
    chat: (path?: string) => Promise<Response>;
    models: () => Promise<Response>;
    status: () => Promise<Response>;
    reads: URL[];
  }) => Promise<void>, interval = "month") {
    const clock = spyOn(Date, "now").mockReturnValue(start + 1);
    const outbox = new LedgerFlusher("https://billing.test", "local");
    const queue = outbox.enqueue.bind(outbox);
    outbox.enqueue = (entry, authoritative) => { queue(entry, authoritative); enqueued.push(entry); };
    const rehydrator = new LedgerRehydrator("https://billing.test", "local", outbox);
    const reads: URL[] = [];
    const committed = new Map<string, number>();
    const bookedIds = new Set<string>();
    let loseResponse = false;
    const subscription = { status: "active", interval, current_period_end: new Date(start + day).toISOString(), cancel_at_period_end: false, grace_until: null as string | null };
    let data: { tier: string; limit: number | null; kind: string; at: number; reset: number } = { tier: "a", limit: 300, kind: daily, at: utcStart, reset: utcStart + day };
    let state: BillingState = "ok";
    let omittedFields: readonly string[] = [];
    let providerGate: { entered: () => void; released: Promise<void> } | undefined;
    const response = () => sse(frame({ choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] }), usageFrame(10_000, 10_000), "data: [DONE]\n\n");
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === "billing.test" && url.pathname === "/api/usage/ingest") {
        const { records } = JSON.parse(String(init?.body)) as { records: (LedgerUsageRecordInput & { record_id: string })[] };
        for (const entry of records) {
          if (bookedIds.has(entry.record_id)) continue;
          bookedIds.add(entry.record_id);
          const key = `${entry.window_kind}:${entry.window_start}`;
          committed.set(key, (committed.get(key) ?? 0) + entry.credits);
        }
        return new Response(null, { status: loseResponse ? 502 : 200 });
      }
      if (url.pathname.endsWith("/models")) {
        return Response.json({ data: [{ id: model, context_length: 100_000, pricing: { prompt: "0.000001", completion: "0.000001" } }] });
      }
      if (url.hostname !== "billing.test" || !url.pathname.startsWith("/api/credit-entitlement/")) throw new Error("Unexpected request");
      reads.push(url);
      if (state === "network") throw new TypeError("Connection unavailable");
      if (state === "timeout") throw new DOMException("Request timed out", "TimeoutError");
      if (state === "http_error") return new Response(null, { status: 503 });
      // The legacy endpoint ignores ?window=current; usage is only read with a caller-selected start.
      if (state === "old") return Response.json({
        account: address, tier_id: "free", credit_limit: LIMIT, period_anchor: daily, paid_through: null,
        window_start: url.searchParams.has("window_start") ? utcStart : null,
        committed_credits: url.searchParams.has("window_start") ? 800 : null,
      });
      const entitlement: Record<string, unknown> = {
        account: state === "invalid" ? "invalid" : state === "other" ? "0xother-account" : address,
        tier_id: data.tier, credit_limit: data.limit, period_anchor: data.kind,
        paid_through: null, storage_limit_bytes: 4321, max_bots: null, max_private_bots: 0,
        subscription, period_anchor_ms: data.kind === week ? start - 123 * day : null,
        window_kind: data.kind, window_start: state === "no_anchor" ? null : data.at,
        window_reset: state === "no_anchor" ? null : data.reset, usage_state: state === "invalid" ? "unavailable" : state === "other" ? "ok" : state,
        committed_credits: state === "ok" || state === "other" ? (committed.get(`${data.kind}:${data.at}`) ?? 0) : null,
      };
      for (const field of omittedFields) delete entitlement[field];
      return Response.json(entitlement);
    }) as typeof fetch;
    const fetchImpl: typeof fetch = Object.assign(async () => {
      if (providerGate) {
        const { entered, released } = providerGate;
        providerGate = undefined;
        entered();
        await released;
      }
      return response();
    }, { preconnect: globalThis.fetch.preconnect });
    const app = express();
    app.use(express.json(), (req, _res, next) => { req.user = { address }; next(); });
    app.use("/chat", createChatRouter({ flusher: outbox, rehydrator, plans: rehydrator.plans, redpillFetch: fetchImpl }));
    app.post("/agent", createAgentChatHandler(agentConfig(fetchImpl, { flusher: outbox, rehydrator, plans: rehydrator.plans })));
    app.use("/billing", createBillingRouter({ authMiddleware: (_req, _res, next) => next(), rehydrator, plans: rehydrator.plans }));
    const listening = Promise.withResolvers<void>();
    const server = app.listen(0, "127.0.0.1", listening.resolve);
    await listening.promise;
    const endpoint = server.address();
    if (!endpoint || typeof endpoint === "string") throw new Error("Missing test HTTP listener");
    const base = `http://127.0.0.1:${endpoint.port}`;
    try {
      await run({
        now: (ms) => { clock.mockReturnValue(ms); },
        plan: (tier, limit, kind, at, reset) => { data = { tier, limit, kind, at, reset }; state = "ok"; omittedFields = []; },
        paymentFailed: () => { subscription.status = "past_due"; subscription.grace_until = new Date(start - day).toISOString(); },
        unavailable: (next) => { state = next; },
        old: () => { state = "old"; },
        omitEntitlementFields: (fields) => { omittedFields = fields; },
        holdProvider: () => {
          const entered = Promise.withResolvers<void>();
          const released = Promise.withResolvers<void>();
          providerGate = { entered: entered.resolve, released: released.promise };
          return { entered: entered.promise, release: released.resolve };
        },
        commitEntries: async (failed = false) => { loseResponse = failed; await outbox.flush(); },
        booked: (kind, at, credits) => { committed.set(`${kind}:${at}`, credits); },
        models: () => originalFetch(`${base}/chat/models`),
        chat: async (path = "/chat") => {
          const res = await originalFetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, messages: [{ role: "user", content: "Hi" }] }) });
          await res.clone().text();
          return res;
        },
        status: () => originalFetch(`${base}/billing/status`),
        reads,
      });
    } finally {
      clock.mockRestore();
      const closed = Promise.withResolvers<void>();
      server.close(err => err ? closed.reject(err) : closed.resolve());
      await closed.promise;
    }
  }

  test("a weekly subscription interval preserves the plan and its credit limit", async () => {
    await withPlans(async ({ plan, booked, status, chat }) => {
      plan("b", 337, week, weeklyStart, start + day);
      booked(week, weeklyStart, 337);
      expect(await (await status()).json()).toMatchObject({
        tier: "b", usage: { used: 337, limit: 337 }, subscription: { interval: null }, billingPaused: false,
      });
      const denied = await chat();
      expect(denied.status).toBe(402);
      expect(await denied.json()).toMatchObject({ error: "credit_budget_exceeded", tier: "b" });
    }, "week");
  });

  test("daily → weekly → daily resumes the separate window, without comparing incompatible usage", async () => {
    await withPlans(async ({ plan, now, chat, status, reads }) => {
      expect((await chat()).status).toBe(200);
      expect(enqueued.at(-1)).toMatchObject({ window_kind: daily, window_start: utcStart, credits: 200 });
      now(start - 1);
      plan("b", 500, week, weeklyStart, start);
      expect((await chat("/agent")).status).toBe(200);
      expect(enqueued.at(-1)).toMatchObject({ window_kind: week, window_start: weeklyStart, credits: 200 });
      plan("a", 300, daily, utcStart, utcStart + day);
      expect(await (await status()).json()).toMatchObject({ tier: "a", usage: { used: 200, limit: 300 }, storageLimitBytes: 4321, maxBots: null, maxPrivateBots: 0 });
      expect((await chat("/agent")).status).toBe(200);
      expect(enqueued.at(-1)).toMatchObject({ window_kind: daily, window_start: utcStart, credits: 100 });
      expect((await chat()).status).toBe(402);
      expect(reads).toHaveLength(5);
      expect(reads.every((url) => url.search === "?window=current")).toBe(true);
      expect(info.mock.calls).toContainEqual(["[billing] plan comparison differs", { plan: true, limit: true }]);
    });
  });

  test("week rolls over from the smaller plan's verified reset during outage; recovery neither loses nor adds usage twice", async () => {
    await withPlans(async ({ plan, now, chat, status, unavailable, commitEntries }) => {
      const reset = start + 2 * 60 * 60 * 1000;
      const smallStart = reset - 7 * day;
      plan("b", 900, week, start - 4 * day, start + 3 * day);
      expect((await chat()).status).toBe(200);
      plan("a", 250, week, smallStart, reset);
      expect((await chat("/agent")).status).toBe(200);
      expect(enqueued.at(-1)).toMatchObject({ window_kind: week, window_start: smallStart, credits: 200 });
      unavailable("no_anchor");
      expect((await chat()).status).toBe(200);
      expect(enqueued.at(-1)).toMatchObject({ window_kind: week, window_start: smallStart, credits: 50 });
      now(reset);
      unavailable("network");
      expect((await chat("/agent")).status).toBe(200);
      expect(enqueued.at(-1)).toMatchObject({ window_kind: week, window_start: reset, credits: 200 });
      unavailable("unavailable");
      expect(await (await status()).json()).toMatchObject({ tier: "a", usage: { used: 200, limit: 250, resetsAt: new Date(reset + 7 * day).toISOString() } });
      now(start + day + 1);
      expect((await chat()).status).toBe(503);
      expect((await chat("/agent")).status).toBe(503);
      expect(await (await status()).json()).toMatchObject({
        tier: "a", billingPaused: true, windowStart: reset, usage: { used: 200, limit: 250, resetsAt: new Date(reset + 7 * day).toISOString() },
      });
      plan("a", 250, week, reset, reset + 7 * day);
      expect(await (await status()).json()).toMatchObject({ usage: { used: 200 } });
      await commitEntries();
      expect(await (await status()).json()).toMatchObject({ usage: { used: 200 } });
      unavailable("network");
      now(start + 2 * day + 1);
      expect((await chat()).status).toBe(503);
      expect((await chat("/agent")).status).toBe(503);
      expect(await (await status()).json()).toMatchObject({ tier: "a", billingPaused: true });
    });
  });

  test("a cold account on the legacy Worker keeps the configured ledger read and charge", async () => {
    delete process.env.STRIPE_SECRET_KEY;
    process.env.LEDGER_AUTHORITATIVE = "true";
    await withPlans(async ({ old, chat, status, reads }) => {
      old();
      expect(await (await status()).json()).toMatchObject({ tier: "free", usage: { used: 800, limit: LIMIT } });
      expect((await chat()).status).toBe(200);
      expect(enqueued.at(-1)).toMatchObject({ window_kind: daily, window_start: utcStart, credits: 200 });
      expect(reads.some((url) => url.searchParams.get("window_kind") === daily)).toBe(true);
    });
  });

  test.each([
    { subscription: "active", failure: "network" },
    { subscription: "trialing", failure: "timeout" },
    { subscription: "past_due", failure: "http_error" },
    { subscription: "unpaid", failure: "unavailable" },
    { subscription: "paused", failure: "no_anchor" },
    { subscription: "active", failure: "invalid" },
    { subscription: "active", failure: "other" },
    { subscription: "active", failure: "missing modern fields" },
  ] as const)("pauses an unrecognized $subscription subscription on $failure and resumes on a usable answer", async ({ subscription, failure }) => {
    stripeSubscriptions({ status: subscription, price: "another-plan" });
    await withPlans(async ({ old, plan, chat, status, unavailable, omitEntitlementFields }) => {
      process.env.LEDGER_AUTHORITATIVE = "false";
      process.env.CREDIT_BUDGET_FREE = "2000";
      old();
      expect(await (await status()).json()).toMatchObject({ tier: "free", subscription: null });
      expect((await chat()).status).toBe(200);
      expect((await chat("/agent")).status).toBe(200);

      if (failure === "missing modern fields") {
        plan("b", 500, week, weeklyStart, start + day);
        omitEntitlementFields(["window_kind", "window_reset", "usage_state"]);
      } else {
        unavailable(failure);
      }
      const paused = await status();
      expect(paused.status).toBe(200);
      expect(await paused.json()).toMatchObject({ tier: null, usage: null, billingPaused: true });
      for (const path of ["/chat", "/agent"]) {
        const denied = await chat(path);
        expect(denied.status).toBe(503);
        expect(await denied.json()).toEqual({ error: "billing_unavailable", code: "billing_unavailable", message: BILLING_PAUSED_MESSAGE });
      }

      plan("b", 500, week, weeklyStart, start + day);
      expect(await (await status()).json()).toMatchObject({ tier: "b", billingPaused: false });
      expect((await chat()).status).toBe(200);
      expect((await chat("/agent")).status).toBe(200);
    });
  });

  test.each([
    { subscription: "none", tier: "free", price: "another-plan" },
    { subscription: "canceled", tier: "free", price: "another-plan" },
    { subscription: "incomplete_expired", tier: "free", price: "another-plan" },
    { subscription: "active", tier: "pro", price: "known-plan" },
  ])("keeps the $tier fallback for a $subscription subscription", async ({ subscription, price, tier }) => {
    process.env.STRIPE_PRICE_PRO_MONTHLY = "known-plan";
    stripeSubscriptions(...(subscription === "none" ? [] : [{ status: subscription, price }]));
    await withPlans(async ({ status, unavailable }) => {
      unavailable("network");
      expect(await (await status()).json()).toMatchObject({ tier });
    });
  });

  test.each(["paywall off", "Stripe not configured"])("keeps the existing path with %s", async (mode) => {
    if (mode === "paywall off") process.env.PAYWALL_ENABLED = "false";
    else delete process.env.STRIPE_SECRET_KEY;
    stripeSubscriptions({ status: "active", price: "another-plan" });
    await withPlans(async ({ status, chat, unavailable }) => {
      unavailable("network");
      expect(await (await status()).json()).toMatchObject({ tier: "free", subscription: null });
      expect((await chat()).status).toBe(200);
      expect((await chat("/agent")).status).toBe(200);
    });
  });

  test("does not report a tier when neither subscription source responds", async () => {
    _setStripeClient({ customers: { search: async () => { throw new Error("Cannot connect"); } } } as unknown as Stripe);
    await withPlans(async ({ chat, status, unavailable }) => {
      unavailable("network");
      for (const response of [await status(), await chat(), await chat("/agent")]) {
        expect(response.status).toBe(500);
        expect(await response.json()).not.toHaveProperty("tier");
      }
    });
  });

  const incompleteAnswers = [
    { label: "missing usage state", omitted: ["usage_state"] },
    { label: "missing window kind", omitted: ["window_kind"] },
    { label: "both modern markers missing", omitted: ["window_kind", "usage_state"] },
    { label: "account only", omitted: ["tier_id", "credit_limit", "period_anchor", "paid_through", "storage_limit_bytes", "max_bots",
      "max_private_bots", "subscription", "period_anchor_ms", "window_kind", "window_start", "window_reset", "usage_state", "committed_credits"] },
    { label: "rollback to the legacy Worker", omitted: null },
  ];

  test.each(incompleteAnswers)("keeps a verified paid plan on a matching 200: $label", async ({ omitted }) => {
    delete process.env.STRIPE_SECRET_KEY;
    await withPlans(async ({ plan, booked, now, status, chat, old, omitEntitlementFields, reads }) => {
      const paidStart = start - day;
      const reset = paidStart + 7 * day;
      plan("b", 337, week, paidStart, reset);
      booked(week, paidStart, 337);
      const verified = {
        tier: "b", windowKind: week, windowStart: paidStart,
        usage: { used: 337, limit: 337, resetsAt: new Date(reset).toISOString() },
        subscription: { status: "active", interval: "monthly", currentPeriodEnd: new Date(start + day).toISOString() },
      };
      expect(await (await status()).json()).toMatchObject({ ...verified, billingPaused: false });

      now(start + day);
      if (omitted) omitEntitlementFields(omitted);
      else old();
      expect(await (await status()).json()).toMatchObject({ ...verified, billingPaused: false });
      for (const path of ["/chat", "/agent"]) {
        const denied = await chat(path);
        expect(denied.status).toBe(402);
        expect(await denied.json()).toMatchObject({ tier: "b", windowKind: week, usage: verified.usage });
      }

      now(start + day + 1);
      expect(await (await status()).json()).toMatchObject({ ...verified, billingPaused: true });
      expect((await chat()).status).toBe(503);
      expect((await chat("/agent")).status).toBe(503);
      expect(reads.every(url => url.search === "?window=current")).toBe(true);

      plan("b", 419, week, paidStart, reset);
      booked(week, paidStart, 242);
      expect(await (await status()).json()).toMatchObject({
        ...verified, billingPaused: false, usage: { ...verified.usage, used: 242, limit: 419 },
      });
    });
  });

  test("an in-flight weekly reply settles in its admitted window even after status sees a daily plan", async () => {
    await withPlans(async ({ plan, chat, status, holdProvider }) => {
      plan("b", 500, week, start - 3 * day, start + 4 * day);
      const provider = holdProvider();
      const reply = chat();
      await provider.entered;
      try {
        plan("a", 250, daily, utcStart, utcStart + day);
        expect(await (await status()).json()).toMatchObject({ tier: "a", usage: { used: 0 } });
      } finally {
        provider.release();
      }
      expect((await reply).status).toBe(200);
      expect(enqueued.at(-1)).toMatchObject({ window_kind: week, window_start: start - 3 * day, credits: 200 });
      expect(await (await status()).json()).toMatchObject({ tier: "a", usage: { used: 0 } });
    });
  });

  test("calendar months need no subscription anchor; an invalid response does not refresh the retained plan", async () => {
    await withPlans(async ({ now, plan, chat, status, unavailable }) => {
      unavailable("network");
      expect((await chat()).status).toBe(200);
      expect(enqueued.at(-1)).toMatchObject({ window_kind: daily, credits: 200 });
      const monthStart = Date.UTC(2026, 10, 1);
      const monthReset = Date.UTC(2026, 11, 1);
      plan("b", 300, "calendar_month", monthStart, monthReset);
      expect((await chat("/agent")).status).toBe(200);
      expect(enqueued.at(-1)).toMatchObject({ window_kind: "calendar_month", window_start: monthStart, credits: 200 });
      now(start + day - 1);
      plan("a", 0, daily, utcStart, utcStart + day);
      for (const bad of ["invalid", "other"] as const) {
        unavailable(bad);
        expect(await (await status()).json()).toMatchObject({ tier: "b", windowStart: monthStart, billingPaused: false, usage: { used: 200, limit: 300 } });
      }
      unavailable("network");
      now(start + day + 1);
      expect(await (await status()).json()).toMatchObject({ tier: "b", billingPaused: true, usage: { used: 200 } });
    });
  });

  test("an unmapped plan emits one account-free alarm signal per hour across readers", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await withPlans(async ({ plan, status, now }) => {
        plan("unmapped", 31, daily, utcStart, utcStart + day);
        expect(await (await status()).json()).toMatchObject({ tier: "unmapped" });
        await new LedgerRehydrator("https://billing.test", "local").plans.get(address);
        const alerts = () => warn.mock.calls.filter(([line]) => line === "[billing] subscription price unmapped");
        expect(alerts()).toEqual([["[billing] subscription price unmapped"]]);
        now(start + 3_600_001);
        await status();
        expect(alerts()).toHaveLength(2);
      });
    } finally {
      warn.mockRestore();
    }
  });

  test("private status is not stored, and disabling the paywall preserves the legacy status", async () => {
    await withPlans(async ({ status, reads }) => {
      expect((await status()).headers.get("cache-control")).toBe("no-store");
      reads.length = 0;
      process.env.PAYWALL_ENABLED = "false";
      const res = await status();
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toMatchObject({ tier: "free", usage: { limit: LIMIT } });
      expect(reads).toEqual([]);
    });
  });

  test("the model picker keeps all offered models and reads the current entitlement", async () => {
    await withPlans(async ({ models, reads }) => {
      expect(await (await models()).json()).toMatchObject({ models: expect.arrayContaining([expect.objectContaining({ id: model, allowed: true })]) });
      expect(reads.map(url => url.search)).toEqual(["?window=current"]);
    });
  });

  test("unlimited plans hold during an outage up to the same 24-hour boundary", async () => {
    await withPlans(async ({ now, plan, chat, status, unavailable }) => {
      plan("a", null, daily, utcStart, utcStart + day);
      expect((await status()).status).toBe(200);
      unavailable("unavailable");
      now(start + day);
      expect((await chat()).status).toBe(200);
      expect(await (await status()).json()).toMatchObject({ tier: "a", billingPaused: false, usage: null });
      now(start + day + 1);
      expect((await chat("/agent")).status).toBe(503);
      expect(await (await status()).json()).toMatchObject({ tier: "a", billingPaused: true, windowStart: utcStart + day });
    });
  });

  test("a zero start is not a valid new window and never replaces an earlier verified plan", async () => {
    await withPlans(async ({ plan, status, chat }) => {
      plan("b", 500, week, weeklyStart, start);
      expect((await status()).status).toBe(200);
      plan("a", 300, daily, 0, utcStart + day);
      expect(await (await status()).json()).toMatchObject({ tier: "b", windowStart: start });
      await chat();
      expect(enqueued.at(-1)).toMatchObject({ window_kind: week, window_start: start });
    });
  });

  test("Billing refunds and external usage take effect with unsent work, and a lost upload response does not double count", async () => {
    await withPlans(async ({ plan, chat, status, booked, commitEntries }) => {
      plan("a", 900, daily, utcStart, utcStart + day);
      booked(daily, utcStart, 525);
      expect((await chat()).status).toBe(200);
      booked(daily, utcStart, 318);
      expect(await (await status()).json()).toMatchObject({ usage: { used: 518 } });
      booked(daily, utcStart, 640);
      expect(await (await status()).json()).toMatchObject({ usage: { used: 840 } });
      await commitEntries(true);
      expect(await (await status()).json()).toMatchObject({ usage: { used: 840 } });
      await commitEntries();
      booked(daily, utcStart, 529);
      expect(await (await status()).json()).toMatchObject({ usage: { used: 529 } });
    });
  });

  test("zero denies, null does not add a cap, and a failed payment remains visible after expiry", async () => {
    await withPlans(async ({ plan, chat, status, paymentFailed }) => {
      plan("a", 0, daily, utcStart, utcStart + day);
      expect((await chat()).status).toBe(402);
      plan("a", null, daily, utcStart, utcStart + day);
      expect((await chat("/agent")).status).toBe(200);
      expect(enqueued.at(-1)?.credits).toBe(200);
      plan("free", 0, daily, utcStart, utcStart + day);
      paymentFailed();
      expect(await (await status()).json()).toMatchObject({ tier: "free", subscription: { status: "past_due", graceUntil: new Date(start - day).toISOString() } });
    });
  });
});

describe("a throwing ledger enqueue", () => {
  const throwing = { enqueue() { throw new Error("outbox down"); } } as unknown as LedgerFlusher;

  test("charges the orchestrate path locally exactly once, without logging the error text", async () => {
    seedRemaining(500);
    const local = browser();
    const config = agentConfig(provider(() => sse(frame({ id: "c", choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] }), usageFrame(10_000, 5_000), "data: [DONE]\n\n")), { flusher: throwing });
    await createAgentChatHandler(config)(local.req, local.res, () => {});
    expect(used()).toBe(LIMIT - 500 + 150);
    expect(local.stream().match(/data: \[DONE\]/g)).toHaveLength(1);
    expect(JSON.stringify(error.mock.calls)).not.toContain("outbox down");
  });
});

describe("ledger-authoritative allowance (agent chat)", () => {
  test("a reply is clamped to what the ledger has left even when the local counter says more", async () => {
    process.env.LEDGER_AUTHORITATIVE = "true";
    const local = browser();
    const config = agentConfig(provider(() => sse(frame({ id: "c", choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] }), usageFrame(60_000, 22_000), "data: [DONE]\n\n")), { rehydrator: ledgerWith(900) });
    await createAgentChatHandler(config)(local.req, local.res, () => {});
    expect(providerRequests).toHaveLength(1);
    expect(used()).toBe(100);
    expect(enqueued[0].credits).toBe(100);
  });
});

describe("a large paid allowance (agent chat)", () => {
  test("sends no max_tokens: the cap is bounded by the model's context, not the allowance", async () => {
    // About 1e9 output tokens of allowance at 10 credits per 1K: far beyond any context window.
    process.env.CREDIT_BUDGET_FREE = "10000000";
    const local = browser();
    const config = agentConfig(provider(() => sse(frame({ id: "c", choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] }), usageFrame(10, 5), "data: [DONE]\n\n")));
    await createAgentChatHandler(config)(local.req, local.res, () => {});
    expect(providerRequests).toHaveLength(1);
    expect(providerRequests[0].max_tokens).toBeUndefined();
  });
});
