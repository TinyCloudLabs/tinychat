import { afterEach, describe, expect, it } from "bun:test";
import { createAgentAccessController, probeAgentSession } from "./useAgentEnablement.js";

const SERVICE = "did:key:z6MkMcpService";
const GRANT_CID = "bafkr4ihow4ag72ttq3roq3titizi2zqqamlsyjirhpjky4vlwhzjv5iq2e";
const UNCONFIRMED = "Couldn't confirm the disconnect. Try again.";
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const body = (status: "active" | "none", grantCids?: unknown) => ({
  status, transcriptStatus: status, revision: "mcp", mcp: { serviceDid: SERVICE, ...(grantCids === undefined ? {} : { grantCids }) },
});

function controller(calls: { queried: number; revoked: string[] }, revokeOk = true) {
  return createAgentAccessController({
    backendUrl: "https://api.test",
    tcw: {
      address: () => "0xone",
      // A web session may not list delegations: the node answers 403.
      delegations: { query: async () => { calls.queried++; return { ok: false, error: { code: "AUTH_UNAUTHORIZED" } }; } },
      revokeDelegation: async (cid: string) => { calls.revoked.push(cid); return revokeOk ? { ok: true, data: { revoked: true, cid } } : { ok: false, error: { code: "x" } }; },
    } as never,
    sessionStore: { getToken: () => "token" } as never,
    appName: "test", openkeyHost: "https://openkey.test",
  });
}

describe("probeAgentSession and the grant id", () => {
  it("returns the id the backend sent and drops one that is not shaped like a delegation id", async () => {
    globalThis.fetch = (async () => Response.json(body("active", [GRANT_CID]))) as typeof fetch;
    expect(await probeAgentSession("https://api.test", "tok")).toMatchObject({ mcpServiceDid: SERVICE, mcpGrantCids: [GRANT_CID] });
    globalThis.fetch = (async () => Response.json(body("active", ["../../etc"]))) as typeof fetch;
    expect((await probeAgentSession("https://api.test", "tok")).mcpGrantCids).toBeUndefined();
    globalThis.fetch = (async () => Response.json(body("active"))) as typeof fetch;
    expect((await probeAgentSession("https://api.test", "tok")).mcpGrantCids).toBeUndefined();
  });
});

describe("Disconnect with the grant id the backend returned", () => {
  it("revokes that id without listing delegations, then shows Disconnected once the MCP agrees", async () => {
    const calls = { queried: 0, revoked: [] as string[] };
    globalThis.fetch = (async () => Response.json(calls.revoked.length ? body("none") : body("active", [GRANT_CID]))) as typeof fetch;
    const c = controller(calls); await c.refresh();
    expect(c.getSnapshot().capability).toBe("enabled");
    await c.onDisconnect();
    expect(calls).toEqual({ queried: 0, revoked: [GRANT_CID] });
    expect(c.getSnapshot()).toMatchObject({ capability: "available", status: "none", enableError: null });
    c.dispose();
  });

  it("revokes every id the backend returned when more than one grant is live", async () => {
    const second = "bafkr4ihx5g4qmnbplsb2gkqqs6sgsha4z7zh4da23xaxub5dhhfc7wppaq";
    const calls = { queried: 0, revoked: [] as string[] };
    globalThis.fetch = (async () => Response.json(calls.revoked.length >= 2 ? body("none") : body("active", [GRANT_CID, second]))) as typeof fetch;
    const c = controller(calls); await c.refresh();
    await c.onDisconnect();
    expect(calls).toEqual({ queried: 0, revoked: [second, GRANT_CID] });
    expect(c.getSnapshot()).toMatchObject({ capability: "available", status: "none", enableError: null });
    c.dispose();
  });

  it("never shows Disconnected when the revoke is refused or the MCP still reads the grant as active", async () => {
    const refused = { queried: 0, revoked: [] as string[] };
    globalThis.fetch = (async () => Response.json(body("active", [GRANT_CID]))) as typeof fetch;
    const a = controller(refused, false); await a.refresh(); await a.onDisconnect();
    expect(a.getSnapshot()).toMatchObject({ status: null, enableError: UNCONFIRMED });
    a.dispose();
    const stillActive = { queried: 0, revoked: [] as string[] };
    const b = controller(stillActive); await b.refresh(); await b.onDisconnect();
    expect(stillActive.revoked).toEqual([GRANT_CID]);
    expect(b.getSnapshot()).toMatchObject({ status: null, enableError: UNCONFIRMED });
    b.dispose();
  });

  it("without an id takes the listing path and shows the unchanged text when the node refuses the listing", async () => {
    const calls = { queried: 0, revoked: [] as string[] };
    globalThis.fetch = (async () => Response.json(body("active"))) as typeof fetch;
    const c = controller(calls); await c.refresh();
    await c.onDisconnect();
    expect(calls).toEqual({ queried: 1, revoked: [] });
    expect(c.getSnapshot()).toMatchObject({ status: null, enableError: UNCONFIRMED });
    c.dispose();
  });

  it("ignores an id of a bad shape and takes the listing path", async () => {
    const calls = { queried: 0, revoked: [] as string[] };
    globalThis.fetch = (async () => Response.json(body("active", ["not-a-cid"]))) as typeof fetch;
    const c = controller(calls); await c.refresh();
    await c.onDisconnect();
    expect(calls).toEqual({ queried: 1, revoked: [] });
    expect(c.getSnapshot().enableError).toBe(UNCONFIRMED);
    c.dispose();
  });
});
