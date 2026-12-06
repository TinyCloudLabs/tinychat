import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Capacitor } from "@capacitor/core";
import { SessionStore } from "@tinyboilerplate/client";
import {
  APP_SESSION_STORAGE_KEY,
  getAppSessionStore,
  resetAppSessionStoreForTest,
  startAndroidSessionHydration,
} from "./androidSessionStore";
import { fetchSignatureProxy } from "./signatureClient";
import { botsApi } from "../bots/botsApi";
import { courierPeersApi } from "../bots/courier/courierPeersApi";
import { readBackendSession } from "../bots/botHistoryKey";
import { verify } from "./vendor/redpill-verifier/verify";
import { checkTdxQuote } from "./vendor/redpill-verifier/verifiers/cloud-api";

// TC-4554: on Android the bearer lives only in the Keystore-backed store. Every backend reader must read it from
// there; a localStorage-backed store sees nothing and the call goes out with no Authorization header.

const BEARER = "android-keystore-bearer";
const ADDRESS = "0x00000000000000000000000000000000000000aa";

const origIsNative = Capacitor.isNativePlatform;
const origGetPlatform = Capacitor.getPlatform;
const origLocalStorage = globalThis.localStorage;
const origFetch = globalThis.fetch;
const mockLocal = new Map<string, string>();
let sent: Array<{ url: string; authorization: string | null }> = [];

function fakeAndroidPlugin(sealed: Map<string, string>) {
  return {
    async get({ key }: { key: string }) {
      return { value: sealed.get(key) ?? null };
    },
    async set({ key, value }: { key: string; value: string }) {
      sealed.set(key, value);
    },
    async remove({ key }: { key: string }) {
      sealed.delete(key);
    },
  };
}

beforeEach(async () => {
  mockLocal.clear();
  sent = [];
  resetAppSessionStoreForTest();
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (name: string) => mockLocal.get(name) ?? null,
      setItem: (name: string, value: string) => void mockLocal.set(name, value),
      removeItem: (name: string) => void mockLocal.delete(name),
      clear: () => mockLocal.clear(),
    },
    writable: true,
    configurable: true,
  });
  Capacitor.isNativePlatform = () => true;
  Capacitor.getPlatform = () => "android";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
    return new Response(JSON.stringify({ enabled: true, peers: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const sealed = new Map<string, string>([
    [APP_SESSION_STORAGE_KEY, JSON.stringify({ token: BEARER, expiresAt: Date.now() + 3_600_000, address: ADDRESS })],
  ]);
  startAndroidSessionHydration(fakeAndroidPlugin(sealed));
  expect(await getAppSessionStore().hydrate()).toBe("ready");
});

afterEach(() => {
  Capacitor.isNativePlatform = origIsNative;
  Capacitor.getPlatform = origGetPlatform;
  globalThis.fetch = origFetch;
  resetAppSessionStoreForTest();
  Object.defineProperty(globalThis, "localStorage", { value: origLocalStorage, writable: true, configurable: true });
});

describe("backend readers on Android take the bearer from the Keystore-backed store", () => {
  test("the setup holds the session only in the Keystore store; a localStorage store has none", () => {
    expect(mockLocal.size).toBe(0);
    expect(getAppSessionStore().getToken()).toBe(BEARER);
    expect(new SessionStore(APP_SESSION_STORAGE_KEY).getToken()).toBeNull();
  });

  test("botsApi sends the bearer", async () => {
    await botsApi.getBotsStatus();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.authorization).toBe(`Bearer ${BEARER}`);
    expect(mockLocal.size).toBe(0);
  });

  test("signatureClient sends the bearer", async () => {
    await fetchSignatureProxy("chatcmpl-1", "model-a");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toContain("/api/signature/chatcmpl-1");
    expect(sent[0]?.authorization).toBe(`Bearer ${BEARER}`);
    expect(mockLocal.size).toBe(0);
  });

  test("courierPeersApi sends the bearer", async () => {
    await courierPeersApi.listPeers();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.authorization).toBe(`Bearer ${BEARER}`);
    expect(mockLocal.size).toBe(0);
  });

  test("the bot history reader sees the signed-in account", () => {
    expect(readBackendSession()).toEqual({ token: BEARER, address: ADDRESS });
  });

  test("the verifier signature fetch sends the bearer", async () => {
    await verify("chatcmpl-1", { apiKey: "unused" }).catch(() => undefined);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toContain("/api/signature/chatcmpl-1");
    expect(sent[0]?.authorization).toBe(`Bearer ${BEARER}`);
    expect(mockLocal.size).toBe(0);
  });

  test("the verifier quote check sends the bearer", async () => {
    await checkTdxQuote("abcd");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toContain("/api/phala-verify");
    expect(sent[0]?.authorization).toBe(`Bearer ${BEARER}`);
    expect(mockLocal.size).toBe(0);
  });
});
