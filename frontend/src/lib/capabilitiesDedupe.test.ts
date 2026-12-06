// Item 1.8: the non-secret capability and config reads make one request per account, not one per caller.
import { afterEach, describe, expect, test } from "bun:test";
import { createHostedAssemblyAiClient } from "./assemblyai";
import { createBillingClient } from "./billingApi";
import { __resetDedupedForTests } from "./dedupedFetch";
import { createPrivateCloudApi } from "./privateCloud";

afterEach(() => __resetDedupedForTests());

const store = (token: string | null) => ({ getToken: () => token, isExpired: () => false, clear: () => {} }) as never;

function countingFetch(body: unknown, status = 200) {
  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(String(url));
    await Promise.resolve();
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as never;
  return { urls, fetchImpl };
}

describe("private-cloud capabilities", () => {
  test("three callers (each with its own client) make one request; another account asks on its own", async () => {
    const net = countingFetch({ max_bytes: 1, admission: "open" });
    const make = (token: string) => createPrivateCloudApi("https://api.example", { sessionStore: store(token), fetchImpl: net.fetchImpl });
    const answers = await Promise.all([make("alice").capabilities(), make("alice").capabilities(), make("alice").capabilities()]);
    expect(answers.every((answer) => answer.admission === "open")).toBe(true);
    expect(net.urls).toHaveLength(1);
    await make("bob").capabilities();
    expect(net.urls).toHaveLength(2);
  });

  test("a failed check is not kept", async () => {
    let fail = true;
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(String(url));
      return fail ? new Response("Not Found", { status: 404 }) : new Response(JSON.stringify({ admission: "open" }), { status: 200 });
    }) as never;
    const client = createPrivateCloudApi("https://api.example", { sessionStore: store("alice"), fetchImpl });
    await expect(client.capabilities()).rejects.toBeDefined();
    fail = false;
    expect((await client.capabilities()).admission).toBe("open");
    expect(urls).toHaveLength(2);
  });
});

describe("hosted AssemblyAI capabilities", () => {
  test("concurrent callers share one request per account", async () => {
    const net = countingFetch({ speaker_labels: true });
    const make = (token: string) => createHostedAssemblyAiClient({ backendUrl: "https://api.example", sessionStore: store(token), fetchImpl: net.fetchImpl });
    await Promise.all([make("alice").capabilities(), make("alice").capabilities(), make("alice").capabilities()]);
    expect(net.urls).toHaveLength(1);
    await make("bob").capabilities();
    expect(net.urls).toHaveLength(2);
  });
});

describe("billing config", () => {
  test("two overlapping callers share one public request", async () => {
    const urls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return new Response(JSON.stringify({ paywallEnabled: false, tiers: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    try {
      const client = createBillingClient("https://api.example", store("alice"));
      const [a, b] = await Promise.all([client.getConfig(), client.getConfig()]);
      expect(a).toEqual(b);
      expect(urls.filter((url) => url.endsWith("/api/billing/config"))).toHaveLength(1);
    } finally {
      globalThis.fetch = original;
    }
  });
});
