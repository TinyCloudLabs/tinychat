// A sign-in with the renewal-wrapped OpenKey client (a grant with no whole-network decrypt) reaches OpenKey's one-time
// account setup when the SDK refuses a new owner, because the wrapper passes `setupAccount` and `lastAuth` on. The real
// web SDK decides: on an origin outside TinyCloud's own, an owner with no account record is refused before OpenKey is asked
// to approve, and the SDK then asks the client to set the account up (declined here, so sign-in rejects as before).
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import { createTinyCloudWeb, type EIP1193Provider } from "@tinyboilerplate/client";
import { installDom } from "@/test/dom";
import { atOrigin } from "@/test/productOrigin";
import { webSignInManifest } from "./homeFeatures";
import { carriesWholeNetworkDecrypt, webSignInRenewal } from "./renewalReceipt";
import { WEB_APP_MANIFEST } from "./webSignInPrefetch";

const account = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const ADDRESS = account.address;
const HOST = "http://127.0.0.1:9";
const config = { autoCreateSpace: false, includeAccountRegistryPermissions: false as const, tinycloudHosts: [HOST], tinycloudRegistryUrl: HOST, newUserHost: HOST };
const manifest = webSignInManifest(WEB_APP_MANIFEST, [], ADDRESS);

let restoreDom: () => void;
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    if (url.pathname.includes("/locations/")) return Response.json({ error: "location record not found" }, { status: 404 });
    return new Response(
      url.pathname.endsWith("/info") ? JSON.stringify({ protocol: 1, version: "test", nodeId: "did:key:z6MkvSbonMn1Xgewrb4EsbjTmvMT8T9Y3PTb5PcnQcQUbzjc" }) : "{}",
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
});
afterAll(() => { globalThis.fetch = realFetch; });
beforeEach(() => {
  restoreDom = installDom();
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, String(value)); },
    removeItem: (key: string) => { data.delete(key); },
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() { return data.size; },
    clear: () => data.clear(),
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: storage });
  Object.defineProperty(window, "localStorage", { configurable: true, value: storage });
});
afterEach(() => { restoreDom(); Reflect.deleteProperty(globalThis, "localStorage"); });

const wallet = {
  request: async ({ method, params }: { method: string; params?: unknown[] }) => {
    if (method === "eth_accounts" || method === "eth_requestAccounts") return [ADDRESS];
    if (method === "eth_chainId") return "0x1";
    if (method === "personal_sign") {
      const message = String(params![0]);
      return account.signMessage({ message: message.startsWith("0x") ? { raw: message as `0x${string}` } : message });
    }
    throw new Error(`unsupported ${method}`);
  },
} as EIP1193Provider;

test("a renewal-wrapped client with no whole-network decrypt has the SDK open the account setup once, with the connected key", async () => {
  expect(carriesWholeNetworkDecrypt(manifest)).toBe(false);
  const setups: unknown[] = [];
  const openkey = {
    lastAuth: { keyType: "MANAGED", keyId: "key-1", address: ADDRESS },
    authorizeTinyCloud: async () => { throw new Error("OpenKey is not asked to approve before the setup"); },
    async setupAccount(this: unknown, options: unknown) {
      expect(this).toBe(openkey);
      setups.push(options);
      return { outcome: "cancelled" };
    },
  };
  atOrigin("https://example.com");
  const renewal = webSignInRenewal(openkey as never, manifest);
  await expect(createTinyCloudWeb(wallet, { ...config, manifest, ...renewal.config }).signIn()).rejects.toMatchObject({
    code: "ACCOUNT_SETUP_REQUIRED",
  });
  expect(setups).toEqual([{ keyId: "key-1" }]);
});

test("the wrapper has no setupAccount when OpenKey's client has none, and the sign-in rejects without a setup", async () => {
  const openkey = {
    lastAuth: { keyType: "MANAGED", keyId: "key-1", address: ADDRESS },
    authorizeTinyCloud: async () => { throw new Error("OpenKey is not asked to approve before the setup"); },
  };
  atOrigin("https://example.com");
  const renewal = webSignInRenewal(openkey as never, manifest);
  expect(typeof (renewal.config.openkey.client as { setupAccount?: unknown }).setupAccount).not.toBe("function");
  await expect(createTinyCloudWeb(wallet, { ...config, manifest, ...renewal.config }).signIn()).rejects.toMatchObject({
    code: "ACCOUNT_SETUP_REQUIRED",
  });
});
