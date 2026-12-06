import { afterEach, describe, expect, test } from "bun:test";
import { __resetDedupedForTests, dedupedRequest, invalidateDeduped } from "./dedupedFetch";

afterEach(() => __resetDedupedForTests());

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("dedupedRequest", () => {
  test("concurrent callers share one in-flight request", async () => {
    let calls = 0;
    const gate = deferred<string>();
    const load = () => { calls += 1; return gate.promise; };
    const a = dedupedRequest("k", load, { ttlMs: 1_000 });
    const b = dedupedRequest("k", load, { ttlMs: 1_000 });
    const c = dedupedRequest("k", load, { ttlMs: 1_000 });
    gate.resolve("caps");
    expect(await Promise.all([a, b, c])).toEqual(["caps", "caps", "caps"]);
    expect(calls).toBe(1);
  });

  test("a success is reused until the TTL passes, then asked again", async () => {
    let at = 0;
    let calls = 0;
    const load = async () => ++calls;
    const opts = { ttlMs: 100, now: () => at };
    expect(await dedupedRequest("k", load, opts)).toBe(1);
    at = 99;
    expect(await dedupedRequest("k", load, opts)).toBe(1);
    at = 100;
    expect(await dedupedRequest("k", load, opts)).toBe(2);
    expect(calls).toBe(2);
  });

  test("two accounts never share an answer", async () => {
    const seen: string[] = [];
    const load = (account: string) => async () => { seen.push(account); return account; };
    expect(await dedupedRequest("caps\u0000alice", load("alice"), { ttlMs: 1_000 })).toBe("alice");
    expect(await dedupedRequest("caps\u0000bob", load("bob"), { ttlMs: 1_000 })).toBe("bob");
    expect(seen).toEqual(["alice", "bob"]);
  });

  test("a failure is not cached: every waiter sees it and the next caller asks again", async () => {
    let calls = 0;
    const gate = deferred<string>();
    const failing = () => { calls += 1; return gate.promise; };
    const a = dedupedRequest("k", failing, { ttlMs: 1_000 });
    const b = dedupedRequest("k", failing, { ttlMs: 1_000 });
    gate.reject(new Error("offline"));
    await expect(a).rejects.toThrow("offline");
    await expect(b).rejects.toThrow("offline");
    expect(await dedupedRequest("k", async () => { calls += 1; return "ok"; }, { ttlMs: 1_000 })).toBe("ok");
    expect(calls).toBe(2);
  });

  test("a synchronous throw from the loader rejects instead of throwing", async () => {
    const run = dedupedRequest("k", () => { throw new Error("boom"); }, { ttlMs: 1_000 });
    await expect(run).rejects.toThrow("boom");
  });

  test("invalidate forgets one key or every key under a prefix", async () => {
    let calls = 0;
    const load = async () => ++calls;
    await dedupedRequest("a\u0000x", load, { ttlMs: 1_000 });
    await dedupedRequest("a\u0000y", load, { ttlMs: 1_000 });
    invalidateDeduped("a\u0000x");
    expect(await dedupedRequest("a\u0000x", load, { ttlMs: 1_000 })).toBe(3);
    expect(await dedupedRequest("a\u0000y", load, { ttlMs: 1_000 })).toBe(2);
    invalidateDeduped("a\u0000", { prefix: true });
    expect(await dedupedRequest("a\u0000y", load, { ttlMs: 1_000 })).toBe(4);
  });
});
