import { expect, test } from "bun:test";
import {
  checkPolicySources,
  compileFeedPrompt,
  compileFeedPromptLocal,
  diffPolicies,
  STARTER_FEED_PROMPTS,
  summarizePolicyWindows,
} from "./compiler";

const SAM_PROMPT =
  "I want my algorithm to reach into my Gene Keys TinyCloud and bring a Gene Key passage relevant to me. In the morning I want today's meetings, an overnight report from my agents, and a health and sleep report. At night I want wellness and a 10 minute meditation timer. Only P0 alerts should break into quiet hours.";

test("compileFeedPromptLocal compiles Sam's full daily rhythm with P0-only quiet override", () => {
  const policy = compileFeedPromptLocal(SAM_PROMPT);

  expect(policy.version).toBe(1);
  expect(policy.urgentOverride.enabled).toBe(true);
  expect(policy.urgentOverride.maxPriority).toBe(0);
  expect(policy.urgentOverride.minUrgency).toBe(5);
  expect(policy.urgentOverride.includeSev1).toBe(true);

  const morningIds = policy.windowRules.morning.map((r) => r.id);
  expect(morningIds).toContain("meetings");
  expect(morningIds).toContain("overnight-agents");
  expect(morningIds).toContain("health-morning");
  expect(morningIds).toContain("book-reflection");

  const eveningIds = policy.windowRules.evening.map((r) => r.id);
  expect(eveningIds).toContain("evening-meditation");

  const recipeBlocks = policy.recipes.flatMap((r) => r.preferredBlocks);
  expect(recipeBlocks).toContain("schedule");
  expect(recipeBlocks).toContain("digest");
  expect(recipeBlocks).toContain("metrics");
  expect(recipeBlocks).toContain("excerpt");
  expect(recipeBlocks).toContain("timer");
});

test("checkPolicySources distinguishes connected vs needs_setup sources", () => {
  const policy = compileFeedPromptLocal(SAM_PROMPT);
  const statuses = checkPolicySources(policy, ["gene-keys", "feed-overnight", "meetings", "healthlog"]);
  const byId = new Map(statuses.map((s) => [s.id, s]));

  expect(byId.get("gene-keys")?.status).toBe("connected");
  expect(byId.get("feed-overnight")?.status).toBe("connected");
  expect(byId.get("meetings")?.status).toBe("connected");
  expect(byId.get("health")?.status).toBe("needs_setup");
  expect(byId.get("calendar")?.status).toBe("needs_setup");
});

test("compileFeedPrompt uses model output when valid and falls back cleanly on bad JSON or errors", async () => {
  const validModelJson = JSON.stringify(compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt));
  const ok = await compileFeedPrompt("Morning meetings", {
    complete: async () => `\`\`\`json\n${validModelJson}\n\`\`\``,
  });
  expect(ok.usedModel).toBe(true);
  expect(ok.policy.version).toBe(1);

  const fallbackOnGarbage = await compileFeedPrompt("Morning meetings and sleep", {
    complete: async () => "not json at all",
  });
  expect(fallbackOnGarbage.usedModel).toBe(false);
  expect(fallbackOnGarbage.policy.windowRules.morning.some((r) => r.id === "meetings")).toBe(true);

  const fallbackOnThrow = await compileFeedPrompt("Evening meditation timer", {
    complete: async () => { throw new Error("network down"); },
  });
  expect(fallbackOnThrow.usedModel).toBe(false);
  expect(fallbackOnThrow.policy.windowRules.evening.some((r) => r.id === "evening-meditation")).toBe(true);
});

test("summarizePolicyWindows and diffPolicies produce readable descriptions", () => {
  const policy = compileFeedPromptLocal(SAM_PROMPT);
  const summary = summarizePolicyWindows(policy);
  expect(summary).toHaveLength(4);
  expect(summary[0]!.label).toBe("Morning");
  expect(summary[0]!.items.length).toBeGreaterThan(0);

  const diff = diffPolicies(policy, null);
  expect(diff.some((line) => line.includes("only P0 urgent alerts"))).toBe(true);
  expect(diff.some((line) => line.includes("Morning:"))).toBe(true);
});
