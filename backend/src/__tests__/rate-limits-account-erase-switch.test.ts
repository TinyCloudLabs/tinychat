import { describe, expect, test } from "bun:test";
import express from "express";
import { ACCOUNT_ERASE_LIMIT, applyRateLimiters } from "../rate-limits.js";

// TC-4416: with the account erase switch off, /api/account/erase has no bucket of its own: it is limited and counted as any other
// path that no route serves. With it on, it gets the small erase bucket.
const SESSION_KEY = "synthetic-session-signing-key";
const ERASE_PATH = "/api/account/erase";

async function post(options: { accountErase?: boolean }, tries: number) {
  const app = express();
  const { globalRoutes } = applyRateLimiters(app, { sessionKey: SESSION_KEY, ...options });
  const server = await new Promise<import("http").Server>((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  const { port } = server.address() as { port: number };
  try {
    const statuses: number[] = [];
    for (let i = 0; i < tries; i++) {
      statuses.push((await fetch(`http://127.0.0.1:${port}${ERASE_PATH}`, { method: "POST" })).status);
    }
    return { statuses, counted: globalRoutes.top().top.map((route) => route.route) };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("rate limits for the account erase path", () => {
  test("off: answered by the global bucket and counted there, no erase limit", async () => {
    const { statuses, counted } = await post({ accountErase: false }, ACCOUNT_ERASE_LIMIT + 2);
    expect(statuses.every((status) => status === 404)).toBe(true);
    expect(counted).toContain("POST /api/*");
  });

  test("on: the erase bucket refuses the tries over its anonymous limit and the global bucket does not count them", async () => {
    const { statuses, counted } = await post({ accountErase: true }, ACCOUNT_ERASE_LIMIT + 2);
    expect(statuses.slice(0, ACCOUNT_ERASE_LIMIT).every((status) => status === 404)).toBe(true);
    expect(statuses.slice(ACCOUNT_ERASE_LIMIT)).toEqual([429, 429]);
    expect(counted).not.toContain("POST /api/*");
  });
});
