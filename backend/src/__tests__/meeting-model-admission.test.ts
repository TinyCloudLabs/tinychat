import { expect, test } from "bun:test";
import { orchestrateToolCalling, type AgentChatConfig } from "../routes/agent-chat.js";
import { mockMcpFromFetch } from "./mcp-test-helpers.js";
import { runMeetingTurn } from "../transcripts/meeting-turn.js";

const kimi = "moonshotai/kimi-k3";
const glm = "z-ai/glm-5.3";
const contentPlan = { kind: "meeting_content", scope: "exact", meetingRef: "meeting-a", purpose: "summary", evidenceRequirement: "overview" };

function response(value: unknown, tool = false) {
  const delta = tool
    ? { tool_calls: [{ index: 0, id: "plan", function: { name: "prepare_meeting_turn", arguments: JSON.stringify(value) } }] }
    : { content: value };
  return new Response(`data: ${JSON.stringify({ id: "completion", choices: [{ delta, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
}

function config(fetchImpl: typeof fetch): AgentChatConfig {
  return {
    agentId: "agent", entityIdFor: () => "entity", ...mockMcpFromFetch(fetchImpl, { withCapability: true }),
    redpillApiKey: "test", redpillBaseUrl: "https://model.test",
    defaultModel: () => kimi, isModelOffered: () => true, redpillFetch: fetchImpl, fetchImpl, meetingTrace: () => {},
    meetingContentRetrievalEnabled: true, meetingContentModelAllowed: model => model === glm,
    streamPolicy: { heartbeatMs: 100, turnTimeoutMs: 30000, drainGraceMs: 100 },
  };
}

function output(frames: string[]) {
  return frames.flatMap(frame => {
    try { return JSON.parse(frame.slice(6)).choices?.[0]?.delta?.content ?? ""; }
    catch { return ""; }
  }).join("");
}

test("an unadmitted Kimi greeting answers without interpretation and offers only public tools", async () => {
  async function greeting(enabled: boolean) {
    const requests: Array<{ model: string; tools: Array<{ function: { name: string } }>; tool_choice: unknown }> = [];
    const frames: string[] = [];
    const cfg = config((async (input, init) => {
      expect(String(input)).toBe("https://model.test/chat/completions");
      requests.push(JSON.parse(String(init?.body)));
      return response("Hello! How can I help?");
    }) as typeof fetch);
    cfg.meetingContentRetrievalEnabled = enabled;
    cfg.meetingContentModelAllowed = () => false;
    const result = await orchestrateToolCalling({ config: cfg, model: kimi,
      messages: [{ role: "user", content: "Hello" }], entityId: "entity", write: frame => { frames.push(frame); } });
    return { result, requests, text: output(frames) };
  }

  const baseline = await greeting(false);
  expect(baseline.result.errorCode).toBeUndefined();
  expect(baseline.text).toBe("Hello! How can I help?");
  expect(baseline.requests).toHaveLength(1);
  expect(baseline.requests[0].tools.map(tool => tool.function.name)).toContain("tinycloud_read_meeting");
  const enabled = await greeting(true);
  expect(enabled.result.errorCode).toBeUndefined();
  expect(enabled.text).toBe(baseline.text);
  expect(enabled.requests).toHaveLength(1);
  expect(enabled.requests[0].model).toBe(kimi);
  expect(enabled.requests[0].tool_choice).toBe("auto");
  expect(enabled.requests[0].tools.map(tool => tool.function.name)).toEqual(["web_search"]);
});

test("an unadmitted model cannot dispatch a private tool it calls despite the offered tools; it gets tool_not_found and answers", async () => {
  const requests: Array<{ tools: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: string }> }> = [];
  const privateUrls: string[] = [];
  const frames: string[] = [];
  const cfg = config((async (input, init) => {
    const url = String(input);
    if (url !== "https://model.test/chat/completions") {
      privateUrls.push(url);
      return Response.json({ result: { text: "Private meeting content must not be returned" } });
    }
    requests.push(JSON.parse(String(init?.body)));
    if (requests.length > 1) return response("This model cannot read meetings; please choose a supported model.");
    const delta = { tool_calls: [{ index: 0, id: "private", function: { name: "tinycloud_read_meeting", arguments: '{"meetingRef":"meeting-a"}' } }] };
    return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
  }) as typeof fetch);
  const result = await orchestrateToolCalling({ config: cfg, model: kimi,
    messages: [{ role: "user", content: "Read my meeting" }], entityId: "entity", write: frame => { frames.push(frame); } });
  expect(result.errorCode).toBeUndefined();
  expect(requests).toHaveLength(2);
  expect(requests.map(request => request.tools.map(tool => tool.function.name))).toEqual([["web_search"], ["web_search"]]);
  expect(requests[1].messages.filter(message => message.role === "tool").map(message => message.content))
    .toEqual(['(tool "tinycloud_read_meeting" is not available in this conversation; answer without it)']);
  expect(privateUrls).toEqual([]);
  expect(output(frames)).toBe("This model cannot read meetings; please choose a supported model.");
  expect(output(frames)).not.toContain("Private meeting content");
});

test("an admitted model still interprets a greeting before its ordinary answer", async () => {
  const requests: Array<{ model: string; tools: Array<{ function: { name: string } }>; tool_choice: unknown }> = [];
  const frames: string[] = [];
  const cfg = config((async (input, init) => {
    expect(String(input)).toBe("https://model.test/chat/completions");
    requests.push(JSON.parse(String(init?.body)));
    return requests.length === 1 ? response({ kind: "general" }, true) : response("Hello!");
  }) as typeof fetch);
  const result = await orchestrateToolCalling({ config: cfg, model: glm,
    messages: [{ role: "user", content: "Hello" }], entityId: "entity", write: frame => { frames.push(frame); } });
  expect(result.errorCode).toBeUndefined();
  expect(output(frames)).toBe("Hello!");
  expect(requests).toHaveLength(2);
  expect(requests.map(request => request.model)).toEqual([glm, glm]);
  expect(requests[0].tool_choice).toEqual({ type: "function", function: { name: "prepare_meeting_turn" } });
  expect(requests[1].tools.map(tool => tool.function.name)).toEqual(["web_search"]);
});

test("an admitted content turn still refuses an incompatible reader before private retrieval", async () => {
  const urls: string[] = [];
  const frames: string[] = [];
  const cfg = config((async input => {
    const url = String(input); urls.push(url);
    if (url === "https://eliza.test/capabilities") return Response.json({ meetingRetrieval: { contractVersion: 1 }, buildRevision: "old-reader" });
    if (url === "https://model.test/chat/completions") return response(contentPlan, true);
    throw new Error("Unexpected private retrieval");
  }) as typeof fetch);
  const traces: unknown[] = [];
  cfg.meetingTrace = trace => { traces.push(trace); };
  const result = await orchestrateToolCalling({ config: cfg, model: glm,
    messages: [{ role: "user", content: "Summarize this meeting" }], entityId: "entity", write: frame => { frames.push(frame); } });
  const message = "Meeting retrieval is temporarily unavailable because the reader service has not passed its compatibility check.";
  expect(result.errorCode).toBeUndefined();
  expect(traces[0]).toMatchObject({ terminal: "meeting_feature_unavailable" });
  expect(output(frames).split(message)).toHaveLength(2);
  expect(frames.join("")).not.toContain('"stream_error"');
});


test("the content controller retains its own model guard before capability and retrieval", async () => {
  const frames: string[] = [], traces: unknown[] = [];
  const unexpected = async () => { throw new Error("Unadmitted content must not reach a reader or answer model"); };
  const cfg = config(unexpected as typeof fetch);
  cfg.meetingTrace = trace => { traces.push(trace); };
  const result = await runMeetingTurn({
    config: cfg, model: kimi, contextWindowTokens: 32000,
    messages: [{ role: "user", content: "Summarize this meeting" }], entityId: "entity",
    streamErrorCode: () => undefined,
    modelCall: async () => ({ content: "", calls: [{ id: "plan", name: "prepare_meeting_turn", args: JSON.stringify(contentPlan) }],
      inline: false, complete: true, promptTokens: 5, completionTokens: 2, completionId: "completion" }),
    capability: unexpected, dispatch: unexpected, runGeneral: unexpected,
    contentFrame: text => text, toolActivityFrame: () => "", delegationErrorFrame: () => "",
    write: frame => { frames.push(frame); },
  });
  const message = "Meeting content answers are not available for this model yet.";
  expect(result.errorCode).toBeUndefined();
  expect(traces[0]).toMatchObject({ terminal: "meeting_feature_unavailable" });
  expect(frames.join("").split(message)).toHaveLength(2);
  expect(frames.join("")).not.toContain('"stream_error"');
});

test.each([
  ["delegation_required", "connect or reconnect the agent in Settings > Agent access"],
  ["delegation_expired", "has expired"],
  ["delegation_unverified", "could not be verified"],
] as const)("inactive access (%s) asks the user to reconnect, not to change model", async (issue, phrase) => {
  // Production leaves MEETING_CONTENT_MODELS empty, so no model is ever admitted.
  for (const enabled of [false, true]) {
    const requests: Array<{ messages: Array<{ content: string }>; tools: Array<{ function: { name: string } }> }> = [];
    const cfg = config((async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return response("I can't access your meetings right now.");
    }) as typeof fetch);
    cfg.meetingContentRetrievalEnabled = enabled;
    cfg.meetingContentModelAllowed = () => false;
    const result = await orchestrateToolCalling({ config: { ...cfg, privateAccessActive: false, privateAccessIssue: issue }, model: kimi,
      messages: [{ role: "user", content: "What did we decide in yesterday's meeting?" }], entityId: "entity", write: () => {} });
    expect(result.errorCode).toBeUndefined();
    expect(requests).toHaveLength(1);
    const system = requests[0].messages[0].content;
    expect(system).toContain(phrase);
    expect(system).toContain("do not suggest choosing a different model");
    expect(system).not.toContain("choose a supported model");
    expect(requests[0].tools.map(tool => tool.function.name)).toEqual(["web_search"]);
  }
});

test("with access active, an unadmitted model keeps its model guidance", async () => {
  const requests: Array<{ messages: Array<{ content: string }> }> = [];
  const cfg = config((async (_input, init) => { requests.push(JSON.parse(String(init?.body))); return response("Hello!"); }) as typeof fetch);
  await orchestrateToolCalling({ config: { ...cfg, privateAccessActive: true }, model: kimi,
    messages: [{ role: "user", content: "Hello" }], entityId: "entity", write: () => {} });
  expect(requests[0].messages[0].content).toContain("choose a supported model");
  expect(requests[0].messages[0].content).not.toContain("Agent access");
});
