// The real web SDK derives the SIWE domain from the page it signs on. With the window on the web app's origin, the
// message OpenKey signs names that host. A stub node and registry keep the test offline.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import { parseSiweMessage } from "viem/siwe";
import { createTinyCloudWeb, type EIP1193Provider } from "@tinyboilerplate/client";
import { installDom } from "@/test/dom";
import { webSignInManifest } from "@/lib/homeFeatures";
import { WEB_APP_MANIFEST } from "@/lib/webSignInPrefetch";

// Anvil's second default key: a well-known test key, never a real account.
const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const ADDRESS = account.address;
const HOST = "http://127.0.0.1:9";
const config = { autoCreateSpace: false, includeAccountRegistryPermissions: false as const, tinycloudHosts: [HOST], tinycloudRegistryUrl: HOST, newUserHost: HOST };

let restoreDom: () => void;
const realFetch = globalThis.fetch;
beforeEach(() => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    if (url.pathname.includes("/locations/")) return Response.json({ error: "location record not found" }, { status: 404 });
    return new Response(
      url.pathname.endsWith("/info") ? JSON.stringify({ protocol: 1, version: "test", nodeId: "did:key:z6MkvSbonMn1Xgewrb4EsbjTmvMT8T9Y3PTb5PcnQcQUbzjc" }) : "{}",
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  restoreDom = installDom();
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL("https://tinycloud.chat/chat");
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
afterEach(() => { restoreDom(); globalThis.fetch = realFetch; Reflect.deleteProperty(globalThis, "localStorage"); });

test("signing in on the web app's origin, the SIWE domain is the window's host", async () => {
  const signed: string[] = [];
  const wallet = {
    request: async ({ method, params }: { method: string; params?: unknown[] }) => {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [ADDRESS];
      if (method === "eth_chainId") return "0x1";
      if (method === "personal_sign") {
        const raw = String(params![0]);
        const message = raw.startsWith("0x") ? Buffer.from(raw.slice(2), "hex").toString("utf8") : raw;
        signed.push(message);
        return account.signMessage({ message });
      }
      throw new Error(`unsupported ${method}`);
    },
  } as EIP1193Provider;

  await createTinyCloudWeb(wallet, { ...config, manifest: webSignInManifest(WEB_APP_MANIFEST, [], ADDRESS) }).signIn();

  expect(signed).toHaveLength(1);
  expect(window.location.host).toBe("tinycloud.chat");
  expect(parseSiweMessage(signed[0]!).domain).toBe(window.location.host);
});
