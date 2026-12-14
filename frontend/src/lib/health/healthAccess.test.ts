// Access isolation, Principle #2 DID allow-list, single-approval setup, and scoped read-grant tests.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import {
  BrowserSessionStorage,
  BrowserWalletSigner,
  BrowserWasmBindings,
  PermissionNotInManifestError,
  TinyCloudNode,
  TinyCloudWeb,
} from "@tinycloud/web-sdk";
import type { EIP1193Provider } from "@tinyboilerplate/client";
import { installDom } from "@/test/dom";
import { atOrigin } from "@/test/productOrigin";

import { encryptionNetworkId } from "../connectors/encryptionGrant";
import {
  HEALTH_GRANT_MAX_MS,
  ensureHealthSpaceAuthorized,
  hasHealthSpaceWritePermissions,
  healthSpaceReadPermissions,
  healthSpaceWritePermissions,
  isAllowedHealthDelegateDid,
  listConnectedFeedAgents,
  mintHealthReadGrant,
  readTrackedHealthReadGrants,
  revokeHealthReadGrant,
  type HealthAccessClient,
  type HealthFreshConnect,
} from "./healthAccess";
import { HEALTH_KEY_PATH, HEALTH_SPACE_NAME, healthDailyKvPrefix, healthSpaceId } from "./healthStore";

const OWNER = "0x1234567890abcdef1234567890abcdef12345678";
const AGENT_KEY_DID = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const AGENT_PKH_DID = "did:pkh:eip155:1:0xAbCdEf0123456789aBCdef0123456789AbCdEf01";
const AGENT_JWK_DID = "did:jwk:eyJrdHkiOiJPS1AiLCJjcnYiOiJFZDI1NTE5IiwieCI6IkFBQUFBIn0";
const REAL_ACCOUNT = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const REAL_OTHER_ACCOUNT = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const TEST_HOST = "http://127.0.0.1:9";

const prevWindow = (globalThis as { window?: unknown }).window;
const realFetch = globalThis.fetch;

function installMemoryLocalStorage() {
  const store = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
  };
  return store;
}

function makeTestWallet(account = REAL_ACCOUNT): EIP1193Provider {
  return {
    request: async ({ method, params }: { method: string; params?: unknown[] }) => {
      if (method === "eth_accounts" || method === "eth_requestAccounts") return [account.address];
      if (method === "eth_chainId") return "0x1";
      if (method === "personal_sign") {
        const raw = String(params?.[0] ?? "");
        const message = raw.startsWith("0x") ? Buffer.from(raw.slice(2), "hex").toString("utf8") : raw;
        return account.signMessage({ message });
      }
      throw new Error(`unsupported wallet method: ${method}`);
    },
  } as EIP1193Provider;
}

function makeMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear: () => { data.clear(); },
    getItem: (k: string) => data.get(k) ?? null,
    key: (i: number) => [...data.keys()][i] ?? null,
    removeItem: (k: string) => { data.delete(k); },
    setItem: (k: string, v: string) => { data.set(k, String(v)); },
  };
}

function installRealSdkFetchStub(ownerAddress: string) {
  const networkId = encryptionNetworkId(ownerAddress, 1);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    if (url.pathname.endsWith("/info")) {
      return Response.json({
        protocol: 1,
        version: "1.26.21",
        features: ["kv", "delegation", "sql", "hooks", "encryption", "encryption-named-keys-v1"],
        nodeId: "did:key:z6MkvSbonMn1Xgewrb4EsbjTmvMT8T9Y3PTb5PcnQcQUbzjc",
      });
    }
    if (url.pathname.includes("/locations/")) {
      return Response.json({ error: "location record not found" }, { status: 404 });
    }
    if (url.pathname.includes(`/encryption/networks/`) && url.pathname.endsWith(`/keys/${HEALTH_KEY_PATH}`)) {
      return Response.json({
        networkId,
        keyPath: HEALTH_KEY_PATH,
        alg: "x25519-aes256gcm/v1",
        keyVersion: 1,
        publicEncryptionKey: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
        kind: "deterministic",
        state: "active",
      });
    }
    return Response.json({});
  }) as typeof fetch;
}

beforeEach(() => {
  installMemoryLocalStorage();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = prevWindow;
});

describe("health space permissions", () => {
  test("write and read grants stay strictly scoped to :health KV + health/v1 key", () => {
    const networkId = encryptionNetworkId(OWNER, 1);
    const write = healthSpaceWritePermissions(OWNER, 1);
    expect(write).toEqual([
      expect.objectContaining({
        service: "tinycloud.kv",
        space: HEALTH_SPACE_NAME,
        path: healthDailyKvPrefix("healthkit"),
        actions: ["get", "put", "list", "del"],
        skipPrefix: true,
      }),
      expect.objectContaining({
        service: "tinycloud.encryption",
        path: `${networkId}/${HEALTH_KEY_PATH}`,
        actions: ["decrypt", "key.create"],
        skipPrefix: true,
      }),
    ]);

    const read = healthSpaceReadPermissions(OWNER, 1);
    expect(read).toEqual([
      expect.objectContaining({
        service: "tinycloud.kv",
        space: HEALTH_SPACE_NAME,
        path: healthDailyKvPrefix("healthkit"),
        actions: ["get", "list"],
        skipPrefix: true,
      }),
      expect.objectContaining({
        service: "tinycloud.encryption",
        path: `${networkId}/${HEALTH_KEY_PATH}`,
        actions: ["decrypt"],
        skipPrefix: true,
      }),
    ]);

    for (const perm of [...write, ...read]) {
      expect(perm.space).not.toBe("applications");
      expect(perm.space).not.toBe("biometrics");
      expect(perm.path).not.toContain("connectors/");
      expect(perm.path).not.toBe(networkId);
    }
  });
});

describe("Principle #2 delegate DID validation", () => {
  test("allows did:key, did:pkh (eip155), and did:jwk only; rejects did:web and unpinned methods", () => {
    expect(isAllowedHealthDelegateDid(AGENT_KEY_DID)).toBe(true);
    expect(isAllowedHealthDelegateDid(AGENT_PKH_DID)).toBe(true);
    expect(isAllowedHealthDelegateDid(AGENT_JWK_DID)).toBe(true);

    expect(isAllowedHealthDelegateDid("did:web:curator.example.com")).toBe(false);
    expect(isAllowedHealthDelegateDid("did:ethr:0x1234")).toBe(false);
    expect(isAllowedHealthDelegateDid("did:ion:EiClkZMDxPKqC9c-umTaTk0E5h")).toBe(false);
    expect(isAllowedHealthDelegateDid("did:pkh:solana:4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZ:abc")).toBe(false);
    expect(isAllowedHealthDelegateDid("did:key:z123 with space")).toBe(false);
    expect(isAllowedHealthDelegateDid("")).toBe(false);
  });
});

describe("ensureHealthSpaceAuthorized", () => {
  test("bundles missing network.create + health permissions into a single approval without eager space hosting", async () => {
    const approvalCalls: unknown[][] = [];
    let networkCreated = false;
    let keyEnsured = false;
    let spaceHosted = false;
    let granted = false;

    const client: HealthAccessClient = {
      session: () => ({ address: OWNER, chainId: 1, sessionKey: "sk", signature: "sig", siwe: "" }) as ReturnType<HealthAccessClient["session"]>,
      hasPermissions: () => granted,
      getEncryptionNetwork: async () => (networkCreated ? ({} as never) : null),
      ensureEncryptionNetwork: async () => {
        networkCreated = true;
        return {} as never;
      },
      ensureOwnedSpaceHosted: async (name) => {
        expect(name).toBe(HEALTH_SPACE_NAME);
        spaceHosted = true;
        return healthSpaceId(OWNER, 1);
      },
      keys: {
        ensureKey: async () => {
          keyEnsured = true;
          return {
            networkId: encryptionNetworkId(OWNER, 1),
            keyPath: HEALTH_KEY_PATH,
            alg: "x25519-aes256gcm/v1",
            keyVersion: 1,
            publicEncryptionKey: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
            kind: "deterministic",
            state: "active",
          };
        },
      } as unknown as HealthAccessClient["keys"],
      kvForSpace: (() => ({})) as unknown as HealthAccessClient["kvForSpace"],
    };

    const res = await ensureHealthSpaceAuthorized(client, {
      interactive: true,
      requestApproval: async (perms) => {
        approvalCalls.push(perms);
        granted = true;
        return true;
      },
    });

    expect(res.ok).toBe(true);
    expect(approvalCalls).toHaveLength(1);
    expect(approvalCalls[0]).toHaveLength(3);
    expect(networkCreated).toBe(true);
    expect(keyEnsured).toBe(true);
    expect(spaceHosted).toBe(false);
    expect(hasHealthSpaceWritePermissions(client)).toBe(true);
  });

  test("SF-1: already-authorized sessions perform zero eager network, key, or space hosting RPCs", async () => {
    let getNetworkCalls = 0;
    let ensureNetworkCalls = 0;
    let ensureKeyCalls = 0;
    let hostSpaceCalls = 0;

    const client: HealthAccessClient = {
      session: () => ({ address: OWNER, chainId: 1, sessionKey: "sk", signature: "sig", siwe: "" }) as ReturnType<HealthAccessClient["session"]>,
      hasPermissions: () => true,
      getEncryptionNetwork: async () => {
        getNetworkCalls += 1;
        return {} as never;
      },
      ensureEncryptionNetwork: async () => {
        ensureNetworkCalls += 1;
        return {} as never;
      },
      ensureOwnedSpaceHosted: async () => {
        hostSpaceCalls += 1;
        return healthSpaceId(OWNER, 1);
      },
      keys: {
        ensureKey: async () => {
          ensureKeyCalls += 1;
          return {} as never;
        },
      } as unknown as HealthAccessClient["keys"],
      kvForSpace: (() => ({})) as unknown as HealthAccessClient["kvForSpace"],
    };

    const bgRes = await ensureHealthSpaceAuthorized(client, { interactive: false });
    expect(bgRes.ok).toBe(true);
    const manualRes = await ensureHealthSpaceAuthorized(client, { interactive: true });
    expect(manualRes.ok).toBe(true);

    expect(getNetworkCalls).toBe(0);
    expect(ensureNetworkCalls).toBe(0);
    expect(ensureKeyCalls).toBe(0);
    expect(hostSpaceCalls).toBe(0);
  });

  test("non-interactive check fails without prompting when permissions are absent", async () => {
    let promptCalled = false;
    const client: HealthAccessClient = {
      session: () => ({ address: OWNER, chainId: 1, sessionKey: "sk", signature: "sig", siwe: "" }) as ReturnType<HealthAccessClient["session"]>,
      hasPermissions: () => false,
      keys: {} as unknown as HealthAccessClient["keys"],
      kvForSpace: (() => ({})) as unknown as HealthAccessClient["kvForSpace"],
    };

    const res = await ensureHealthSpaceAuthorized(client, {
      interactive: false,
      requestApproval: async () => {
        promptCalled = true;
        return true;
      },
    });
    expect(res).toEqual({
      ok: false,
      error: { code: "HEALTH_PERMISSION_REQUIRED", message: "Authorize Apple Health storage in Connectors first." },
    });
    expect(promptCalled).toBe(false);
  });
});

describe("listConnectedFeedAgents, mintHealthReadGrant, and revokeHealthReadGrant", () => {
  test("filters Feed agents to Principle #2 verifiable DIDs", async () => {
    const client: HealthAccessClient = {
      session: () => ({ address: OWNER, chainId: 1, sessionKey: "sk", signature: "sig", siwe: "" }) as ReturnType<HealthAccessClient["session"]>,
      keys: {} as unknown as HealthAccessClient["keys"],
      kvForSpace: (() => ({})) as unknown as HealthAccessClient["kvForSpace"],
      sql: {
        db: () => ({
          async query() {
            return {
              ok: true,
              data: {
                rows: [
                  ["curator", AGENT_KEY_DID, "Feed Curator"],
                  ["untrusted", "did:web:evil.example", "Web Agent"],
                ],
              },
            };
          },
        }),
      },
    };

    const agents = await listConnectedFeedAgents(client);
    expect(agents).toEqual([{ agentId: "curator", agentDid: AGENT_KEY_DID, label: "Feed Curator" }]);
  });

  test("MF-1 regression against real @tinycloud/node-sdk: base session delegateTo fails PermissionNotInManifestError while mintHealthReadGrant succeeds via fresh sign-in", async () => {
    const restoreDom = installDom();
    installRealSdkFetchStub(REAL_ACCOUNT.address);

    try {
      const wallet = makeTestWallet(REAL_ACCOUNT);
      const wasmBindings = new BrowserWasmBindings();
      await wasmBindings.ensureInitialized();

      const primaryNode = new TinyCloudNode({
        host: TEST_HOST,
        tinycloudRegistryUrl: TEST_HOST,
        newUserHost: TEST_HOST,
        signer: new BrowserWalletSigner(wallet),
        wasmBindings,
        sessionStorage: new BrowserSessionStorage({ storage: makeMemoryStorage() }),
        domain: "tinycloud.one",
        autoCreateSpace: false,
        autoBootstrapAccount: false,
        includeAccountRegistryPermissions: false,
        manifest: {
          manifest_version: 1,
          app_id: "xyz.tinycloud.tinychat",
          name: "TinyCloud One",
          defaults: false,
          includePublicSpace: false,
          permissions: [{ service: "tinycloud.kv", space: "applications", path: "threads/", actions: ["get"] }],
        },
      });
      await primaryNode.signIn();

      // Pin why MF-1 happened: calling delegateTo directly on a base TinyCloudNode without health/v1 in session.siwe throws.
      const readPerms = healthSpaceReadPermissions(REAL_ACCOUNT.address, 1);
      await expect(primaryNode.delegateTo(AGENT_KEY_DID, readPerms, { expiry: HEALTH_GRANT_MAX_MS })).rejects.toThrow(
        PermissionNotInManifestError,
      );

      let connectCalls = 0;
      const revokedCids: string[] = [];
      const freshConnect: HealthFreshConnect = async () => {
        connectCalls += 1;
        return { address: REAL_ACCOUNT.address, web3Provider: wallet };
      };

      const client: HealthAccessClient = {
        session: () => primaryNode.session as unknown as ReturnType<HealthAccessClient["session"]>,
        keys: primaryNode.keys as unknown as HealthAccessClient["keys"],
        kvForSpace: ((s: string) => primaryNode.kvForSpace(s)) as unknown as HealthAccessClient["kvForSpace"],
        hosts: [TEST_HOST],
        revokeDelegation: async (cid) => {
          revokedCids.push(cid);
          return {} as never;
        },
      };

      const nowMs = Date.parse("2026-12-14T12:00:00.000Z");
      const minted = await mintHealthReadGrant(client, {
        delegateDid: AGENT_KEY_DID,
        label: "Feed Curator",
        expiryMs: 90 * 24 * 60 * 60 * 1000, // exceeds 29d ceiling; must clamp
        host: TEST_HOST,
        domain: "tinycloud.one",
        tinycloudRegistryUrl: TEST_HOST,
        newUserHost: TEST_HOST,
        connect: freshConnect,
        _wasmBindings: wasmBindings,
        now: () => nowMs,
      });

      expect(connectCalls).toBe(1);
      expect(minted.ok).toBe(true);
      if (minted.ok) {
        expect(minted.data.grant).toEqual({
          cid: expect.any(String),
          delegateDid: AGENT_KEY_DID,
          label: "Feed Curator",
          spaceId: healthSpaceId(REAL_ACCOUNT.address, 1),
          keyPath: HEALTH_KEY_PATH,
          createdAt: "2026-12-14T12:00:00.000Z",
          expiresAt: new Date(nowMs + HEALTH_GRANT_MAX_MS).toISOString(),
        });

        const parsed = JSON.parse(minted.data.serializedDelegation) as {
          actions: string[];
          delegationHeader: { Authorization: string };
          resources?: Array<{ service: string; space: string; path: string; actions: string[] }>;
        };
        expect(new Set(parsed.actions)).toEqual(new Set([
          "tinycloud.kv/get",
          "tinycloud.kv/list",
          "tinycloud.encryption/decrypt",
        ]));

        const jwt = parsed.delegationHeader.Authorization.replace(/^Bearer\s+/i, "");
        const payloadJson = Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8");
        const payload = JSON.parse(payloadJson) as {
          exp: number;
          iat?: number;
          nbf?: number;
          att: Record<string, Record<string, unknown>>;
        };
        expect(Object.keys(payload.att[`${healthSpaceId(REAL_ACCOUNT.address, 1)}/kv/sources/healthkit/daily/`] ?? {})).toEqual(
          expect.arrayContaining(["tinycloud.kv/get", "tinycloud.kv/list"]),
        );
        expect(Object.keys(payload.att[`${encryptionNetworkId(REAL_ACCOUNT.address, 1)}/${HEALTH_KEY_PATH}`] ?? {})).toContain(
          "tinycloud.encryption/decrypt",
        );

        const revoked = await revokeHealthReadGrant(client, minted.data.grant.cid);
        expect(revoked).toEqual({ ok: true, data: { cid: minted.data.grant.cid } });
        expect(revokedCids).toEqual([minted.data.grant.cid]);
        expect(readTrackedHealthReadGrants(REAL_ACCOUNT.address, nowMs)).toHaveLength(0);
      }

      // Owner mismatch on fresh OpenKey sign-in fails closed before signing.
      const mismatchRes = await mintHealthReadGrant(client, {
        delegateDid: AGENT_KEY_DID,
        host: TEST_HOST,
        domain: "tinycloud.one",
        tinycloudRegistryUrl: TEST_HOST,
        newUserHost: TEST_HOST,
        connect: async () => ({
          address: REAL_OTHER_ACCOUNT.address,
          web3Provider: makeTestWallet(REAL_OTHER_ACCOUNT),
        }),
        _wasmBindings: wasmBindings,
      });
      expect(mismatchRes.ok).toBe(false);
      if (!mismatchRes.ok) expect(mismatchRes.error.code).toBe("HEALTH_DELEGATE_ERROR");
    } finally {
      restoreDom();
    }
  });

  test("real TinyCloudWeb runtime delegation flow authorizes :health + health/v1 without eager space hosting or ManifestValidationError", async () => {
    const restoreDom = installDom();
    atOrigin();
    installRealSdkFetchStub(REAL_ACCOUNT.address);

    try {
      const wallet = makeTestWallet(REAL_ACCOUNT);
      const wasmBindings = new BrowserWasmBindings();
      await wasmBindings.ensureInitialized();

      const tcw = await TinyCloudWeb.create({
        provider: wallet,
        tinycloudHosts: [TEST_HOST],
        tinycloudRegistryUrl: TEST_HOST,
        newUserHost: TEST_HOST,
        domain: "tinycloud.one",
        autoCreateSpace: false,
        autoBootstrapAccount: false,
        includeAccountRegistryPermissions: false,
        sessionStorage: new BrowserSessionStorage({ storage: makeMemoryStorage() }),
        ui: { button: false, platform: "native" },
        manifest: {
          manifest_version: 1,
          app_id: "xyz.tinycloud.tinychat",
          name: "TinyCloud One",
          defaults: false,
          includePublicSpace: false,
          permissions: [{ service: "tinycloud.kv", space: "applications", path: "threads/", actions: ["get"] }],
        },
      });
      await tcw.signIn();

      let eagerSpaceHosted = false;
      (tcw as unknown as { ensureOwnedSpaceHosted: () => Promise<string> }).ensureOwnedSpaceHosted = async () => {
        eagerSpaceHosted = true;
        return healthSpaceId(REAL_ACCOUNT.address, 1);
      };

      expect(hasHealthSpaceWritePermissions(tcw)).toBe(false);

      const authRes = await ensureHealthSpaceAuthorized(tcw as unknown as HealthAccessClient, {
        interactive: true,
        host: TEST_HOST,
        domain: "tinycloud.one",
        tinycloudRegistryUrl: TEST_HOST,
        newUserHost: TEST_HOST,
        freshConnect: async () => ({ address: REAL_ACCOUNT.address, web3Provider: wallet }),
        _wasmBindings: wasmBindings,
      });

      expect(authRes).toEqual({
        ok: true,
        data: {
          spaceId: healthSpaceId(REAL_ACCOUNT.address, 1),
          networkId: encryptionNetworkId(REAL_ACCOUNT.address, 1),
        },
      });
      expect(hasHealthSpaceWritePermissions(tcw)).toBe(true);
      expect(eagerSpaceHosted).toBe(false);
    } finally {
      restoreDom();
    }
  });

  test("mintHealthReadGrant rejects disallowed DID methods without delegating", async () => {
    let connectCalled = false;
    const client: HealthAccessClient = {
      session: () => ({ address: OWNER, chainId: 1, sessionKey: "sk", signature: "sig", siwe: "" }) as ReturnType<HealthAccessClient["session"]>,
      keys: {} as unknown as HealthAccessClient["keys"],
      kvForSpace: (() => ({})) as unknown as HealthAccessClient["kvForSpace"],
    };
    const res = await mintHealthReadGrant(client, {
      delegateDid: "did:web:unpinned.example",
      connect: async () => {
        connectCalled = true;
        throw new Error("should not connect");
      },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("INVALID_DELEGATE_DID");
    expect(connectCalled).toBe(false);
  });
});
