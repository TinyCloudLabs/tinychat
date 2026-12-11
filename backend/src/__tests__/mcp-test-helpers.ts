import type { McpGrantStatus, McpMeetingTools, McpToolRequest, McpToolResponse } from "../mcp-meetings/dispatch.js";
import { StreamFailure, type AgentChatConfig } from "../routes/agent-chat.js";

const DEFAULT_TOOLS = new Set([
  "web_search",
  "tinycloud_find_meetings",
  "tinycloud_read_meeting",
  "tinycloud_search_transcripts",
  "tinycloud_list_meeting_actions",
]);

/**
 * Test-only helper: provides MCP wiring (`mcpMeetings`, `mcpChatAccountAllowed`,
 * `mcpOwnerDidFor`, `mcpOwner`) so agent-chat / meeting / billing unit tests
 * exercise the MCP tool path directly without any eliza-service config.
 */
export function mockMcpChatWiring(options: {
  run?: (request: McpToolRequest) => Promise<McpToolResponse>;
  status?: (owner: string, signal?: AbortSignal) => Promise<McpGrantStatus>;
  handles?: (name: string) => boolean;
} = {}): Pick<AgentChatConfig, "mcpMeetings" | "mcpChatAccountAllowed" | "mcpOwnerDidFor" | "webSearchEnabled"> {
  const mcpMeetings: McpMeetingTools = {
    handles: options.handles ?? (name => DEFAULT_TOOLS.has(name.toLowerCase())),
    run: options.run ?? (async () => ({ status: 200, body: { ok: true, result: { text: "", data: {} } } })),
    status: options.status ?? (async () => ({ status: "active", transcriptStatus: "active", revision: "mcp" })),
  };
  return {
    mcpMeetings,
    mcpChatAccountAllowed: () => true,
    mcpOwnerDidFor: address => `did:pkh:eip155:1:${address.toLowerCase()}`,
    // A turn the user turned web search on for; the handler reads its own from the request.
    webSearchEnabled: true,
  };
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

async function readResponseJsonWithAbort(response: Response, signal: AbortSignal | undefined, maxChars: number): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) {
    try {
      const parsed = await response.json();
      if (JSON.stringify(parsed).length > maxChars) throw new StreamFailure("result_size_limit");
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch (error) {
      if (error instanceof StreamFailure) throw error;
      return {};
    }
  }
  let cancelled = false;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    try { void Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* ignore */ }
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      if (signal?.aborted) throw abortError();
      const chunk = await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
        if (signal?.aborted) { reject(abortError()); return; }
        const onAbort = () => reject(abortError());
        signal?.addEventListener("abort", onAbort, { once: true });
        reader.read().then(
          value => { signal?.removeEventListener("abort", onAbort); resolve(value); },
          err => { signal?.removeEventListener("abort", onAbort); reject(err); },
        );
      });
      if (signal?.aborted) throw abortError();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
      if (text.length > maxChars) { cancel(); throw new StreamFailure("result_size_limit"); }
    }
    text += decoder.decode();
    if (text.length > maxChars) throw new StreamFailure("result_size_limit");
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

/**
 * Adapts a test fetch double that handles `/tools/:name` (and optionally `/capabilities`)
 * into `mcpMeetings` + `meetingCapability` for existing unit tests.
 */
export function mockMcpFromFetch(
  fetchImpl: typeof fetch,
  options: {
    handles?: (name: string) => boolean;
    status?: (owner: string, signal?: AbortSignal) => Promise<McpGrantStatus>;
    withCapability?: boolean;
  } = {},
): Pick<AgentChatConfig, "mcpMeetings" | "mcpChatAccountAllowed" | "mcpOwnerDidFor" | "webSearchEnabled" | "meetingCapability" | "backendRevision"> {
  const base = mockMcpChatWiring({
    handles: options.handles,
    status: options.status,
    run: async (request) => {
      const response = await fetchImpl(`https://mcp-tools.test/tools/${encodeURIComponent(request.name)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          args: request.args,
          entityId: request.owner,
          ...(request.roomId ? { roomId: request.roomId } : {}),
          ...(request.context ? { context: request.context } : {}),
        }),
        signal: request.signal,
      });
      const maxChars = request.name === "web_search"
        ? 4 * 65536
        : request.context && "retrievalMode" in request.context
          ? 16000
          : 65536;
      const body = await readResponseJsonWithAbort(response, request.signal, maxChars);
      return { status: response.status, body };
    },
  });
  return {
    ...base,
    backendRevision: "test-mcp-rev",
    ...(options.withCapability
      ? {
          meetingCapability: async (signal) => {
            const response = await fetchImpl("https://mcp-tools.test/capabilities", { signal });
            if (!response.ok) return null;
            try { return await response.json(); } catch { return null; }
          },
        }
      : {}),
  };
}
