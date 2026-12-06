// The older-connector-keys move (TC-4549) on the real SDK: the real SDK signs in and runs requestPermissions; only the node,
// the SDK's dialog (the showModal test hook), the stored connector headers and OpenKey's signMessage are stand-ins. A
// decline on OpenKey's screen is "declined" (not an error) and nothing is touched; an approval is one sign request, no SDK
// dialog, and the session then holds the whole-network decrypt entry.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import { createTinyCloudWeb, type EIP1193Provider } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { installDom } from "@/test/dom";
import { atOrigin } from "@/test/productOrigin";
import { withNamedKeyWrites } from "@/test/masterKeyTcw";
import { webRestoreManifest } from "../homeFeatures";
import { WEB_APP_MANIFEST } from "../webSignInPrefetch";
import type { StepUpConnect } from "../../apps/stepUp";
import { legacyNetworkDecryptRequest } from "../connectors/encryptionGrant";
import { moveMasterKeyData } from "./move";

const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const ADDRESS = account.address;
const HOST = "http://127.0.0.1:9";
const config = { autoCreateSpace: false, includeAccountRegistryPermissions: false as const, tinycloudHosts: [HOST], tinycloudRegistryUrl: HOST, newUserHost: HOST };
const realFetch = globalThis.fetch;
let restoreDom: () => void;
let restoreFlag: () => void;
/** The asks in the order they reached the owner: "dialog" for the SDK's own, "sign" for OpenKey's. */
let events: string[] = [];

beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    if (url.pathname.includes("/locations/")) return Response.json({ error: "location record not found" }, { status: 404 });
    return new Response(
      url.pathname.endsWith("/info") ? JSON.stringify({ protocol: 1, version: "test", features: ["kv", "delegation", "sql", "hooks", "encryption", "encryption-named-keys-v1"], nodeId: "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK" }) : "{}",
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
});
afterAll(() => { globalThis.fetch = realFetch; });
beforeEach(() => {
  restoreDom = installDom();
  restoreFlag = withNamedKeyWrites();
  atOrigin();
  events = [];
  const data = new Map<string, string>();
  const storage = {
    getItem: (name: string) => data.get(name) ?? null,
    setItem: (name: string, value: string) => { data.set(name, String(value)); },
    removeItem: (name: string) => { data.delete(name); },
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() { return data.size; },
    clear: () => data.clear(),
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: storage });
  Object.defineProperty(window, "localStorage", { configurable: true, value: storage });
});
afterEach(() => { restoreFlag(); restoreDom(); Reflect.deleteProperty(globalThis, "localStorage"); });

const wallet = {
  request: async ({ method, params }: { method: string; params?: unknown[] }) => {
    if (method === "eth_accounts" || method === "eth_requestAccounts") return [ADDRESS];
    if (method === "eth_chainId") return "0x1";
    if (method === "personal_sign") {
      const raw = String(params![0]);
      return account.signMessage({ message: raw.startsWith("0x") ? Buffer.from(raw.slice(2), "hex").toString("utf8") : raw });
    }
    throw new Error(`unsupported ${method}`);
  },
} as EIP1193Provider;

/** A real signed-in SDK client whose own dialog is counted instead of rendered, with three connector keys on the whole network until they are moved. */
async function signedIn() {
  const tcw = createTinyCloudWeb(wallet, { ...config, manifest: webRestoreManifest(WEB_APP_MANIFEST) });
  await tcw.signIn();
  const dialogs = { shown: 0 };
  Object.assign(tcw, { _testHooks: { showModal: async () => { dialogs.shown++; events.push("dialog"); return { approved: true }; } } });
  const moves = { count: 0 };
  Object.defineProperty(tcw, "secrets", {
    configurable: true,
    value: {
      vault: {
        // The stored header: on the whole network until all three are resealed.
        resealToKey: async (_vault: string, _path: string, call?: { dryRun?: boolean }) => {
          if (call?.dryRun) return { status: moves.count >= 3 ? "already" : "pending" };
          moves.count++;
          return { status: "moved" };
        },
      },
      get: async () => ({ ok: true, data: "value" }),
    },
  });
  Object.defineProperty(tcw, "kv", { configurable: true, value: { put: async () => ({ ok: true }) } });
  return { tcw: tcw as TinyCloudWeb, dialogs, moves };
}

function openkey(answer: "approve" | "decline") {
  const requests: { message: string }[] = [];
  const client = {
    signMessage: async (request: { message: string }) => {
      requests.push(request);
      events.push("sign");
      // @openkey/sdk rejects a closed or declined request with this object, not an Error.
      if (answer === "decline") throw { code: "USER_CANCELLED", message: "User cancelled the request" };
      return { signature: await account.signMessage({ message: request.message }) };
    },
  };
  const connect = (async () => ({ address: ADDRESS, keyType: "MANAGED", openkey: client })) as StepUpConnect;
  return { requests, connect };
}

test("an owner who declines the older-keys approval on OpenKey's screen gets declined, not an error, and nothing is moved", async () => {
  const { tcw, dialogs, moves } = await signedIn();
  const ok = openkey("decline");
  expect(await moveMasterKeyData(tcw, ADDRESS, ok.connect)).toBe("declined");
  expect(ok.requests).toHaveLength(1);
  expect(dialogs.shown).toBe(0);
  expect(moves.count).toBe(0);
  expect(tcw.hasPermissions(legacyNetworkDecryptRequest(ADDRESS) as never)).toBe(false);
});

test("an approval is one OpenKey sign request and no SDK dialog; the move runs under it and asks for nothing again", async () => {
  const { tcw, dialogs, moves } = await signedIn();
  const ok = openkey("approve");
  expect(await moveMasterKeyData(tcw, ADDRESS, ok.connect)).toBe("moved");
  expect(events).toEqual(["sign"]);
  expect(ok.requests).toHaveLength(1);
  expect(dialogs.shown).toBe(0);
  expect(moves.count).toBe(3);
  expect(tcw.hasPermissions(legacyNetworkDecryptRequest(ADDRESS) as never)).toBe(true);
  expect(await moveMasterKeyData(tcw, ADDRESS, ok.connect)).toBe("nothing");
  expect(ok.requests).toHaveLength(1);
});
