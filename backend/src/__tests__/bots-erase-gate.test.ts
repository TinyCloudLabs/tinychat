// TC-4416: no call this backend signs for an address reaches the bots service while that address is being erased.
// One test per path that signs a bots-service call: the owner routes, both history routers, the history drain, the
// courier routes, the TrustBot reads routes and push, and the deletion sweep, plus the erase's own call waiting for work in flight.
import { describe, expect, test } from "bun:test";
import express from "express";
import type { AddressInfo } from "node:net";
import { createCsrfMiddleware, issueSessionToken } from "@tinyboilerplate/server";
import { BotDeletions } from "../bot-deletion.js";
import type { BotHistory } from "../bot-history.js";
import { createAuthMiddleware } from "../middleware/auth.js";
import { BotsCallGate, botsFromEnv, createBotsRouter, eraseMainBotData, type BotsConfig } from "../routes/bots.js";
import { createBotHistoryRouter, createSiblingHistoryRouter, startBotHistoryDrain } from "../routes/bot-history.js";
import { createBotsCourierRouter } from "../routes/bots-courier.js";
import { createTrustBotReadsRouter } from "../routes/trustbot-reads.js";
import type { TrustBotReadGrants } from "../trustbot-reads/grants.js";

const key = `0x${"03".repeat(32)}`;
const address = `0xAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaa`;
const secret = "bots-test-secret-not-real";
const SIBLING = "ab".repeat(16);

/** The erase's view of the world: which addresses are mid-erase, and when each was last erased. */
function world() {
  const pending = new Set<string>();
  const erasedAt = new Map<string, number>();
  const calls: string[] = [];
  const gate = new BotsCallGate({
    pending: who => pending.has(who.toLowerCase()),
    erasedSince: (who, atMs) => (erasedAt.get(who.toLowerCase()) ?? -1) >= atMs,
  });
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
    return Response.json({ batch: null, areas: {}, threads: [], enabled: true });
  }) as typeof fetch;
  const config: BotsConfig = {
    ...botsFromEnv({ BOTS_ENABLED: "true", BOTS_TEST_ACCOUNTS: address, BOTS_SERVICE_URL: "http://bots.test", BOTS_SERVICE_SECRET: secret })!,
    fetchImpl, callGate: gate,
  };
  return { pending, erasedAt, calls, gate, config };
}

async function serve(mount: (app: express.Express) => void) {
  const app = express();
  app.use(express.json());
  app.use(createCsrfMiddleware());
  mount(app);
  const server = app.listen(0, "127.0.0.1");
  const listening = Promise.withResolvers<void>();
  server.once("listening", () => listening.resolve());
  await listening.promise;
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = async () => ({ "content-type": "application/json", "X-Requested-With": "XMLHttpRequest", authorization: `Bearer ${(await issueSessionToken(address, key)).token}` });
  return {
    get: async (path: string) => fetch(base + path, { headers: await headers() }),
    close: async () => { server.closeAllConnections(); const closed = Promise.withResolvers<void>(); server.close(() => closed.resolve()); await closed.promise; },
  };
}

describe("the bots call gate", () => {
  test("refuses an address whose erase is unfinished, and one erased after a pass began", () => {
    const w = world();
    expect(w.gate.enter(address)).toBeFunction();
    w.pending.add(address.toLowerCase());
    expect(w.gate.enter(address)).toBeUndefined();
    w.pending.clear();
    w.erasedAt.set(address.toLowerCase(), 1000);
    expect(w.gate.enter(address, 999)).toBeUndefined();
    expect(w.gate.enter(address, 1001)).toBeFunction();
    expect(w.gate.enter(address)).toBeFunction();
  });

  test("settle waits for the work that entered before the address was stopped, and for nothing that entered after", async () => {
    const w = world();
    const release = w.gate.enter(address)!;
    w.pending.add(address.toLowerCase());
    let settled = false;
    const waiting = w.gate.settle(address).then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await waiting;
    expect(settled).toBe(true);
  });

  test("the erase's own call to the service waits for a call in flight, then goes ahead", async () => {
    const w = world();
    const release = w.gate.enter(address)!;
    w.pending.add(address.toLowerCase());
    const answer = eraseMainBotData(w.config, address);
    await Promise.resolve();
    await Promise.resolve();
    expect(w.calls).toEqual([]);
    release();
    // The stubbed service answers with a body that is not an erase outcome, so the call is `failed`: only the order is checked.
    expect(await answer).toBe("failed");
    expect(w.calls).toEqual(["POST /v1/bots/main/erase"]);
  });
});

describe("the erase's wait for work in flight is bounded", () => {
  /** A clock the test fires by hand: no real wait. */
  function clock() {
    const timers: { fire: () => void; cancelled: boolean }[] = [];
    const timer = () => {
      const entry = { fire: () => {}, cancelled: false };
      const elapsed = new Promise<void>(resolve => { entry.fire = resolve; });
      timers.push(entry);
      return { elapsed, cancel: () => { entry.cancelled = true; } };
    };
    return { timers, timer };
  }

  test("a call that never ends holds the erase call back: nothing is sent and the answer is pending", async () => {
    const w = world();
    const c = clock();
    const gate = new BotsCallGate({ pending: who => w.pending.has(who.toLowerCase()), erasedSince: () => false, timer: c.timer });
    const config: BotsConfig = { ...w.config, callGate: gate };
    gate.enter(address); // a streaming response whose client never closes
    w.pending.add(address.toLowerCase());
    const answer = eraseMainBotData(config, address);
    await Promise.resolve();
    expect(w.calls).toEqual([]);
    c.timers[0]!.fire();
    expect(await answer).toBe("pending");
    expect(w.calls).toEqual([]);
    expect(c.timers[0]!.cancelled).toBe(true);
  });

  test("a call that ends inside the bound lets the erase call through", async () => {
    const w = world();
    const c = clock();
    const gate = new BotsCallGate({ pending: who => w.pending.has(who.toLowerCase()), erasedSince: () => false, timer: c.timer });
    const config: BotsConfig = { ...w.config, callGate: gate };
    const release = gate.enter(address)!;
    w.pending.add(address.toLowerCase());
    const answer = eraseMainBotData(config, address);
    release();
    // The stubbed service's answer is not an erase outcome, so the call is `failed`: it was sent.
    expect(await answer).toBe("failed");
    expect(w.calls).toEqual(["POST /v1/bots/main/erase"]);
    expect(c.timers[0]!.cancelled).toBe(true);
  });

  test("settle reports whether the work ended in time", async () => {
    const w = world();
    const c = clock();
    const gate = new BotsCallGate({ pending: () => false, erasedSince: () => false, timer: c.timer });
    expect(await gate.settle(address)).toBe(true);
    gate.enter(address);
    const waiting = gate.settle(address);
    c.timers[1]!.fire();
    expect(await waiting).toBe(false);
    void w;
  });
});

describe("paths that sign a bots-service call refuse an address being erased", () => {
  test("the owner routes: a fresh session is refused with no call, and served once the erase is finished", async () => {
    const w = world();
    const run = await serve(app => app.use("/api/bots", createBotsRouter({ config: w.config, authMiddleware: createAuthMiddleware(key) })));
    try {
      w.pending.add(address.toLowerCase());
      const refused = await run.get("/api/bots/main/web");
      expect(refused.status).toBe(503);
      expect(await refused.json()).toMatchObject({ error: "account_erasing" });
      expect(w.calls).toEqual([]);
      w.pending.clear();
      expect((await run.get("/api/bots/main/web")).status).not.toBe(503);
      expect(w.calls).toEqual(["GET /v1/bots/main/web"]);
    } finally { await run.close(); }
  });

  test("Main's history routes", async () => {
    const w = world();
    const history = {} as unknown as BotHistory;
    const run = await serve(app => app.use("/api/bots/history", createBotHistoryRouter(history, w.config, createAuthMiddleware(key))));
    try {
      w.pending.add(address.toLowerCase());
      expect((await run.get("/api/bots/history/notice")).status).toBe(503);
      expect(w.calls).toEqual([]);
      w.pending.clear();
      expect((await run.get("/api/bots/history/notice")).status).not.toBe(503);
      expect(w.calls).toEqual(["GET /v1/bots/main/history/notice"]);
    } finally { await run.close(); }
  });

  test("another bot's history routes", async () => {
    const w = world();
    const history = {} as unknown as BotHistory;
    const bot = { key: SIBLING, name: "Research", shape: "pebble", colour: "blue", environment: "private", state: "active", createdAt: "2026-11-01T00:00:00.000Z" };
    const registry = { read: async () => ({ bots: [bot], deleted: [] }) } as never;
    const run = await serve(app => app.use("/api/bots/:key/history", createSiblingHistoryRouter(history, w.config, createAuthMiddleware(key), registry)));
    try {
      w.pending.add(address.toLowerCase());
      expect((await run.get(`/api/bots/${SIBLING}/history/notice`)).status).toBe(503);
      expect(w.calls).toEqual([]);
      w.pending.clear();
      expect((await run.get(`/api/bots/${SIBLING}/history/notice`)).status).not.toBe(503);
      expect(w.calls).toEqual([`GET /v1/bots/${SIBLING}/history/notice`]);
    } finally { await run.close(); }
  });

  test("the courier routes", async () => {
    const w = world();
    const run = await serve(app => app.use("/api/bots/main/courier", createBotsCourierRouter({ config: w.config, auth: createAuthMiddleware(key), enabled: true })));
    try {
      w.pending.add(address.toLowerCase());
      expect((await run.get("/api/bots/main/courier/threads")).status).toBe(503);
      expect(w.calls).toEqual([]);
      w.pending.clear();
      expect((await run.get("/api/bots/main/courier/threads")).status).not.toBe(503);
      expect(w.calls).toEqual(["GET /v1/bots/main/courier/threads"]);
    } finally { await run.close(); }
  });

  test("the TrustBot reads routes, and the push to the service that follows a response", async () => {
    const w = world();
    const status = { areas: { meetings: "on" }, grantCid: null, expiresAt: null };
    const grants = { serviceDid: "did:key:service", status: async () => { w.pending.add(address.toLowerCase()); return status; } } as unknown as TrustBotReadGrants;
    const run = await serve(app => app.use("/api/bots/main/reads", createTrustBotReadsRouter({ grants, config: w.config, auth: createAuthMiddleware(key) })));
    try {
      // The request entered, then the erase began while it read the status: its push to the service is not sent.
      expect((await run.get("/api/bots/main/reads")).status).toBe(200);
      expect(w.calls).toEqual([]);
      // A request that arrives during the erase is refused outright.
      expect((await run.get("/api/bots/main/reads")).status).toBe(503);
      expect(w.calls).toEqual([]);
    } finally { await run.close(); }
  });

  test("the history drain skips an address being erased and one erased after the pass began, for Main and for another bot", async () => {
    const w = world();
    let passes = 0;
    const history = {
      owners: async () => { passes++; return [address]; },
      siblings: async () => [{ address, key: SIBLING }],
    } as unknown as BotHistory;
    const bot = { key: SIBLING, name: "Research", shape: "pebble", colour: "blue", environment: "private", state: "active", createdAt: "2026-11-01T00:00:00.000Z" };
    const registry = { read: async () => ({ bots: [bot], deleted: [] }), oweRevoke: async () => "owed" as const };
    // The pass that starts with the drain runs with the address stopped; `pass` waits until one whole pass has run.
    w.pending.add(address.toLowerCase());
    const drain = startBotHistoryDrain(history, w.config, registry as never);
    const pass = async () => {
      const before = passes;
      for (let tries = 0; passes === before && tries < 1000; tries++) await drain.drain();
    };
    try {
      await pass();
      expect(passes).toBeGreaterThan(0);
      expect(w.calls).toEqual([]);
      w.pending.clear();
      await pass();
      // A pass already under way may repeat a call; each path is reached once the address is released.
      expect([...new Set(w.calls)]).toEqual(["GET /v1/bots/main/history", `GET /v1/bots/${SIBLING}/history`]);
    } finally { drain.stop(); }
  });

  test("the history drain leaves alone an address whose erase began and finished while its pass held the list", async () => {
    const w = world();
    // The list is read once; the erase starts and finishes before the pass reaches the address.
    const history = {
      owners: async () => { w.erasedAt.set(address.toLowerCase(), Date.now() + 1); return [address]; },
      siblings: async () => [],
    } as unknown as BotHistory;
    const drain = startBotHistoryDrain(history, w.config);
    try {
      await drain.drain();
      await drain.drain();
      expect(w.calls).toEqual([]);
    } finally { drain.stop(); }
  });

  test("the deletion sweep skips an address being erased, and one erased after the sweep began", async () => {
    const w = world();
    const removed: string[] = [];
    const deleting = { key: SIBLING, name: "Research", shape: "pebble", colour: "blue", environment: "private", state: "deleting", createdAt: "2026-11-01T00:00:00.000Z" };
    const registry = { owners: async () => [address], read: async () => ({ bots: [deleting], deleted: [] }) };
    const deletions = new BotDeletions({
      registry: registry as never,
      removeFromService: async (who, botKey) => { removed.push(`${who}/${botKey}`); return "waiting"; },
      storedGrantCid: async () => undefined,
      forgetGrant: async () => {},
      revoke: async () => {},
      gate: w.gate,
    });
    w.pending.add(address.toLowerCase());
    expect(await deletions.sweep()).toMatchObject({ listed: true, ran: 0, skipped: 1 });
    expect(removed).toEqual([]);
    w.pending.clear();
    expect(await deletions.sweep()).toMatchObject({ ran: 1, skipped: 0 });
    expect(removed).toHaveLength(1);
  });
});
