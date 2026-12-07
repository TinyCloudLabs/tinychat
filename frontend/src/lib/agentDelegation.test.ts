import { afterEach, describe, expect, it } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { SESSION_EXPIRATION_MS } from "@tinyboilerplate/core";
import {
  actionsFromAuthJwt,
  AGENT_DELEGATION_EXPIRY_MS,
  AgentOwnerMismatchError,
  AgentSessionError,
  assertAgentOwner,
  clearAgentSessionCache,
  ensureAgentSession,
  MCP_CONSENT_MANIFEST,
  mintMcpSessionViaFreshSignIn,
  TRANSCRIPT_PERMISSIONS,
} from "./agentDelegation.js";

const realFetch = globalThis.fetch;
const SERVICE_DID = "did:key:z6MkServiceDidForTests";

afterEach(() => {
  globalThis.fetch = realFetch;
  clearAgentSessionCache();
});

// Build a JWT-ish token with an `att` claim (only the payload segment matters).
function jwtWithAtt(att: Record<string, Record<string, unknown>>): string {
  const payload = btoa(JSON.stringify({ att })).replace(/=+$/, "");
  return `Bearer header.${payload}.sig`;
}

function fakeTcw(address = "0xUSER"): TinyCloudWeb {
  return { address: () => address, chainId: () => 1, hosts: ["https://node.tinycloud.xyz"] } as unknown as TinyCloudWeb;
}

describe("actionsFromAuthJwt", () => {
  it("recovers the full grant set from the JWT att claim", () => {
    const header = jwtWithAtt({
      "tinycloud.sql/db": { "tinycloud.sql/read": [], "tinycloud.sql/write": [] },
      "tinycloud.capabilities/cap": { "tinycloud.capabilities/read": [] },
    });
    expect(new Set(actionsFromAuthJwt(header))).toEqual(
      new Set(["tinycloud.sql/read", "tinycloud.sql/write", "tinycloud.capabilities/read"]),
    );
  });

  it("returns null for a malformed header", () => {
    expect(actionsFromAuthJwt("not-a-jwt")).toBeNull();
    expect(actionsFromAuthJwt("Bearer onlyonepart")).toBeNull();
  });
});

describe("ensureAgentSession", () => {
  it("short-circuits when the liveness probe reports active (no mint, no POST)", async () => {
    let posted = false;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") posted = true;
      return new Response(JSON.stringify({ status: "active", transcriptStatus: "active", revision: "mcp", mcp: { serviceDid: SERVICE_DID } }), { status: 200 });
    }) as typeof fetch;

    const status = await ensureAgentSession({
      tcw: fakeTcw(),
      backendUrl: "https://api.test",
      getToken: () => "tok",
      _mint: async () => ({ mcp: { delegation: "should-not-be-called" } }),
    });

    expect(status).toBe("active");
    expect(posted).toBe(false);
  });

  it("mints and couriers the serialized MCP delegation when no live session exists", async () => {
    const calls: Array<{ method: string; url: string; auth: string | null; body: unknown }> = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      calls.push({
        method: init?.method ?? "GET",
        url: String(url),
        auth: new Headers(init?.headers).get("authorization"),
        body: init?.body ? JSON.parse(init.body as string) : undefined,
      });
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ status: "active", transcriptStatus: "active", revision: "mcp" }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "none", revision: "mcp", mcp: { serviceDid: SERVICE_DID } }), { status: 200 });
    }) as typeof fetch;

    const status = await ensureAgentSession({
      tcw: fakeTcw(),
      backendUrl: "https://api.test",
      getToken: () => "tok",
      _mint: async () => ({ mcp: { delegation: "SERIALIZED_DELEGATION" } }),
    });

    expect(status).toBe("active");
    const post = calls.find((c) => c.method === "POST");
    expect(post?.url).toBe("https://api.test/api/agent/session");
    expect(post?.auth).toBe("Bearer tok");
    expect(post?.body).toEqual({ mcp: { delegation: "SERIALIZED_DELEGATION" }, revision: "mcp" });
  });

  it("re-probes an active session without minting again", async () => {
    let mints = 0;
    globalThis.fetch = (async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? new Response(JSON.stringify({ status: "active", transcriptStatus: "active", revision: "mcp" }), { status: 200 })
        : new Response(JSON.stringify(mints
          ? { status: "active", transcriptStatus: "active", revision: "mcp", mcp: { serviceDid: SERVICE_DID } }
          : { status: "none", revision: "mcp", mcp: { serviceDid: SERVICE_DID } }), { status: 200 })) as typeof fetch;

    const deps = {
      tcw: fakeTcw("0xCACHE"),
      backendUrl: "https://api.test",
      getToken: () => "tok",
      _mint: async () => {
        mints += 1;
        return { mcp: { delegation: "S" } };
      },
    };

    await ensureAgentSession(deps);
    await ensureAgentSession(deps);
    expect(mints).toBe(1);
  });

  it("force fetches a revision before re-minting", async () => {
    let gets = 0;
    let mints = 0;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ status: "active", transcriptStatus: "active", revision: "mcp" }), { status: 200 });
      }
      gets += 1;
      return new Response(JSON.stringify({ status: "active", transcriptStatus: "active", revision: "mcp", mcp: { serviceDid: SERVICE_DID } }), { status: 200 });
    }) as typeof fetch;

    await ensureAgentSession({
      tcw: fakeTcw("0xFORCE"),
      backendUrl: "https://api.test",
      getToken: () => "tok",
      force: true,
      _mint: async () => {
        mints += 1;
        return { mcp: { delegation: "S" } };
      },
    });

    expect(gets).toBe(1);
    expect(mints).toBe(1);
  });

  it("force re-mints even after an earlier active status", async () => {
    let gets = 0;
    let mints = 0;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ status: "active", transcriptStatus: "active", revision: "mcp" }), { status: 200 });
      }
      gets += 1;
      return new Response(JSON.stringify({ status: "active", transcriptStatus: "active", revision: "mcp", mcp: { serviceDid: SERVICE_DID } }), { status: 200 });
    }) as typeof fetch;

    const tcw = fakeTcw("0xSTALE_CACHE");
    await ensureAgentSession({
      tcw,
      backendUrl: "https://api.test",
      getToken: () => "tok",
      _mint: async () => ({ mcp: { delegation: "unused" } }),
    });
    await ensureAgentSession({
      tcw,
      backendUrl: "https://api.test",
      getToken: () => "tok",
      force: true,
      _mint: async () => {
        mints += 1;
        return { mcp: { delegation: "renewed" } };
      },
    });

    expect(gets).toBe(2);
    expect(mints).toBe(1);
  });

  it("throws without a token", async () => {
    await expect(
      ensureAgentSession({ tcw: fakeTcw(), backendUrl: "https://api.test", getToken: () => null }),
    ).rejects.toThrow("Not authenticated");
  });

  it("fails closed when the backend snapshot omits mcp.serviceDid", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: "none", revision: "r0" }), { status: 200 })) as typeof fetch;
    await expect(
      ensureAgentSession({ tcw: fakeTcw(), backendUrl: "https://api.test", getToken: () => "tok" }),
    ).rejects.toThrow("not configured");
  });
});

describe("MCP transcript delegation contract", () => {
  it("scopes the transcript permissions to exactly read-only connector metadata and bodies", () => {
    expect(TRANSCRIPT_PERMISSIONS).toEqual([
      { service: "tinycloud.sql", space: "applications", path: "xyz.tinycloud.tinychat/connectors", actions: ["read"], skipPrefix: true },
      { service: "tinycloud.kv", space: "applications", path: "xyz.tinycloud.tinychat/connectors/", actions: ["get", "list"], skipPrefix: true },
    ]);
    // No write, put, delete, schema, admin, secrets, decrypt, or audio ability.
    const abilities = TRANSCRIPT_PERMISSIONS.flatMap((entry) => entry.actions);
    for (const forbidden of ["write", "put", "delete", "schema", "admin", "secrets", "decrypt"]) {
      expect(abilities).not.toContain(forbidden);
    }
  });

  it("mints a day inside the 90-day ceiling and the parent consent session (TC-4601)", () => {
    const day = 24 * 60 * 60 * 1000;
    expect(AGENT_DELEGATION_EXPIRY_MS).toBe(29 * day);
    expect(SESSION_EXPIRATION_MS).toBe(90 * day);
    expect(MCP_CONSENT_MANIFEST.expiry).toBe("90d");
  });

  it("mints a child grant that ends inside the MCP's native grant ceiling", () => {
    // js-sdk packages/mcp/src/native-auth.ts NATIVE_GRANT_MAX_LIFETIME_SECONDS: the MCP rejects a child ending more than 30 days out.
    const mcpNativeGrantMaxMs = 30 * 24 * 60 * 60 * 1000;
    expect(AGENT_DELEGATION_EXPIRY_MS).toBeLessThanOrEqual(mcpNativeGrantMaxMs);
  });

  it("reports the server's error code when the courier rejects a grant", async () => {
    globalThis.fetch = (async (_url: string, init?: RequestInit) => init?.method === "POST"
      ? new Response(JSON.stringify({ error: "delegation_expiry_too_long" }), { status: 400 })
      : new Response(JSON.stringify({ status: "none", revision: "mcp", mcp: { serviceDid: SERVICE_DID } }), { status: 200 })) as typeof fetch;
    const error = await ensureAgentSession({
      tcw: fakeTcw(), backendUrl: "https://api.test", getToken: () => "tok",
      _mint: async () => ({ mcp: { delegation: "t" } }),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgentSessionError);
    expect(error).toMatchObject({ status: 400, code: "delegation_expiry_too_long" });
  });
});

describe("access replacement contract", () => {
  it("captures the revision before minting and posts it without rebasing", async () => {
    const order: string[] = [];
    let posted: any;
    globalThis.fetch = (async (_url, init) => {
      order.push(init?.method ?? "GET");
      if (init?.method === "POST") {
        posted = JSON.parse(String(init.body));
        return Response.json({ status: "active", transcriptStatus: "active", revision: "new" });
      }
      return Response.json({ status: "active", transcriptStatus: "active", revision: "before-mint", mcp: { serviceDid: SERVICE_DID } });
    }) as typeof fetch;
    await ensureAgentSession({ tcw: fakeTcw(), backendUrl: "https://api.test", getToken: () => "token", force: true,
      _mint: async () => { order.push("mint"); return { mcp: { delegation: "grant" } }; } });
    expect(order).toEqual(["GET", "mint", "POST"]);
    expect(posted.revision).toBe("before-mint");
  });

  it.each([{}, { status: "active" }, { status: "active", transcriptStatus: "none" }])("rejects a partial or absent activation status %j", async (result) => {
    globalThis.fetch = (async (_url, init) => Response.json(init?.method === "POST" ? result : { status: "none", revision: "r", mcp: { serviceDid: SERVICE_DID } })) as typeof fetch;
    await expect(ensureAgentSession({ tcw: fakeTcw(), backendUrl: "https://api.test", getToken: () => "token", force: true, _mint: async () => ({ mcp: { delegation: "grant" } }) })).rejects.toThrow();
  });

  it("does not start a ceremony without an authoritative revision", async () => {
    let mints = 0;
    globalThis.fetch = (async () => Response.json({ status: "none" })) as typeof fetch;
    await expect(ensureAgentSession({ tcw: fakeTcw(), backendUrl: "https://api.test", getToken: () => "token", force: true, _mint: async () => { mints++; return { mcp: { delegation: "grant" } }; } })).rejects.toThrow();
    expect(mints).toBe(0);
  });
});

describe("Connect agent owner check (TC-706)", () => {
  const SESSION = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
  const OTHER = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";
  const MISMATCH = "You picked a different OpenKey key (0xfB69…d359) than the one you're signed in with (0x5aAe…eAed). "
    + "To connect the agent, choose 0x5aAe…eAed in OpenKey.";
  const provider = { on() {}, removeListener() {}, request: async () => { throw new Error("no signing in tests"); } };
  const fresh = (connected: string, sessionAddress: string | undefined = SESSION) => () => mintMcpSessionViaFreshSignIn({
    appName: "test", openkeyHost: "https://openkey.test", sessionAddress, serviceDid: SERVICE_DID,
    _connect: async () => ({ address: connected, web3Provider: provider }),
  });

  it("accepts the signed-in key whatever its checksum casing", () => {
    expect(() => assertAgentOwner(SESSION, SESSION)).not.toThrow();
    expect(() => assertAgentOwner(SESSION, SESSION.toLowerCase())).not.toThrow();
    expect(() => assertAgentOwner(SESSION.toLowerCase(), SESSION.toUpperCase().replace("0X", "0x"))).not.toThrow();
  });

  it("lets a matching key with different casing past the check into sign-in", async () => {
    const error = await fresh(SESSION.toLowerCase())().catch((caught: unknown) => caught);
    // Sign-in itself cannot run under bun test; it only matters that the owner check passed.
    expect(error).not.toBeInstanceOf(AgentOwnerMismatchError);
  });

  it("refuses a different key with both addresses named", () => {
    expect(() => assertAgentOwner(SESSION, OTHER)).toThrow(new AgentOwnerMismatchError(MISMATCH));
  });

  it("refuses when the session address is unknown", () => {
    expect(() => assertAgentOwner(undefined, OTHER)).toThrow(AgentOwnerMismatchError);
    expect(() => assertAgentOwner("", OTHER)).toThrow(AgentOwnerMismatchError);
  });

  it("refuses a different key before any delegation is minted or sent", async () => {
    const methods: string[] = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      return Response.json({ status: "none", revision: "mcp", mcp: { serviceDid: SERVICE_DID } });
    }) as typeof fetch;
    const error = await ensureAgentSession({
      tcw: fakeTcw(SESSION), backendUrl: "https://api.test", getToken: () => "tok", force: true,
      _mint: fresh(OTHER),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgentOwnerMismatchError);
    expect((error as Error).message).toBe(MISMATCH);
    expect(methods).toEqual(["GET"]);
  });
});

describe("Connect agent passkey support", () => {
  const SESSION = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
  const provider = { on() {}, removeListener() {}, request: async () => { throw new Error("no signing in tests"); } };
  const realWindow = (globalThis as { window?: unknown }).window;
  const realNavigator = (globalThis as { navigator?: unknown }).navigator;
  const realPublicKeyCredential = (globalThis as { PublicKeyCredential?: unknown }).PublicKeyCredential;
  afterEach(() => {
    (globalThis as { window?: unknown }).window = realWindow;
    Object.defineProperty(globalThis, "navigator", { value: realNavigator, configurable: true, writable: true });
    (globalThis as { PublicKeyCredential?: unknown }).PublicKeyCredential = realPublicKeyCredential;
  });

  async function passkeysSupportedSentToOpenKey(): Promise<boolean | undefined> {
    let sent: boolean | undefined;
    await mintMcpSessionViaFreshSignIn({
      appName: "test", openkeyHost: "https://openkey.test", sessionAddress: SESSION, serviceDid: SERVICE_DID,
      _connect: async (config) => { sent = config.passkeysSupported; return { address: SESSION, web3Provider: provider }; },
    }).catch(() => undefined); // Sign-in itself cannot run under bun test.
    return sent;
  }

  it("keeps passkeys on the web", async () => {
    (globalThis as { window?: unknown }).window = {};
    (globalThis as { PublicKeyCredential?: unknown }).PublicKeyCredential = class {};
    Object.defineProperty(globalThis, "navigator", {
      value: { userAgent: "Mozilla/5.0 Chrome/130.0.0.0", credentials: { get: async () => null } },
      configurable: true,
      writable: true,
    });
    expect(await passkeysSupportedSentToOpenKey()).toBe(true);
  });

  it("turns passkeys off in the Tauri desktop shell", async () => {
    (globalThis as { window?: unknown }).window = { __TAURI_INTERNALS__: {} };
    expect(await passkeysSupportedSentToOpenKey()).toBe(false);
  });

  it("turns passkeys off in Electron and when WebAuthn is missing", async () => {
    (globalThis as { window?: unknown }).window = {};
    (globalThis as { PublicKeyCredential?: unknown }).PublicKeyCredential = class {};
    Object.defineProperty(globalThis, "navigator", {
      value: { userAgent: "Mozilla/5.0 Electron/33.2.0 Chrome/130.0.0.0", credentials: { get: async () => null } },
      configurable: true,
      writable: true,
    });
    expect(await passkeysSupportedSentToOpenKey()).toBe(false);

    (globalThis as { PublicKeyCredential?: unknown }).PublicKeyCredential = undefined;
    Object.defineProperty(globalThis, "navigator", {
      value: { userAgent: "Mozilla/5.0 Chrome/130.0.0.0" },
      configurable: true,
      writable: true,
    });
    expect(await passkeysSupportedSentToOpenKey()).toBe(false);
  });
});
