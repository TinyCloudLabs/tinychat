import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { privateKeyToAccount } from "viem/accounts";
import type { PermissionEntry, TinyCloudWeb } from "@tinycloud/web-sdk";
import { createTinyCloudWeb, restoreTinyCloudWebSession, type EIP1193Provider } from "@tinyboilerplate/client";
import { installDom } from "@/test/dom";
import { atOrigin } from "@/test/productOrigin";
import { authorizeBotHistory, botHistoryOwnerPermissions, clearHistoryDecline } from "@/bots/historyAuthorization";
import { BOT_HISTORY_KEY_PATH } from "@/bots/botHistoryKey";
import { readAreaPermissions } from "@/bots/trustbotReadAreas";
import { HomeFeatureAccessContext, HomeFeatureGate, useHomeFeatureAccessState } from "@/shell/homeFeatureAccess";
import { connectorSecretsGrantMissing, resetVaultSecretCacheForTests, saveConnectorKey } from "./connectors/connectorSecrets";
import { connectorNetworkSetupPermission, encryptionDecryptGrant } from "./connectors/encryptionGrant";
import { CANVAS_PERMISSIONS, ensureCanvasAccess } from "./conversationCanvasStore";
import { baseSignInManifest, sessionCoversHomeFeature, webRestoreManifest, webSignInManifest } from "./homeFeatures";
import { carriesWholeNetworkDecrypt } from "./renewalReceipt";
import { readOnlyAccountProvider } from "./replication/readOnlyAccountProvider";
import { WEB_APP_MANIFEST } from "./webSignInPrefetch";

// Anvil's second default key: a well-known test key, never a real account.
const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const ADDRESS = account.address;
const HOST = "http://127.0.0.1:9";
const config = {
  autoCreateSpace: false,
  includeAccountRegistryPermissions: false as const,
  tinycloudHosts: [HOST],
  tinycloudRegistryUrl: HOST,
  newUserHost: HOST,
};

let restoreDom: () => void;
let storageMap: Map<string, string>;
const realFetch = globalThis.fetch;
const buildEnv = import.meta.env as Record<string, unknown>;
const realNamedFlag = buildEnv["VITE_CONNECTOR_NAMED_KEY_WRITES"];

beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    const path = decodeURIComponent(url.pathname).toLowerCase();
    if ((init?.method ?? "GET") === "GET" && url.origin === HOST && (
      path === "/v2/locations/" + ADDRESS.toLowerCase()
      || path === "/v1/locations/did:pkh:eip155:1:" + ADDRESS.toLowerCase()
    )) return Response.json({ error: "location record not found" }, { status: 404 });
    return new Response(
      String(input).endsWith("/info")
        ? JSON.stringify({
            protocol: 1,
            version: "test",
            features: ["kv", "delegation", "sql", "hooks", "encryption", "encryption-named-keys-v1"],
            nodeId: "did:key:z6MkvSbonMn1Xgewrb4EsbjTmvMT8T9Y3PTb5PcnQcQUbzjc",
          })
        : "{}",
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  if (realNamedFlag === undefined) delete buildEnv["VITE_CONNECTOR_NAMED_KEY_WRITES"];
  else buildEnv["VITE_CONNECTOR_NAMED_KEY_WRITES"] = realNamedFlag;
});

beforeEach(() => {
  restoreDom = installDom();
  atOrigin();
  clearHistoryDecline();
  resetVaultSecretCacheForTests();
  buildEnv["VITE_CONNECTOR_NAMED_KEY_WRITES"] = "true";
  storageMap = new Map();
  const storage = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => { storageMap.set(key, String(value)); },
    removeItem: (key: string) => { storageMap.delete(key); },
    key: (index: number) => [...storageMap.keys()][index] ?? null,
    get length() { return storageMap.size; },
    clear: () => storageMap.clear(),
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: storage });
  Object.defineProperty(window, "localStorage", { configurable: true, value: storage });
});
afterEach(() => {
  restoreDom();
  Reflect.deleteProperty(globalThis, "localStorage");
});

function makeWallet(signCalls: string[]): EIP1193Provider {
  return {
    request: async ({ method, params }: { method: string; params?: unknown[] }) => {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [ADDRESS];
      if (method === "eth_chainId") return "0x1";
      if (method === "personal_sign") {
        const raw = String(params![0]);
        signCalls.push(raw);
        return account.signMessage({ message: raw.startsWith("0x") ? { raw: raw as `0x${string}` } : raw });
      }
      throw new Error(`unsupported ${method}`);
    },
  } as EIP1193Provider;
}

describe("TinyCloud One single sign-in approval", () => {
  test("fresh sign-in covers Connectors' storage, network.create and Canvas in one approval; secret keys and Bot History's key are asked for on use (TC-4601)", async () => {
    const signCalls: string[] = [];
    const manifest = webSignInManifest(WEB_APP_MANIFEST, [], ADDRESS);
    expect(manifest).toEqual(baseSignInManifest(WEB_APP_MANIFEST, ADDRESS));
    expect(carriesWholeNetworkDecrypt(manifest)).toBe(false);

    const tcw = createTinyCloudWeb(makeWallet(signCalls), { ...config, manifest });
    try {
      await tcw.signIn();
      expect(signCalls).toHaveLength(1);

      // 1. Zero decrypt of any kind: not the whole network, not a connector key, not Bot History's key.
      expect(tcw.hasPermissions([encryptionDecryptGrant(ADDRESS)])).toBe(false);
      expect(sessionCoversHomeFeature(tcw, "connectors", ADDRESS)).toBe(true);
      expect(connectorSecretsGrantMissing(tcw)).toBe(true);
      expect(tcw.hasPermissions(botHistoryOwnerPermissions(ADDRESS))).toBe(false);
      expect(tcw.hasPermissions([connectorNetworkSetupPermission(ADDRESS)])).toBe(true);
      expect(tcw.hasPermissions(CANVAS_PERMISSIONS)).toBe(true);

      // 2. Telegram read consent stays separate (not part of base sign-in).
      const telegramPermissions = readAreaPermissions(["telegram"]);
      expect(telegramPermissions.length).toBeGreaterThan(0);
      expect(tcw.hasPermissions(telegramPermissions)).toBe(false);

      // 3. Opening Connectors renders directly without prompting.
      let featurePrompts = 0;
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      function ConnectorsGateHarness() {
        const access = useHomeFeatureAccessState({
          enabled: true,
          tcw: {
            hasPermissions: (entries) => tcw.hasPermissions(entries),
            kv: { get: async () => ({ ok: false, error: { code: "KV_NOT_FOUND" } }) } as unknown as TinyCloudWeb["kv"],
          },
          address: ADDRESS,
          store: localStorage,
          inFlight: null,
          requestFeatureAccess: async () => { featurePrompts++; return "declined"; },
        });
        return (
          <HomeFeatureAccessContext.Provider value={access}>
            <HomeFeatureGate feature="connectors"><div data-testid="connectors-ready" /></HomeFeatureGate>
          </HomeFeatureAccessContext.Provider>
        );
      }
      await act(async () => root.render(<ConnectorsGateHarness />));
      expect(host.querySelector('[data-testid="connectors-ready"]')).toBeTruthy();
      expect(host.querySelector('[data-testid="feature-access-connectors"]')).toBeNull();
      expect(featurePrompts).toBe(0);
      await act(async () => root.unmount());

      // 4. First connector key save initializes encryption network with zero prompts.
      let connectorApprovalPrompts = 0;
      let secretPuts = 0;
      let ensuredNetworks = 0;
      const connectorTcw = {
        did: `did:pkh:eip155:1:${ADDRESS}`,
        session: () => tcw.session(),
        hasPermissions: (permissions: PermissionEntry[]) => tcw.hasPermissions(permissions),
        ensureEncryptionNetwork: async () => { ensuredNetworks++; return {}; },
        secrets: {
          isUnlocked: true,
          put: async () => (++secretPuts === 1
            ? { ok: false, error: { code: "STORAGE_ERROR", message: "failed to tinycloud.encryption/key.create: network_not_found" } }
            : { ok: true }),
        },
      };
      const saveResult = await saveConnectorKey(
        connectorTcw as never,
        { secretName: "FIREFLIES_API_KEY" },
        "ff-key-1",
        { requestApproval: async () => { connectorApprovalPrompts++; return false; } },
      );
      expect(saveResult.ok).toBe(true);
      expect(secretPuts).toBe(2);
      expect(ensuredNetworks).toBe(1);
      expect(connectorApprovalPrompts).toBe(0);

      // 5. Opening Main Bot asks once, in place, for Bot History's key alone, for an hour (network.create is held).
      let botConnectCalls = 0;
      let botRequestCalls = 0;
      const botAsked: { permissions: PermissionEntry[]; expiryMs: number }[] = [];
      let botGranted = false;
      let publishedCount = 0;
      const descriptor = {
        v: 1 as const,
        owner: `did:pkh:eip155:1:${ADDRESS}`,
        networkId: connectorNetworkSetupPermission(ADDRESS).path,
        keyPath: BOT_HISTORY_KEY_PATH,
        alg: "X25519" as const,
        keyVersion: 1,
        publicEncryptionKey: "pub",
        kind: "deletable" as const,
        state: "active" as const,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      };
      const botTcw = {
        session: () => tcw.session(),
        permissionsReady: () => tcw.permissionsReady(),
        hasPermissions: (permissions: PermissionEntry[]) => tcw.hasPermissions(permissions)
          || (botGranted && permissions.every((entry) => botHistoryOwnerPermissions(ADDRESS).some((held) => held.path === entry.path))),
        setRuntimePermissionSigner: () => {},
        requestPermissions: async (permissions: PermissionEntry[], options: { expiryMs: number }) => {
          botRequestCalls++;
          botAsked.push({ permissions, expiryMs: options.expiryMs });
          botGranted = true;
          return { approved: true };
        },
        getEncryptionNetwork: async () => null,
        ensureEncryptionNetwork: async () => ({}),
        keys: { ensureKey: async () => descriptor },
        signSessionBytes: (bytes: Uint8Array) => tcw.signSessionBytes(bytes),
        signMessage: async () => ({ signature: "0xdeadbeef", siwe: "siwe" }),
      } as unknown as TinyCloudWeb;
      await authorizeBotHistory(
        botTcw,
        (async () => { botConnectCalls++; return { address: ADDRESS, openkey: {} }; }) as never,
        async () => ({ enabled: true, bots: [] } as never),
        { postDescriptor: async () => { publishedCount++; } },
      );
      expect(botConnectCalls).toBe(1);
      expect(botRequestCalls).toBe(1);
      expect(botAsked[0]!.permissions).toEqual(botHistoryOwnerPermissions(ADDRESS));
      expect(botAsked[0]!.expiryMs).toBe(60 * 60_000);
      expect(publishedCount).toBe(1);

      // 6. Enabling Canvas completes silently with zero requestPermissions prompts.
      let canvasRequestCalls = 0;
      const canvasTcw = {
        hasPermissions: (permissions: PermissionEntry[]) => tcw.hasPermissions(permissions),
        requestPermissions: async () => { canvasRequestCalls++; return { approved: false }; },
      } as unknown as TinyCloudWeb;
      await ensureCanvasAccess(canvasTcw);
      expect(canvasRequestCalls).toBe(0);

      // Wallet signatures across sign-in and the features stay 1 (the Bot History ask above is OpenKey's, faked here).
      expect(signCalls).toHaveLength(1);
    } finally {
      tcw.cleanup();
    }
  }, 30_000);

  test("restored legacy sessions without the new grants still restore cleanly and fall back to step-up", async () => {
    const signCalls: string[] = [];
    // Simulate a legacy session signed before Connectors, Bot History, network.create, and Canvas were consolidated.
    const legacyManifest = {
      ...webRestoreManifest(WEB_APP_MANIFEST),
      permissions: (WEB_APP_MANIFEST.permissions ?? []).filter((entry) => entry.path !== "canvas"),
    };
    const initial = createTinyCloudWeb(makeWallet(signCalls), { ...config, manifest: legacyManifest });
    await initial.signIn();
    initial.cleanup();

    const restored = await restoreTinyCloudWebSession(ADDRESS, {
      ...config,
      manifest: legacyManifest,
      provider: readOnlyAccountProvider(ADDRESS),
    });
    expect(restored.status).toBe("restored");
    const tcw = restored.tcw!;
    try {
      // Connectors' storage was already in this legacy grant; its keys never are (TC-4601).
      expect(sessionCoversHomeFeature(tcw, "connectors", ADDRESS)).toBe(true);
      expect(connectorSecretsGrantMissing(tcw)).toBe(true);
      expect(tcw.hasPermissions(botHistoryOwnerPermissions(ADDRESS))).toBe(false);
      expect(tcw.hasPermissions([connectorNetworkSetupPermission(ADDRESS)])).toBe(false);
      expect(tcw.hasPermissions(CANVAS_PERMISSIONS)).toBe(false);

      // First connector save falls back to requesting network.create.
      let askedNetwork = 0;
      let puts = 0;
      const legacyConnectorTcw = {
        did: `did:pkh:eip155:1:${ADDRESS}`,
        session: () => tcw.session(),
        hasPermissions: (permissions: PermissionEntry[]) => tcw.hasPermissions(permissions),
        ensureEncryptionNetwork: async () => ({}),
        secrets: {
          isUnlocked: true,
          put: async () => (++puts === 1
            ? { ok: false, error: { code: "STORAGE_ERROR", message: "failed to tinycloud.encryption/key.create: network_not_found" } }
            : { ok: true }),
        },
      };
      const saved = await saveConnectorKey(
        legacyConnectorTcw as never,
        { secretName: "FIREFLIES_API_KEY" },
        "ff-key-legacy",
        { requestApproval: async () => { askedNetwork++; return true; } },
      );
      expect(saved.ok).toBe(true);
      expect(askedNetwork).toBe(1);

      // Canvas falls back to requestPermissions when missing from a legacy session.
      let askedCanvas = 0;
      const legacyCanvasTcw = {
        session: () => null,
        hasPermissions: (permissions: PermissionEntry[]) => tcw.hasPermissions(permissions),
        requestPermissions: async () => { askedCanvas++; return { approved: true }; },
      } as unknown as TinyCloudWeb;
      await ensureCanvasAccess(legacyCanvasTcw);
      expect(askedCanvas).toBe(1);
    } finally {
      tcw.cleanup();
    }
  }, 30_000);

  test("baseSignInManifest guarantees CANVAS_PERMISSIONS even if a stripped base manifest omits canvas", () => {
    const withoutCanvas = {
      ...WEB_APP_MANIFEST,
      permissions: (WEB_APP_MANIFEST.permissions ?? []).filter((entry) => entry.path !== "canvas"),
    };
    const composed = baseSignInManifest(withoutCanvas, ADDRESS);
    expect(composed.permissions).toContainEqual(CANVAS_PERMISSIONS[0]);
  });
});
