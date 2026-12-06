import { describe, expect, test } from "bun:test";

import { BOTS_CALL_DEADLINE_MS, BOTS_STATUS_TTL_MS, BotsError, createBotsApi } from "./botsApi";

// TC-2766 items 1.6 + 1.8: every bots call answers within a deadline, and bots/status is one request per session token.

const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });

function hangingFetch(seen: AbortSignal[]) {
  return ((_input: unknown, init?: RequestInit) => {
    if (init?.signal) seen.push(init.signal);
    return new Promise<Response>(() => {}); // ignores the signal: the race still settles
  }) as typeof fetch;
}

describe("deadlines", () => {
  test("the default deadline leaves room for a slow link", () => {
    expect(BOTS_CALL_DEADLINE_MS).toBeGreaterThanOrEqual(10_000);
  });

  test("a JSON call that never answers fails as `failed` and aborts the request", async () => {
    const seen: AbortSignal[] = [];
    const api = createBotsApi({ baseUrl: "https://b.test", getToken: () => "t", fetch: hangingFetch(seen), deadlineMs: 10 });
    const caught = await api.listRequests().catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(BotsError);
    expect((caught as BotsError).code).toBe("failed");
    expect(seen[0]?.aborted).toBe(true);
  });

  test("a caller abort still rejects with the caller's reason, not `failed`", async () => {
    const api = createBotsApi({ baseUrl: "https://b.test", getToken: () => "t", fetch: hangingFetch([]), deadlineMs: 10_000 });
    const caller = new AbortController();
    const pending = api.getMainWeb(caller.signal).catch((e: unknown) => e);
    caller.abort(new DOMException("left", "AbortError"));
    expect(((await pending) as DOMException).name).toBe("AbortError");
  });

  test("a reply that never starts fails `failed` at the deadline", async () => {
    const api = createBotsApi({ baseUrl: "https://b.test", getToken: () => "t", fetch: hangingFetch([]), deadlineMs: 10 });
    const caught = await api.sendToMain("hi", () => {}).catch((e: unknown) => e);
    expect((caught as BotsError).code).toBe("failed");
  });

  test("a reply stream that outlives the deadline once started is not cut off", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await Bun.sleep(40);
        controller.enqueue(encoder.encode("event: done\ndata: {\"messageId\":\"m\"}\n\n"));
        controller.close();
      },
    });
    const api = createBotsApi({ baseUrl: "https://b.test", getToken: () => "t", fetch: (async () => new Response(stream)) as unknown as typeof fetch, deadlineMs: 10 });
    const events: unknown[] = [];
    await api.sendToMain("hi", (event) => events.push(event));
    expect(events).toEqual([{ type: "done", messageId: "m" }]);
  });
});

describe("bots/status dedupe", () => {
  function counting(respond: () => Promise<Response>) {
    let calls = 0;
    const fetchImpl = (() => { calls++; return respond(); }) as unknown as typeof fetch;
    return { fetchImpl, calls: () => calls };
  }

  test("concurrent callers share one request, and a success is reused within the TTL", async () => {
    let now = 0;
    const { fetchImpl, calls } = counting(async () => json({ enabled: true }));
    const api = createBotsApi({ baseUrl: "https://b.test", getToken: () => "t", fetch: fetchImpl, now: () => now });
    const [a, b, c] = await Promise.all([api.getBotsStatus(), api.getBotsStatus(), api.getBotsStatus()]);
    expect([a, b, c]).toEqual([{ enabled: true }, { enabled: true }, { enabled: true }]);
    expect(calls()).toBe(1);
    now += BOTS_STATUS_TTL_MS - 1;
    await api.getBotsStatus();
    expect(calls()).toBe(1);
    now += 2;
    await api.getBotsStatus();
    expect(calls()).toBe(2);
  });

  test("a failure is not kept: the next call asks again", async () => {
    let fail = true;
    const { fetchImpl, calls } = counting(async () => (fail ? new Response("", { status: 500 }) : json({ enabled: true })));
    const api = createBotsApi({ baseUrl: "https://b.test", getToken: () => "t", fetch: fetchImpl });
    expect(await api.getBotsStatus().catch((e: unknown) => (e as BotsError).code)).toBe("failed");
    fail = false;
    expect(await api.getBotsStatus()).toEqual({ enabled: true });
    expect(calls()).toBe(2);
  });

  test("a different session token (another account) never reads the cached answer", async () => {
    let token = "alice";
    const { fetchImpl, calls } = counting(async () => json({ enabled: token === "alice" }));
    const api = createBotsApi({ baseUrl: "https://b.test", getToken: () => token, fetch: fetchImpl });
    expect(await api.getBotsStatus()).toEqual({ enabled: true });
    token = "bob";
    expect(await api.getBotsStatus()).toEqual({ enabled: false });
    expect(calls()).toBe(2);
  });

  test("one caller leaving does not cancel the request another caller shares", async () => {
    let release!: () => void;
    const { fetchImpl, calls } = counting(() => new Promise<Response>((resolve) => { release = () => resolve(json({ enabled: true })); }));
    const api = createBotsApi({ baseUrl: "https://b.test", getToken: () => "t", fetch: fetchImpl });
    const leaving = new AbortController();
    const first = api.getBotsStatus(leaving.signal).catch((e: unknown) => e);
    const second = api.getBotsStatus();
    leaving.abort(new DOMException("left", "AbortError"));
    expect(((await first) as DOMException).name).toBe("AbortError");
    release();
    expect(await second).toEqual({ enabled: true });
    expect(calls()).toBe(1);
  });

  test("signed out answers disabled without a request", async () => {
    const { fetchImpl, calls } = counting(async () => json({ enabled: true }));
    const api = createBotsApi({ baseUrl: "https://b.test", getToken: () => null, fetch: fetchImpl });
    expect(await api.getBotsStatus()).toEqual({ enabled: false });
    expect(calls()).toBe(0);
  });
});
