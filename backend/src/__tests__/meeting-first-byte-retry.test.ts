// TC-4630: an interpretation send that gets no response body byte within the first-byte cutoff is aborted and re-sent once to the same model.
import { expect, test } from "bun:test";
import { orchestrateToolCalling, type AgentChatConfig, type OrchestrateResult } from "../routes/agent-chat.js";
import { mockMcpFromFetch } from "./mcp-test-helpers.js";
import { createReplyBudget } from "../billing/reply-budget.js";
import type { ModelRates } from "../billing/credits.js";

const rates: ModelRates = { creditsPerKInput: 1, creditsPerKOutput: 1000, fallback: false };
const CUTOFF_MS = 50;
const encoder = new TextEncoder();

const clarify = () => new Response(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "plan", function: { name: "prepare_meeting_turn", arguments: JSON.stringify({ kind: "clarify", question: "Which meeting?" }) } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
/** Headers arrive and the body never carries a byte. */
const silent = () => new Response(new ReadableStream<Uint8Array>({}));
/** One reasoning frame arrives, then the stream stalls. */
const byteThenStall = () => new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: "x" } }] })}\n\n`)); } }));

async function run(responses: Array<() => Response>, options: { turnTimeoutMs?: number; signal?: AbortSignal; withBudget?: boolean } = {}) {
  const frames: string[] = [];
  const terminal: Array<OrchestrateResult["errorCode"]> = [];
  const traces: Array<Record<string, unknown>> = [];
  const bodies: Array<{ max_tokens?: number }> = [];
  const usage: Array<{ promptTokens: number; completionTokens: number }> = [];
  const queue = [...responses];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    if (String(input).endsWith("/capabilities")) return Response.json({ meetingRetrieval: { contractVersion: 2 }, buildRevision: "fixture-v2" });
    bodies.push(JSON.parse(String(init?.body)));
    return (queue.shift() ?? clarify)();
  }) as typeof fetch;
  const config: AgentChatConfig = { agentId: "agent", entityIdFor: () => "entity", ...mockMcpFromFetch(fetchImpl, { withCapability: true }), redpillApiKey: "test", redpillBaseUrl: "https://model.test", defaultModel: () => "test-model", isModelOffered: () => true, redpillFetch: fetchImpl, fetchImpl, meetingContentRetrievalEnabled: true, meetingTrace: trace => { traces.push(trace); }, streamPolicy: { heartbeatMs: 100, turnTimeoutMs: options.turnTimeoutMs ?? 1000, drainGraceMs: 100 } };
  const budget = options.withBudget ? createReplyBudget(100, rates, 100_000) : undefined;
  const started = Date.now();
  let result: OrchestrateResult | undefined;
  let thrown: unknown;
  try {
    result = await orchestrateToolCalling({
      config, model: "test-model", messages: [{ role: "user", content: "Summarize my meeting" }], entityId: "entity", roomId: "room", signal: options.signal,
      write: frame => { frames.push(frame); }, onTerminalError: code => { terminal.push(code); }, onUsage: u => { usage.push(u); },
      interpretationFirstByteMs: CUTOFF_MS, ...(budget ? { budget } : {}),
    });
  } catch (error) { thrown = error; }
  return { result, thrown, frames, terminal, traces, bodies, usage, budget, elapsed: Date.now() - started };
}

test("a silent first send is cut off and the re-send's plan completes the turn", async () => {
  const { result, frames, terminal, bodies, traces } = await run([silent, clarify]);
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toEqual(bodies[0]);
  expect(result?.errorCode).toBeUndefined();
  expect(terminal).toEqual([]);
  expect(frames.join("")).toContain("Which meeting?");
  expect(frames.join("")).not.toContain("took too long");
  expect(traces[0]).toMatchObject({ interpretationCalls: 1, interpretationSends: 2, firstByteCutoff: true });
});

test("two silent sends end at the interpretation deadline with interpretation_timeout", async () => {
  const { terminal, frames, bodies, elapsed } = await run([silent, silent]);
  expect(bodies).toHaveLength(2);
  expect(terminal).toEqual(["interpretation_timeout"]);
  expect(frames.join("")).toContain("Understanding this request took too long.");
  // The re-send has no cutoff of its own: it runs to the 200 ms interpretation deadline.
  expect(elapsed).toBeGreaterThanOrEqual(180);
});

test("a send that delivered a byte and then stalls is neither cut off nor re-sent", async () => {
  const { terminal, bodies, traces, elapsed } = await run([byteThenStall, clarify]);
  expect(bodies).toHaveLength(1);
  expect(terminal).toEqual(["interpretation_timeout"]);
  expect(elapsed).toBeGreaterThanOrEqual(180);
  expect(traces[0]).toMatchObject({ interpretationSends: 1 });
  expect(traces[0].firstByteCutoff).toBeUndefined();
});

test("a user abort during the first send ends the turn with no re-send", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error("user_cancelled")), 15);
  const pending = run([silent, clarify], { signal: controller.signal });
  const { thrown, bodies, terminal, traces } = await pending;
  // A real wait past the cutoff: a re-send would be a second request by now.
  await Bun.sleep(CUTOFF_MS * 3);
  expect(thrown).toBeInstanceOf(Error);
  expect(bodies).toHaveLength(1);
  expect(terminal).toEqual([]);
  expect(traces[0]).toMatchObject({ interpretationSends: 1 });
  expect(traces[0].firstByteCutoff).toBeUndefined();
});

test("a re-sent turn is charged and budgeted as one call", async () => {
  const single = await run([clarify], { withBudget: true });
  const retried = await run([silent, clarify], { withBudget: true });
  expect(retried.bodies).toHaveLength(2);
  expect(single.bodies).toHaveLength(1);
  // The cut-off send reported no usage; the plan's call is the only one charged.
  expect(retried.result).toMatchObject({ promptTokens: 5, completionTokens: 2 });
  expect(retried.result).toMatchObject({ promptTokens: single.result?.promptTokens, completionTokens: single.result?.completionTokens });
  expect(retried.usage.at(-1)).toEqual(single.usage.at(-1));
  expect(retried.budget?.spentCredits()).toBe(single.budget?.spentCredits());
  expect(retried.budget?.spentCredits()).toBeGreaterThan(0);
  // The allowance caps output below the 1024 default, and each send gets the cap of an unspent allowance.
  expect(retried.bodies[0].max_tokens).toBeLessThan(1024);
  expect(retried.bodies[1].max_tokens).toBe(retried.bodies[0].max_tokens);
  expect(retried.bodies[1].max_tokens).toBe(single.bodies[0].max_tokens);
});
