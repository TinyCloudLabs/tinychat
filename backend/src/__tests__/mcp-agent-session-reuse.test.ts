import { expect, test } from "bun:test";
import type { Server } from "node:http";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { createAgentRouter } from "../routes/agent.js";
import { mcpChatFromEnv } from "../mcp-meetings/config.js";

const ADDRESS = "0x4db6e7be716ba504cd103bc16b9329fe6bbe41f2";
const SERVICE_DID = "did:key:z6MkServiceDidForTests";
const OK = { jsonrpc: "2.0", id: 1, result: { structuredContent: { status: "ok", output: { columns: ["1"], rows: [[1]] } } } };
const NO_GRANT = { jsonrpc: "2.0", id: 1, result: { structuredContent: { status: "authority_required" } } };

function setup(answers: unknown[], grantIds: () => Promise<string[]>) {
  const statusCalls: number[] = [];
  const fetchImpl = (async () => {
    statusCalls.push(Date.now());
    return Response.json(answers[Math.min(statusCalls.length - 1, answers.length - 1)]);
  }) as unknown as typeof fetch;
  const mcp = mcpChatFromEnv({
    MCP_CHAT_ENABLED: "true", MCP_CHAT_URL: "https://mcp.test/mcp", MCP_CHAT_SERVICE_CREDENTIAL: "credential-for-tests-with-plenty-of-entropy",
    MCP_CHAT_SERVICE_CREDENTIAL_HEADER: "x-test-credential", MCP_CHAT_OWNER_DID_HEADER: "x-test-owner", MCP_CHAT_SERVICE_DID: SERVICE_DID,
    MCP_CHAT_TEST_ACCOUNTS: ADDRESS,
  }, fetchImpl);
  const removed: string[][] = [];
  const app = express();
  app.use(express.json());
  app.use("/api/agent", createAgentRouter({
    mcp,
    authMiddleware: (req: Request, _res: Response, next: NextFunction) => { req.user = { address: ADDRESS }; next(); },
    deserializeDelegationSet: (serialized: string) => JSON.parse(serialized),
    sessionStatusTimeoutMs: 500,
    grants: {
      store: { add: async () => {}, current: () => grantIds(), remove: async (_address, cids) => { removed.push([...cids]); } },
      computeDelegationCid: (authorization: string) => authorization,
    },
  }));
  return { app, statusCalls, removed };
}

async function withServer<T>(app: express.Express, run: (base: string) => Promise<T>) {
  const server = await new Promise<Server>(resolve => { const instance = app.listen(0, () => resolve(instance)); });
  try {
    return await run(`http://localhost:${(server.address() as { port: number }).port}/api/agent`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  }
}

test("an active status is reused by the next probes and dropped once the owner reports a revoke", async () => {
  const { app, statusCalls, removed } = setup([OK, NO_GRANT], async () => ["baaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]);
  await withServer(app, async (base) => {
    const first = await Promise.all([fetch(`${base}/session`), fetch(`${base}/session`)]);
    const again = await fetch(`${base}/session`);
    for (const res of [...first, again]) {
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: "active", mcp: { serviceDid: SERVICE_DID, grantCids: ["baaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] } });
    }
    expect(statusCalls).toHaveLength(1);
    const revoked = await fetch(`${base}/session/revoked`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grantCids: ["baaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] }) });
    expect(revoked.status).toBe(204);
    expect(removed).toEqual([["baaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]]);
    const after = await fetch(`${base}/session`);
    expect(await after.json()).toMatchObject({ status: "none" });
    expect(statusCalls).toHaveLength(2);
  });
});

test("a status other than active is asked again on every probe", async () => {
  const { app, statusCalls } = setup([NO_GRANT], async () => []);
  await withServer(app, async (base) => {
    for (let i = 0; i < 2; i++) expect(await (await fetch(`${base}/session`)).json()).toMatchObject({ status: "none" });
    expect(statusCalls).toHaveLength(2);
  });
});

test("the grant ids are read beside the MCP status, not after it", async () => {
  let idsStarted = 0;
  let statusStartedFirst = false;
  const { app, statusCalls } = setup([OK], async () => {
    idsStarted = Date.now();
    statusStartedFirst = statusCalls.length > 0;
    return [];
  });
  await withServer(app, async (base) => {
    expect((await fetch(`${base}/session`)).status).toBe(200);
  });
  expect(idsStarted).toBeGreaterThan(0);
  // The ids read starts before the MCP answers: the store is asked first or at the same time.
  expect(statusStartedFirst).toBe(false);
});
