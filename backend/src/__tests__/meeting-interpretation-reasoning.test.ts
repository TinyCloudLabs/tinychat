// TC-4630: the interpretation request turns reasoning off with the gateway effort switch on glm-5.2 and with `enabled:false` on every other model.
import { expect, test } from "bun:test";
import { orchestrateToolCalling, type AgentChatConfig } from "../routes/agent-chat.js";
import { mockMcpFromFetch } from "./mcp-test-helpers.js";

function response(value: unknown, tool = false) {
  const delta = tool ? { tool_calls: [{ index: 0, id: "plan", function: { name: "prepare_meeting_turn", arguments: JSON.stringify(value) } }] } : { content: JSON.stringify(value) };
  return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
}

async function run(draft: unknown, metadata = false, model = "test-model") {
  const requests: Array<{ messages: Array<{ role: string; content: string }>; max_tokens: number; reasoning?: { enabled?: boolean; effort?: string }; reasoning_effort?: string }> = [];
  const frames: string[] = [];
  const traces: Array<Record<string, unknown>> = [];
  const meeting = { meetingRef: "meeting-a", source: "fireflies", title: "Design", startedAt: "2026-09-01T12:00:00Z", participants: ["Ava", "Ben"], organizerEmail: "ava@example.invalid" };
  const good = { claims: [{ text: metadata ? "Ava and Ben attended." : "The team approved the cobalt rollout.", meetingIds: ["M1"], evidenceIds: ["M1:E1"] }] };
  const fetchImpl = (async (input, init) => {
    const url = String(input);
    if (url.endsWith("/capabilities")) return Response.json({ meetingRetrieval: { contractVersion: 2 }, buildRevision: "fixture-v2" });
    if (url.includes("/tools/")) return Response.json({ result: { data: { contractVersion: 2, outcomes: [{
      meetingRef: "meeting-a", source: "fireflies", meeting, state: metadata ? "metadata" : "read",
      body: { state: "not_requested" }, search: { state: "not_requested", storedFieldsExamined: false, bodyExamined: false, examinedMatches: 0, retainedMatches: 0 },
      evidence: [{ id: "E1", meetingRef: "meeting-a", source: "fireflies", kind: metadata ? "metadata" : "summary", text: metadata ? "" : "The team approved the cobalt rollout.", truncated: false, ...(metadata ? { metadata: meeting } : {}) }],
      coverage: { purpose: metadata ? "metadata" : "summary", overviewPresent: !metadata, actionsPresent: false, bodyAttempted: false, bodyRequired: false, evidenceRetained: 1, omittedEvidenceCount: 0, omissionReasons: [], support: "sufficient" },
    }] } } });
    requests.push(JSON.parse(String(init?.body)));
    if (requests.length === 1) return response(metadata ? { kind: "meeting_metadata", scope: "selected" } : { kind: "meeting_content", scope: "selected", purpose: "summary", evidenceRequirement: "overview" }, true);
    return response(requests.length === 2 ? draft : good);
  }) as typeof fetch;
  const config: AgentChatConfig = { agentId: "agent", entityIdFor: () => "entity", ...mockMcpFromFetch(fetchImpl, { withCapability: true }), redpillApiKey: "test", redpillBaseUrl: "https://model.test", defaultModel: () => "test-model", isModelOffered: () => true, redpillFetch: fetchImpl, fetchImpl, meetingTrace: trace => { traces.push(trace); }, meetingContentRetrievalEnabled: true, streamPolicy: { heartbeatMs: 100, turnTimeoutMs: 30000, drainGraceMs: 100 } };
  await orchestrateToolCalling({ config, model, messages: [{ role: "user", content: metadata ? "Who attended it?" : "Summarize it." }], entityId: "entity", roomId: "room", write: frame => { frames.push(frame); } });
  const answer = frames.flatMap(frame => { try { return JSON.parse(frame.slice(6)).choices?.[0]?.delta?.content ?? ""; } catch { return ""; } }).join("");
  return { requests, answer, traces };
}

test("interpretation turns reasoning off with the effort switch on glm-5.2", async () => {
  const result = await run({ claims: [] }, false, "z-ai/glm-5.2");
  expect(result.requests[0].reasoning).toEqual({ effort: "none" });
  expect(result.requests[0].reasoning_effort).toBeUndefined();
  for (const request of result.requests.slice(1)) expect(request.reasoning_effort).toBe("low");
});

test("interpretation keeps enabled:false on a model without an effort switch", async () => {
  for (const model of ["moonshotai/kimi-k3", "z-ai/glm-5.3", "qwen/qwen3.6-35b-a3b"]) {
    const result = await run({ claims: [] }, false, model);
    expect(result.requests[0].reasoning).toEqual({ enabled: false });
  }
});
