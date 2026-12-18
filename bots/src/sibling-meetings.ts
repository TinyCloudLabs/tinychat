// A sibling's meeting tools are host tools, offered afresh for one signed owner turn. OMP caches MCP discovery
// across turns. The supervisor uses the existing gateway and read budget, keeping the turn nonce outside OMP.
import { isRecord } from "./guards";
import { MEETING_TOOLS, type MeetingToolName } from "./meeting-tools";
import { BOT_KEY, botIdFor, OWNER_DID } from "./owner";
import type { HostToolReply } from "./rpc";

export interface SiblingMeetingTurn {
  owner: string;
  key: string;
  conversation: string;
  revision: number;
  nonce: string;
}

export const isMeetingRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function validMeetingTurn(input: unknown, botId: string, ownerId: string): input is SiblingMeetingTurn {
  return isRecord(input) && typeof input.owner === "string" && OWNER_DID.test(input.owner)
    && typeof input.key === "string" && BOT_KEY.test(input.key)
    && botIdFor(input.owner) === ownerId && botIdFor(input.owner, input.key) === botId
    && typeof input.conversation === "string" && /^[0-9a-f]{32}$/.test(input.conversation)
    && typeof input.nonce === "string" && /^[0-9a-f]{64}$/.test(input.nonce)
    && isMeetingRevision(input.revision);
}

export const SIBLING_MEETING_TOOLS = MEETING_TOOLS.map(({ name, description, inputSchema }) =>
  ({ name, description, loadMode: "essential", parameters: inputSchema }));
export const isMeetingTool = (name: unknown): name is MeetingToolName => MEETING_TOOLS.some(tool => tool.name === name);
export const MEETING_TURN_HEADER = "x-tinycloud-meeting-turn";
export const NO_MEETING_READ = { text: "Meetings are unavailable for this bot. Do not ask another bot to read them.", isError: true } as const;

/** Sent on this bot's socket only. No path, owner, revision or conversation is taken from the sandbox. */
export async function readSiblingMeeting(socket: string, token: string, nonce: string, name: MeetingToolName,
  args: Record<string, unknown>, signal: AbortSignal): Promise<HostToolReply> {
  try {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    if (Buffer.byteLength(body) > 16 * 1024) return NO_MEETING_READ;
    const response = await fetch("http://gateway/v1/mcp/app", {
      unix: socket, method: "POST", redirect: "error", body, signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
      headers: { authorization: `Bearer ${token}`, [MEETING_TURN_HEADER]: nonce, "content-type": "application/json" },
    });
    if (!response.ok) { void response.body?.cancel().catch(() => {}); return NO_MEETING_READ; }
    const data: unknown = await response.json();
    const result = isRecord(data) && data.id === 1 && isRecord(data.result) ? data.result : undefined;
    const item = result && !result.isError && Array.isArray(result.content) ? result.content[0] : undefined;
    if (isRecord(item) && item.type === "text" && typeof item.text === "string" && !signal.aborted) return { text: item.text };
  } catch { /* The gateway cannot confirm the read. Keep internal errors out of the reply. */ }
  return NO_MEETING_READ;
}
