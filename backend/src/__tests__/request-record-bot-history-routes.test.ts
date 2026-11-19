// The request record for each bot's history routes and for the route a bots service asks (TC-3325): each request is
// recorded under its route template, and each of those templates is in the list the log shipper accepts.
//
// Real here: the request-record middleware, the mount recording, the routers and the record of bots, mounted in the
// order the backend's entry point uses. Stand-ins: the bots service and the store of history grants.
import { describe, expect, test } from "bun:test";
import type { Server } from "node:http";
import express from "express";
import type { BotHistory } from "../bot-history.js";
import { createRequestContextMiddleware, recordMountTemplates, type RequestEvent } from "../request-context.js";
import { REQUEST_LOG_ROUTE_TEMPLATES } from "../request-log-routes.js";
import { BotsRegistry } from "../bots-registry.js";
import { createBotKeyedHistoryRouter } from "../routes/bot-history.js";
import { BOTS_ADMIT_PATH, createBotsAdmitRouter } from "../routes/bots-admit.js";
import { botsFromEnv, createBotsRouter, type BotsConfig } from "../routes/bots.js";
import { fakeRegistryStore } from "./helpers/fake-registry-store.js";

const ADDRESS = `0x${"ab".repeat(20)}`;
const KEY = "1".repeat(32);
type RequestRecord = Extract<RequestEvent, { event: "tinychat_request" }>;

async function world() {
  const waiting: Array<(record: RequestRecord) => void> = [];
  const sink = (event: RequestEvent) => { if (event.event === "tinychat_request") waiting.shift()?.(event); };
  const fetchImpl = (async (_input, init) => ((init?.method ?? "GET") === "GET" ? Response.json({ notice: null }) : Response.json({ state: "active" }))) as typeof fetch;
  const config: BotsConfig = { ...botsFromEnv({ BOTS_ENABLED: "true", BOTS_TEST_ACCOUNTS: "*", BOTS_SERVICE_URL: "http://bots.test/", BOTS_SERVICE_SECRET: "s".repeat(48) })!, fetchImpl };
  const registry = new BotsRegistry(fakeRegistryStore(), { now: () => new Date("2026-11-19T00:00:00.000Z"), newKey: () => KEY });
  const auth: express.RequestHandler = (req, _res, next) => { req.user = { address: ADDRESS } as typeof req.user; next(); };
  // No request below gets as far as the store of grants.
  const history = {} as unknown as BotHistory;

  const app = express();
  app.use(createRequestContextMiddleware(sink));
  recordMountTemplates(app);
  app.use(createBotsAdmitRouter({ secret: "k".repeat(48), registry }));
  app.use(express.json());
  app.use("/api/bots", createBotKeyedHistoryRouter({ history, config, registry, auth }));
  app.use("/api/bots", createBotsRouter({ config, authMiddleware: auth, registry }));
  const server = await new Promise<Server>(done => { const s = app.listen(0, "127.0.0.1", () => done(s)); });
  const listening = server.address();
  if (listening === null || typeof listening === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${listening.port}`;

  /** Sends one request and returns its status with the record made for it. */
  const send = async (method: string, path: string, body?: unknown) => {
    const record = new Promise<RequestRecord>(done => { waiting.push(done); });
    const response = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    await response.arrayBuffer();
    return { status: response.status, record: await record };
  };
  return { send, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

describe("request record for each bot's history routes and the admit route", () => {
  test("a request to a bot's history routes is recorded under the route template", async () => {
    const run = await world();
    try {
      expect((await run.send("POST", "/api/bots", { name: "Research", shape: "sprout", colour: "teal" })).status).toBe(201);
      const calls: Array<[string, string, unknown, string]> = [
        // A grant with a field missing is refused before anything is stored.
        ["POST", `/api/bots/${KEY}/history/grant`, { serialized: "x" }, "/api/bots/:key/history/grant"],
        ["GET", `/api/bots/${KEY}/history/notice`, undefined, "/api/bots/:key/history/notice"],
        ["POST", `/api/bots/${KEY}/history/notice/ack`, { id: "n1" }, "/api/bots/:key/history/notice/ack"],
      ];
      for (const [method, path, body, template] of calls) {
        const { status, record } = await run.send(method, path, body);
        expect([method, record.method, record.status, record.route]).toEqual([method, method, status, template]);
        expect(REQUEST_LOG_ROUTE_TEMPLATES).toContain(record.route);
        // The path that was requested is not in the record.
        expect(JSON.stringify(record)).not.toContain(KEY);
      }
    } finally { await run.close(); }
  });

  test("a call to the admit route is recorded under its route template", async () => {
    const run = await world();
    try {
      // Not signed, so not answered; it is recorded all the same.
      const { status, record } = await run.send("POST", BOTS_ADMIT_PATH, { owner: `did:pkh:eip155:1:${ADDRESS}`, sourceKey: "main", targetKey: KEY });
      expect([status, record.status, record.route]).toEqual([401, 401, "/api/internal/bots/admit"]);
      expect(REQUEST_LOG_ROUTE_TEMPLATES).toContain(record.route);
      expect(JSON.stringify(record)).not.toContain(KEY);
    } finally { await run.close(); }
  });
});
