// TC-4630: when the forced prepare_meeting_turn call of a meeting turn gets a non-ok upstream reply, the request record
// carries a short identifier read from the provider's error body (`code`, else `type`) and its `param`. The read is
// bounded to 4096 bytes and 2000 ms; the message text and any other body text never reach the record or the logs, and a
// body that cannot be read changes nothing about the turn.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import express, { type NextFunction, type Request, type Response } from "express";
import { createAgentChatHandler, type AgentChatConfig } from "../routes/agent-chat.js";
import { mockMcpChatWiring, mockMcpFromFetch } from "./mcp-test-helpers.js";
import { createRequestContextMiddleware, noteRequestRecord, recordMountTemplates, type RequestEvent } from "../request-context.js";

const ADDRESS = "0xfa11ca5e00000000000000000000000000000001";
const model = "z-ai/glm-5.2";
const SECRET = "SECRET-TEXT-4630-d41f";
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const sse = (...frames: string[]) => new Response(frames.join(""), { headers: { "Content-Type": "text/event-stream" } });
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

/** A runtime whose 2000 ms body-read timer fires at once and is recorded; every other timer is real. */
function fastCapRuntime(requested: number[]): NonNullable<AgentChatConfig["streamRuntime"]> {
  return {
    now: () => performance.now(),
    setTimeout: (fn, ms) => { if (ms === 2000) { requested.push(ms); return setTimeout(fn, 0); } return setTimeout(fn, ms); },
    clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    log: () => {},
  };
}

function agentConfig(fetchImpl: typeof fetch, over: Partial<AgentChatConfig> = {}): AgentChatConfig {
  return {
    agentId: "92361e74-91ed-43a2-9656-5cc37ff3a07a", entityIdFor: () => "8ed637c2-9747-4d8e-a36f-803e1c24bc10",
    streamPolicy: { heartbeatMs: 1000, turnTimeoutMs: 5000, drainGraceMs: 100 },
    redpillApiKey: "unused", redpillBaseUrl: "https://provider.test/v1",
    defaultModel: () => model, isModelOffered: value => value === model, fetchImpl, redpillFetch: fetchImpl,
    ...mockMcpFromFetch(fetchImpl),
    streamRuntime: { now: () => performance.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>), log: () => {} },
    meetingContentRetrievalEnabled: true,
    ...over,
  };
}

/** Serves one chat turn and resolves with its request record. */
async function turn(config: AgentChatConfig): Promise<RequestEvent> {
  const record = Promise.withResolvers<RequestEvent>();
  const app = express();
  app.use(createRequestContextMiddleware(event => { if (event.event === "tinychat_request") record.resolve(event); }));
  recordMountTemplates(app);
  app.use(express.json());
  app.post("/api/agent/chat", (req: Request, _res: Response, next: NextFunction) => { req.user = { address: ADDRESS }; next(); }, createAgentChatHandler(config));
  const listening = Promise.withResolvers<void>();
  const server = app.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  try {
    const { port } = server.address() as { port: number };
    await (await originalFetch(`http://127.0.0.1:${port}/api/agent/chat`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, messages: [{ role: "user", content: "Hello" }] }),
    })).text();
    return await record.promise;
  } finally {
    const closed = Promise.withResolvers<void>();
    server.close(err => err ? closed.reject(err) : closed.resolve());
    await closed.promise;
  }
}

const failing = (status: number, body: BodyInit | null) => (async () => new Response(body, { status })) as unknown as typeof fetch;
const errorBody = (error: Record<string, unknown>) => JSON.stringify({ error });
const expectNoLeak = (record: RequestEvent) => {
  const text = JSON.stringify(record) + logged.join("\n");
  for (const forbidden of [SECRET, "Bearer", "Hello"]) expect(text).not.toContain(forbidden);
};
/** The interpretation call failed as before; no error identifier was read. */
const expectUnreadBody = (record: RequestEvent, status = 400) => {
  expect(record).toMatchObject({ stream: "error", code: "upstream_failed", failure_cause: "ours", failure_hop: "http_status", upstream_status: status });
  expect(record).not.toHaveProperty("upstream_error");
  expect(record).not.toHaveProperty("upstream_error_param");
};

describe("upstream_error and upstream_error_param on a failed interpretation call", () => {
  test("a 400 records the code and the param and never the message", async () => {
    const record = await turn(agentConfig(failing(400, errorBody({ code: "invalid_request", type: "x", param: "tool_choice", message: SECRET }))));
    expect(record).toMatchObject({ stream: "error", code: "upstream_failed", failure_hop: "http_status", upstream_status: 400, upstream_error: "invalid_request", upstream_error_param: "tool_choice" });
    expectNoLeak(record);
  });

  test("the type is used when the code is absent or is not a string", async () => {
    for (const code of [undefined, null, 400, { nested: true }]) {
      const record = await turn(agentConfig(failing(400, errorBody({ ...(code === undefined ? {} : { code }), type: "invalid_request_error", message: SECRET }))));
      expect(record.upstream_error).toBe("invalid_request_error");
      expect(record).not.toHaveProperty("upstream_error_param");
      expectNoLeak(record);
    }
  });

  test("a string that does not match the pattern is recorded as other", async () => {
    for (const bad of ["Has Space", "UPPER", "a".repeat(41), "", `${SECRET}`]) {
      const record = await turn(agentConfig(failing(422, errorBody({ code: bad, param: bad, message: SECRET }))));
      expect(record).toMatchObject({ upstream_status: 422, upstream_error: "other", upstream_error_param: "other" });
      expectNoLeak(record);
    }
    const edge = await turn(agentConfig(failing(400, errorBody({ code: "a".repeat(40), param: "tools.0.function-name_1" }))));
    expect(edge).toMatchObject({ upstream_error: "a".repeat(40), upstream_error_param: "tools.0.function-name_1" });
  });

  test("no usable string records nothing", async () => {
    for (const body of [errorBody({ message: SECRET }), errorBody({ code: 12, type: ["x"], param: null, message: SECRET }), errorBody({}), JSON.stringify({ error: SECRET }), JSON.stringify({ error: [SECRET] }), JSON.stringify({ message: SECRET }), JSON.stringify([SECRET]), "null", "3"]) {
      const record = await turn(agentConfig(failing(400, body)));
      expectUnreadBody(record);
      expectNoLeak(record);
    }
  });

  test("only the param is recorded when the code and type are absent", async () => {
    const record = await turn(agentConfig(failing(400, errorBody({ param: "messages", message: SECRET }))));
    expect(record).toMatchObject({ upstream_status: 400, upstream_error_param: "messages" });
    expect(record).not.toHaveProperty("upstream_error");
  });

  test("an unreadable body records nothing and the turn still ends as upstream_failed", async () => {
    for (const body of [`${SECRET} is not json`, "", null, `{"error":{"code":"invalid_request"`, "\u0000\u0001"]) {
      const record = await turn(agentConfig(failing(502, body)));
      expectUnreadBody(record, 502);
      expectNoLeak(record);
    }
  });

  test("a body over 4096 bytes records nothing even when it is valid JSON", async () => {
    const pad = (n: number) => errorBody({ code: "invalid_request", param: "tool_choice", message: "x".repeat(n) });
    const small = pad(4096 - pad(0).length);
    expect(Buffer.byteLength(small)).toBe(4096);
    expect(await turn(agentConfig(failing(400, small)))).toMatchObject({ upstream_error: "invalid_request", upstream_error_param: "tool_choice" });
    const large = pad(4097 - pad(0).length);
    expect(Buffer.byteLength(large)).toBe(4097);
    expectUnreadBody(await turn(agentConfig(failing(400, large))));
  });

  test("an endless body is cut at the byte cap and cancelled", async () => {
    let cancelled = false, sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { sent += 1024; controller.enqueue(new TextEncoder().encode(`{"error":{"code":"invalid_request","message":"${"x".repeat(1000)}`)); },
      cancel() { cancelled = true; },
    });
    expectUnreadBody(await turn(agentConfig(failing(400, body))));
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(64 * 1024);
  });

  test("a body that never completes is cut at 2000 ms, cancelled, and the turn ends as upstream_failed", async () => {
    const requested: number[] = [];
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"error":{"code":"invalid_re')); },
      pull: () => new Promise<void>(() => {}),
      cancel() { cancelled = true; },
    });
    const record = await turn(agentConfig(failing(400, body), { streamRuntime: fastCapRuntime(requested) }));
    expectUnreadBody(record);
    expect(requested).toEqual([2000]);
    expect(cancelled).toBe(true);
    expectNoLeak(record);
  });

  test("a body that fails mid-read records nothing", async () => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error(SECRET)); } });
    const record = await turn(agentConfig(failing(400, body)));
    expectUnreadBody(record);
    expectNoLeak(record);
  });
});

describe("turns that are not a failed interpretation call", () => {
  const generalPlan = frame({ id: "c", choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "prepare_meeting_turn", arguments: JSON.stringify({ kind: "general" }) } }] }, finish_reason: "tool_calls" }] });
  const usage = frame({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } });
  const answer = frame({ id: "c", choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] });

  test("a successful turn records neither field", async () => {
    let calls = 0;
    const record = await turn(agentConfig((async () => ++calls === 1 ? sse(generalPlan, usage, "data: [DONE]\n\n") : sse(answer, usage, "data: [DONE]\n\n")) as typeof fetch));
    expect(record.stream).toBe("done");
    expect(record).not.toHaveProperty("upstream_error");
    expect(record).not.toHaveProperty("upstream_error_param");
  });

  test("a failed turn that is not a meeting turn records neither field", async () => {
    const record = await turn(agentConfig(failing(400, errorBody({ code: "invalid_request", param: "tool_choice", message: SECRET })), { meetingContentRetrievalEnabled: false }));
    expect(record).toMatchObject({ stream: "error", code: "upstream_failed", failure_hop: "http_status", upstream_status: 400 });
    expect(record).not.toHaveProperty("upstream_error");
    expect(record).not.toHaveProperty("upstream_error_param");
  });

  test("a failed synthesis call records its status but neither field", async () => {
    const meeting = { meetingRef: "meeting-a", source: "fireflies", title: "Design", startedAt: "2026-09-01T12:00:00Z", participants: ["Ava", "Ben"], organizerEmail: "ava@example.invalid" };
    const tool = { result: { data: { contractVersion: 2, outcomes: [{
      meetingRef: "meeting-a", source: "fireflies", meeting, state: "read",
      body: { state: "not_requested" }, search: { state: "not_requested", storedFieldsExamined: false, bodyExamined: false, examinedMatches: 0, retainedMatches: 0 },
      evidence: [{ id: "E1", meetingRef: "meeting-a", source: "fireflies", text: "The team approved the cobalt rollout.", truncated: false, kind: "summary" }],
      coverage: { purpose: "summary", overviewPresent: true, actionsPresent: false, bodyAttempted: false, bodyRequired: false, evidenceRetained: 1, omittedEvidenceCount: 0, omissionReasons: [], support: "sufficient" },
    }] } } };
    const meetingPlan = frame({ id: "c", choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "prepare_meeting_turn", arguments: JSON.stringify({ kind: "meeting_content", scope: "selected", purpose: "summary", evidenceRequirement: "overview" }) } }] }, finish_reason: "tool_calls" }] });
    let calls = 0;
    const upstream = (async () => ++calls === 1 ? sse(meetingPlan, usage, "data: [DONE]\n\n")
      : new Response(errorBody({ code: "invalid_request", param: "messages", message: SECRET }), { status: 400 })) as unknown as typeof fetch;
    const record = await turn(agentConfig(upstream, { ...mockMcpChatWiring({ run: async () => ({ status: 200, body: tool as Record<string, unknown> }) }), meetingContentModelAllowed: () => true }));
    expect(calls).toBe(2);
    expect(record).toMatchObject({ stream: "error", code: "upstream_failed", failure_hop: "http_status", upstream_status: 400 });
    expect(record).not.toHaveProperty("upstream_error");
    expect(record).not.toHaveProperty("upstream_error_param");
    expectNoLeak(record);
  });
});

describe("noteRequestRecord validation", () => {
  async function noted(fields: Record<string, unknown>): Promise<RequestEvent> {
    const record = Promise.withResolvers<RequestEvent>();
    const app = express();
    app.use(createRequestContextMiddleware(event => { if (event.event === "tinychat_request") record.resolve(event); }));
    recordMountTemplates(app);
    app.get("/x", (_req, res) => { noteRequestRecord(res, fields as never); res.json({ ok: true }); });
    const listening = Promise.withResolvers<void>();
    const server = app.listen(0, "127.0.0.1", () => listening.resolve());
    await listening.promise;
    try {
      await (await originalFetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/x`)).text();
      return await record.promise;
    } finally {
      const closed = Promise.withResolvers<void>();
      server.close(err => err ? closed.reject(err) : closed.resolve());
      await closed.promise;
    }
  }

  test("a value outside the pattern is dropped, never recorded", async () => {
    for (const value of ["Has Space", "a".repeat(41), "", 5, null, SECRET]) {
      const record = await noted({ stream: "error", code: "upstream_failed", upstreamError: value, upstreamErrorParam: value });
      expect(record).not.toHaveProperty("upstream_error");
      expect(record).not.toHaveProperty("upstream_error_param");
    }
    const kept = await noted({ stream: "error", code: "upstream_failed", upstreamError: "other", upstreamErrorParam: "tool_choice" });
    expect(kept).toMatchObject({ upstream_error: "other", upstream_error_param: "tool_choice" });
  });

  test("neither field is emitted unless the record is an upstream_failed error", async () => {
    for (const fields of [{ stream: "done" }, { stream: "error", code: "turn_timeout" }, { stream: "aborted", code: "upstream_failed" }]) {
      const record = await noted({ ...fields, upstreamError: "invalid_request", upstreamErrorParam: "tool_choice" });
      expect(record).not.toHaveProperty("upstream_error");
      expect(record).not.toHaveProperty("upstream_error_param");
    }
  });
});
