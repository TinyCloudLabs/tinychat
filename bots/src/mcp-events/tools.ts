// Gateway MCP app tools for TrustBot to manage SEP-3415 MCP Event watches.
// Tool names deliberately avoid billing/credential never-list terms (tool-policy.ts).
// No credentials, secrets, or tokens are ever accepted or returned by these tools.

export const MCP_EVENTS_TOOL_NAMES = [
  "list_mcp_watches",
  "watch_mcp_events",
  "unwatch_mcp_events",
] as const;

export type McpEventsToolName = (typeof MCP_EVENTS_TOOL_NAMES)[number];

export function isMcpEventsTool(name: string): name is McpEventsToolName {
  return (MCP_EVENTS_TOOL_NAMES as readonly string[]).includes(name);
}

export const MCP_EVENTS_TOOLS = [
  {
    name: "list_mcp_watches",
    description: "List active MCP Event watches (SEP-3415) and recent verified event deliveries for this owner.",
    inputSchema: {
      type: "object",
      properties: {
        includeRecentEvents: {
          type: "boolean",
          description: "Include the most recent verified event summaries (default: true).",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "watch_mcp_events",
    description: "Watch an event on a SEP-3415 MCP server via poll, push stream, or signed webhook. Delivered events are verified in the gateway.",
    inputSchema: {
      type: "object",
      properties: {
        serverUrl: {
          type: "string",
          description: "HTTPS URL of the MCP server (e.g. https://mcp.tinycloud.xyz/mcp).",
        },
        eventName: {
          type: "string",
          description: "SEP-3415 event type name to watch (e.g. tinycloud.record.changed).",
        },
        arguments: {
          type: "object",
          description: "Event filter arguments defined by the server's event inputSchema.",
        },
        delivery: {
          type: "string",
          enum: ["poll", "push", "webhook"],
          description: "Preferred SEP-3415 delivery mode (default: poll).",
        },
        label: {
          type: "string",
          description: "Optional short plain-English label for this watch.",
        },
      },
      required: ["serverUrl", "eventName"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "unwatch_mcp_events",
    description: "Stop and remove an active MCP Event watch by its watch ID.",
    inputSchema: {
      type: "object",
      properties: {
        watchId: {
          type: "string",
          description: "32-character hex watch ID returned by list_mcp_watches or watch_mcp_events.",
        },
      },
      required: ["watchId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
] as const;
