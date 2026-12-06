import { describe, expect, test } from "bun:test";
import { createWebSignInPrefetch } from "./webSignInPrefetch";

const backend = "https://api.example.test";
const address = "0x1234567890123456789012345678901234567890";
const MIN = 60_000;

function attempt() {
  let now = 1_000;
  const requests: (string | undefined)[] = [];
  const prefetch = createWebSignInPrefetch(backend, {
    now: () => now,
    requestNonce: async (_url, owner) => { requests.push(owner); return `nonce-${requests.length}`; },
  });
  return { prefetch, requests, advance: (ms: number) => { now += ms; }, clock: () => now };
}

describe("web sign-in prefetch age", () => {
  test("a connect screen open for six minutes signs with a nonce fetched at signing time", async () => {
    const t = attempt();
    t.advance(6 * MIN);
    expect(await t.prefetch.nonceForSigning(address)).toBe("nonce-2");
    expect(t.requests).toEqual([undefined, address]);
    expect(t.prefetch.nonceIssuedAt?.()).toBe(t.clock());
  });

  test("a nonce prefetched ten seconds earlier is reused without another request", async () => {
    const t = attempt();
    t.advance(10_000);
    expect(await t.prefetch.nonceForSigning(address)).toBe("nonce-1");
    expect(t.requests).toEqual([undefined]);
    expect(t.prefetch.nonceIssuedAt?.()).toBe(1_000);
  });

  test("a prefetched nonce is reused up to three minutes and replaced from then on", async () => {
    const young = attempt();
    young.advance(3 * MIN - 1);
    expect(await young.prefetch.nonceForSigning(address)).toBe("nonce-1");
    const old = attempt();
    old.advance(3 * MIN);
    expect(await old.prefetch.nonceForSigning(address)).toBe("nonce-2");
  });
});
