import { afterEach, describe, expect, test } from "bun:test";
import { fetchServerInfoDid } from "./backendAttestation";
import { fetchFirefliesServerImportCapability } from "./connectors/firefliesServerImportFeature";
import { __resetDedupedForTests } from "./dedupedFetch";
import { __resetServerInfoForTests, fetchServerInfo } from "./serverInfo";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  __resetServerInfoForTests();
  __resetDedupedForTests();
});

describe("shared /api/server-info client", () => {
  test("deduplicates concurrent and subsequent callers across fetchServerInfoDid and fireflies capability within TTL", async () => {
    let calls = 0;
    let resolveFetch: ((res: Response) => void) | undefined;
    globalThis.fetch = (async () => {
      calls += 1;
      return await new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    }) as typeof fetch;

    const didPromise = fetchServerInfoDid("https://api.example");
    const capController = new AbortController();
    const capPromise = fetchFirefliesServerImportCapability(
      "https://api.example/",
      globalThis.fetch,
      capController.signal,
    );
    const rawPromise = fetchServerInfo("https://api.example");

    expect(calls).toBe(1);
    resolveFetch!(
      new Response(
        JSON.stringify({
          did: "did:pkh:eip155:1:0x0000000000000000000000000000000000000001",
          capabilities: { firefliesServerImport: true },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const [did, cap, raw] = await Promise.all([didPromise, capPromise, rawPromise]);
    expect(did).toBe("did:pkh:eip155:1:0x0000000000000000000000000000000000000001");
    expect(cap).toEqual({ firefliesServerImport: true });
    expect(raw?.did).toBe(did);

    // Subsequent reads within the 60s TTL reuse the cached response without a second fetch.
    expect(await fetchServerInfoDid("https://api.example")).toBe(did);
    expect(await fetchFirefliesServerImportCapability("https://api.example")).toEqual({
      firefliesServerImport: true,
    });
    expect(calls).toBe(1);
  });

  test("aborting one caller's AbortSignal does not abort or poison a concurrent caller", async () => {
    let calls = 0;
    let resolveFetch: ((res: Response) => void) | undefined;
    globalThis.fetch = (async (_input, init) => {
      calls += 1;
      expect(init?.signal).toBeUndefined();
      return await new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    }) as typeof fetch;

    const firstController = new AbortController();
    const first = fetchFirefliesServerImportCapability(
      "https://api.example",
      globalThis.fetch,
      firstController.signal,
    );
    const second = fetchServerInfoDid("https://api.example");

    firstController.abort();
    expect(await first).toEqual({ firefliesServerImport: false });

    resolveFetch!(
      new Response(JSON.stringify({ did: "did:key:zServer" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    expect(await second).toBe("did:key:zServer");
    expect(calls).toBe(1);
  });

  test("does not cache HTTP or network failures and retries after __resetServerInfoForTests", async () => {
    let calls = 0;
    let healthy = false;
    globalThis.fetch = (async () => {
      calls += 1;
      if (!healthy) return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify({ did: "did:key:zRecovered" }), { status: 200 });
    }) as typeof fetch;

    expect(await fetchServerInfoDid("https://api.example")).toBeNull();
    healthy = true;
    expect(await fetchServerInfoDid("https://api.example")).toBe("did:key:zRecovered");
    expect(calls).toBe(2);

    // Within TTL the healthy value stays cached until explicitly reset.
    expect(await fetchServerInfoDid("https://api.example")).toBe("did:key:zRecovered");
    expect(calls).toBe(2);

    __resetServerInfoForTests();
    expect(await fetchServerInfoDid("https://api.example")).toBe("did:key:zRecovered");
    expect(calls).toBe(3);
  });
});
