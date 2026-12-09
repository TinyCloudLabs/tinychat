import { afterEach, describe, expect, test } from "bun:test";
import { __resetDedupedForTests } from "./dedupedFetch";
import { fetchEnrichedChatModels } from "./chatModels";
import { markFeedFresh, noteScreen, resetLanesForTests } from "./localFirst/requestLanes";

afterEach(() => {
  resetLanesForTests();
  __resetDedupedForTests();
});

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

describe("fetchEnrichedChatModels", () => {
  test("defers GET /api/chat/models on Feed landing until Feed finishes, and deduplicates per backend + token", async () => {
    noteScreen(true);
    const calls: string[] = [];
    const api = {
      async get<T>(path: string): Promise<T> {
        calls.push(path);
        return { models: [{ id: "openai/gpt-5", contextLength: 256_000 }] } as T;
      },
    };

    const held = fetchEnrichedChatModels({ backendUrl: "https://api.example", token: "tok-a", api });
    await flushMicrotasks();
    expect(calls).toEqual([]);

    markFeedFresh();
    const models = await held;
    expect(calls).toEqual(["/api/chat/models"]);
    expect(models?.length).toBeGreaterThan(0);

    // Same backendUrl + token reuses deduped cache; different token asks on its own.
    await fetchEnrichedChatModels({ backendUrl: "https://api.example", token: "tok-a", api });
    expect(calls).toEqual(["/api/chat/models"]);

    await fetchEnrichedChatModels({ backendUrl: "https://api.example", token: "tok-b", api });
    expect(calls).toEqual(["/api/chat/models", "/api/chat/models"]);
  });

  test("runs immediately when landing off-Feed and honors cancellation while held", async () => {
    noteScreen(false);
    let calls = 0;
    const api = {
      async get<T>(): Promise<T> {
        calls += 1;
        return { models: [] } as T;
      },
    };

    const immediate = await fetchEnrichedChatModels({ backendUrl: "https://api.example", token: "tok-a", api });
    expect(calls).toBe(1);
    expect(immediate?.length).toBeGreaterThan(0);

    resetLanesForTests();
    noteScreen(true);
    let cancelled = false;
    const held = fetchEnrichedChatModels({
      backendUrl: "https://api.example",
      token: "tok-c",
      api,
      isCancelled: () => cancelled,
    });
    cancelled = true;
    markFeedFresh();
    expect(await held).toBeNull();
    expect(calls).toBe(1);
  });
});
