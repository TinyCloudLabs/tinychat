// TC-4630: an interpretation that runs out of credit ends the turn with the coded budget_exhausted stream error and no reply text,
// so the client shows its credit-limit message.
import { expect, test } from "bun:test";
import { orchestrateToolCalling, type AgentChatConfig, type OrchestrateResult } from "../routes/agent-chat.js";
import { mockMcpFromFetch } from "./mcp-test-helpers.js";
import { createReplyBudget } from "../billing/reply-budget.js";
import type { ModelRates } from "../billing/credits.js";

const rates: ModelRates = { creditsPerKInput: 1000, creditsPerKOutput: 1, fallback: false };

async function run(allowance: number) {
  const frames: string[] = [];
  const terminal: Array<OrchestrateResult["errorCode"]> = [];
  let providerCalls = 0;
  const fetchImpl = (async (input: unknown) => {
    if (String(input).endsWith("/capabilities")) return Response.json({ meetingRetrieval: { contractVersion: 2 }, buildRevision: "fixture-v2" });
    providerCalls++;
    throw new Error("provider must not be called");
  }) as typeof fetch;
  const config: AgentChatConfig = { agentId: "agent", entityIdFor: () => "entity", ...mockMcpFromFetch(fetchImpl, { withCapability: true }), redpillApiKey: "test", redpillBaseUrl: "https://model.test", defaultModel: () => "test-model", isModelOffered: () => true, redpillFetch: fetchImpl, fetchImpl, meetingContentRetrievalEnabled: true, streamPolicy: { heartbeatMs: 100, turnTimeoutMs: 10000, drainGraceMs: 100 } };
  const result = await orchestrateToolCalling({
    config, model: "test-model", messages: [{ role: "user", content: "Summarize my meeting" }], entityId: "entity", roomId: "room",
    write: frame => { frames.push(frame); }, onTerminalError: code => { terminal.push(code); }, budget: createReplyBudget(allowance, rates, 100_000),
  });
  return { result, frames, terminal, providerCalls };
}

test("an interpretation the allowance cannot pay for returns budget_exhausted with no reply text", async () => {
  const { result, frames, terminal, providerCalls } = await run(1);
  expect(result.errorCode).toBe("budget_exhausted");
  expect(terminal).toEqual([]);
  expect(providerCalls).toBe(0);
  expect(frames.join("")).not.toContain("could not be completed");
  expect(frames.some(frame => frame.includes('"content"'))).toBe(false);
});
