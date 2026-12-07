// TC-4630: a failed meeting interpretation call (`interpretation_timeout` or `upstream_incomplete`) records how the
// provider's stream behaved: `interp_ttfb_ms` (first body chunk), `interp_first_ms` (first content or tool-call frame),
// `interp_rsn_frames` and `interp_rsn_bytes` (reasoning deltas, counted and never kept). A call that is aborted from
// outside still reports what it saw; a provider that sent no byte reports nothing; no other record carries the fields.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import express, { type NextFunction, type Request, type Response } from "express";
import { createAgentChatHandler, type AgentChatConfig } from "../routes/agent-chat.js";
import { mockMcpFromFetch } from "./mcp-test-helpers.js";
import { createRequestContextMiddleware, noteRequestRecord, recordMountTemplates, type RequestEvent } from "../request-context.js";
import { OFFERED_CHAT_MODELS } from "../../../packages/core/src/chatModels.js";
import { interpretationTimingOf, noteInterpretationChunk, noteInterpretationDelta, type InterpretationObserver } from "../transcripts/meeting-turn.js";

const ADDRESS = "0xfa11ca5e00000000000000000000000000000001";
const model = "z-ai/glm-5.2";
const REQUEST_ID = "0b6f2c1e-9d4a-4e7b-8c3f-2a1d5e6f7a8b";
// Multibyte on purpose: "思考" is 6 UTF-8 bytes, "é" 2, "🙂" 4.
const SECRET_A = "SECRET思考é-4630"; // 19 bytes
const SECRET_B = "🙂🙂"; // 8 bytes
const SECRET_C = "abc"; // 3 bytes, sent next to a `reasoning` string that must not be counted twice
const SECRET_D = "ignored-twin";
const REASONING_BYTES = 19 + 8 + 3;
const INTERP_FIELDS = ["interp_ttfb_ms", "interp_first_ms", "interp_rsn_frames", "interp_rsn_bytes"] as const;
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const delta = (d: Record<string, unknown>, finish?: string) => frame({ choices: [{ delta: d, ...(finish ? { finish_reason: finish } : {}) }] });
const toolCall = (args: unknown) => delta({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "prepare_meeting_turn", arguments: JSON.stringify(args) } }] });
const encoder = new TextEncoder();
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

/** An SSE body that delivers each `[delayMs, text]` step after its delay (cumulative), then ends when `end` is set, else stalls until cancelled. */
function body(steps: Array<[number, string]>, end = false): Response {
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let at = 0;
      for (const [wait, text] of steps) { at += wait; timers.push(setTimeout(() => controller.enqueue(encoder.encode(text)), at)); }
      if (end) timers.push(setTimeout(() => controller.close(), at + 1));
    },
    cancel() { for (const timer of timers) clearTimeout(timer); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

/** A provider whose n-th interpretation request is answered by `replies[n]`; every other request fails the test. */
function provider(...replies: Array<() => Response>): typeof fetch {
  let n = 0;
  return (async (input: unknown) => {
    if (!String(input).endsWith("/chat/completions")) throw new Error(`Unexpected request ${String(input)}`);
    const reply = replies[n++];
    if (!reply) throw new Error("unexpected extra provider request");
    return reply();
  }) as typeof fetch;
}

function agentConfig(fetchImpl: typeof fetch, over: Partial<AgentChatConfig> = {}): AgentChatConfig {
  return {
    agentId: "92361e74-91ed-43a2-9656-5cc37ff3a07a", entityIdFor: () => "8ed637c2-9747-4d8e-a36f-803e1c24bc10",
    // The interpretation step gets a fifth of the turn: 300 ms.
    streamPolicy: { heartbeatMs: 1000, turnTimeoutMs: 1500, drainGraceMs: 100 },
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

const expectNoInterp = (record: RequestEvent) => { for (const key of INTERP_FIELDS) expect(record).not.toHaveProperty(key); };
const expectNoReasoningText = (record: RequestEvent) => {
  const text = JSON.stringify(record) + logged.join("\n");
  for (const secret of [SECRET_A, SECRET_B, SECRET_C, SECRET_D, "SECRET"]) expect(text).not.toContain(secret);
};
/** Reasoning frames in every shape a provider sends, plus frames that must not count. */
const reasoningFrames: Array<[number, string]> = [
  [40, delta({ role: "assistant", content: "" })],
  [0, delta({ reasoning_content: SECRET_A })],
  [0, delta({ reasoning_content: "" })],
  [0, delta({ reasoning: SECRET_B })],
  [0, delta({ reasoning_content: SECRET_C, reasoning: SECRET_D })],
  [0, delta({ reasoning_content: 7, reasoning: null })],
];

describe("stream timing on a failed interpretation call", () => {
  test("a timeout with a stalled body, no byte at all, records none of the fields", async () => {
    const record = await turn(agentConfig(provider(() => body([]))));
    expect(record).toMatchObject({ stream: "error", code: "interpretation_timeout", failure_cause: "ours" });
    expect(record.interpretation_ms).toBeGreaterThanOrEqual(250);
    expectNoInterp(record);
  });

  test("a timeout after reasoning-only frames records the time to first byte and the exact reasoning totals, never the text", async () => {
    const record = await turn(agentConfig(provider(() => body(reasoningFrames))));
    expect(record).toMatchObject({ stream: "error", code: "interpretation_timeout", failure_cause: "ours", interp_rsn_frames: 3, interp_rsn_bytes: REASONING_BYTES });
    expect(record.interp_ttfb_ms).toBeGreaterThanOrEqual(35);
    expect(record.interp_ttfb_ms).toBeLessThan(300);
    expect(record).not.toHaveProperty("interp_first_ms");
    expectNoReasoningText(record);
  });

  test("the first content or tool-call frame sets interp_first_ms; an empty content frame does not", async () => {
    const content = await turn(agentConfig(provider(() => body([[30, delta({ role: "assistant", content: "" })], [0, delta({ reasoning_content: SECRET_C })], [60, delta({ content: "x" })]]))));
    expect(content).toMatchObject({ code: "interpretation_timeout", interp_rsn_frames: 1, interp_rsn_bytes: 3 });
    expect(content.interp_ttfb_ms).toBeGreaterThanOrEqual(25);
    expect(content.interp_first_ms).toBeGreaterThanOrEqual((content.interp_ttfb_ms as number) + 50);
    expect(content.interp_first_ms).toBeLessThan(300);

    const partialCall = await turn(agentConfig(provider(() => body([[30, delta({ reasoning: SECRET_C })], [60, delta({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "prepare_meeting_turn", arguments: "{" } }] })]]))));
    expect(partialCall).toMatchObject({ code: "interpretation_timeout", interp_rsn_frames: 1, interp_rsn_bytes: 3 });
    expect(partialCall.interp_first_ms).toBeGreaterThanOrEqual((partialCall.interp_ttfb_ms as number) + 50);
  });

  test("a body byte with no reasoning records zero reasoning rather than omitting it", async () => {
    const record = await turn(agentConfig(provider(() => body([[20, ": keep-alive\n\n"]]))));
    expect(record).toMatchObject({ code: "interpretation_timeout", interp_rsn_frames: 0, interp_rsn_bytes: 0 });
    expect(record.interp_ttfb_ms).toBeGreaterThanOrEqual(15);
    expect(record).not.toHaveProperty("interp_first_ms");
  });

  test("a length stop (upstream_incomplete) records the fields", async () => {
    const record = await turn(agentConfig(provider(() => body([...reasoningFrames, [0, delta({}, "length")], [0, "data: [DONE]\n\n"]], true))));
    expect(record).toMatchObject({ stream: "error", code: "upstream_incomplete", failure_cause: "model", interp_rsn_frames: 3, interp_rsn_bytes: REASONING_BYTES });
    expect(record.interp_ttfb_ms).toBeGreaterThanOrEqual(35);
    expect(record).not.toHaveProperty("interp_first_ms");
    expectNoReasoningText(record);
  });

  test("a stream cut before its terminal (upstream_incomplete) records the fields, including the first content frame", async () => {
    const record = await turn(agentConfig(provider(() => body([[20, delta({ reasoning_content: SECRET_C })], [20, delta({ content: "x" })]], true))));
    expect(record).toMatchObject({ stream: "error", code: "upstream_incomplete", interp_rsn_frames: 1, interp_rsn_bytes: 3 });
    expect(record.interp_first_ms).toBeGreaterThanOrEqual(35);
  });

  test("an upstream_failed record carries none, whether the status or a mid-stream error frame failed it", async () => {
    const status = await turn(agentConfig(provider(() => new Response(JSON.stringify({ error: { code: "invalid_request", message: SECRET_A } }), { status: 400 }))));
    expect(status).toMatchObject({ code: "upstream_failed", failure_hop: "http_status", upstream_status: 400 });
    expectNoInterp(status);

    const midStream = await turn(agentConfig(provider(() => body([...reasoningFrames, [0, frame({ error: { message: SECRET_A } })]], true))));
    expect(midStream).toMatchObject({ stream: "error", code: "upstream_failed", failure_hop: "stream_error_frame" });
    expectNoInterp(midStream);
    expectNoReasoningText(midStream);
  });

  test("a successful turn carries none, even when the model reasoned", async () => {
    const record = await turn(agentConfig(provider(() => body([...reasoningFrames, [0, toolCall({ kind: "clarify", question: "Which meeting?" })], [0, delta({}, "tool_calls")], [0, "data: [DONE]\n\n"]], true))));
    expect(record).toMatchObject({ stream: "done" });
    expect(record).not.toHaveProperty("code");
    expectNoInterp(record);
    expectNoReasoningText(record);
  });

  test("after a correction round the last attempt's readings are reported, not the first attempt's", async () => {
    // First attempt: reasoning, then an invalid plan that completes. Second attempt: a stall after one reasoning frame.
    const first = () => body([...reasoningFrames, [0, toolCall({}), ], [0, delta({}, "tool_calls")], [0, "data: [DONE]\n\n"]], true);
    const withByte = await turn(agentConfig(provider(first, () => body([[20, delta({ reasoning_content: SECRET_C })]]))));
    expect(withByte).toMatchObject({ code: "interpretation_timeout", interp_rsn_frames: 1, interp_rsn_bytes: 3 });
    expect(withByte).not.toHaveProperty("interp_first_ms");

    // Second attempt sends no byte: the first attempt's numbers must not leak into the record.
    const silent = await turn(agentConfig(provider(first, () => body([]))));
    expect(silent).toMatchObject({ code: "interpretation_timeout" });
    expectNoInterp(silent);
    expectNoReasoningText(withByte);
  });
});

describe("the observer", () => {
  test("holds counters and timestamps only, never the stream text", () => {
    const observer: InterpretationObserver = { startedAt: Date.now() };
    noteInterpretationChunk(observer);
    noteInterpretationDelta(observer, { reasoning_content: SECRET_A, content: "", tool_calls: [] });
    noteInterpretationDelta(observer, { reasoning: SECRET_B });
    expect(observer.rsnFrames).toBe(2);
    expect(observer.rsnBytes).toBe(27);
    expect(JSON.stringify(observer)).not.toContain("SECRET");
    for (const value of Object.values(observer)) expect(typeof value).toBe("number");
  });

  test("nothing is recorded before the first chunk or without a start time", () => {
    const early: InterpretationObserver = { startedAt: Date.now() };
    noteInterpretationDelta(early, { reasoning_content: SECRET_A, content: "x" });
    expect(early).toEqual({ startedAt: early.startedAt });
    expect(interpretationTimingOf(early)).toBeUndefined();
    const unstarted: InterpretationObserver = {};
    noteInterpretationChunk(unstarted);
    expect(interpretationTimingOf(unstarted)).toBeUndefined();
  });

  test("readings are clamped to the record's bounds; a non-finite reading is dropped", () => {
    expect(interpretationTimingOf({ ttfbMs: 9e9, firstMs: -5, rsnFrames: 2_000_000, rsnBytes: 1e12 })).toEqual({ ttfbMs: 600_000, firstMs: 0, rsnFrames: 1_000_000, rsnBytes: 100_000_000 });
    expect(interpretationTimingOf({ ttfbMs: Number.NaN })).toBeUndefined();
    expect(interpretationTimingOf({ ttfbMs: 10, firstMs: Number.POSITIVE_INFINITY, rsnFrames: 0, rsnBytes: 0 })).toEqual({ ttfbMs: 10, rsnFrames: 0, rsnBytes: 0 });
  });
});

/** Emits one request record whose notes are set by `note`. */
async function recordWith(note: (res: object) => void, status = 200): Promise<RequestEvent> {
  const record = Promise.withResolvers<RequestEvent>();
  const app = express();
  app.use(createRequestContextMiddleware(event => { if (event.event === "tinychat_request") record.resolve(event); }));
  recordMountTemplates(app);
  app.post("/api/agent/chat", (_req: Request, res: Response) => { note(res); res.status(status).end(); });
  const listening = Promise.withResolvers<void>();
  const server = app.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  try {
    const { port } = server.address() as { port: number };
    await (await originalFetch(`http://127.0.0.1:${port}/api/agent/chat`, { method: "POST" })).text();
    return await record.promise;
  } finally {
    const closed = Promise.withResolvers<void>();
    server.close(err => err ? closed.reject(err) : closed.resolve());
    await closed.promise;
  }
}
const all = { interpTtfbMs: 1500, interpFirstMs: 2500, interpRsnFrames: 12, interpRsnBytes: 345 };

describe("the request record gate", () => {
  test("only interpretation_timeout and upstream_incomplete error records carry the fields", async () => {
    for (const code of ["interpretation_timeout", "upstream_incomplete"]) {
      const record = await recordWith(res => noteRequestRecord(res, { stream: "error", code, failureCause: "ours", ...all }));
      expect(record).toMatchObject({ interp_ttfb_ms: 1500, interp_first_ms: 2500, interp_rsn_frames: 12, interp_rsn_bytes: 345 });
    }
    for (const note of [
      { stream: "error" as const, code: "upstream_failed" }, { stream: "error" as const, code: "interpretation_failed" }, { stream: "error" as const, code: "turn_timeout" },
      { stream: "done" as const }, { stream: "aborted" as const, code: "interpretation_timeout" },
    ]) expectNoInterp(await recordWith(res => noteRequestRecord(res, { ...note, ...all })));
  });

  test("an out-of-range or non-integer value is omitted; the bounds themselves are accepted", async () => {
    const bad = await recordWith(res => noteRequestRecord(res, { stream: "error", code: "interpretation_timeout", interpTtfbMs: 600_001, interpFirstMs: -1, interpRsnFrames: 1_000_001, interpRsnBytes: 100_000_001 }));
    expectNoInterp(bad);
    const fractional = await recordWith(res => noteRequestRecord(res, { stream: "error", code: "interpretation_timeout", interpTtfbMs: 1.5, interpFirstMs: Number.NaN, interpRsnFrames: 0.1, interpRsnBytes: Number.POSITIVE_INFINITY }));
    expectNoInterp(fractional);
    const edge = await recordWith(res => noteRequestRecord(res, { stream: "error", code: "upstream_incomplete", interpTtfbMs: 600_000, interpFirstMs: 0, interpRsnFrames: 1_000_000, interpRsnBytes: 100_000_000 }));
    expect(edge).toMatchObject({ interp_ttfb_ms: 600_000, interp_first_ms: 0, interp_rsn_frames: 1_000_000, interp_rsn_bytes: 100_000_000 });
  });
});

describe("worst-case record size on the two paths that carry the fields", () => {
  /** The record the shipper allowlist rebuilds from a backend record: its keys and key names, with `route` renamed. Level `error` and status 599 are the widest. */
  const shipped = (record: RequestEvent) => {
    const { request_id_replaced: _replaced, correlation_id: _correlation, route, ...rest } = record as RequestEvent & { event: "tinychat_request" };
    return { svc: "backend", level: "error", ts: "2026-12-07T12:20:55.123Z", ...rest, route_template: route, request_id: REQUEST_ID, duration_ms: 86399999.9, status: 599, account_hash: "a".repeat(64) };
  };
  const worst = (code: string, failureCause: "model" | "ours", modelId: string) => recordWith(res => noteRequestRecord(res, {
    stream: "error", code, failureCause, model: modelId, interpretationMs: 600_000, credits: 1000,
    interpTtfbMs: 600_000, interpFirstMs: 600_000, interpRsnFrames: 1_000_000, interpRsnBytes: 100_000_000,
  }), 599);
  // Two bytes reserve framing, as in request-record.test.ts.
  const encoded = (row: object) => Buffer.byteLength(JSON.stringify(row)) + 2;

  test("every offered model id, with all four fields at full width, fits the 576-byte request envelope on both paths", async () => {
    expect(OFFERED_CHAT_MODELS.length).toBeGreaterThan(0);
    for (const { id } of OFFERED_CHAT_MODELS) {
      for (const [code, cause] of [["interpretation_timeout", "ours"], ["upstream_incomplete", "model"]] as const) {
        const record = await worst(code, cause, id);
        expect(record).toMatchObject({ code, model: id, interp_ttfb_ms: 600_000, interp_first_ms: 600_000, interp_rsn_frames: 1_000_000, interp_rsn_bytes: 100_000_000 });
        expect(encoded(shipped(record)), `${code} ${id}`).toBeLessThanOrEqual(576);
      }
    }
  });
});
