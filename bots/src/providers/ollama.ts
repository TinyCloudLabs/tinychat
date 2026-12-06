// Ollama on this machine (`/api/chat`, newline-delimited JSON) behind the OpenAI chat-completions contract. The base
// URL is checked as loopback-only before this is built (loopback.ts).

import { isRecord } from "../guards";
import {
  chunkEvent, DONE_EVENT, errorEvent, type FinishReason, jsonResponse, lineTransform, nowSeconds, parseJson, sseResponse, usage,
} from "./sse";
import type { InferenceProvider, UpstreamRequest } from "./types";

export const OLLAMA_DEFAULT_URL = "http://127.0.0.1:11434";

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(part => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("");
}

/** Ollama's chat body for the gateway's rebuilt chat body. Tool-call arguments go as objects, as Ollama expects. */
export function ollamaBody(body: Record<string, unknown>): Record<string, unknown> {
  const names = new Map<string, string>();
  const messages = (Array.isArray(body.messages) ? body.messages : []).flatMap(message => {
    if (!isRecord(message) || typeof message.role !== "string") return [];
    const out: Record<string, unknown> = { role: message.role === "developer" ? "system" : message.role, content: text(message.content) };
    if (Array.isArray(message.tool_calls)) {
      out.tool_calls = message.tool_calls.flatMap(call => {
        if (!isRecord(call) || !isRecord(call.function)) return [];
        if (typeof call.id === "string" && typeof call.function.name === "string") names.set(call.id, call.function.name);
        const parsed = typeof call.function.arguments === "string" ? parseJson(call.function.arguments) : undefined;
        return [{ function: { name: call.function.name, arguments: isRecord(parsed) ? parsed : {} } }];
      });
    }
    if (message.role === "tool" && typeof message.tool_call_id === "string") {
      const name = names.get(message.tool_call_id);
      if (name) out.tool_name = name;
    }
    return [out];
  });
  const options: Record<string, unknown> = {};
  if (typeof body.max_tokens === "number") options.num_predict = body.max_tokens;
  if (typeof body.temperature === "number") options.temperature = body.temperature;
  if (body.stop !== undefined) options.stop = Array.isArray(body.stop) ? body.stop : [body.stop];
  const out: Record<string, unknown> = { model: body.model, messages, stream: body.stream === true, options };
  if (Array.isArray(body.tools) && body.tools.length > 0 && body.tool_choice !== "none") out.tools = body.tools;
  return out;
}

function toolCalls(message: Record<string, unknown>, first: number): Array<Record<string, unknown>> {
  if (!Array.isArray(message.tool_calls)) return [];
  return message.tool_calls.flatMap((call, offset) => {
    if (!isRecord(call) || !isRecord(call.function) || typeof call.function.name !== "string") return [];
    const index = first + offset;
    const raw = call.function.arguments;
    return [{
      index,
      id: `call_${index}`,
      type: "function",
      function: { name: call.function.name, arguments: typeof raw === "string" ? raw : JSON.stringify(raw ?? {}) },
    }];
  });
}

function finishOf(line: Record<string, unknown>, calledTools: boolean): FinishReason {
  if (calledTools) return "tool_calls";
  return line.done_reason === "length" ? "length" : "stop";
}

export function ollamaCompletion(parsed: unknown, model: string): Record<string, unknown> | null {
  if (!isRecord(parsed) || !isRecord(parsed.message)) return null;
  const calls = toolCalls(parsed.message, 0).map(({ index: _index, ...call }) => call);
  const message: Record<string, unknown> = { role: "assistant", content: text(parsed.message.content) || null };
  if (calls.length > 0) message.tool_calls = calls;
  return {
    id: "ollama",
    object: "chat.completion",
    created: nowSeconds(),
    model,
    choices: [{ index: 0, message, finish_reason: finishOf(parsed, calls.length > 0) }],
    usage: usage(parsed.prompt_eval_count, parsed.eval_count),
  };
}

/** Ollama's JSON lines to OpenAI SSE chunks, ending with a usage chunk and `[DONE]`. */
export function ollamaStream(model: string): TransformStream<Uint8Array, Uint8Array> {
  const created = nowSeconds();
  const id = "ollama";
  let started = false;
  let ended = false;
  let calls = 0;
  return lineTransform(raw => {
    if (ended || raw.trim() === "") return undefined;
    const line = parseJson(raw);
    if (!isRecord(line)) return undefined;
    if (typeof line.error === "string") {
      ended = true;
      return errorEvent(line.error.slice(0, 500)) + DONE_EVENT;
    }
    let out = "";
    if (isRecord(line.message)) {
      const delta: Record<string, unknown> = started ? {} : { role: "assistant" };
      started = true;
      const content = text(line.message.content);
      if (content) delta.content = content;
      const newCalls = toolCalls(line.message, calls);
      calls += newCalls.length;
      if (newCalls.length > 0) delta.tool_calls = newCalls;
      if (Object.keys(delta).length > 0) out += chunkEvent(id, model, created, delta);
    }
    if (line.done === true) {
      ended = true;
      out += chunkEvent(id, model, created, {}, finishOf(line, calls > 0));
      out += chunkEvent(id, model, created, null, null, usage(line.prompt_eval_count, line.eval_count));
      out += DONE_EVENT;
    }
    return out || undefined;
  }, () => undefined);
}

export class OllamaProvider implements InferenceProvider {
  readonly kind = "local-ollama" as const;
  readonly regime = "local" as const;
  readonly attested = false;
  readonly #base: string;

  /** `baseUrl` must already have passed loopback.ts. */
  constructor(baseUrl: string) {
    this.#base = baseUrl;
  }

  chatRequest(body: Record<string, unknown>): UpstreamRequest {
    return { url: `${this.#base}/api/chat`, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ollamaBody(body)) };
  }

  chatResponse(response: Response, streamed: boolean, model: string): Response {
    if (!response.ok) {
      return jsonResponse(response, parsed => ({
        error: { message: isRecord(parsed) && typeof parsed.error === "string" ? parsed.error.slice(0, 500) : "Local model refused the request." },
      }));
    }
    return streamed ? sseResponse(response, ollamaStream(model)) : jsonResponse(response, parsed => ollamaCompletion(parsed, model));
  }

  modelsRequest(): UpstreamRequest {
    return { url: `${this.#base}/api/tags`, method: "GET", headers: {} };
  }

  modelEntries(parsed: unknown): Array<Record<string, unknown>> | null {
    if (!isRecord(parsed) || !Array.isArray(parsed.models)) return null;
    return parsed.models.flatMap(model => (isRecord(model) && typeof model.name === "string" ? [{ id: model.name, object: "model" }] : []));
  }
}
