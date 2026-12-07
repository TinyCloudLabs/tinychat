import { describe, expect, it } from "bun:test";
import type { Server } from "node:http";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { createAgentRouter } from "../routes/agent.js";
import { mcpChatFromEnv } from "../mcp-meetings/config.js";
import { AGENT_GRANT_KEY_PREFIX, AgentGrantStore } from "../services/agent-grant-store.js";
import { createEraseSteps } from "../services/erase-steps.js";
import { computeDelegationCid } from "./helpers/transcript-grant.js";
import { MemoryEraseKv } from "./erase-memory-kv.js";

const ADDRESS = "0x4db6e7be716ba504cd103bc16b9329fe6bbe41f2";
const OTHER_ADDRESS = "0x1111111111111111111111111111111111111111";
const SERVICE_DID = "did:key:z6MkServiceDidForTests";
const DAY_MS = 24 * 60 * 60 * 1000;
const SQL_PATH = "xyz.tinycloud.tinychat/connectors";
const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const ACCEPTED_EXPIRY = "2026-12-30T00:00:00.000Z";

const spaceOf = (address: string) => `tinycloud:pkh:eip155:1:${address}:applications`;

/** A serialized grant whose authorization is a signed-UCAN-shaped string; `cid` is the summary field a client supplies. */
function grantFor(address: string, options: { cid?: string | null; nonce?: string } = {}) {
  const att = {
    [`${spaceOf(address)}/sql/${SQL_PATH}`]: { "tinycloud.sql/read": [] },
    [`${spaceOf(address)}/kv/${SQL_PATH}/`]: { "tinycloud.kv/get": [], "tinycloud.kv/list": [] },
  };
  const expiryMs = Date.now() + 29 * DAY_MS;
  const payload = Buffer.from(JSON.stringify({ att, exp: Math.floor(expiryMs / 1000), nnc: options.nonce ?? "n" })).toString("base64url");
  const authorization = `Bearer x.${payload}.x`;
  const cid = computeDelegationCid(authorization);
  return {
    cid,
    expiresAt: expiryMs,
    serialized: JSON.stringify({
      ownerAddress: address, chainId: 1, primaryDid: `did:pkh:eip155:1:${address}`, delegateDID: SERVICE_DID,
      expiry: new Date(expiryMs).toISOString(), delegationHeader: { Authorization: authorization },
      ...(options.cid === null ? {} : { cid: options.cid ?? cid }),
    }),
  };
}

function setup(options: { failPut?: boolean; failGet?: boolean; failAccept?: boolean; clock?: { now: number } } = {}) {
  const kv = new MemoryEraseKv();
  const clock = options.clock ?? { now: NOW };
  if (options.failPut) kv.put = async () => { throw new Error("put_failed"); };
  if (options.failGet) kv.get = async () => { throw new Error("get_failed"); };
  const mcpCalls: string[] = [];
  const fetchImpl = (async (input: string | URL) => {
    const url = String(input);
    mcpCalls.push(url);
    if (url.endsWith("/native/grant") && options.failAccept) return Response.json({ error: "boom" }, { status: 500 });
    if (url.endsWith("/native/grant")) return Response.json({ ownerDid: ownerDid(currentAddress.value), serviceDid: SERVICE_DID, expiresAt: ACCEPTED_EXPIRY }, { status: 201 });
    return Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent: { status: "ok", output: { columns: ["1"], rows: [[1]] } } } });
  }) as unknown as typeof fetch;
  const mcp = mcpChatFromEnv({
    MCP_CHAT_ENABLED: "true", MCP_CHAT_URL: "https://mcp.test/mcp", MCP_CHAT_SERVICE_CREDENTIAL: "credential-for-tests-with-plenty-of-entropy",
    MCP_CHAT_SERVICE_CREDENTIAL_HEADER: "x-test-credential", MCP_CHAT_OWNER_DID_HEADER: "x-test-owner", MCP_CHAT_SERVICE_DID: SERVICE_DID,
    MCP_CHAT_TEST_ACCOUNTS: `${ADDRESS},${OTHER_ADDRESS}`, MCP_CHAT_GRANT_EXPIRED_ERROR: "native_grant_expired", MCP_CHAT_GRANT_REJECTED_ERROR: "native_grant_rejected",
  }, fetchImpl);
  const currentAddress = { value: ADDRESS };
  const app = express();
  app.use(express.json());
  app.use("/api/agent", createAgentRouter({
    mcp,
    authMiddleware: (req: Request, _res: Response, next: NextFunction) => { req.user = { address: String(req.headers["x-test-address"] ?? ADDRESS) }; currentAddress.value = req.user.address; next(); },
    deserializeDelegationSet: (serialized: string) => JSON.parse(serialized),
    sessionStatusTimeoutMs: 200,
    grants: { store: new AgentGrantStore(kv, { now: () => clock.now }), computeDelegationCid },
  }));
  return { app, kv, mcpCalls, clock };
}
const ownerDid = (address: string) => `did:pkh:eip155:1:${address}`;

async function call(app: express.Express, path: string, init?: RequestInit & { as?: string }) {
  const server = await new Promise<Server>(resolve => { const instance = app.listen(0, () => resolve(instance)); });
  const { port } = server.address() as { port: number };
  try {
    return await fetch(`http://localhost:${port}${path}`, {
      ...init, headers: { "content-type": "application/json", ...(init?.as ? { "x-test-address": init.as } : {}), ...(init?.headers ?? {}) },
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  }
}
const post = (app: express.Express, delegation: string, as = ADDRESS) =>
  call(app, "/api/agent/session", { method: "POST", as, body: JSON.stringify({ revision: "r", mcp: { delegation } }) });
const get = async (app: express.Express, as = ADDRESS) => (await call(app, "/api/agent/session", { as })).json() as Promise<{ mcp: { serviceDid: string; grantCids?: string[] } }>;

describe("the agent grant ids", () => {
  it("are stored for the owner when the grant is accepted and returned by GET with its serviceDid", async () => {
    const { app, kv } = setup();
    const { cid, serialized, expiresAt } = grantFor(ADDRESS);
    expect((await post(app, serialized)).status).toBe(200);
    expect(JSON.parse(kv.rows.get(`${AGENT_GRANT_KEY_PREFIX}${ADDRESS}`)!)).toMatchObject({ v: 1, grants: [{ cid, expiresAt }] });
    expect((await get(app)).mcp).toEqual({ serviceDid: SERVICE_DID, grantCids: [cid] });
  });

  it("are absent from GET when none is stored", async () => {
    const { app } = setup();
    expect((await get(app)).mcp).toEqual({ serviceDid: SERVICE_DID });
  });

  it("are absent from GET once the stored grant has ended", async () => {
    const { app, clock } = setup();
    const { serialized, expiresAt } = grantFor(ADDRESS);
    await post(app, serialized);
    expect((await get(app)).mcp.grantCids).toHaveLength(1);
    clock.now = expiresAt + 1;
    expect((await get(app)).mcp).toEqual({ serviceDid: SERVICE_DID });
  });

  it("keep the earlier unexpired id next to a later accepted grant's, once each", async () => {
    const { app } = setup();
    const first = grantFor(ADDRESS, { nonce: "one" });
    const second = grantFor(ADDRESS, { nonce: "two" });
    expect(first.cid).not.toBe(second.cid);
    await post(app, first.serialized);
    await post(app, second.serialized);
    await post(app, second.serialized);
    expect((await get(app)).mcp.grantCids).toEqual([first.cid, second.cid]);
  });

  it("hold the new id even when the MCP does not accept the grant, and keep the earlier id", async () => {
    const accepting = setup();
    const first = grantFor(ADDRESS, { nonce: "one" });
    expect((await post(accepting.app, first.serialized)).status).toBe(200);
    const failing = setup({ failAccept: true });
    for (const [key, value] of accepting.kv.rows) failing.kv.rows.set(key, value);
    const second = grantFor(ADDRESS, { nonce: "two" });
    expect((await post(failing.app, second.serialized)).status).toBe(502);
    expect(failing.mcpCalls.some(url => url.endsWith("/native/grant"))).toBe(true);
    // A grant the MCP might have taken is never live without a row naming it, and the live earlier grant keeps its row.
    expect((await get(failing.app)).mcp.grantCids).toEqual([first.cid, second.cid]);
  });

  it("are returned only to the owner they belong to", async () => {
    const { app } = setup();
    const { cid, serialized } = grantFor(ADDRESS);
    await post(app, serialized);
    expect((await get(app, OTHER_ADDRESS)).mcp).toEqual({ serviceDid: SERVICE_DID });
    expect((await get(app, ADDRESS)).mcp.grantCids).toEqual([cid]);
  });

  it("rejects a grant whose cid summary is not the id of its signed authorization, and stores nothing", async () => {
    const { app, kv, mcpCalls } = setup();
    const { cid } = grantFor(ADDRESS);
    const other = grantFor(ADDRESS, { nonce: "other" });
    for (const serialized of [grantFor(ADDRESS, { cid: other.cid }).serialized, grantFor(ADDRESS, { cid: null }).serialized, grantFor(ADDRESS, { cid: "" }).serialized]) {
      const res = await post(app, serialized);
      expect([res.status, (await res.json() as { error: string }).error]).toEqual([400, "grant_cid_mismatch"]);
    }
    expect(cid).not.toBe(other.cid);
    expect(mcpCalls).toEqual([]);
    expect(kv.rows.size).toBe(0);
  });

  it("is not stored when the MCP does not accept the grant", async () => {
    const { app, kv } = setup();
    const { serialized } = grantFor(ADDRESS);
    const expired = JSON.parse(serialized) as Record<string, unknown>;
    expired.expiry = new Date(Date.now() - DAY_MS).toISOString();
    expect((await post(app, JSON.stringify(expired))).status).toBe(400);
    expect(kv.rows.size).toBe(0);
  });

  it("fails the connect with a distinct error when the id cannot be stored, and still answers GET when it cannot be read", async () => {
    const failing = setup({ failPut: true });
    const res = await post(failing.app, grantFor(ADDRESS).serialized);
    expect([res.status, (await res.json() as { error: string }).error]).toEqual([503, "agent_grant_store_unavailable"]);
    // Nothing is sent to the MCP when no row can name the grant.
    expect(failing.mcpCalls).toEqual([]);
    const unreadable = setup({ failGet: true });
    expect((await get(unreadable.app)).mcp).toEqual({ serviceDid: SERVICE_DID });
  });
});

describe("account erase and the stored agent grant id", () => {
  it("removes the owner's id with the grants step and leaves another owner's", async () => {
    const kv = new MemoryEraseKv();
    const store = new AgentGrantStore(kv, { now: () => NOW });
    await store.add(ADDRESS, "bafkr4icidofthefirstowner", NOW + DAY_MS);
    await store.add(ADDRESS, "bafkr4icidofthefirstownertwo", NOW + 2 * DAY_MS);
    await store.add(OTHER_ADDRESS, "bafkr4icidofthesecondowner", NOW + DAY_MS);
    const step = createEraseSteps({ kv, sources: [], deleteCredential: async () => {}, removeGrants: [] }).find(candidate => candidate.name === "grants-and-exo")!;
    await step.run(ADDRESS, { results: [] } as never);
    expect(await store.current(ADDRESS)).toEqual([]);
    expect(await store.current(OTHER_ADDRESS)).toEqual(["bafkr4icidofthesecondowner"]);
  });

  it("the store hides the ids whose grant has ended, and an id added twice keeps one entry", async () => {
    const clock = { now: NOW };
    const store = new AgentGrantStore(new MemoryEraseKv(), { now: () => clock.now });
    await store.add(ADDRESS, "ended", NOW + DAY_MS);
    await store.add(ADDRESS, "live", NOW + 10 * DAY_MS);
    clock.now = NOW + 2 * DAY_MS;
    expect(await store.current(ADDRESS)).toEqual(["live"]);
    await store.add(ADDRESS, "live", NOW + 10 * DAY_MS);
    await store.add(ADDRESS, "newer", NOW + 20 * DAY_MS);
    expect(await store.current(ADDRESS)).toEqual(["live", "newer"]);
  });
});
