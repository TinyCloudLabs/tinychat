// A history permission per bot, through the routes (TC-3325). The bot's key comes from the path and is looked up in
// the signed-in owner's own record before anything about the grant is read. A bot whose deletion has gone past its
// working state accepts no permission, even a valid one: a node does not let the backend revoke one, so this refusal is
// what keeps a permission from coming back for a deleted bot.
import { describe, expect, test } from "bun:test";
import express from "express";
import { privateKeyToAccount } from "viem/accounts";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { makePkhSpaceId } from "@tinycloud/sdk-core";
import { makeSignedTranscriptGrant, computeDelegationCid } from "./helpers/transcript-grant";
import { BotHistory, HISTORY_PREFIX, historyBotId } from "../bot-history";
import { BotsRegistry } from "../bots-registry.js";
import { createBotKeyedHistoryRouter } from "../routes/bot-history.js";
import { botsFromEnv, type BotsConfig } from "../routes/bots.js";
import { fakeRegistryStore } from "./helpers/fake-registry-store.js";

const privateKey = `0x${"11".repeat(32)}` as const;
const address = privateKeyToAccount(privateKey).address;
/** The address as a session carries it. */
const session = address.toLowerCase();
const backendDid = "did:pkh:eip155:1:0x141f8c2b0fc5d114875f02627deb085e46ddd810";
const host = "http://127.0.0.1:9137";
const T0 = "2026-11-19T00:00:00.000Z";
const ACTIVE = "a".repeat(32);
const SUSPENDED = "5".repeat(32);
const LEAVING = "d".repeat(32);
const CLOSED = "c".repeat(32);
const GONE = "f".repeat(32);
const UNKNOWN = "9".repeat(32);
const ROW = `bots/registry/${session}`;
const space = makePkhSpaceId(address, 1, "applications");
const actions = { "tinycloud.kv/get": [{}], "tinycloud.kv/put": [{}] };
const uri = (key?: string) => `${space}/kv/${HISTORY_PREFIX}${historyBotId(address, key)}/`;
const stored = (key: string) => `bot-history/grants/${session}/${key}`;
const missing = (key: string) => ({ ok: false, error: { code: "KV_NOT_FOUND", message: `Key not found: ${key}`, service: "kv" } });

async function grantFor(key?: string) {
  const grant = await makeSignedTranscriptGrant({ privateKey, att: { [uri(key)]: actions } });
  return { serialized: grant.serialized, siwe: grant.siwe, signature: grant.signature };
}

interface Call { method: string; url: string; body: string | undefined }

/**
 * The real router, the real grant check and the real record of bots, over a stand-in node whose storage is a map and a
 * stand-in bots service. `touched` is every storage call and activation, in order. Nothing leaves the process.
 */
async function world() {
  const entries = new Map<string, unknown>();
  const touched: string[] = [];
  const hooks = { beforeStore: undefined as undefined | (() => Promise<void>), serviceStatus: 200 };
  const node = {
    did: backendDid,
    computeDelegationCid,
    useDelegation: async () => { touched.push("activate"); return {}; },
    kv: {
      put: async (key: string, value: unknown) => {
        touched.push(`put ${key}`);
        const hook = hooks.beforeStore;
        hooks.beforeStore = undefined;
        if (hook) await hook();
        entries.set(key, value);
        return { ok: true, data: {} };
      },
      get: async (key: string) => { touched.push(`get ${key}`); return entries.has(key) ? { ok: true, data: { data: entries.get(key) } } : missing(key); },
      delete: async (key: string) => {
        touched.push(`delete ${key}`);
        if (!entries.has(key)) return missing(key);
        entries.delete(key);
        return { ok: true, data: undefined };
      },
    },
  } as unknown as TinyCloudNode;
  const kv = fakeRegistryStore();
  const bot = (key: string, state: string, extra: Record<string, unknown> = {}) =>
    ({ key, name: `Bot ${key[0]}`, shape: "pebble", colour: "blue", environment: "private", state, createdAt: T0, ...(state === "deleting" ? { deletingSince: T0 } : {}), ...extra });
  kv.rows.set(ROW, { version: 1, value: JSON.stringify({ v: 1, seq: 9, deleted: [{ key: GONE, name: "Gone" }],
    bots: [bot("main", "active"), bot(ACTIVE, "active"), bot(SUSPENDED, "suspended"), bot(LEAVING, "deleting"), bot(CLOSED, "deleting", { grantClosed: true })] }) });
  const seen: Call[] = [];
  const fetchImpl = (async (input, init) => {
    seen.push({ method: init?.method ?? "GET", url: String(input), body: typeof init?.body === "string" ? init.body : undefined });
    return new Response("{}", { status: hooks.serviceStatus, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const config: BotsConfig = { ...botsFromEnv({ BOTS_ENABLED: "true", BOTS_TEST_ACCOUNTS: "*", BOTS_SERVICE_URL: "http://bots.test/", BOTS_SERVICE_SECRET: "bots-test-secret-not-real" })!, fetchImpl };
  const app = express();
  app.use("/api/bots", createBotKeyedHistoryRouter({
    history: new BotHistory(node, privateKey, host), config, registry: new BotsRegistry(kv),
    auth: (req, _res, next) => { req.user = { address: session } as typeof req.user; next(); },
  }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const listening = server.address();
  if (listening === null || typeof listening === "string") throw new Error("no port");
  const send = (key: string, body: unknown) => fetch(`http://127.0.0.1:${listening.port}/api/bots/${key}/history/grant`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const base = `http://127.0.0.1:${listening.port}/api/bots`;
  return { entries, touched, hooks, kv, seen, send, base, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

describe("a history permission for a bot other than Main", () => {
  test("is accepted for that bot, stored under that bot, and the service is told how long it is valid", async () => {
    const run = await world();
    try {
      const response = await run.send(ACTIVE, await grantFor(ACTIVE));
      expect(response.status).toBe(204);
      expect([...run.entries.keys()]).toEqual([stored(ACTIVE)]);
      expect(run.seen.map(call => `${call.method} ${call.url}`)).toEqual([`PUT http://bots.test/v1/bots/${ACTIVE}/history/permission`]);
      expect(Object.keys(JSON.parse(run.seen[0]!.body ?? "{}"))).toEqual(["validUntil"]);
    } finally { await run.close(); }
  });

  test("a suspended bot, and a bot being deleted whose working state still exists, may renew", async () => {
    const run = await world();
    try {
      expect((await run.send(SUSPENDED, await grantFor(SUSPENDED))).status).toBe(204);
      expect((await run.send(LEAVING, await grantFor(LEAVING))).status).toBe(204);
      expect([...run.entries.keys()].sort()).toEqual([stored(SUSPENDED), stored(LEAVING)].sort());
    } finally { await run.close(); }
  });

  test("the key is the one in the path: a body that names another bot changes nothing", async () => {
    const run = await world();
    try {
      const response = await run.send(ACTIVE, { ...(await grantFor(ACTIVE)), key: SUSPENDED, bot: SUSPENDED, botKey: SUSPENDED, owner: `0x${"2".repeat(40)}` });
      expect(response.status).toBe(204);
      expect([...run.entries.keys()]).toEqual([stored(ACTIVE)]);
    } finally { await run.close(); }
  });

  test("a key that is not a bot in the caller's own record is refused before anything about the grant is read", async () => {
    const run = await world();
    try {
      // Each of these is sent a grant that is valid for that very key. It is never looked at.
      for (const key of [UNKNOWN, GONE]) {
        const response = await run.send(key, await grantFor(key));
        expect([key, response.status, await response.json()]).toEqual([key, 404, { error: "not_found" }]);
      }
      for (const key of ["main", "MAIN", "A".repeat(32), "abc", `${ACTIVE}0`]) {
        const response = await run.send(key, await grantFor(ACTIVE));
        expect([key, response.status]).toEqual([key, 404]);
      }
      expect([run.touched, [...run.entries.keys()], run.seen]).toEqual([[], [], []]);
    } finally { await run.close(); }
  });

  test("a bot whose deletion has gone past its working state is refused even with a valid grant, and so is a deleted bot", async () => {
    const run = await world();
    try {
      const closed = await run.send(CLOSED, await grantFor(CLOSED));
      expect([closed.status, await closed.json()]).toEqual([404, { error: "not_found" }]);
      const gone = await run.send(GONE, await grantFor(GONE));
      expect([gone.status, await gone.json()]).toEqual([404, { error: "not_found" }]);
      expect([run.touched, [...run.entries.keys()], run.seen]).toEqual([[], [], []]);
    } finally { await run.close(); }
  });

  test("a deletion that closes the bot while its permission is being stored: the permission is removed again, and the answer is never 204", async () => {
    const run = await world();
    try {
      // Another backend process, over the same store, closes the bot at the moment this one stores the grant.
      run.hooks.beforeStore = async () => { await new BotsRegistry(run.kv).closeGrant(session, LEAVING, undefined); };
      const response = await run.send(LEAVING, await grantFor(LEAVING));
      expect([response.status, await response.json()]).toEqual([404, { error: "not_found" }]);
      expect([...run.entries.keys()]).toEqual([]);
      expect(run.touched.at(-1)).toBe(`delete ${stored(LEAVING)}`);
      expect(run.seen).toEqual([]);
    } finally { await run.close(); }
  });

  test("the same when the bot is finally deleted while its permission is being stored", async () => {
    const run = await world();
    try {
      run.hooks.beforeStore = async () => {
        const other = new BotsRegistry(run.kv);
        await other.closeGrant(session, LEAVING, undefined);
        await other.finishDelete(session, LEAVING);
      };
      const response = await run.send(LEAVING, await grantFor(LEAVING));
      expect([response.status, [...run.entries.keys()], run.seen]).toEqual([404, [], []]);
    } finally { await run.close(); }
  });

  test("a grant that is not exactly this bot's is refused and nothing is stored", async () => {
    const run = await world();
    try {
      for (const wrong of [await grantFor(), await grantFor(SUSPENDED)]) {
        const response = await run.send(ACTIVE, wrong);
        expect([response.status, await response.json()]).toEqual([503, { error: "history_grant_unavailable" }]);
      }
      expect([[...run.entries.keys()], run.seen]).toEqual([[], []]);
    } finally { await run.close(); }
  });

  test("a body with a field missing or not text is refused as invalid", async () => {
    const run = await world();
    try {
      const whole = await grantFor(ACTIVE);
      for (const body of [{}, { ...whole, serialized: undefined }, { ...whole, siwe: 5 }, { ...whole, signature: null }]) {
        const response = await run.send(ACTIVE, body);
        expect([response.status, await response.json()]).toEqual([400, { error: "invalid_history_grant" }]);
      }
      expect([...run.entries.keys()]).toEqual([]);
    } finally { await run.close(); }
  });

  test("if the service cannot be told, the answer is not 204", async () => {
    const run = await world();
    try {
      run.hooks.serviceStatus = 500;
      const response = await run.send(ACTIVE, await grantFor(ACTIVE));
      expect([response.status, await response.json()]).toEqual([503, { error: "history_grant_unavailable" }]);
    } finally { await run.close(); }
  });
});

describe("the expiry notice of a bot other than Main", () => {
  const json = { "content-type": "application/json" };

  test("is read from the service for that bot, and its acknowledgement carries the backend's own receive time", async () => {
    const run = await world();
    try {
      const notice = await fetch(`${run.base}/${ACTIVE}/history/notice`);
      expect([notice.status, await notice.json()]).toEqual([200, {}]);
      expect(run.seen.at(-1)).toMatchObject({ method: "GET", url: `http://bots.test/v1/bots/${ACTIVE}/history/notice` });
      const before = Date.now();
      const ack = await fetch(`${run.base}/${ACTIVE}/history/notice/ack`, { method: "POST", headers: json, body: JSON.stringify({ id: "notice-1", receivedAt: 1 }) });
      expect(ack.status).toBe(200);
      const call = run.seen.at(-1)!;
      expect([call.method, call.url]).toEqual(["POST", `http://bots.test/v1/bots/${ACTIVE}/history/notice`]);
      const sent = JSON.parse(call.body ?? "{}");
      expect([Object.keys(sent).sort(), sent.id]).toEqual([["id", "receivedAt"], "notice-1"]);
      // The time is the backend's, not the 1 the client sent.
      expect(sent.receivedAt).toBeGreaterThanOrEqual(before);
    } finally { await run.close(); }
  });

  test("an acknowledgement that carries a deadline of the client's is refused", async () => {
    const run = await world();
    try {
      const ack = await fetch(`${run.base}/${ACTIVE}/history/notice/ack`, { method: "POST", headers: json, body: JSON.stringify({ id: "notice-1", deleteAt: 1 }) });
      expect([ack.status, await ack.json()]).toEqual([400, { error: "invalid_notice_ack" }]);
      expect(run.seen).toEqual([]);
    } finally { await run.close(); }
  });

  test("a key that is not the caller's own bot, a bot past its working state and a deleted bot answer 404, and the service is not asked", async () => {
    const run = await world();
    try {
      for (const key of [UNKNOWN, GONE, CLOSED, "main", "A".repeat(32), "abc"]) {
        const notice = await fetch(`${run.base}/${key}/history/notice`);
        const ack = await fetch(`${run.base}/${key}/history/notice/ack`, { method: "POST", headers: json, body: JSON.stringify({ id: "notice-1" }) });
        expect([key, notice.status, ack.status]).toEqual([key, 404, 404]);
      }
      expect(run.seen).toEqual([]);
    } finally { await run.close(); }
  });

  test("a suspended bot, and a bot being deleted whose working state still exists, can still read theirs", async () => {
    const run = await world();
    try {
      expect((await fetch(`${run.base}/${SUSPENDED}/history/notice`)).status).toBe(200);
      expect((await fetch(`${run.base}/${LEAVING}/history/notice`)).status).toBe(200);
    } finally { await run.close(); }
  });

  test("when the service fails, the answer says the notice is unavailable", async () => {
    const run = await world();
    try {
      run.hooks.serviceStatus = 500;
      const notice = await fetch(`${run.base}/${ACTIVE}/history/notice`);
      expect([notice.status, await notice.json()]).toEqual([503, { error: "history_notice_unavailable" }]);
      const ack = await fetch(`${run.base}/${ACTIVE}/history/notice/ack`, { method: "POST", headers: json, body: JSON.stringify({ id: "notice-1" }) });
      expect([ack.status, await ack.json()]).toEqual([503, { error: "history_notice_unavailable" }]);
    } finally { await run.close(); }
  });
});
