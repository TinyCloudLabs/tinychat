// Anthropic's Messages API behind the OpenAI chat-completions contract. The request is rebuilt from the gateway's
// already-allowlisted body (system text lifted out, tool calls and results turned into content blocks, turns of the
// same role merged); the answer, streamed or not, comes back as OpenAI chunks with usage.

import { isRecord } from "../guards";
import {
  chunkEvent, DONE_EVENT, errorEvent, errorResponse, type FinishReason, jsonResponse, lineTransform, nowSeconds, parseJson,
  sseResponse, usage,
} from "./sse";
import type { InferenceProvider, UpstreamRequest } from "./types";

export const ANTHROPIC_ORIGIN = "https://api.anthropic.com/v1";
export const ANTHROPIC_VERSION = "2023-06-01";

type Block = Record<string, unknown>;
interface Turn { role: "user" | "assistant"; content: Block[] }

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(part => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("");
}

function args(raw: unknown): Record<string, unknown> {
  const parsed = typeof raw === "string" ? parseJson(raw) : undefined;
  return isRecord(parsed) ? parsed : {};
}

const STOP: Record<string, FinishReason> = {
  end_turn: "stop",
  stop_sequence: "stop",
  max_tokens: "length",
  tool_use: "tool_calls",
  refusal: "content_filter",
};

/** The Messages API body for the gateway's rebuilt chat body (gateway.ts chatBody). */
export function anthropicBody(body: Record<string, unknown>): Record<string, unknown> {
  const system: string[] = [];
  const turns: Turn[] = [];
  const push = (role: Turn["role"], blocks: Block[]) => {
    if (blocks.length === 0) return;
    const last = turns.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else turns.push({ role, content: blocks });
  };
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!isRecord(message)) continue;
    const content = text(message.content);
    switch (message.role) {
      case "system":
      case "developer":
        if (content) system.push(content);
        break;
      case "user":
        push("user", content ? [{ type: "text", text: content }] : []);
        break;
      case "assistant": {
        const blocks: Block[] = content ? [{ type: "text", text: content }] : [];
        for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
          if (!isRecord(call) || !isRecord(call.function)) continue;
          blocks.push({ type: "tool_use", id: call.id, name: call.function.name, input: args(call.function.arguments) });
        }
        push("assistant", blocks);
        break;
      }
      case "tool":
        push("user", [{ type: "tool_result", tool_use_id: message.tool_call_id, content }]);
        break;
    }
  }
  const out: Record<string, unknown> = { model: body.model, max_tokens: body.max_tokens, messages: turns };
  if (system.length > 0) out.system = system.join("\n\n");
  if (body.stream === true) out.stream = true;
  if (typeof body.temperature === "number") out.temperature = Math.min(Math.max(body.temperature, 0), 1);
  if (body.stop !== undefined) out.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    out.tools = body.tools.flatMap(tool => {
      if (!isRecord(tool) || !isRecord(tool.function)) return [];
      const { name, description, parameters } = tool.function;
      return [{
        name,
        ...(typeof description === "string" ? { description } : {}),
        input_schema: isRecord(parameters) ? parameters : { type: "object", properties: {} },
      }];
    });
  }
  const choice = body.tool_choice;
  if (choice === "auto") out.tool_choice = { type: "auto" };
  else if (choice === "required") out.tool_choice = { type: "any" };
  else if (choice === "none") out.tool_choice = { type: "none" };
  else if (isRecord(choice) && isRecord(choice.function)) out.tool_choice = { type: "tool", name: choice.function.name };
  return out;
}

/** A non-streamed Messages API answer as one OpenAI `chat.completion`. */
export function anthropicCompletion(parsed: unknown, model: string): Record<string, unknown> | null {
  if (!isRecord(parsed) || !Array.isArray(parsed.content)) return null;
  let content = "";
  const toolCalls: Block[] = [];
  for (const block of parsed.content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") content += block.text;
    if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
      toolCalls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
    }
  }
  const message: Record<string, unknown> = { role: "assistant", content: content || null };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  const used = isRecord(parsed.usage) ? usage(parsed.usage.input_tokens, parsed.usage.output_tokens) : usage(0, 0);
  return {
    id: typeof parsed.id === "string" ? parsed.id : "anthropic",
    object: "chat.completion",
    created: nowSeconds(),
    model,
    choices: [{ index: 0, message, finish_reason: STOP[String(parsed.stop_reason)] ?? "stop" }],
    usage: used,
  };
}

/** Messages API server-sent events to OpenAI chunks, ending with a usage chunk and `[DONE]`. */
export function anthropicStream(model: string): TransformStream<Uint8Array, Uint8Array> {
  const created = nowSeconds();
  let id = "anthropic";
  let inputTokens = 0;
  let outputTokens = 0;
  let finish: FinishReason | null = null;
  let started = false;
  let ended = false;
  /** Content block index to OpenAI tool-call index. */
  const tools = new Map<number, number>();
  const role = () => {
    if (started) return {};
    started = true;
    return { role: "assistant" };
  };
  const end = () => {
    if (ended) return undefined;
    ended = true;
    return chunkEvent(id, model, created, {}, finish ?? "stop") + chunkEvent(id, model, created, null, null, usage(inputTokens, outputTokens)) + DONE_EVENT;
  };
  return lineTransform(line => {
    if (!line.startsWith("data:") || ended) return undefined;
    const event = parseJson(line.slice("data:".length).trim());
    if (!isRecord(event)) return undefined;
    switch (event.type) {
      case "message_start":
        if (isRecord(event.message)) {
          if (typeof event.message.id === "string") id = event.message.id;
          if (isRecord(event.message.usage)) {
            inputTokens = Number(event.message.usage.input_tokens) || 0;
            outputTokens = Number(event.message.usage.output_tokens) || 0;
          }
        }
        return chunkEvent(id, model, created, { ...role(), content: "" });
      case "content_block_start": {
        const block = event.content_block;
        if (!isRecord(block) || block.type !== "tool_use" || typeof event.index !== "number") return undefined;
        const index = tools.size;
        tools.set(event.index, index);
        return chunkEvent(id, model, created, {
          ...role(),
          tool_calls: [{ index, id: block.id, type: "function", function: { name: block.name, arguments: "" } }],
        });
      }
      case "content_block_delta": {
        const delta = event.delta;
        if (!isRecord(delta)) return undefined;
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          return chunkEvent(id, model, created, { ...role(), content: delta.text });
        }
        const index = typeof event.index === "number" ? tools.get(event.index) : undefined;
        if (delta.type === "input_json_delta" && typeof delta.partial_json === "string" && index !== undefined) {
          return chunkEvent(id, model, created, { tool_calls: [{ index, function: { arguments: delta.partial_json } }] });
        }
        return undefined;
      }
      case "message_delta":
        if (isRecord(event.delta) && typeof event.delta.stop_reason === "string") finish = STOP[event.delta.stop_reason] ?? "stop";
        if (isRecord(event.usage) && typeof event.usage.output_tokens === "number") outputTokens = event.usage.output_tokens;
        return undefined;
      case "message_stop":
        return end();
      case "error": {
        ended = true;
        const message = isRecord(event.error) && typeof event.error.message === "string" ? event.error.message.slice(0, 500) : "Model provider error.";
        return errorEvent(message) + DONE_EVENT;
      }
      default:
        return undefined;
    }
  }, () => (started ? end() : undefined));
}

export class AnthropicProvider implements InferenceProvider {
  readonly kind = "anthropic" as const;
  readonly regime = "byo-cloud" as const;
  readonly attested = false;
  readonly #apiKey: string;

  constructor(apiKey: string) {
    this.#apiKey = apiKey;
  }

  #headers(): Record<string, string> {
    return { "content-type": "application/json", "x-api-key": this.#apiKey, "anthropic-version": ANTHROPIC_VERSION };
  }

  chatRequest(body: Record<string, unknown>): UpstreamRequest {
    return { url: `${ANTHROPIC_ORIGIN}/messages`, method: "POST", headers: this.#headers(), body: JSON.stringify(anthropicBody(body)) };
  }

  chatResponse(response: Response, streamed: boolean, model: string): Response {
    if (!response.ok) return errorResponse(response, "Model provider refused the request.");
    return streamed ? sseResponse(response, anthropicStream(model)) : jsonResponse(response, parsed => anthropicCompletion(parsed, model));
  }

  modelsRequest(): UpstreamRequest {
    return { url: `${ANTHROPIC_ORIGIN}/models`, method: "GET", headers: this.#headers() };
  }

  modelEntries(parsed: unknown): Array<Record<string, unknown>> | null {
    if (!isRecord(parsed) || !Array.isArray(parsed.data)) return null;
    return parsed.data.flatMap(model => (isRecord(model) && typeof model.id === "string" ? [{ id: model.id, object: "model" }] : []));
  }
}
