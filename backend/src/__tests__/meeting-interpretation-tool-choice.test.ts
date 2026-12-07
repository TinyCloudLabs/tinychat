// TC-4630: qwen's interpretation request sends tool_choice "auto"; every other model keeps the named function.
import { expect, test } from "bun:test";
import { orchestrateToolCalling, type AgentChatConfig } from "../routes/agent-chat.js";
import { mockMcpFromFetch } from "./mcp-test-helpers.js";

type Body = { messages: Array<{ role: string; content: string }>; tools?: unknown[]; tool_choice?: unknown };

function sse(delta: unknown, finish: string) {
  return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
}
const planCall = (plan: unknown) => sse({ tool_calls: [{ index: 0, id: "plan", function: { name: "prepare_meeting_turn", arguments: JSON.stringify(plan) } }] }, "tool_calls");
const text = (content: string) => sse({ content }, "stop");

async function run(model: string, interpretation: Response[]) {
  const requests: Body[] = [];
  const frames: string[] = [];
  const queue = [...interpretation];
  const fetchImpl = (async (input, init) => {
    const url = String(input);
    if (url.endsWith("/capabilities")) return Response.json({ meetingRetrieval: { contractVersion: 2 }, buildRevision: "fixture-v2" });
    requests.push(JSON.parse(String(init?.body)));
    const next = queue.shift();
    return next ?? text("Done.");
  }) as typeof fetch;
  const config: AgentChatConfig = { agentId: "agent", entityIdFor: () => "entity", ...mockMcpFromFetch(fetchImpl, { withCapability: true }), redpillApiKey: "test", redpillBaseUrl: "https://model.test", defaultModel: () => model, isModelOffered: () => true, redpillFetch: fetchImpl, fetchImpl, meetingContentRetrievalEnabled: true, streamPolicy: { heartbeatMs: 100, turnTimeoutMs: 30000, drainGraceMs: 100 } };
  await orchestrateToolCalling({ config, model, messages: [{ role: "user", content: "Summarize it." }], entityId: "entity", roomId: "room", write: frame => { frames.push(frame); } });
  return { requests, interpretations: requests.filter(request => request.tools?.some(tool => (tool as { function?: { name?: string } }).function?.name === "prepare_meeting_turn")) };
}

test("qwen sends the interpretation tool with tool_choice auto and the same tool and prompt prefix", async () => {
  const result = await run("qwen/qwen3.6-35b-a3b", [planCall({ kind: "general" })]);
  const request = result.interpretations[0];
  expect(request.tool_choice).toBe("auto");
  expect(request.tools).toHaveLength(1);
  expect(request.messages.at(-1)).toEqual({ role: "user", content: "/no_think\nSummarize it." });
});

test("qwen that answers in prose gets one correction round, then the plan is used", async () => {
  const result = await run("qwen/qwen3.6-35b-a3b", [text("I will summarize the meeting."), planCall({ kind: "clarify", question: "Which meeting?" })]);
  expect(result.interpretations).toHaveLength(2);
  expect(result.interpretations.every(request => request.tool_choice === "auto")).toBe(true);
  expect(JSON.stringify(result.interpretations[1].messages)).toContain("Return exactly one prepare_meeting_turn call.");
});

test("other models keep the forced function", async () => {
  for (const model of ["z-ai/glm-5.2", "z-ai/glm-5.3", "moonshotai/kimi-k3", "test-model"]) {
    const result = await run(model, [planCall({ kind: "general" })]);
    expect(result.interpretations[0].tool_choice).toEqual({ type: "function", function: { name: "prepare_meeting_turn" } });
  }
});
