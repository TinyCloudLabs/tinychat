// TC-4558: the gateway's provider router. Each adapter's upstream request, its answer normalised to the OpenAI
// chat-completions contract (streamed and not), loopback-only local models, the env that picks a provider, and the
// gateway end to end on a BYO and a local provider.
import { describe, expect, test } from "bun:test";
import { gatewayConfig, inferenceModel, inferenceProvider, PINNED_UPSTREAM, supervisorConfig, type GatewayConfig } from "../config";
import { chatBody, Gateway, type UpstreamFetch } from "../gateway";
import { createProvider, isLoopbackHost, loopbackBaseUrl, PROVIDER_KINDS, providerNeedsKey } from "../providers";
import { ANTHROPIC_VERSION, anthropicBody } from "../providers/anthropic";
import { ollamaBody } from "../providers/ollama";

const MODEL = "m-1";
const encoder = new TextEncoder();

/** The gateway's own rebuilt body, as every provider receives it. */
function rebuilt(input: Record<string, unknown> = {}): Record<string, unknown> {
  const body = chatBody({ model: MODEL, messages: [{ role: "user", content: "hi" }], ...input }, { models: [MODEL], maxTokens: 100 });
  if (!body) throw new Error("chatBody refused the test input");
  return body;
}

const TOOL_CHAT = {
  stream: true,
  messages: [
    { role: "system", content: "Be brief." },
    { role: "user", content: [{ type: "text", text: "weather?" }] },
    { role: "assistant", content: null, tool_calls: [{ id: "call_a", type: "function", function: { name: "weather", arguments: '{"city":"Oslo"}' } }] },
    { role: "tool", tool_call_id: "call_a", content: "rain" },
    { role: "user", content: "and tomorrow?" },
  ],
  tools: [{ type: "function", function: { name: "weather", description: "Weather now", parameters: { type: "object", properties: { city: { type: "string" } } } } }],
  tool_choice: "required",
  temperature: 1.4,
  stop: "END",
};

/** A body delivered in awkward pieces, so line splitting across chunks is exercised. */
function chunked(text: string, size = 7): Response {
  const bytes = encoder.encode(text);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < bytes.length; at += size) controller.enqueue(bytes.slice(at, at + size));
      controller.close();
    },
  });
  return new Response(stream, { status: 200 });
}

/** The OpenAI SSE `data:` payloads of a normalised stream, `[DONE]` kept as a string. */
async function events(response: Response): Promise<any[]> {
  const text = await response.text();
  return text.split("\n").filter(line => line.startsWith("data: ")).map(line => {
    const data = line.slice("data: ".length);
    return data === "[DONE]" ? data : JSON.parse(data);
  });
}

const sse = (items: unknown[]) => items.map(item => `event: x\ndata: ${JSON.stringify(item)}\n\n`).join("");

describe("provider kinds", () => {
  test("TinyCloud's hosted provider stays the default and the BYO ones need a key; local ones do not", () => {
    expect(PROVIDER_KINDS[0]).toBe("tinycloud-hosted");
    expect(PROVIDER_KINDS.filter(providerNeedsKey)).toEqual(["tinycloud-hosted", "anthropic", "google-gemini", "openai", "openrouter"]);
    for (const kind of ["anthropic", "openai", "google-gemini", "openrouter"] as const) {
      expect(() => createProvider({ kind, upstream: PINNED_UPSTREAM, apiKey: "" })).toThrow("needs an API key");
    }
  });

  test("each provider names its privacy regime, and only the hosted one is attested", () => {
    const regimes = PROVIDER_KINDS.map(kind => {
      const provider = createProvider({ kind, upstream: PINNED_UPSTREAM, apiKey: "k" });
      return [kind, provider.regime, provider.attested];
    });
    expect(regimes).toEqual([
      ["tinycloud-hosted", "tee", true],
      ["anthropic", "byo-cloud", false],
      ["google-gemini", "byo-cloud", false],
      ["openai", "byo-cloud", false],
      ["openrouter", "byo-cloud", false],
      ["local-ollama", "local", false],
      ["local-openai-compat", "local", false],
    ]);
  });
});

describe("tinycloud-hosted", () => {
  const provider = createProvider({ kind: "tinycloud-hosted", upstream: PINNED_UPSTREAM, apiKey: "redpill-key" });

  test("calls the pinned upstream exactly as before: same URL, key, body and routing block", () => {
    const body = rebuilt({ stream: true });
    const request = provider.chatRequest(body);
    expect(request).toEqual({
      url: `${PINNED_UPSTREAM}/v1/chat/completions`,
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer redpill-key" },
      body: JSON.stringify(body),
    });
    expect(JSON.parse(request.body!).provider).toEqual({ aci_verified: true, allow_fallbacks: false });
    expect(provider.modelsRequest().url).toBe(`${PINNED_UPSTREAM}/v1/models`);
  });

  test("passes the upstream's answer through untouched, errors included", () => {
    const ok = new Response("data: x\n\n");
    const refused = new Response("{}", { status: 500 });
    expect(provider.chatResponse(ok, true, MODEL)).toBe(ok);
    expect(provider.chatResponse(refused, false, MODEL)).toBe(refused);
  });
});

describe("openai, openrouter and google-gemini", () => {
  test("openai: pinned origin, bearer key, no TinyCloud routing block, max_completion_tokens", () => {
    const request = createProvider({ kind: "openai", upstream: PINNED_UPSTREAM, apiKey: "sk-owner" }).chatRequest(rebuilt({ stream: true }));
    expect(request.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(request.headers.authorization).toBe("Bearer sk-owner");
    const body = JSON.parse(request.body!);
    expect(body.provider).toBeUndefined();
    expect(body.max_tokens).toBeUndefined();
    expect(body.max_completion_tokens).toBe(100);
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  test("openrouter: pinned origin, max_tokens kept, no TinyCloud routing block", () => {
    const request = createProvider({ kind: "openrouter", upstream: PINNED_UPSTREAM, apiKey: "or-key" }).chatRequest(rebuilt());
    expect(request.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    const body = JSON.parse(request.body!);
    expect(body.max_tokens).toBe(100);
    expect(body.provider).toBeUndefined();
  });

  test("google-gemini: its OpenAI-compatible endpoint, and `models/` dropped from listed ids", () => {
    const provider = createProvider({ kind: "google-gemini", upstream: PINNED_UPSTREAM, apiKey: "g-key" });
    const request = provider.chatRequest(rebuilt(TOOL_CHAT));
    expect(request.url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    expect(request.headers.authorization).toBe("Bearer g-key");
    expect(JSON.parse(request.body!).tools[0].function.name).toBe("weather");
    expect(provider.modelsRequest().url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/models");
    expect(provider.modelEntries({ data: [{ id: "models/gemini-x", object: "model" }, { id: 3 }] })).toEqual([{ id: "gemini-x", object: "model" }]);
  });

  test("vendor errors come back as a plain { error: { message } }", async () => {
    const provider = createProvider({ kind: "openai", upstream: PINNED_UPSTREAM, apiKey: "k" });
    const upstream = Response.json({ error: { message: "Incorrect API key", code: "invalid_api_key", param: null } }, { status: 401 });
    const response = provider.chatResponse(upstream, true, MODEL);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: { message: "Incorrect API key" } });
  });
});

describe("anthropic", () => {
  const provider = createProvider({ kind: "anthropic", upstream: PINNED_UPSTREAM, apiKey: "sk-ant" });

  test("the Messages API request: system lifted, tool calls and results as blocks, same-role turns merged", () => {
    const request = provider.chatRequest(rebuilt(TOOL_CHAT));
    expect(request.url).toBe("https://api.anthropic.com/v1/messages");
    expect(request.headers).toEqual({ "content-type": "application/json", "x-api-key": "sk-ant", "anthropic-version": ANTHROPIC_VERSION });
    expect(request.headers.authorization).toBeUndefined();
    expect(JSON.parse(request.body!)).toEqual({
      model: MODEL,
      max_tokens: 100,
      system: "Be brief.",
      stream: true,
      temperature: 1,
      stop_sequences: ["END"],
      messages: [
        { role: "user", content: [{ type: "text", text: "weather?" }] },
        { role: "assistant", content: [{ type: "tool_use", id: "call_a", name: "weather", input: { city: "Oslo" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call_a", content: "rain" }, { type: "text", text: "and tomorrow?" }] },
      ],
      tools: [{ name: "weather", description: "Weather now", input_schema: { type: "object", properties: { city: { type: "string" } } } }],
      tool_choice: { type: "any" },
    });
  });

  test("tool_choice maps auto, none and a named function", () => {
    expect(anthropicBody(rebuilt({ tool_choice: "auto" })).tool_choice).toEqual({ type: "auto" });
    expect(anthropicBody(rebuilt({ tool_choice: "none" })).tool_choice).toEqual({ type: "none" });
    expect(anthropicBody(rebuilt({ tool_choice: { type: "function", function: { name: "weather" } } })).tool_choice)
      .toEqual({ type: "tool", name: "weather" });
  });

  test("streamed SSE becomes OpenAI chunks: text, a tool call in pieces, finish reason, usage, [DONE]", async () => {
    const upstream = chunked(sse([
      { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 12, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "ping" },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Let me check" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "weather", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"city":' } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"Oslo"}' } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 30 } },
      { type: "message_stop" },
    ]));
    const response = provider.chatResponse(upstream, true, MODEL);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const out = await events(response);
    expect(out.at(-1)).toBe("[DONE]");
    const chunks = out.slice(0, -1);
    expect(chunks.every(chunk => chunk.object === "chat.completion.chunk" && chunk.id === "msg_1" && chunk.model === MODEL)).toBe(true);
    expect(chunks[0].choices[0].delta).toEqual({ role: "assistant", content: "" });
    expect(chunks[1].choices[0].delta).toEqual({ content: "Let me check" });
    expect(chunks[2].choices[0].delta.tool_calls).toEqual([{ index: 0, id: "toolu_1", type: "function", function: { name: "weather", arguments: "" } }]);
    const args = chunks.flatMap(chunk => chunk.choices[0]?.delta.tool_calls?.map((call: any) => call.function.arguments) ?? []).join("");
    expect(JSON.parse(args)).toEqual({ city: "Oslo" });
    expect(chunks.at(-2)!.choices[0].finish_reason).toBe("tool_calls");
    expect(chunks.at(-1)).toMatchObject({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 30, total_tokens: 42 } });
  });

  test("an error event mid-stream ends the stream with an error and [DONE]", async () => {
    const upstream = chunked(sse([
      { type: "message_start", message: { id: "msg_2", usage: { input_tokens: 1 } } },
      { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "late" } },
    ]));
    const out = await events(provider.chatResponse(upstream, true, MODEL));
    expect(out.slice(-2)).toEqual([{ error: { message: "Overloaded" } }, "[DONE]"]);
    expect(JSON.stringify(out)).not.toContain("late");
  });

  test("a non-streamed answer becomes one chat.completion with tool calls and usage", async () => {
    const upstream = Response.json({
      id: "msg_3",
      content: [{ type: "text", text: "Checking." }, { type: "tool_use", id: "toolu_2", name: "weather", input: { city: "Oslo" } }],
      stop_reason: "tool_use",
      usage: { input_tokens: 5, output_tokens: 7 },
    });
    const body = await provider.chatResponse(upstream, false, MODEL).json() as Record<string, any>;
    expect(body).toMatchObject({
      id: "msg_3",
      object: "chat.completion",
      model: MODEL,
      choices: [{
        index: 0,
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: "Checking.",
          tool_calls: [{ id: "toolu_2", type: "function", function: { name: "weather", arguments: '{"city":"Oslo"}' } }],
        },
      }],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    });
  });

  test("lists models from /v1/models with the same key headers", () => {
    expect(provider.modelsRequest()).toMatchObject({ url: "https://api.anthropic.com/v1/models", method: "GET" });
    expect(provider.modelEntries({ data: [{ id: "claude-x", display_name: "X" }] })).toEqual([{ id: "claude-x", object: "model" }]);
    expect(provider.modelEntries({ nope: true })).toBeNull();
  });
});

describe("loopback-only local models", () => {
  test("only 127.0.0.0/8 and [::1] count as loopback", () => {
    for (const host of ["127.0.0.1", "127.1.2.3", "[::1]"]) expect(isLoopbackHost(host)).toBe(true);
    for (const host of ["localhost", "0.0.0.0", "10.0.0.1", "192.168.1.5", "127.0.0.1.nip.io", "[::]", "[::ffff:127.0.0.1]", "example.com", "128.0.0.1"]) {
      expect(isLoopbackHost(host)).toBe(false);
    }
  });

  test("a non-loopback, credentialed or query-carrying base URL is refused for both local kinds", () => {
    const refused = [
      "http://localhost:11434",
      "http://192.168.1.20:11434",
      "https://api.openai.com/v1",
      "http://127.0.0.1.nip.io:11434",
      "http://user:pw@127.0.0.1:11434",
      "http://127.0.0.1:11434/?key=x",
      "file:///etc/passwd",
      "not a url",
    ];
    for (const baseUrl of refused) {
      expect(loopbackBaseUrl(baseUrl)).toBeInstanceOf(Error);
      for (const kind of ["local-ollama", "local-openai-compat"] as const) {
        expect(() => createProvider({ kind, upstream: PINNED_UPSTREAM, baseUrl, apiKey: "" })).toThrow();
      }
    }
    expect(loopbackBaseUrl("http://127.0.0.1:1234/v1/")).toBe("http://127.0.0.1:1234/v1");
    expect(loopbackBaseUrl("http://[::1]:8080")).toBe("http://[::1]:8080");
  });

  test("local-openai-compat: loopback /v1/chat/completions, no key needed, no TinyCloud routing block", () => {
    const provider = createProvider({ kind: "local-openai-compat", upstream: PINNED_UPSTREAM, baseUrl: "http://127.0.0.1:1234", apiKey: "" });
    const request = provider.chatRequest(rebuilt({ stream: true }));
    expect(request.url).toBe("http://127.0.0.1:1234/v1/chat/completions");
    expect(request.headers.authorization).toBeUndefined();
    expect(JSON.parse(request.body!).provider).toBeUndefined();
    expect(provider.modelsRequest().url).toBe("http://127.0.0.1:1234/v1/models");
    expect(createProvider({ kind: "local-openai-compat", upstream: PINNED_UPSTREAM, apiKey: "" }).modelsRequest().url)
      .toBe("http://127.0.0.1:8080/v1/models");
  });

  test("local-openai-compat streams pass through as OpenAI SSE", async () => {
    const provider = createProvider({ kind: "local-openai-compat", upstream: PINNED_UPSTREAM, apiKey: "" });
    const text = 'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
    expect(await provider.chatResponse(new Response(text), true, MODEL).text()).toBe(text);
  });

  test("local-ollama: native /api/chat on 127.0.0.1:11434 by default, tool calls as objects, options mapped", () => {
    const provider = createProvider({ kind: "local-ollama", upstream: PINNED_UPSTREAM, apiKey: "" });
    const request = provider.chatRequest(rebuilt(TOOL_CHAT));
    expect(request.url).toBe("http://127.0.0.1:11434/api/chat");
    expect(request.headers).toEqual({ "content-type": "application/json" });
    const body = JSON.parse(request.body!);
    expect(body.stream).toBe(true);
    expect(body.options).toEqual({ num_predict: 100, temperature: 1.4, stop: ["END"] });
    expect(body.messages[2]).toEqual({ role: "assistant", content: "", tool_calls: [{ function: { name: "weather", arguments: { city: "Oslo" } } }] });
    expect(body.messages[3]).toEqual({ role: "tool", content: "rain", tool_name: "weather" });
    expect(body.tools[0].function.name).toBe("weather");
    expect(ollamaBody(rebuilt({ ...TOOL_CHAT, tool_choice: "none" })).tools).toBeUndefined();
    expect(provider.modelsRequest().url).toBe("http://127.0.0.1:11434/api/tags");
    expect(provider.modelEntries({ models: [{ name: "qwen3:8b" }, { nope: 1 }] })).toEqual([{ id: "qwen3:8b", object: "model" }]);
  });

  test("local-ollama: JSON lines become OpenAI SSE chunks with a tool call, finish reason, usage and [DONE]", async () => {
    const provider = createProvider({ kind: "local-ollama", upstream: PINNED_UPSTREAM, apiKey: "" });
    const lines = [
      { message: { role: "assistant", content: "Hel" }, done: false },
      { message: { role: "assistant", content: "lo" }, done: false },
      { message: { role: "assistant", content: "", tool_calls: [{ function: { name: "weather", arguments: { city: "Oslo" } } }] }, done: false },
      { message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 9, eval_count: 4 },
    ].map(line => JSON.stringify(line)).join("\n");
    const out = await events(provider.chatResponse(chunked(lines, 5), true, MODEL));
    expect(out.at(-1)).toBe("[DONE]");
    expect(out[0].choices[0].delta).toEqual({ role: "assistant", content: "Hel" });
    expect(out[1].choices[0].delta).toEqual({ content: "lo" });
    expect(out[2].choices[0].delta.tool_calls).toEqual([{ index: 0, id: "call_0", type: "function", function: { name: "weather", arguments: '{"city":"Oslo"}' } }]);
    expect(out[3].choices[0].finish_reason).toBe("tool_calls");
    expect(out[4]).toMatchObject({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 } });
  });

  test("local-ollama: an error line ends the stream; a refused request becomes { error }", async () => {
    const provider = createProvider({ kind: "local-ollama", upstream: PINNED_UPSTREAM, apiKey: "" });
    const out = await events(provider.chatResponse(chunked('{"error":"model not found"}\n'), true, MODEL));
    expect(out).toEqual([{ error: { message: "model not found" } }, "[DONE]"]);
    const refused = provider.chatResponse(Response.json({ error: "no such model" }, { status: 404 }), false, MODEL);
    expect(refused.status).toBe(404);
    expect(await refused.json()).toEqual({ error: { message: "no such model" } });
  });

  test("local-ollama: a non-streamed answer becomes one chat.completion", async () => {
    const provider = createProvider({ kind: "local-ollama", upstream: PINNED_UPSTREAM, apiKey: "" });
    const upstream = Response.json({ message: { role: "assistant", content: "pong" }, done: true, done_reason: "length", prompt_eval_count: 3, eval_count: 2 });
    expect(await provider.chatResponse(upstream, false, MODEL).json()).toMatchObject({
      object: "chat.completion",
      choices: [{ message: { role: "assistant", content: "pong" }, finish_reason: "length" }],
      usage: { total_tokens: 5 },
    });
  });
});

describe("config", () => {
  const base = { REDPILL_API_KEY: "redpill", BOTS_SERVICE_SECRET: "s".repeat(64) };

  test("unset, the gateway uses TinyCloud's hosted upstream with the RedPill key, as before", () => {
    const cfg = gatewayConfig(base);
    expect(cfg.inference).toEqual({ kind: "tinycloud-hosted" });
    expect(cfg.modelKey).toBe("redpill");
    expect(cfg.upstream).toBe(PINNED_UPSTREAM);
    expect(cfg.models).toEqual(["z-ai/glm-5.2"]);
    expect(inferenceProvider({})).toBe("tinycloud-hosted");
  });

  test("a BYO provider takes the owner's key from BOTS_INFERENCE_API_KEY and needs a named model", () => {
    const env = { BOTS_INFERENCE_PROVIDER: "anthropic", BOTS_INFERENCE_API_KEY: "sk-ant", BOTS_MODEL: "claude-x" };
    const cfg = gatewayConfig(env);
    expect(cfg).toMatchObject({ modelKey: "sk-ant", inference: { kind: "anthropic" }, models: ["claude-x"] });
    expect(() => gatewayConfig({ BOTS_INFERENCE_PROVIDER: "anthropic", BOTS_MODEL: "claude-x" })).toThrow("BOTS_INFERENCE_API_KEY is not set");
    expect(() => inferenceModel({ BOTS_INFERENCE_PROVIDER: "openai" })).toThrow("BOTS_MODEL must name a model for openai");
    expect(supervisorConfig({ ...base, ...env }).model).toBe("claude-x");
  });

  test("a local provider needs no key and refuses a non-loopback base URL at start", () => {
    const cfg = gatewayConfig({ BOTS_INFERENCE_PROVIDER: "local-ollama", BOTS_MODEL: "qwen3:8b", BOTS_INFERENCE_BASE_URL: "http://127.0.0.1:11434" });
    expect(cfg).toMatchObject({ modelKey: "", inference: { kind: "local-ollama", baseUrl: "http://127.0.0.1:11434" } });
    expect(() => gatewayConfig({ BOTS_INFERENCE_PROVIDER: "local-ollama", BOTS_MODEL: "q", BOTS_INFERENCE_BASE_URL: "http://10.0.0.2:11434" }))
      .toThrow("127.0.0.1 or [::1]");
  });

  test("an unknown provider, or a base URL for a cloud provider, is refused", () => {
    expect(() => inferenceProvider({ BOTS_INFERENCE_PROVIDER: "custom-tee" })).toThrow("BOTS_INFERENCE_PROVIDER must be one of");
    expect(() => gatewayConfig({ BOTS_INFERENCE_PROVIDER: "openai", BOTS_INFERENCE_API_KEY: "k", BOTS_MODEL: "m", BOTS_INFERENCE_BASE_URL: "http://127.0.0.1:1" }))
      .toThrow("BOTS_INFERENCE_BASE_URL applies only");
  });
});

describe("gateway with another provider", () => {
  const BOT = "a".repeat(64);
  const TOKEN = "1".repeat(64);
  const cfg = (inference: GatewayConfig["inference"], modelKey: string): GatewayConfig => ({
    egressRoot: "/egress", modelKey, upstream: PINNED_UPSTREAM, inference, models: [MODEL], maxTokens: 100, botDailyTokens: 10_000,
    globalDailyTokens: 10_000, maxBodyBytes: 4096, maxResponseBytes: 1024 * 1024, connectTimeoutMs: 1000, totalTimeoutMs: 5000,
    bodyTimeoutMs: 30_000, budgetFile: "/unused",
  });
  const chat = (body: unknown) => new Request("http://localhost/v1/chat/completions", {
    method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });

  function setup(config: GatewayConfig, respond: (url: string) => Response) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const verified: string[] = [];
    const fetchImpl: UpstreamFetch = async (url, init) => {
      calls.push({ url, init });
      return respond(url);
    };
    const gateway = new Gateway(config, {
      fetch: fetchImpl,
      verifiedFetch: async (_bot, url) => {
        verified.push(url);
        return new Response("{}", { status: 500 });
      },
      now: () => Date.parse("2026-12-06T12:00:00Z"),
      store: { load: () => undefined, save: () => {} },
    });
    gateway.setToken(BOT, TOKEN);
    return { gateway, calls, verified };
  }

  test("anthropic: the sandbox sends and receives OpenAI chat, the owner's key stays in the gateway, usage is settled", async () => {
    const { gateway, calls, verified } = setup(cfg({ kind: "anthropic" }, "sk-ant"), () => new Response(sse([
      { type: "message_start", message: { id: "m", usage: { input_tokens: 20 } } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "pong" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ])));
    const response = await gateway.handle(BOT, chat({ model: MODEL, stream: true, messages: [{ role: "user", content: "ping" }] }));
    expect(response.status).toBe(200);
    const out = await events(response);
    expect(out.some(chunk => chunk !== "[DONE]" && chunk.choices[0]?.delta.content === "pong")).toBe(true);
    expect(calls.map(call => call.url)).toEqual(["https://api.anthropic.com/v1/messages"]);
    expect((calls[0]!.init.headers as Record<string, string>)["x-api-key"]).toBe("sk-ant");
    expect(calls[0]!.init.redirect).toBe("error");
    expect(verified).toEqual([]);
    expect(gateway.usage(BOT).bot).toBe(25);
  });

  test("local-ollama: the models route lists allowed local models, and a non-streamed chat is OpenAI JSON", async () => {
    const { gateway, calls } = setup(cfg({ kind: "local-ollama" }, ""), url => url.endsWith("/api/tags")
      ? Response.json({ models: [{ name: MODEL }, { name: "other" }] })
      : Response.json({ message: { role: "assistant", content: "pong" }, done: true, prompt_eval_count: 4, eval_count: 2 }));
    const models = await gateway.handle(BOT, new Request("http://localhost/v1/models", { headers: { authorization: `Bearer ${TOKEN}` } }));
    expect(await models.json()).toEqual({ object: "list", data: [{ id: MODEL, object: "model" }] });
    const response = await gateway.handle(BOT, chat({ model: MODEL, messages: [{ role: "user", content: "ping" }] }));
    expect(await response.json()).toMatchObject({ choices: [{ message: { content: "pong" } }], usage: { total_tokens: 6 } });
    expect(calls.map(call => call.url)).toEqual(["http://127.0.0.1:11434/api/tags", "http://127.0.0.1:11434/api/chat"]);
    expect((calls[1]!.init.headers as Record<string, string>).authorization).toBeUndefined();
    expect(gateway.usage(BOT).bot).toBe(6);
  });

  test("tinycloud-hosted still goes through the attested fetch when there is one", async () => {
    const { gateway, calls, verified } = setup(cfg(undefined, "redpill"), () => new Response("{}"));
    await gateway.handle(BOT, chat({ model: MODEL, messages: [{ role: "user", content: "ping" }] }));
    expect(verified).toEqual([`${PINNED_UPSTREAM}/v1/chat/completions`]);
    expect(calls).toEqual([]);
  });

  test("a gateway configured for a non-loopback local model does not start", () => {
    expect(() => new Gateway(cfg({ kind: "local-openai-compat", baseUrl: "http://203.0.113.7:8080" }, ""), {})).toThrow("127.0.0.1 or [::1]");
  });
});
