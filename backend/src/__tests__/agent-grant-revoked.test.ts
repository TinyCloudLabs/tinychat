import { describe, expect, it } from "bun:test";
import type { Server } from "node:http";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { createAgentRouter } from "../routes/agent.js";
import { mcpChatFromEnv } from "../mcp-meetings/config.js";
import { AGENT_GRANT_KEY_PREFIX, AgentGrantStore } from "../services/agent-grant-store.js";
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

const GET_ROW = (address: string) => `${AGENT_GRANT_KEY_PREFIX}${address}`;
const reported = (app: express.Express, grantCids: unknown, as = ADDRESS) =>
  call(app, "/api/agent/session/revoked", { method: "POST", as, body: JSON.stringify({ grantCids }) });
const listed = async (app: express.Express, as = ADDRESS) => (await get(app, as)).mcp.grantCids ?? [];

describe("POST /api/agent/session/revoked", () => {
  it("takes the reported ids out of the owner's row and leaves the owner's other ids", async () => {
    const { app } = setup();
    const first = grantFor(ADDRESS, { nonce: "1" });
    const second = grantFor(ADDRESS, { nonce: "2" });
    await post(app, first.serialized);
    await post(app, second.serialized);
    expect(await listed(app)).toEqual([first.cid, second.cid]);
    const reply = await reported(app, [second.cid]);
    expect(reply.status).toBe(204);
    expect(await listed(app)).toEqual([first.cid]);
  });

  it("can be sent again, and ignores an id the row does not hold", async () => {
    const { app } = setup();
    const grant = grantFor(ADDRESS);
    const stranger = grantFor(ADDRESS, { nonce: "never-stored" });
    await post(app, grant.serialized);
    expect((await reported(app, [grant.cid])).status).toBe(204);
    expect((await reported(app, [grant.cid])).status).toBe(204);
    expect((await reported(app, [stranger.cid])).status).toBe(204);
    expect(await listed(app)).toEqual([]);
  });

  it("changes only the caller's own row: the owner comes from the session, never from the body", async () => {
    const { app } = setup();
    const mine = grantFor(ADDRESS, { nonce: "mine" });
    const theirs = grantFor(OTHER_ADDRESS, { nonce: "theirs" });
    await post(app, mine.serialized);
    await post(app, theirs.serialized, OTHER_ADDRESS);
    const reply = await call(app, "/api/agent/session/revoked", {
      method: "POST", as: ADDRESS, body: JSON.stringify({ grantCids: [theirs.cid], address: OTHER_ADDRESS, owner: OTHER_ADDRESS }),
    });
    expect(reply.status).toBe(204);
    expect(await listed(app, OTHER_ADDRESS)).toEqual([theirs.cid]);
    expect(await listed(app)).toEqual([mine.cid]);
  });

  it("refuses a body that is not one to twenty ids of a delegation id's shape, and changes nothing", async () => {
    const { app } = setup();
    const grant = grantFor(ADDRESS);
    await post(app, grant.serialized);
    const bodies: unknown[] = [undefined, [], "x", [grant.cid, "not-a-cid"], [42], [grant.cid.toUpperCase()], Array.from({ length: 21 }, () => grant.cid), [`${grant.cid}/../x`]];
    for (const body of bodies) expect([body, (await reported(app, body)).status]).toEqual([body, 400]);
    expect(await listed(app)).toEqual([grant.cid]);
  });

  it("is not served to an account the MCP does not serve", async () => {
    const { app } = setup();
    expect((await reported(app, [grantFor(ADDRESS).cid], "0x2222222222222222222222222222222222222222")).status).toBe(404);
  });

  it("answers 503 when the row cannot be written, and keeps what it held", async () => {
    const { app, kv } = setup();
    const grant = grantFor(ADDRESS);
    await post(app, grant.serialized);
    const put = kv.put.bind(kv);
    kv.put = async () => { throw new Error("put_failed"); };
    expect((await reported(app, [grant.cid])).status).toBe(503);
    kv.put = put;
    expect(await listed(app)).toEqual([grant.cid]);
  });

  it("leaves DELETE /api/agent/session answering 409 disconnect_unsupported", async () => {
    const { app } = setup();
    const reply = await call(app, "/api/agent/session", { method: "DELETE" });
    expect([reply.status, await reply.json()]).toEqual([409, { error: "disconnect_unsupported" }]);
  });

  it("keeps an id added while a removal is reading the row", async () => {
    const kv = new MemoryEraseKv();
    const store = new AgentGrantStore(kv, { now: () => NOW });
    const get = kv.get.bind(kv);
    kv.get = async (key: string) => { const row = await get(key); await new Promise(resolve => setTimeout(resolve, 20)); return row; };
    const expiresAt = NOW + DAY_MS;
    await store.add(ADDRESS, "bold", expiresAt);
    await Promise.all([store.remove(ADDRESS, ["bold"]), store.add(ADDRESS, "bnew", expiresAt)]);
    expect(await store.current(ADDRESS)).toEqual(["bnew"]);
    expect(JSON.parse(kv.rows.get(GET_ROW(ADDRESS))!)).toMatchObject({ v: 1, grants: [{ cid: "bnew" }] });
  });
});
