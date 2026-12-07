// A session restored through the owner's renewal lease runs past its SIWE's signed end. The transcript-writer grant
// takes its end from the verify-renewal bearer (the end the backend checks it against), is re-minted when that end
// moves out, and a session that cannot mint one is told to the user, not only logged.
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { DelegationResponse } from "@tinyboilerplate/core";
import type { SessionStore } from "@tinyboilerplate/client";
import { subscribeTranscriptDeliveryStalled, transcriptDeliveryStalled } from "./transcriptDeliveryState";

const previousHTMLElement = globalThis.HTMLElement;
const previousCustomElements = globalThis.customElements;
globalThis.HTMLElement ??= class {} as never;
globalThis.customElements ??= { define: () => {}, get: () => undefined } as never;
// Test-only module-loading boundary: web-sdk defines a custom element at import time.
const { clearTranscriptDelegationSchedule, ensureTranscriptWriterDelegation } = await import("./transcriptDelegation");

const DAY = 86_400_000;
const HOUR = 3_600_000;
const address = "0x0000000000000000000000000000000000000abc";
const SESSION_DID = "did:key:z6MkRenewalTestSessionKey";
const originalFetch = globalThis.fetch;
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
afterAll(() => {
  if (previousHTMLElement) globalThis.HTMLElement = previousHTMLElement;
  else Reflect.deleteProperty(globalThis, "HTMLElement");
  if (previousCustomElements) globalThis.customElements = previousCustomElements;
  else Reflect.deleteProperty(globalThis, "customElements");
});
afterEach(() => {
  clearTranscriptDelegationSchedule(address);
  globalThis.fetch = originalFetch;
  if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
  else Reflect.deleteProperty(globalThis, "navigator");
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

function memoryStorage(): Storage {
  const rows = new Map<string, string>();
  return {
    get length() { return rows.size; },
    clear: () => rows.clear(),
    getItem: (name) => rows.get(name) ?? null,
    key: (index) => [...rows.keys()][index] ?? null,
    removeItem: (name) => { rows.delete(name); },
    setItem: (name, value) => { rows.set(name, value); },
  };
}

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** A bearer the way the backend issues it at verify-renewal: the renewal claim names the session key and its end. */
const bearer = (renewal?: { sessionDid: string; end: number }) =>
  `${b64url({ alg: "HS256" })}.${b64url({ sub: address, ...(renewal ? { renewal } : {}) })}.signature`;

interface Options {
  /** The SIWE's signed end, relative to now. */
  signedEnd: number;
  /** The renewed end the bearer carries, relative to now; omitted for a bearer without a renewal. */
  renewedEnd?: number;
  /** The session key the bearer's renewal names; the session's own by default. */
  renewalFor?: string;
  status?: Partial<DelegationResponse>;
  /** The backend's answer to the grant POST. */
  post?: { status: number; body: unknown };
}

function harness(options: Options) {
  const now = Date.now();
  const mints: Array<Record<string, unknown>> = [];
  const operations: string[] = [];
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: memoryStorage() });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { locks: { request: async (_name: string, _options: unknown, action: (lock: object) => Promise<unknown>) => action({}) } },
  });
  const status: DelegationResponse = { status: "none", expiresAt: null, verified: false, delivery: "enabled", ...options.status };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    operations.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "/api/delegations/status") return Response.json(status);
    if (path === "/api/server-info") return Response.json({ did: `did:pkh:eip155:1:${address}` });
    if (path === "/api/delegations") {
      const answer = options.post ?? { status: 200, body: { status: "active", verified: true, delivery: "enabled", expiresAt: null } };
      return Response.json(answer.body, { status: answer.status });
    }
    throw new Error(`Unexpected request: ${path}`);
  }) as typeof fetch;
  const db = {
    query: async () => ({ ok: true, data: { rows: [["connector_state"], ["connector_meeting"]] } }),
    execute: async () => { throw new Error("The schema already exists"); },
  };
  const tcw = {
    address: () => address, chainId: () => 1, hosts: ["https://node.tinycloud.xyz"],
    session: () => ({
      siwe: `URI: ${SESSION_DID}#${SESSION_DID.slice(8)}\nExpiration Time: ${new Date(now + options.signedEnd).toISOString()}`,
      signature: "0xsigned",
      chainId: 1,
    }),
    sql: { db: () => db },
    delegateTo: async (_did: string, _permissions: unknown, mint: Record<string, unknown>) => {
      mints.push(mint);
      return { prompted: false, delegation: {
        cid: "bafy-transcript-test", delegationHeader: { Authorization: "Bearer eyJhbGciOiJFZERTQSJ9.eyJhdHQiOnt9fQ.signature" },
        spaceId: `did:pkh:eip155:1:${address}:applications`, path: "xyz.tinycloud.tinychat/connectors",
        actions: ["tinycloud.sql/read", "tinycloud.sql/write"],
        resources: [],
        expiry: new Date(now + 29 * DAY), delegateDID: `did:pkh:eip155:1:${address}`,
      } };
    },
  } as unknown as TinyCloudWeb;
  const token = bearer(options.renewedEnd === undefined ? undefined : { sessionDid: options.renewalFor ?? SESSION_DID, end: Math.floor((now + options.renewedEnd) / 1000) });
  const sessionStore = { getToken: () => token, getAddress: () => address, isExpired: () => false } as unknown as SessionStore;
  const run = () => ensureTranscriptWriterDelegation({ tcw, sessionStore, backendUrl: "https://localhost:31314" });
  return { mints, operations, run };
}

describe("transcript-writer grant on a lease-renewed session", () => {
  it("mints past the SIWE's signed end, up to the renewed end the bearer carries", async () => {
    const f = harness({ signedEnd: -HOUR, renewedEnd: 3 * DAY, status: { status: "expired", expiresAt: new Date(Date.now() - HOUR).toISOString() } });
    expect(await f.run()).toBe("active");
    expect(f.mints).toHaveLength(1);
    const expiry = f.mints[0].expiry as number;
    expect(expiry).toBeLessThanOrEqual(3 * DAY);
    expect(expiry).toBeGreaterThan(3 * DAY - 60_000);
    expect(f.operations).toContain("POST /api/delegations");
    expect(transcriptDeliveryStalled()).toBe(false);
  });

  it("caps the grant at 89 days (TC-4601) when the lease runs longer", async () => {
    const f = harness({ signedEnd: -HOUR, renewedEnd: 120 * DAY });
    expect(await f.run()).toBe("active");
    expect(f.mints[0].expiry).toBe(89 * DAY);
  });

  it("re-mints a grant that is running out once the lease moves the session's end out", async () => {
    const running = { status: "active" as const, verified: true, expiresAt: new Date(Date.now() + 2 * DAY).toISOString() };
    // The grant ends with the signed end and the bearer has no renewal: nothing to gain, no mint.
    const plain = harness({ signedEnd: 2 * DAY, status: running });
    expect(await plain.run()).toBe("active");
    expect(plain.mints).toHaveLength(0);
    // The same grant under a bearer renewed to 60 days is re-minted.
    clearTranscriptDelegationSchedule(address);
    const renewed = harness({ signedEnd: 2 * DAY, renewedEnd: 60 * DAY, status: running });
    expect(await renewed.run()).toBe("active");
    expect(renewed.mints).toHaveLength(1);
  });

  it("does not take a renewal that names another session key", async () => {
    const f = harness({ signedEnd: -HOUR, renewedEnd: 3 * DAY, renewalFor: "did:key:z6MkSomeoneElse" });
    expect(await f.run()).toBe("unavailable");
    expect(f.mints).toHaveLength(0);
  });
});

describe("transcript-writer grant that cannot be re-minted", () => {
  it("tells the user when the session has ended and no grant is held, and clears it on sign-out", async () => {
    const seen: boolean[] = [];
    const unsubscribe = subscribeTranscriptDeliveryStalled(() => seen.push(transcriptDeliveryStalled()));
    try {
      const f = harness({ signedEnd: -HOUR });
      expect(await f.run()).toBe("unavailable");
      expect(f.mints).toHaveLength(0);
      expect(transcriptDeliveryStalled()).toBe(true);
      clearTranscriptDelegationSchedule(address);
      expect(transcriptDeliveryStalled()).toBe(false);
      expect(seen).toEqual([true, false]);
    } finally {
      unsubscribe();
    }
  });

  it("tells the user when the backend refuses the new grant, and stops once a grant is accepted", async () => {
    const refused = harness({ signedEnd: DAY, post: { status: 400, body: { error: "session_expired" } } });
    expect(await refused.run()).toBe("unavailable");
    expect(refused.operations).toContain("POST /api/delegations");
    expect(transcriptDeliveryStalled()).toBe(true);

    // A later session that can mint clears it.
    const accepted = harness({ signedEnd: DAY });
    expect(await accepted.run()).toBe("active");
    expect(transcriptDeliveryStalled()).toBe(false);
  });

  it("does not claim a problem while the grant it holds is still valid or an outage is the cause", async () => {
    const held = harness({
      signedEnd: -HOUR,
      status: { status: "active", verified: true, expiresAt: new Date(Date.now() + 10 * DAY).toISOString() },
    });
    expect(await held.run()).toBe("active");
    expect(transcriptDeliveryStalled()).toBe(false);

    const outage = harness({ signedEnd: DAY, post: { status: 503, body: { error: "unavailable" } } });
    expect(await outage.run()).toBe("unavailable");
    expect(transcriptDeliveryStalled()).toBe(false);
  });
});
