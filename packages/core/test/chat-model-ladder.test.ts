import { describe, expect, test } from "bun:test";
import { CHAT_MODEL_LADDER, DEFAULT_CHAT_MODEL, OFFERED_CHAT_MODELS, isOfferedChatModel } from "../src/chatModels";

describe("the order new conversations walk", () => {
  test("holds every offered model exactly once, so no offered model is skipped and none is invented", () => {
    expect([...CHAT_MODEL_LADDER].sort()).toEqual(OFFERED_CHAT_MODELS.map(({ id }) => id).sort());
    expect(CHAT_MODEL_LADDER.every(isOfferedChatModel)).toBe(true);
  });

  test("the fallback for a new conversation is its first entry", () => {
    expect(DEFAULT_CHAT_MODEL).toBe(CHAT_MODEL_LADDER[0]);
    expect(DEFAULT_CHAT_MODEL).toBe("z-ai/glm-5.3");
  });
});
