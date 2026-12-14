// Access isolation, Principle #2 DID allow-list, single-approval setup, and scoped read-grant tests.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PortableDelegation } from "@tinycloud/web-sdk";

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
} from "./healthAccess";
import { HEALTH_KEY_PATH, HEALTH_SPACE_NAME, healthDailyKvPrefix, healthSpaceId } from "./healthStore";

const OWNER = "0x1234567890abcdef1234567890abcdef12345678";
const AGENT_KEY_DID = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const AGENT_PKH_DID = "did:pkh:eip155:1:0xAbCdEf0123456789aBCdef0123456789AbCdEf01";
const AGENT_JWK_DID = "did:jwk:eyJrdHkiOiJPS1AiLCJjcnYiOiJFZDI1NTE5IiwieCI6IkFBQUFBIn0";

const prevWindow = (globalThis as { window?: unknown }).window;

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

beforeEach(() => {
  installMemoryLocalStorage();
});

afterEach(() => {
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
  test("bundles missing network.create + health permissions into a single approval", async () => {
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
    expect(spaceHosted).toBe(true);
    expect(hasHealthSpaceWritePermissions(client)).toBe(true);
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

  test("mints read-only :health grant clamped to 29d, preserves JWT abilities, tracks & revokes", async () => {
    let capturedExpiry = 0;
    let capturedPerms: unknown[] = [];
    const revokedCids: string[] = [];

    const fakeJwtPayload = btoa(JSON.stringify({
      att: {
        [`${healthSpaceId(OWNER, 1)}/kv/sources/healthkit/daily/`]: { "tinycloud.kv/get": [{}], "tinycloud.kv/list": [{}] },
        [`${encryptionNetworkId(OWNER, 1)}/${HEALTH_KEY_PATH}`]: { "tinycloud.encryption/decrypt": [{}] },
      },
    })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

    const client: HealthAccessClient = {
      session: () => ({ address: OWNER, chainId: 1, sessionKey: "sk", signature: "sig", siwe: "" }) as ReturnType<HealthAccessClient["session"]>,
      keys: {} as unknown as HealthAccessClient["keys"],
      kvForSpace: (() => ({})) as unknown as HealthAccessClient["kvForSpace"],
      hosts: ["https://tee.node.tinycloud.xyz"],
      delegateTo: async (did, permissions, opts) => {
        expect(did).toBe(AGENT_KEY_DID);
        capturedPerms = permissions;
        capturedExpiry = opts?.expiry ?? 0;
        return {
          delegation: {
            cid: "bafyhealthcid1",
            authHeader: `Bearer h.${fakeJwtPayload}.s`,
          },
        } as unknown as Awaited<ReturnType<NonNullable<HealthAccessClient["delegateTo"]>>>;
      },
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
      now: () => nowMs,
      serialize: (portable: PortableDelegation) => JSON.stringify(portable),
    });

    expect(minted.ok).toBe(true);
    expect(capturedExpiry).toBe(HEALTH_GRANT_MAX_MS);
    expect(capturedPerms).toHaveLength(2);
    if (minted.ok) {
      expect(minted.data.grant).toEqual({
        cid: "bafyhealthcid1",
        delegateDid: AGENT_KEY_DID,
        label: "Feed Curator",
        spaceId: healthSpaceId(OWNER, 1),
        keyPath: HEALTH_KEY_PATH,
        createdAt: "2026-12-14T12:00:00.000Z",
        expiresAt: new Date(nowMs + HEALTH_GRANT_MAX_MS).toISOString(),
      });
      const parsed = JSON.parse(minted.data.serializedDelegation) as { actions: string[] };
      expect(parsed.actions).toEqual([
        "tinycloud.kv/get",
        "tinycloud.kv/list",
        "tinycloud.encryption/decrypt",
      ]);
    }

    expect(readTrackedHealthReadGrants(OWNER, nowMs)).toHaveLength(1);

    const revoked = await revokeHealthReadGrant(client, "bafyhealthcid1");
    expect(revoked).toEqual({ ok: true, data: { cid: "bafyhealthcid1" } });
    expect(revokedCids).toEqual(["bafyhealthcid1"]);
    expect(readTrackedHealthReadGrants(OWNER, nowMs)).toHaveLength(0);
  });

  test("mintHealthReadGrant rejects disallowed DID methods without delegating", async () => {
    let delegateCalled = false;
    const client: HealthAccessClient = {
      session: () => ({ address: OWNER, chainId: 1, sessionKey: "sk", signature: "sig", siwe: "" }) as ReturnType<HealthAccessClient["session"]>,
      keys: {} as unknown as HealthAccessClient["keys"],
      kvForSpace: (() => ({})) as unknown as HealthAccessClient["kvForSpace"],
      delegateTo: async () => {
        delegateCalled = true;
        return {} as never;
      },
    };
    const res = await mintHealthReadGrant(client, { delegateDid: "did:web:unpinned.example" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("INVALID_DELEGATE_DID");
    expect(delegateCalled).toBe(false);
  });
});
