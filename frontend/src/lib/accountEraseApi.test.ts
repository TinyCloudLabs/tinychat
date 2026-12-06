import { expect, test } from "bun:test";
import type { SessionStore } from "@tinyboilerplate/client";
import { ACCOUNT_ERASE_PATH, createAccountEraseClient } from "./accountEraseApi";

const SENTINEL = "sentinel-session-token-31ab";
const BASE = "https://api.example";

function setup(answer: (() => Response) | Error, session: { token?: string | null; expired?: boolean } = {}) {
  const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
  let cleared = 0;
  const sessionStore = {
    getToken: () => (session.token === undefined ? SENTINEL : session.token),
    isExpired: () => session.expired ?? false,
    clear: () => { cleared += 1; },
  } as unknown as SessionStore;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    if (answer instanceof Error) throw answer;
    return answer();
  }) as typeof fetch;
  return { client: createAccountEraseClient(BASE, { sessionStore, fetchImpl }), requests, cleared: () => cleared };
}

test("posts to the one erase path with the bearer and the CSRF header, and no body", async () => {
  const t = setup(() => Response.json({ status: "complete", steps: [] }));
  expect(await t.client.erase()).toEqual({ status: "complete" });
  expect(t.requests).toHaveLength(1);
  const [{ url, init }] = t.requests;
  expect(url).toBe(`${BASE}${ACCOUNT_ERASE_PATH}`);
  expect(init?.method).toBe("POST");
  expect(init?.body).toBeUndefined();
  expect(init?.headers).toEqual({ Authorization: `Bearer ${SENTINEL}`, "X-Requested-With": "XMLHttpRequest" });
});

test("only a 200 that says complete is complete", async () => {
  expect(await setup(() => Response.json({ status: "pending", steps: [] }, { status: 202 })).client.erase()).toEqual({ status: "pending" });
  // A 202 that claims complete, and a 200 that says anything else, are not confirmed.
  expect(await setup(() => Response.json({ status: "complete" }, { status: 202 })).client.erase()).toEqual({ status: "pending" });
  expect(await setup(() => Response.json({ status: "pending" }, { status: 200 })).client.erase()).toEqual({ status: "pending" });
  expect(await setup(() => Response.json({ ok: true }, { status: 200 })).client.erase()).toEqual({ status: "rejected", httpStatus: 200 });
  expect(await setup(() => new Response("not json", { status: 200 })).client.erase()).toEqual({ status: "rejected", httpStatus: 200 });
});

test("a refusal is a retry for 429 and 5xx and a rejection otherwise, with the session left alone", async () => {
  for (const status of [429, 500, 503]) {
    const t = setup(() => Response.json({ error: "erase_unavailable" }, { status }));
    expect(await t.client.erase()).toEqual({ status: "retryable", httpStatus: status });
    expect(t.cleared()).toBe(0);
  }
  expect(await setup(() => Response.json({}, { status: 403 })).client.erase()).toEqual({ status: "rejected", httpStatus: 403 });
});

test("an unreachable server is offline, and nothing leaves the browser without a usable session", async () => {
  expect(await setup(new Error("network")).client.erase()).toEqual({ status: "offline" });
  const noToken = setup(() => Response.json({ status: "complete" }), { token: null });
  expect(await noToken.client.erase()).toEqual({ status: "unauthenticated" });
  expect(noToken.requests).toEqual([]);
  const expired = setup(() => Response.json({ status: "complete" }), { expired: true });
  expect(await expired.client.erase()).toEqual({ status: "unauthenticated" });
  expect(expired.requests).toEqual([]);
  expect(expired.cleared()).toBe(1);
});

test("a rejected bearer signs the browser out", async () => {
  const t = setup(() => Response.json({ error: "invalid_token" }, { status: 401 }));
  expect(await t.client.erase()).toEqual({ status: "unauthenticated" });
  expect(t.cleared()).toBe(1);
});
