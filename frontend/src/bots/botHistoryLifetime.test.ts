import { describe, expect, test } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { BOT_HISTORY_KEY_MAX_MS } from "./botHistoryKey";
import { historyAccessFor } from "./botHistoryAccess";
import type { AuthorizeBotHistoryOptions } from "./historyAuthorization";

describe("botHistory foreground grant lifetime", () => {
  test("historyAccessFor requests BOT_HISTORY_KEY_MAX_MS (30 days) on foreground authorization", async () => {
    const calls: Array<AuthorizeBotHistoryOptions | undefined> = [];
    const fakeTcw = { session: () => ({ address: "owner", sessionKey: "a" }) } as unknown as TinyCloudWeb;
    const access = historyAccessFor(fakeTcw, async (_tcw, _connect, _status, options) => {
      calls.push(options);
    });

    await access.authorize();

    expect(calls).toEqual([{ expiryMs: expect.any(Number) }]);
    expect(calls[0]?.expiryMs).toBe(BOT_HISTORY_KEY_MAX_MS);
    expect(calls[0]?.expiryMs).toBe(30 * 86_400_000);
  });

  test("overlapping history checks share one request only within the same active session", async () => {
    let sessionKey = "a";
    const tcw = { session: () => ({ address: "owner", sessionKey }) } as unknown as TinyCloudWeb;
    const attempts: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
    const access = historyAccessFor(tcw, () => {
      const attempt = Promise.withResolvers<void>();
      attempts.push(attempt);
      return attempt.promise;
    });
    const first = access.authorize();
    expect(access.authorize()).toBe(first);
    sessionKey = "b";
    const next = access.authorize();
    expect(attempts).toHaveLength(2);
    attempts[0]!.resolve();
    await expect(first).rejects.toThrow("history_session_changed");
    expect(access.authorize()).toBe(next);
    attempts[1]!.resolve();
    await next;
    const fresh = access.authorize();
    expect(attempts).toHaveLength(3);
    attempts[2]!.resolve();
    await fresh;
  });
});
