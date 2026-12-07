import { describe, expect, test } from "bun:test";
import { OFFERED_CHAT_MODELS } from "@tinyboilerplate/core";
import { NEW_CHAT_LADDER, selectChatModel } from "../modelSelection";

describe("the order a new chat walks", () => {
  test("holds every offered model exactly once, so none is skipped and none is invented", () => {
    expect([...NEW_CHAT_LADDER].sort()).toEqual(OFFERED_CHAT_MODELS.map(({ id }) => id).sort());
  });

  test("starts with z-ai/glm-5.3 and leaves the picker order alone", () => {
    expect(NEW_CHAT_LADDER[0]).toBe("z-ai/glm-5.3");
    expect(OFFERED_CHAT_MODELS[0].id).toBe("moonshotai/kimi-k3");
  });

  test("a healthy glm-5.3 wins over a healthy kimi-k3, and kimi-k3 wins when glm-5.3 is below the threshold", async () => {
    const NOW = Date.parse("2026-09-07T14:15:00Z");
    const body = (model: string, uptime: number) => ({
      model,
      period_start: "2026-09-04T14:15:00Z",
      period_end: "2026-09-07T14:14:00Z",
      providers: [{ buckets: [{ hour: "2026-09-07T14:00:00Z", uptime }] }],
    });
    for (const [glm53, expected] of [[1, "z-ai/glm-5.3"], [0.5, "moonshotai/kimi-k3"]] as const) {
      const fetchImpl = (async (input: string | URL | Request) => {
        const id = NEW_CHAT_LADDER.find((candidate) => String(input).includes(`/${candidate}/`))!;
        return Response.json(body(id, id === "z-ai/glm-5.3" ? glm53 : 1));
      }) as typeof fetch;
      await expect(selectChatModel({ fetchImpl, now: () => NOW })).resolves.toEqual({ model: expected, reason: "healthy" });
    }
  });
});
