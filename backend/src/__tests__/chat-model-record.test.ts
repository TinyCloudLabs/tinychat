// TC-4630: plain /api/chat request records carry `model`: the resolved id when the server admits it, else "other".
// The raw request value is never recorded, and the id is noted before any refusal or stream failure so those rows have it too.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import express, { type NextFunction, type Request, type Response } from "express";
import { createChatRouter } from "../routes/chat.js";
import { createRequestContextMiddleware, noteRequestRecord, recordMountTemplates, type RequestEvent } from "../request-context.js";
import { BACKGROUND_CHAT_MODELS, OFFERED_CHAT_MODELS } from "../../../packages/core/src/chatModels.js";

const ADDRESS = "0xfa11ca5e00000000000000000000000000000001";
const model = "z-ai/glm-5.2";
const REQUEST_ID = "0b6f2c1e-9d4a-4e7b-8c3f-2a1d5e6f7a8b";
const encoder = new TextEncoder();
const delta = (d: Record<string, unknown>) => `data: ${JSON.stringify({ choices: [{ delta: d }] })}\n\n`;
const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
let logged: string[];
const spies: Array<{ mockRestore(): void }> = [];

beforeEach(() => {
  delete process.env.PAYWALL_ENABLED;
  process.env.REDPILL_API_KEY = "local_catalog_test";
  globalThis.fetch = (async (input: unknown) => {
    if (String(input).endsWith("/models")) return Response.json({ data: [{ id: model, context_length: 100_000, pricing: { prompt: "0.000001", completion: "0.000001" } }] });
    throw new Error(`Unexpected global network request ${String(input)}`);
  }) as typeof fetch;
  logged = [];
  const capture = (...args: unknown[]) => { logged.push(args.map(arg => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" ")); };
  for (const method of ["info", "error", "warn", "log"] as const) spies.push(spyOn(console, method).mockImplementation(capture));
});

afterEach(() => {
  process.env = { ...originalEnv };
  globalThis.fetch = originalFetch;
  for (const spy of spies.splice(0)) spy.mockRestore();
});

/** Serves one plain /api/chat request and resolves with its record and response status. */
async function plainChat(requestModel: string, redpillFetch: typeof fetch, extra: Record<string, unknown> = {}): Promise<{ record: RequestEvent; status: number }> {
  const record = Promise.withResolvers<RequestEvent>();
  const app = express();
  app.use(createRequestContextMiddleware(event => { if (event.event === "tinychat_request") record.resolve(event); }));
  recordMountTemplates(app);
  app.use(express.json());
  app.use("/api/chat", (req: Request, _res: Response, next: NextFunction) => { req.user = { address: ADDRESS }; next(); }, createChatRouter({ redpillFetch }));
  const listening = Promise.withResolvers<void>();
  const server = app.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  try {
    const { port } = server.address() as { port: number };
    const res = await originalFetch(`http://127.0.0.1:${port}/api/chat`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: requestModel, messages: [{ role: "user", content: "Hello" }], ...extra }),
    });
    await res.text();
    return { record: await record.promise, status: res.status };
  } finally {
    const closed = Promise.withResolvers<void>();
    server.close(err => err ? closed.reject(err) : closed.resolve());
    await closed.promise;
  }
}

describe("model on plain chat records", () => {
  const okReply = () => new Response(`${delta({ content: "ok" })}data: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  const ok = (async () => okReply()) as unknown as typeof fetch;

  test("an offered model records its id", async () => {
    const { record, status } = await plainChat(model, ok);
    expect(status).toBe(200);
    expect(record).toMatchObject({ route: "/api/chat", stream: "done", model });
  });

  test("an unlisted model records other and the raw request value never reaches the record or the logs", async () => {
    const raw = "vendor/secret-model-4630";
    let fetched = false;
    const { record, status } = await plainChat(raw, (async () => { fetched = true; return okReply(); }) as unknown as typeof fetch);
    expect(status).toBe(403);
    expect(fetched).toBe(false);
    expect(record.model).toBe("other");
    expect(JSON.stringify(record) + logged.join("\n")).not.toContain(raw);
  });

  test("a background model is recorded only when its request is admitted; otherwise other", async () => {
    const background = BACKGROUND_CHAT_MODELS[0].id;
    const admitted = await plainChat(background, ok, { max_output_tokens: 4096, reasoning: "minimal" });
    expect(admitted.status).toBe(200);
    expect(admitted.record.model).toBe(background);
    const refused = await plainChat(background, ok, { max_output_tokens: 4096 });
    expect(refused.status).toBe(403);
    expect(refused.record.model).toBe("other");
  });

  test("a failed stream row carries the model", async () => {
    const broken = (async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode(delta({ content: "partial" }))); },
      pull(controller) { controller.error(new Error("connection reset")); },
    }), { headers: { "Content-Type": "text/event-stream" } })) as unknown as typeof fetch;
    const { record } = await plainChat(model, broken);
    expect(record).toMatchObject({ route: "/api/chat", stream: "error", code: "upstream_failed", failure_cause: "ours", failure_hop: "stream_read", model });
  });
});

/** Emits one request record whose notes are set by `note`. */
async function recordWith(note: (res: object) => void, status: number): Promise<RequestEvent> {
  const record = Promise.withResolvers<RequestEvent>();
  const app = express();
  app.use(createRequestContextMiddleware(event => { if (event.event === "tinychat_request") record.resolve(event); }));
  recordMountTemplates(app);
  app.post("/api/chat", (_req: Request, res: Response) => { note(res); res.status(status).end(); });
  const listening = Promise.withResolvers<void>();
  const server = app.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  try {
    const { port } = server.address() as { port: number };
    await (await originalFetch(`http://127.0.0.1:${port}/api/chat`, { method: "POST" })).text();
    return await record.promise;
  } finally {
    const closed = Promise.withResolvers<void>();
    server.close(err => err ? closed.reject(err) : closed.resolve());
    await closed.promise;
  }
}

describe("worst-case size of a plain chat error row", () => {
  test("every offered model id fits the 576-byte request envelope", async () => {
    for (const { id } of OFFERED_CHAT_MODELS) {
      const record = await recordWith(res => noteRequestRecord(res, { stream: "error", code: "upstream_failed", failureCause: "ours", failureHop: "stream_read", upstreamStatus: 599, model: id, credits: 1000 }), 599);
      const { request_id_replaced: _replaced, correlation_id: _correlation, route: _route, ...rest } = record as RequestEvent & { event: "tinychat_request" };
      const row = { svc: "backend", level: "error", ts: "2026-12-07T12:20:55.123Z", ...rest, route_template: "/api/chat", request_id: REQUEST_ID, duration_ms: 86399999.9, status: 599, account_hash: "a".repeat(64) };
      // Two bytes reserve framing, as in request-record.test.ts.
      expect(Buffer.byteLength(JSON.stringify(row)) + 2, id).toBeLessThanOrEqual(576);
    }
  });
});
