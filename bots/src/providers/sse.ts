// Shared pieces for turning a vendor's answer into OpenAI chat-completions output.

import { isRecord } from "../guards";

export type FinishReason = "stop" | "length" | "tool_calls" | "content_filter";

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export function usage(prompt: unknown, completion: unknown): Usage {
  const p = typeof prompt === "number" && Number.isFinite(prompt) && prompt >= 0 ? prompt : 0;
  const c = typeof completion === "number" && Number.isFinite(completion) && completion >= 0 ? completion : 0;
  return { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
}

/** One OpenAI `chat.completion.chunk` as an SSE event. */
export function chunkEvent(
  id: string,
  model: string,
  created: number,
  delta: Record<string, unknown> | null,
  finish: FinishReason | null = null,
  usageValue?: Usage,
): string {
  const chunk: Record<string, unknown> = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: delta === null ? [] : [{ index: 0, delta, finish_reason: finish }],
  };
  if (usageValue) chunk.usage = usageValue;
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

export const DONE_EVENT = "data: [DONE]\n\n";

export function errorEvent(message: string): string {
  return `data: ${JSON.stringify({ error: { message } })}\n\n`;
}

/**
 * Splits a byte stream into lines and hands each to `line`, which returns the text to emit (or nothing). `end` runs
 * once the upstream closes and may emit a tail. Output is UTF-8.
 */
export function lineTransform(
  line: (text: string) => string | undefined,
  end: () => string | undefined,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const drain = (controller: TransformStreamDefaultController<Uint8Array>, all: boolean) => {
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const out = line(buffer.slice(0, newline).replace(/\r$/, ""));
      buffer = buffer.slice(newline + 1);
      if (out) controller.enqueue(encoder.encode(out));
      newline = buffer.indexOf("\n");
    }
    if (all && buffer.length > 0) {
      const out = line(buffer.replace(/\r$/, ""));
      buffer = "";
      if (out) controller.enqueue(encoder.encode(out));
    }
  };
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(bytes, controller) {
      buffer += decoder.decode(bytes, { stream: true });
      drain(controller, false);
    },
    flush(controller) {
      buffer += decoder.decode();
      drain(controller, true);
      const tail = end();
      if (tail) controller.enqueue(encoder.encode(tail));
    },
  });
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A vendor error body as the OpenAI-shaped `{ error: { message } }`, keeping only a string message. */
export function errorResponse(response: Response, fallback: string): Response {
  const headers = { "content-type": "application/json" };
  const body = response.text().then(text => {
    const parsed = parseJson(text);
    const message = isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === "string"
      ? parsed.error.message.slice(0, 500)
      : fallback;
    return JSON.stringify({ error: { message } });
  }, () => JSON.stringify({ error: { message: fallback } }));
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(await body));
      controller.close();
    },
  });
  return new Response(stream, { status: response.status, headers });
}

/** A non-streamed body turned into one OpenAI JSON body by `convert`. */
export function jsonResponse(response: Response, convert: (parsed: unknown) => Record<string, unknown> | null): Response {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const converted = convert(parseJson(await response.text()));
        if (!converted) throw new Error("unreadable model response");
        controller.enqueue(new TextEncoder().encode(JSON.stringify(converted)));
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
  return new Response(stream, { status: response.status, headers: { "content-type": "application/json" } });
}

export function sseResponse(response: Response, transform: TransformStream<Uint8Array, Uint8Array>): Response {
  if (!response.body) return new Response(null, { status: response.status });
  return new Response(response.body.pipeThrough(transform), {
    status: response.status,
    headers: { "content-type": "text/event-stream" },
  });
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
