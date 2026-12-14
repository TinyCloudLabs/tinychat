import { describe, expect, test } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { BOT_HISTORY_KEY_MAX_MS } from "./botHistoryKey";
import { historyAccessFor } from "./botHistoryAccess";
import type { AuthorizeBotHistoryOptions } from "./historyAuthorization";

describe("botHistory foreground grant lifetime", () => {
  test("historyAccessFor requests BOT_HISTORY_KEY_MAX_MS (30 days) on foreground authorization", async () => {
    const calls: Array<AuthorizeBotHistoryOptions | undefined> = [];
    const fakeTcw = {} as TinyCloudWeb;
    const access = historyAccessFor(fakeTcw, async (_tcw, _connect, _status, options) => {
      calls.push(options);
    });

    await access.authorize();

    expect(calls).toEqual([{ expiryMs: expect.any(Number) }]);
    expect(calls[0]?.expiryMs).toBe(BOT_HISTORY_KEY_MAX_MS);
    expect(calls[0]?.expiryMs).toBe(30 * 86_400_000);
  });
});
