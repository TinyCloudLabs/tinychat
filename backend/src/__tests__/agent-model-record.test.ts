// TC-4629: an agent chat request record names the resolved model id only when the server offers it; any other
// requested value is recorded as "other", so a raw request value never reaches the record or the shipper.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import express, { type NextFunction, type Request, type Response } from "express";
import { createAgentChatHandler, type AgentChatConfig } from "../routes/agent-chat.js";
import { createChatRouter } from "../routes/chat.js";
import { mockMcpFromFetch } from "./mcp-test-helpers.js";
import { createRequestContextMiddleware, noteRequestRecord, recordMountTemplates, type RequestEvent } from "../request-context.js";

const ADDRESS = "0xfa11ca5e00000000000000000000000000000001";
const model = "z-ai/glm-5.2";
const MARKER = "SECRETMARKER-4629-b7e1c0";
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const sse = (...frames: string[]) => new Response(frames.join(""), { headers: { "Content-Type": "text/event-stream" } });
const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
let info: { mockRestore(): void };
let error: { mockRestore(): void };

beforeEach(() => {
  delete process.env.PAYWALL_ENABLED;
  process.env.REDPILL_API_KEY = "local_catalog_test";
  globalThis.fetch = (async (input: unknown) => {
    if (String(input).endsWith("/models")) return Response.json({ data: [{ id: model, context_length: 100_000, pricing: { prompt: "0.000001", completion: "0.000001" } }] });
    throw new Error(`Unexpected global network request ${String(input)}`);
  }) as typeof fetch;
  info = spyOn(console, "info").mockImplementation(() => {});
  error = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  process.env = { ...originalEnv };
  globalThis.fetch = originalFetch;
  info.mockRestore(); error.mockRestore();
});

function agentConfig(fetchImpl: typeof fetch, over: Partial<AgentChatConfig> = {}): AgentChatConfig {
  return {
    agentId: "92361e74-91ed-43a2-9656-5cc37ff3a07a", entityIdFor: () => "8ed637c2-9747-4d8e-a36f-803e1c24bc10",
    streamPolicy: { heartbeatMs: 1000, turnTimeoutMs: 5000, drainGraceMs: 100 },
    redpillApiKey: "unused", redpillBaseUrl: "https://provider.test/v1",
    defaultModel: () => model, isModelOffered: value => value === model, fetchImpl, redpillFetch: fetchImpl,
    ...mockMcpFromFetch(fetchImpl),
    streamRuntime: { now: () => performance.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>), log: () => {} },
    ...over,
  };
}

/** Serves one request on an app built by `mount` and resolves with its request record. */
async function served(mount: (app: express.Express) => void, path: string, init?: RequestInit): Promise<RequestEvent> {
  const record = Promise.withResolvers<RequestEvent>();
  const app = express();
  app.use(createRequestContextMiddleware(event => { if (event.event === "tinychat_request") record.resolve(event); }));
  recordMountTemplates(app);
  app.use(express.json());
  mount(app);
  const listening = Promise.withResolvers<void>();
  const server = app.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  try {
    const { port } = server.address() as { port: number };
    await (await originalFetch(`http://127.0.0.1:${port}${path}`, init)).text();
    return await record.promise;
  } finally {
    const closed = Promise.withResolvers<void>();
    server.close(err => err ? closed.reject(err) : closed.resolve());
    await closed.promise;
  }
}

const auth = (req: Request, _res: Response, next: NextFunction) => { req.user = { address: ADDRESS }; next(); };
const chatTurn: RequestInit = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, messages: [{ role: "user", content: "Hello" }] }) };
const noted = (fields: Record<string, unknown>) => served(app => app.get("/x", (_req, res) => {
  noteRequestRecord(res, fields as never);
  res.json({ ok: true });
}), "/x");

const usage = frame({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } });
const answer = frame({ id: "c", choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] });
const turnWith = (requested: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: requested, messages: [{ role: "user", content: "Hello" }] }) });
const agentRecord = (config: AgentChatConfig, init: RequestInit = chatTurn) => served(app => { app.post("/api/agent/chat", auth, createAgentChatHandler(config)); }, "/api/agent/chat", init);
const finishing = (async () => sse(answer, usage, "data: [DONE]\n\n")) as unknown as typeof fetch;

describe("agent chat record model", () => {
  test("a done turn carries the offered model id", async () => {
    const record = await agentRecord(agentConfig(finishing));
    expect(record).toMatchObject({ stream: "done", model });
  });

  test("a failed turn carries the offered model id", async () => {
    const record = await agentRecord(agentConfig((async () => new Response(`${MARKER} upstream body`, { status: 503 })) as unknown as typeof fetch));
    expect(record).toMatchObject({ stream: "error", code: "upstream_failed", model });
    expect(JSON.stringify(record)).not.toContain(MARKER);
  });

  test("an omitted model records the default the route resolves", async () => {
    const record = await agentRecord(agentConfig(finishing), turnWith(undefined));
    expect(record).toMatchObject({ stream: "done", model });
  });

  test("a model the server does not offer is recorded as other and never echoed", async () => {
    const requested = [MARKER.toLowerCase(), "https://evil.test/v1/chat?token=abc", "a model with spaces", "x".repeat(65), "Z-AI/GLM-5.2", "z-ai/glm-5.2-other", `${model} `];
    for (const value of requested) {
      const record = await agentRecord(agentConfig(finishing), turnWith(value));
      expect(record).toMatchObject({ status: 403, model: "other" });
      const text = JSON.stringify(record);
      for (const forbidden of [value.trim(), "evil.test", "spaces", MARKER.toLowerCase()]) expect(text).not.toContain(forbidden);
    }
  });

  test("an offered id outside the record pattern is dropped, not echoed", async () => {
    const odd = `Odd Model ${MARKER}`;
    const record = await agentRecord(agentConfig(finishing, { isModelOffered: () => true }), turnWith(odd));
    expect(record).not.toHaveProperty("model");
    expect(JSON.stringify(record)).not.toContain(MARKER);
  });

  test("a request refused before the model is resolved carries none", async () => {
    const record = await agentRecord(agentConfig(finishing), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, messages: [] }) });
    expect(record.status).toBe(400);
    expect(record).not.toHaveProperty("model");
  });

  test("the classic chat route records no model", async () => {
    globalThis.fetch = (async () => sse(answer, usage, "data: [DONE]\n\n")) as unknown as typeof fetch;
    const record = await served(app => { app.use("/api/chat", auth, createChatRouter({ redpillFetch: (input, init) => globalThis.fetch(input, init) })); }, "/api/chat", chatTurn);
    expect(record.stream).toBe("done");
    expect(record).not.toHaveProperty("model");
  });

  test("noteRequestRecord keeps other and ids that match the pattern, and drops anything else", async () => {
    for (const value of ["other", model, "a", "a".repeat(64), "openai/gpt-5:free", "0-a.b-c"]) {
      expect((await noted({ stream: "done", model: value })).model).toBe(value);
    }
    for (const value of ["a".repeat(65), "Z-AI/glm", "has space", "https://evil.test/a b", "HTTPS://evil.test", "-lead", ".lead", "", `a/${MARKER}\n`, "z-ai/glm\n", 5, null, {}, ["a"]]) {
      const record = await noted({ stream: "done", model: value });
      expect(record).not.toHaveProperty("model");
      expect(JSON.stringify(record)).not.toContain(MARKER);
    }
  });
});
