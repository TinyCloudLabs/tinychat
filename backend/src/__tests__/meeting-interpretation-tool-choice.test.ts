// TC-4630: the interpretation request of qwen, kimi-k3 and glm-5.2 sends tool_choice "auto"; every other model keeps the named function.
import { expect, test } from "bun:test";
import { orchestrateToolCalling, type AgentChatConfig } from "../routes/agent-chat.js";
import { mockMcpFromFetch } from "./mcp-test-helpers.js";

type Body = { messages: Array<{ role: string; content: string }>; tools?: unknown[]; tool_choice?: unknown; reasoning?: unknown; max_tokens?: number };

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

test("qwen sends the interpretation tool with tool_choice auto, the same tool and the prompt prefix", async () => {
  const result = await run("qwen/qwen3.6-35b-a3b", [planCall({ kind: "general" })]);
  const request = result.interpretations[0];
  expect(request.tool_choice).toBe("auto");
  expect(request.tools).toHaveLength(1);
  expect(request.messages.at(-1)).toEqual({ role: "user", content: "/no_think\nSummarize it." });
  expect(request).not.toHaveProperty("reasoning");
  expect(request.max_tokens).toBe(1024);
});

test("kimi-k3 sends tool_choice auto and keeps its effort low switch and 4096 cap", async () => {
  const result = await run("moonshotai/kimi-k3", [planCall({ kind: "general" })]);
  const request = result.interpretations[0];
  expect(request.tool_choice).toBe("auto");
  expect(request.tools).toHaveLength(1);
  expect(request.reasoning).toEqual({ effort: "low" });
  expect(request.max_tokens).toBe(4096);
});

test("glm-5.2 sends tool_choice auto and keeps its effort none switch and 1024 cap", async () => {
  const result = await run("z-ai/glm-5.2", [planCall({ kind: "general" })]);
  const request = result.interpretations[0];
  expect(request.tool_choice).toBe("auto");
  expect(request.tools).toHaveLength(1);
  expect(request.reasoning).toEqual({ effort: "none" });
  expect(request.max_tokens).toBe(1024);
});

test("a model that answers in prose gets one correction round, then its plan is used", async () => {
  for (const model of ["qwen/qwen3.6-35b-a3b", "moonshotai/kimi-k3", "z-ai/glm-5.2"]) {
    const result = await run(model, [text("I will summarize the meeting."), planCall({ kind: "clarify", question: "Which meeting?" })]);
    expect(result.interpretations).toHaveLength(2);
    expect(result.interpretations.every(request => request.tool_choice === "auto")).toBe(true);
    expect(JSON.stringify(result.interpretations[1].messages)).toContain("Return exactly one prepare_meeting_turn call.");
  }
});

test("glm-5.3 and an unlisted model keep the forced function", async () => {
  for (const model of ["z-ai/glm-5.3", "test-model"]) {
    const result = await run(model, [planCall({ kind: "general" })]);
    expect(result.interpretations[0].tool_choice).toEqual({ type: "function", function: { name: "prepare_meeting_turn" } });
  }
});
