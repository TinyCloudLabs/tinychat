import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Server } from "node:http";
import express from "express";
import { Window } from "happy-dom";
import { createSiweMessage, parseSiweMessage } from "viem/siwe";
import { privateKeyToAccount } from "viem/accounts";
import { makeSpaceId, prepareSession, protocolVersion, TCWSessionManager } from "@tinycloud/node-sdk-wasm";
import { createNonceStore } from "@tinyboilerplate/server";
import { createInMemoryRegistryCacheStore, createInMemoryRegistrySequenceStore, registryOwnerKeyV2, signLocationRecordV2, type Manifest } from "@tinycloud/sdk-core";
import type { TinyCloudWeb as TinyCloudWebClass } from "@tinycloud/web-sdk";
import APP_MANIFEST from "../../../manifest.json";
import { nativePermissions } from "../../../frontend/src/lib/openkeyNative.js";
import { createAuthRouter } from "../routes/auth.js";
import { frontendOriginsFromEnv } from "../cors-origins.js";

const account = privateKeyToAccount(`0x${"01".repeat(32)}`);
const SESSION_URI = /^did:key:(z6Mk[1-9A-HJ-NP-Za-km-z]{44})#\1$/;
const globals = ["window", "document", "navigator", "HTMLElement", "customElements", "localStorage", "location"] as const;
const previous = new Map<string, PropertyDescriptor | undefined>();
let browser: Window;
let TinyCloudWeb: typeof TinyCloudWebClass;
let nodeInfoServer: Server;
let nodeInfoHost: string;

beforeAll(async () => {
  browser = new Window({ url: "https://tinycloud.chat/" });
  for (const name of globals) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: name === "window" ? browser : browser[name],
    });
  }
  // web-sdk defines browser custom elements at import time; install the test DOM first.
  ({ TinyCloudWeb } = await import("@tinycloud/web-sdk"));
  const nodeInfoApp = express();
  // Registered-owner fixture: the stub registry answers with this account's signed location record naming the
  // stub node, so SDK 3.12.0 sign-in never queries the live registry.
  const NODE_DID = "did:key:z6MkvSbonMn1Xgewrb4EsbjTmvMT8T9Y3PTb5PcnQcQUbzjc";
  nodeInfoApp.get("/info", (_request, response) => {
    response.json({ protocol: protocolVersion(), nodeId: NODE_DID, features: ["encryption-named-keys-v1"] });
  });
  nodeInfoApp.get("/.well-known/tinycloud/node-keys", (_request, response) => { response.json({ nodeDid: NODE_DID }); });
  const subject = `did:pkh:eip155:1:${account.address}`;
  let record: unknown;
  nodeInfoApp.get("/v2/locations/:owner", (request, response) => {
    if (request.params.owner.toLowerCase() === registryOwnerKeyV2(subject).toLowerCase()) response.json({ record });
    else response.status(404).json({ error: "location record not found" });
  });
  nodeInfoApp.get("/v1/locations/:owner", (_request, response) => { response.status(404).json({ error: "location record not found" }); });
  nodeInfoServer = await new Promise<Server>((resolve) => {
    const listener = nodeInfoApp.listen(0, "127.0.0.1", () => resolve(listener));
  });
  const address = nodeInfoServer.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  nodeInfoHost = `http://127.0.0.1:${address.port}`;
  record = await signLocationRecordV2({
    version: 2, subject, nodes: [{ did: NODE_DID, url: nodeInfoHost }],
    spaces: [{ space: makeSpaceId(account.address, 1, "applications").toLowerCase(), nodes: [{ did: NODE_DID, mode: "read-write" }] }],
    encryptionNode: NODE_DID, updated_at: new Date().toISOString(), sequence: 1,
  }, { type: "did:pkh", signMessage: (message) => account.signMessage({ message }) });
});

afterAll(async () => {
  await new Promise<void>((resolve) => nodeInfoServer.close(() => resolve()));
  for (const name of globals) {
    const descriptor = previous.get(name);
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  await browser.happyDOM.abort();
});

async function startAuthServer() {
  const nonceStore = createNonceStore();
  const app = express();
  app.use(express.json());
  app.use("/api/auth", createAuthRouter({
    nonceStore, privateKey: "isolated-sdk-audience-test-key",
    // Production's FRONTEND_URL with the built-in FRONTEND_ORIGINS default (both web sites).
    frontendOrigins: frontendOriginsFromEnv("https://tinycloud.chat", {}),
  }));
  const server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const base = `http://127.0.0.1:${address.port}`;
  return {
    async nonce(bound = true): Promise<string> {
      const query = bound ? `?address=${account.address}` : "";
      const response = await fetch(`${base}/api/auth/nonce${query}`);
      if (!response.ok) throw new Error(`Nonce HTTP ${response.status}`);
      const body = await response.json() as { nonce: string };
      return body.nonce;
    },
    async verify(message: string, signature: string) {
      const response = await fetch(`${base}/api/auth/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, signature }),
      });
      const body = await response.json() as { error?: string };
      return { status: response.status, error: body.error ?? null };
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Capture the exact SIWE bytes the installed browser SDK sends to EIP-1193 personal_sign.
 * Stop there so this test never needs a live OpenKey key or TinyCloud node. */
async function signWithWebSdk(origin: string, nonce: string, claimedDomain?: string) {
  // SDK 3.12 signs only from a first-party window origin unless the owner has a registry record, so the window
  // stays on the web app's origin and the origin under test reaches the SIWE as its domain.
  browser.happyDOM.setURL("https://tinycloud.chat/");
  const captured = { message: "", signature: "" };
  const signed = Symbol("signed by offline wallet");
  const provider = {
    request: async ({ method, params }: { method: string; params?: string[] }) => {
      if (method === "eth_requestAccounts" || method === "eth_accounts") return [account.address];
      if (method === "eth_chainId") return "0x1";
      if (method === "personal_sign") {
        const hex = params?.[0];
        if (!hex?.startsWith("0x")) throw new Error("Expected EIP-1193 message bytes");
        captured.message = Buffer.from(hex.slice(2), "hex").toString("utf8");
        captured.signature = await account.signMessage({ message: captured.message });
        throw signed;
      }
      throw new Error(`Unexpected wallet method ${method}`);
    },
  };
  const tcw = new TinyCloudWeb({
    provider,
    tinycloudHosts: [nodeInfoHost],
    tinycloudRegistryUrl: nodeInfoHost,
    registryCacheStore: createInMemoryRegistryCacheStore(),
    registrySequenceStore: createInMemoryRegistrySequenceStore(),
    autoCreateSpace: true,
    autoBootstrapAccount: false,
    persistSession: false,
    nonce,
    siweConfig: { nonce },
    manifest: APP_MANIFEST as Manifest,
    domain: claimedDomain ?? new URL(origin).host,
  });
  try {
    await tcw.signIn({ nonce });
  } catch (error) {
    if (error !== signed) throw error;
  }
  if (!captured.message || !captured.signature) throw new Error("SDK did not request a signature");
  return captured;
}

/** OpenKey native consent uses the same WASM session builder with the actual
 * permissions requested by Exo's iOS/Android client. */
function signWithNativeBuilder(nonce: string) {
  const abilities: Record<string, Record<string, string[]>> = {};
  for (const permission of nativePermissions(APP_MANIFEST as Manifest)) {
    if (permission.space !== "applications") throw new Error("Unexpected native permission space");
    const service = permission.service.replace(/^tinycloud\./, "");
    (abilities[service] ??= {})[permission.path] = permission.actions;
  }
  const manager = new TCWSessionManager();
  manager.createSessionKey("native-test");
  const jwk = JSON.parse(manager.jwk("native-test")!);
  const issuedAt = new Date();
  const prepared = prepareSession({
    address: account.address,
    chainId: 1,
    domain: "openkey.so",
    issuedAt: issuedAt.toISOString(),
    expirationTime: new Date(issuedAt.getTime() + 60_000).toISOString(),
    spaceId: makeSpaceId(account.address, 1, "applications"),
    jwk,
    nonce,
    abilities,
  });
  manager.free();
  return prepared.siwe as string;
}

/** Same builder as above, with explicit abilities, to prove what the audience gate refuses. */
function signNativeWithAbilities(nonce: string, abilities: Record<string, Record<string, string[]>>) {
  const manager = new TCWSessionManager();
  manager.createSessionKey("native-test-narrow");
  const jwk = JSON.parse(manager.jwk("native-test-narrow")!);
  const issuedAt = new Date();
  const prepared = prepareSession({
    address: account.address,
    chainId: 1,
    domain: "openkey.so",
    issuedAt: issuedAt.toISOString(),
    expirationTime: new Date(issuedAt.getTime() + 60_000).toISOString(),
    spaceId: makeSpaceId(account.address, 1, "applications"),
    jwk,
    nonce,
    abilities,
  });
  manager.free();
  return prepared.siwe as string;
}

describe("real SDK SIWE audience", () => {
  test("raw Tauri development authority includes the port and is rejected by production", async () => {
    const server = await startAuthServer();
    try {
      const signed = await signWithWebSdk("http://localhost:5186/chat", await server.nonce());
      const parsed = parseSiweMessage(signed.message);
      expect(parsed.domain).toBe("localhost:5186");
      expect(parsed.uri).toMatch(SESSION_URI);
      expect(await server.verify(signed.message, signed.signature)).toEqual({ status: 400, error: "invalid_origin" });
    } finally {
      await server.close();
    }
  });

  for (const [name, origin, domain, claimedDomain] of [
    ["production web", "https://tinycloud.chat/chat", "tinycloud.chat"],
    ["Home site", "https://home.tinycloud.xyz/", "home.tinycloud.xyz"],
    ["Pages preview", "https://feature-12.tinychat-4jq.pages.dev/chat", "feature-12.tinychat-4jq.pages.dev"],
    ["Tauri development", "http://localhost:5186/chat", "localhost", "localhost"],
    ["macOS Tauri", "tauri://localhost/chat", "localhost"],
    ["Windows Tauri", "http://tauri.localhost/chat", "tauri.localhost"],
  ] as const) {
    test(`accepts ${name}'s SDK-generated session DID`, async () => {
      const server = await startAuthServer();
      try {
        const nonce = await server.nonce();
        const signed = await signWithWebSdk(origin, nonce, claimedDomain);
        const parsed = parseSiweMessage(signed.message);
        expect(parsed.domain).toBe(domain);
        expect(parsed.uri).toMatch(SESSION_URI);
        expect(parsed.nonce).toBe(nonce);
        expect(await server.verify(signed.message, signed.signature)).toEqual({ status: 200, error: null });
      } finally {
        await server.close();
      }
    });
  }

  test("accepts iOS/Android native OpenKey's SDK-generated delegation, not a web URI", async () => {
    const server = await startAuthServer();
    try {
      const nonce = await server.nonce(false);
      const message = signWithNativeBuilder(nonce);
      const parsed = parseSiweMessage(message);
      expect(parsed.domain).toBe("openkey.so");
      expect(parsed.uri).toMatch(SESSION_URI);
      expect(await server.verify(message, await account.signMessage({ message }))).toEqual({ status: 200, error: null });
      const wrongUri = createSiweMessage({
        domain: "openkey.so", address: account.address, statement: "Sign in", uri: "https://openkey.so",
        version: "1", chainId: 1, nonce: await server.nonce(false), issuedAt: new Date(),
        resources: parsed.resources,
      });
      expect(await server.verify(wrongUri, await account.signMessage({ message: wrongUri }))).toEqual({
        status: 400, error: "invalid_origin",
      });
    } finally {
      await server.close();
    }
  });

  test("native hooks neither broaden the app scope nor establish an audience alone", async () => {
    const server = await startAuthServer();
    try {
      const invalidHooks: Record<string, string[]>[] = [
        { "sql/xyz.other.application/home_feed": ["tinycloud.hooks/subscribe"] },
        { "sql/xyz.tinycloud.tinychat/": ["tinycloud.hooks/subscribe"] },
        { "sql/xyz.tinycloud.tinychat/home_feed": ["tinycloud.sql/read"] },
      ];
      for (const hooks of invalidHooks) {
        const message = signNativeWithAbilities(await server.nonce(false), {
          kv: { "xyz.tinycloud.tinychat/threads/": ["tinycloud.kv/get"] },
          hooks,
        });
        expect(await server.verify(message, await account.signMessage({ message }))).toEqual({
          status: 400, error: "invalid_native_audience",
        });
      }
      const message = signNativeWithAbilities(await server.nonce(false), {
        hooks: { "sql/xyz.tinycloud.tinychat/home_feed": ["tinycloud.hooks/subscribe"] },
      });
      expect(await server.verify(message, await account.signMessage({ message }))).toEqual({
        status: 400, error: "invalid_native_audience",
      });
    } finally {
      await server.close();
    }
  });

  test("a native grant that names only the broad Home entries is not proof of a TinyChat sign-in", async () => {
    const server = await startAuthServer();
    try {
      for (const abilities of [
        { sql: { "xyz.tinycloud.sample.healthlog/healthlog": ["tinycloud.sql/read", "tinycloud.sql/write", "tinycloud.sql/schema"] } },
        { kv: { "": ["tinycloud.kv/get", "tinycloud.kv/put", "tinycloud.kv/del", "tinycloud.kv/list", "tinycloud.kv/metadata"] } },
      ]) {
        const message = signNativeWithAbilities(await server.nonce(false), abilities);
        expect(await server.verify(message, await account.signMessage({ message }))).toEqual({
          status: 400, error: "invalid_native_audience",
        });
      }
    } finally {
      await server.close();
    }
  });

  test("never treats a web SDK grant claiming the OpenKey domain as a native grant", async () => {
    const server = await startAuthServer();
    try {
      const nonce = await server.nonce(false);
      const signed = await signWithWebSdk("https://attacker.example/chat", nonce, "openkey.so");
      const parsed = parseSiweMessage(signed.message);
      expect(parsed.domain).toBe("openkey.so");
      expect(parsed.uri).toMatch(SESSION_URI);
      expect(await server.verify(signed.message, signed.signature)).toEqual({
        status: 400, error: "invalid_native_audience",
      });
    } finally {
      await server.close();
    }
  });

  test("rejects an attacker host with a canonical SDK session DID", async () => {
    const server = await startAuthServer();
    try {
      const nonce = await server.nonce();
      const signed = await signWithWebSdk("https://evil.pages.dev/chat", nonce);
      expect(await server.verify(signed.message, signed.signature)).toEqual({ status: 400, error: "invalid_origin" });
    } finally {
      await server.close();
    }
  });
});
