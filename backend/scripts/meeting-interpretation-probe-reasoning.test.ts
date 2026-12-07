import { expect, test } from "bun:test";

test("the effort_none variant sends the gateway's effort switch and nothing else about reasoning", async () => {
  const { probeInterpretation } = await import("./meeting-interpretation-probe.js");
  const bodies: Array<Record<string, unknown>> = [];
  const result = await probeInterpretation({
    apiKey: "synthetic", baseUrl: "https://tee.redpill.ai/v1", timeoutMs: 5000, reasoning: "effort_none",
    providerFetch: (async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      const frame = { choices: [{ delta: { tool_calls: [{ index: 0, id: "prepare", function: { name: "prepare_meeting_turn", arguments: '{"kind":"general"}' } }] }, finish_reason: "tool_calls" }] };
      return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`);
    }) as typeof fetch,
  });
  expect(bodies).toHaveLength(1);
  expect(bodies[0].reasoning).toEqual({ effort: "none" });
  expect(bodies[0].reasoning_effort).toBeUndefined();
  expect(bodies[0].max_tokens).toBe(1024);
  expect(result.interpretationReasoning).toEqual({ effort: "none" });
  expect(result.providerRequestCount).toBe(1);
});
