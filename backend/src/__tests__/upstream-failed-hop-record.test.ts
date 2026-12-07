// TC-4629: an upstream_failed stream's request record names the failing hop and, when a response arrived, the
// upstream HTTP status. The meeting interpretation step's elapsed time is recorded for every turn it ran in.
// None of it may carry upstream text: only a closed hop enum and two bounded integers are recorded.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import express, { type NextFunction, type Request, type Response } from "express";
import { createAgentChatHandler, type AgentChatConfig } from "../routes/agent-chat.js";
import { createChatRouter } from "../routes/chat.js";
import { mockMcpFromFetch } from "./mcp-test-helpers.js";
import { RedPillAciError } from "../redpill-aci.js";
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
const recordOf = (path: "/api/agent/chat" | "/api/chat", config?: AgentChatConfig) => served(app => {
  if (config) app.post("/api/agent/chat", auth, createAgentChatHandler(config));
  app.use("/api/chat", auth, createChatRouter({ redpillFetch: (input, init) => globalThis.fetch(input, init) }));
}, path, chatTurn);
const noted = (fields: Record<string, unknown>) => served(app => app.get("/x", (_req, res) => {
  noteRequestRecord(res, fields as never);
  res.json({ ok: true });
}), "/x");

const usage = frame({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } });
const generalPlan = frame({ id: "c", choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "prepare_meeting_turn", arguments: JSON.stringify({ kind: "general" }) } }] }, finish_reason: "tool_calls" }] });
const answer = frame({ id: "c", choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] });

const HOPS: Array<[string, "http_status" | "aci_connect" | "stream_error_frame" | "stream_read" | "fetch_other", () => Promise<Response>, number | undefined]> = [
  ["a non-ok response", "http_status", async () => new Response(`${MARKER} upstream body`, { status: 503, headers: { "x-marker": MARKER } }), 503],
  ["a failed attested connection", "aci_connect", async () => { const failure = new RedPillAciError(); failure.message = MARKER; throw failure; }, undefined],
  ["an error frame in the model stream", "stream_error_frame", async () => sse(frame({ error: { message: MARKER } })), undefined],
  ["a stream that fails mid-read", "stream_read", async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error(MARKER)); } }), { headers: { "Content-Type": "text/event-stream" } }), undefined],
  ["any other fetch failure", "fetch_other", async () => { throw new Error(MARKER); }, undefined],
];
const PATHS: Array<[string, Partial<AgentChatConfig>]> = [
  ["tool-calling loop", {}],
  ["meeting turn", { meetingContentRetrievalEnabled: true }],
];

describe("upstream_failed record: failing hop and upstream status", () => {
  for (const [pathName, over] of PATHS) {
    for (const [name, hop, upstream, status] of HOPS) {
      test(`${pathName}: ${name} is ${hop}${status ? ` with status ${status}` : " without a status"}`, async () => {
        const record = await recordOf("/api/agent/chat", agentConfig(upstream as unknown as typeof fetch, over));
        expect(record).toMatchObject({ stream: "error", code: "upstream_failed", failure_cause: "ours", failure_hop: hop });
        if (status) expect(record.upstream_status).toBe(status);
        else expect(record).not.toHaveProperty("upstream_status");
        // TC-3031: nothing from the upstream, the request or the URL reaches the record.
        // The offered model id is recorded only as `model` (TC-4629); it appears nowhere else.
        const { model: recordedModel, ...rest } = record;
        expect(recordedModel).toBe(model);
        const text = JSON.stringify(rest);
        for (const forbidden of [MARKER, "upstream body", model, "provider.test", "Bearer", "Hello"]) expect(text).not.toContain(forbidden);
      });
    }
  }

  test("a response with no body is the http_status hop and records no status", async () => {
    const record = await recordOf("/api/agent/chat", agentConfig((async () => ({ ok: true, status: 200, body: null })) as unknown as typeof fetch));
    expect(record).toMatchObject({ stream: "error", code: "upstream_failed", failure_hop: "http_status" });
    expect(record).not.toHaveProperty("upstream_status");
  });

  test("an /api/chat upstream that breaks mid-stream is stream_read", async () => {
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame({ choices: [{ delta: { content: "Partial" } }] })));
        controller.error(new Error(MARKER));
      },
    }), { headers: { "Content-Type": "text/event-stream" } })) as unknown as typeof fetch;
    const record = await recordOf("/api/chat");
    expect(record).toMatchObject({ stream: "error", code: "upstream_failed", failure_cause: "ours", failure_hop: "stream_read" });
    expect(record).not.toHaveProperty("upstream_status");
    expect(JSON.stringify(record)).not.toContain(MARKER);
  });

  test("out-of-range statuses and an unknown hop are dropped", async () => {
    for (const status of [99, 600, 503.5, "503", Number.NaN, null]) {
      const record = await noted({ stream: "error", code: "upstream_failed", failureHop: "http_status", upstreamStatus: status });
      expect(record).toMatchObject({ failure_hop: "http_status" });
      expect(record).not.toHaveProperty("upstream_status");
    }
    for (const [status, kept] of [[100, true], [599, true]] as const) {
      expect((await noted({ stream: "error", code: "upstream_failed", upstreamStatus: status })).upstream_status === status).toBe(kept);
    }
    for (const hop of ["dns", "HTTP_STATUS", "", 5, `${MARKER}`]) {
      const record = await noted({ stream: "error", code: "upstream_failed", failureHop: hop, upstreamStatus: 503 });
      expect(record).not.toHaveProperty("failure_hop");
      expect(record.upstream_status).toBe(503);
      expect(JSON.stringify(record)).not.toContain(MARKER);
    }
  });

  test("neither field is emitted for a finished turn or a failure other than upstream_failed", async () => {
    const finished = await recordOf("/api/agent/chat", agentConfig(async () => sse(answer, usage, "data: [DONE]\n\n")));
    expect(finished.stream).toBe("done");
    expect(finished).not.toHaveProperty("failure_hop");
    expect(finished).not.toHaveProperty("upstream_status");
    // Fields noted on a non-upstream_failed or non-error record are never emitted.
    for (const fields of [{ stream: "error", code: "turn_timeout" }, { stream: "done" }, { stream: "aborted", code: "upstream_failed" }]) {
      const record = await noted({ ...fields, failureHop: "http_status", upstreamStatus: 503 });
      expect(record).not.toHaveProperty("failure_hop");
      expect(record).not.toHaveProperty("upstream_status");
    }
    const routing = await recordOf("/api/agent/chat", agentConfig(async () => sse(frame({ id: "c", choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "tinycloud_find_meetings", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }), usage, "data: [DONE]\n\n"), { mcpMeetings: undefined, privateAccessActive: false } as Partial<AgentChatConfig>));
    expect(routing.code).not.toBe("upstream_failed");
    expect(routing).not.toHaveProperty("failure_hop");
    expect(routing).not.toHaveProperty("upstream_status");
  });
});

describe("request record interpretation_ms", () => {
  test("a finished meeting turn records the interpretation time", async () => {
    let calls = 0;
    const record = await recordOf("/api/agent/chat", agentConfig((async () => {
      calls++;
      return calls === 1 ? sse(generalPlan, usage, "data: [DONE]\n\n") : sse(answer, usage, "data: [DONE]\n\n");
    }) as typeof fetch, { meetingContentRetrievalEnabled: true }));
    expect(record.stream).toBe("done");
    expect(Number.isInteger(record.interpretation_ms)).toBe(true);
    expect(record.interpretation_ms).toBeGreaterThanOrEqual(0);
    expect(record.interpretation_ms).toBeLessThanOrEqual(600_000);
  });

  test("a failed interpretation records the time and no upstream text", async () => {
    const record = await recordOf("/api/agent/chat", agentConfig(HOPS[4][2] as unknown as typeof fetch, { meetingContentRetrievalEnabled: true }));
    expect(record).toMatchObject({ code: "upstream_failed", failure_hop: "fetch_other" });
    expect(Number.isInteger(record.interpretation_ms)).toBe(true);
    expect(JSON.stringify(record)).not.toContain(MARKER);
  });

  test("an interpretation_timeout turn records a time near the interpretation deadline", async () => {
    // Real clock: the turn runs over an HTTP server, so fake timers cannot drive it. The step may use a fifth of the 2 s turn: about 400 ms.
    const record = await recordOf("/api/agent/chat", agentConfig(() => new Promise<Response>(() => {}), {
      meetingContentRetrievalEnabled: true,
      streamPolicy: { heartbeatMs: 1000, turnTimeoutMs: 2000, drainGraceMs: 100 },
    }));
    expect(record).toMatchObject({ stream: "error", code: "interpretation_timeout", failure_cause: "ours" });
    expect(record).not.toHaveProperty("failure_hop");
    expect(Number.isInteger(record.interpretation_ms)).toBe(true);
    expect(record.interpretation_ms).toBeGreaterThanOrEqual(300);
    expect(record.interpretation_ms).toBeLessThan(1500);
  });

  test("a turn whose interpretation step never ran carries no value", async () => {
    const record = await recordOf("/api/agent/chat", agentConfig(async () => sse(answer, usage, "data: [DONE]\n\n")));
    expect(record.stream).toBe("done");
    expect(record).not.toHaveProperty("interpretation_ms");
  });

  test("only an integer from 0 to 600000 is kept", async () => {
    for (const value of [600_001, -1, 12.5, "5", Number.NaN, null]) {
      expect(await noted({ stream: "done", interpretationMs: value })).not.toHaveProperty("interpretation_ms");
    }
    for (const value of [0, 600_000]) {
      expect((await noted({ stream: "done", interpretationMs: value })).interpretation_ms).toBe(value);
    }
  });
});
