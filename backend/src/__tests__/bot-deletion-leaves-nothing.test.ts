// Deleting a bot, end to end in the backend (TC-3325): what is left of its history grant afterwards, in every store
// the backend writes, in every call it makes to the bots service, and in everything it logs.
//
// Real here: the routes, the record of bots, the grant check and its sealing, the deletion runner wired as startup
// wires it. Stand-ins: the node (its storage is a map, and like a real node it refuses a revocation from the backend)
// and the bots service (it records what it is sent and answers that the bot's working state is gone).
import { describe, expect, test } from "bun:test";
import express from "express";
import { privateKeyToAccount } from "viem/accounts";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { makePkhSpaceId } from "@tinycloud/sdk-core";
import { makeSignedTranscriptGrant, computeDelegationCid } from "./helpers/transcript-grant";
import { BotDeletions } from "../bot-deletion.js";
import { BotHistory, HISTORY_PREFIX, historyBotId } from "../bot-history";
import { BotsRegistry } from "../bots-registry.js";
import { createBotKeyedHistoryRouter } from "../routes/bot-history.js";
import { botsFromEnv, createBotsRouter, removeBotFromService, type BotsConfig } from "../routes/bots.js";
import { fakeRegistryStore } from "./helpers/fake-registry-store.js";

const ownerKey = `0x${"11".repeat(32)}` as const;
const backendKey = `0x${"22".repeat(32)}` as const;
const SERVICE_SECRET = "bots-service-secret-not-real-0123456789";
const address = privateKeyToAccount(ownerKey).address;
const session = address.toLowerCase();
const backendDid = "did:pkh:eip155:1:0x141f8c2b0fc5d114875f02627deb085e46ddd810";
const host = "http://127.0.0.1:9137";
const KEY = "1".repeat(32);
const space = makePkhSpaceId(address, 1, "applications");
const actions = { "tinycloud.kv/get": [{}], "tinycloud.kv/put": [{}] };
const uri = (key?: string) => `${space}/kv/${HISTORY_PREFIX}${historyBotId(address, key)}/`;
const storedAt = (key?: string) => `bot-history/grants/${session}${key ? `/${key}` : ""}`;
const missing = (key: string) => ({ ok: false, error: { code: "KV_NOT_FOUND", message: `Key not found: ${key}`, service: "kv" } });

async function grantFor(key?: string) {
  const grant = await makeSignedTranscriptGrant({ privateKey: ownerKey, att: { [uri(key)]: actions } });
  return { serialized: grant.serialized, siwe: grant.siwe, signature: grant.signature };
}

/** Everything written to the console while `run` is under way. */
async function withConsoleCaptured<T>(run: () => Promise<T>): Promise<{ result: T; logged: string }> {
  const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
  const original = methods.map(method => console[method]);
  const lines: string[] = [];
  methods.forEach(method => {
    console[method] = (...args: unknown[]) => { lines.push(args.map(arg => (typeof arg === "string" ? arg : arg instanceof Error ? `${arg.stack ?? arg.message}` : JSON.stringify(arg))).join(" ")); };
  });
  try {
    return { result: await run(), logged: lines.join("\n") };
  } finally {
    methods.forEach((method, index) => { console[method] = original[index]!; });
  }
}

async function world() {
  const entries = new Map<string, unknown>();
  const node = { activated: [] as string[], revocationsAsked: [] as string[] };
  const fake = {
    did: backendDid,
    computeDelegationCid,
    useDelegation: async (delegation: { cid: string }) => { node.activated.push(delegation.cid); return {}; },
    // As a real node answers the holder of a grant (seen against a local node on 2026-11-19): refused.
    revokeDelegation: async (cid: string) => { node.revocationsAsked.push(cid); return { ok: false, error: { code: "REVOCATION_FAILED", message: "Failed to revoke delegation: 403 - Unauthorized Revoker" } }; },
    kv: {
      put: async (key: string, value: unknown) => { entries.set(key, value); return { ok: true, data: {} }; },
      get: async (key: string) => (entries.has(key) ? { ok: true, data: { data: entries.get(key) } } : missing(key)),
      delete: async (key: string) => {
        if (!entries.has(key)) return missing(key);
        entries.delete(key);
        return { ok: true, data: undefined };
      },
      list: async (request: { prefix: string }) => ({ ok: true, data: { keys: [...entries.keys()].filter(key => key.startsWith(request.prefix)) } }),
    },
  } as unknown as TinyCloudNode;
  const history = new BotHistory(fake, backendKey, host);
  const kv = fakeRegistryStore();
  const registry = new BotsRegistry(kv, { now: () => new Date("2026-11-19T00:00:00.000Z"), newKey: () => KEY });

  const sentToService: string[] = [];
  const fetchImpl = (async (input, init) => {
    const method = init?.method ?? "GET";
    sentToService.push(`${method} ${String(input)} ${JSON.stringify(Object.fromEntries(new Headers(init?.headers)))} ${typeof init?.body === "string" ? init.body : ""}`);
    if (method === "DELETE") return Response.json({ outcome: "gone" });
    return Response.json({ state: "active" });
  }) as typeof fetch;
  const config: BotsConfig = { ...botsFromEnv({ BOTS_ENABLED: "true", BOTS_TEST_ACCOUNTS: "*", BOTS_SERVICE_URL: "http://bots.test/", BOTS_SERVICE_SECRET: SERVICE_SECRET })!, fetchImpl };

  // The deletion runner, with the same wiring as the backend's startup.
  const deletions = new BotDeletions({
    registry,
    removeFromService: (owner, key, seq) => removeBotFromService(config, owner, key, seq),
    storedGrantCid: (owner, key) => history.storedGrantCid(owner, key),
    forgetGrant: (owner, key) => history.forget(owner, key),
    revoke: cid => history.revoke(cid),
  });
  const carried = { out: Promise.resolve<unknown>(undefined) };
  const auth: express.RequestHandler = (req, _res, next) => { req.user = { address: session } as typeof req.user; next(); };
  const app = express();
  app.use(express.json({ limit: "96kb" }));
  app.use("/api/bots", createBotKeyedHistoryRouter({ history, config, registry, auth }));
  app.use("/api/bots", createBotsRouter({ config, authMiddleware: auth, registry, onDeleting: (owner, key) => { carried.out = deletions.run(owner, key); } }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const listening = server.address();
  if (listening === null || typeof listening === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${listening.port}/api/bots`;
  const json = { "content-type": "application/json" };
  const call = (method: string, path: string, body?: unknown) => fetch(`${base}${path}`, { method, headers: json, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  /** Everything the backend has stored, in both of its stores, as one text. */
  const everythingStored = () => [...entries].map(([key, value]) => `${key} ${typeof value === "string" ? value : JSON.stringify(value)}`)
    .concat([...kv.rows].map(([key, row]) => `${key} ${row.value}`)).join("\n");
  return { entries, kv, node, history, registry, sentToService, carried, call, everythingStored, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

/** The things that must not be found anywhere once the bot is deleted, by name. */
function secretsOf(grant: { serialized: string; siwe: string; signature: string }) {
  const bundle = JSON.parse(grant.serialized) as { cid: string; delegationHeader: { Authorization: string } };
  return {
    cid: bundle.cid,
    named: {
      "the delegation as it is stored": grant.serialized,
      "the delegation's token": bundle.delegationHeader.Authorization.replace(/^Bearer /i, ""),
      "the owner's sign-in message": grant.siwe,
      "the owner's signature": grant.signature,
      "the backend's private key": backendKey.slice(2),
      "the service secret": SERVICE_SECRET,
    },
  };
}
const foundIn = (text: string, named: Record<string, string>) => Object.entries(named).filter(([, value]) => text.includes(value)).map(([name]) => name);

describe("deleting a bot that has a history grant", () => {
  test("afterwards the grant is in no store of the backend, was never sent to the bots service, and nothing of it or of any key was logged", async () => {
    const run = await world();
    try {
      const grant = await grantFor(KEY);
      const { cid, named } = secretsOf(grant);
      // The search used below does find these things where they are: here, in the grant itself. The token and the
      // signature contain nothing JSON would escape, so a copy inside an encoded body would be found as well.
      expect(foundIn([grant.serialized, grant.siwe, grant.signature].join("\n"), named))
        .toEqual(["the delegation as it is stored", "the delegation's token", "the owner's sign-in message", "the owner's signature"]);
      expect(foundIn(JSON.stringify({ wrapped: grant }), named)).toEqual(["the delegation's token", "the owner's signature"]);
      const { logged } = await withConsoleCaptured(async () => {
        expect((await run.call("POST", "", { name: "Research", shape: "sprout", colour: "teal" })).status).toBe(201);
        expect((await run.call("POST", `/${KEY}/history/grant`, grant)).status).toBe(204);

        // Before: it is stored, under this bot's own entry, and what is stored is sealed, not readable text.
        expect([...run.entries.keys()]).toEqual([storedAt(KEY)]);
        expect(foundIn(run.everythingStored(), named)).toEqual([]);
        expect(run.node.activated).toContain(cid);

        expect((await run.call("DELETE", `/${KEY}`)).status).toBe(202);
        expect(await run.carried.out).toBe("deleted");
      });

      // The backend's store of grants holds nothing for this bot, and nothing at all here.
      expect([...run.entries.keys()]).toEqual([]);
      // Neither store holds the delegation, the owner's sign-in material, or any key, in any form that can be read.
      expect(foundIn(run.everythingStored(), named)).toEqual([]);
      // The bots service was asked to remove the bot, and was never sent any of it.
      expect(run.sentToService.some(call => call.startsWith(`DELETE http://bots.test/v1/bots/${KEY} `))).toBe(true);
      expect(foundIn(run.sentToService.join("\n"), named)).toEqual([]);
      // Nothing of it was logged, by any route or by the deletion, at any level.
      expect(foundIn(logged, named)).toEqual([]);
      // The owner is shown the bot as deleted, by key and name, and none of it.
      const list = await (await run.call("GET", "")).text();
      expect(JSON.parse(list).deleted).toEqual([{ key: KEY, name: "Research" }]);
      expect(foundIn(list, { ...named, "the delegation's id": cid })).toEqual([]);
    } finally { await run.close(); }
  });

  test("afterwards the backend's own paths can no longer use that grant, and a valid copy presented again is refused", async () => {
    const run = await world();
    try {
      const grant = await grantFor(KEY);
      expect((await run.call("POST", "", { name: "Research", shape: "sprout", colour: "teal" })).status).toBe(201);
      expect((await run.call("POST", `/${KEY}/history/grant`, grant)).status).toBe(204);
      expect((await run.call("DELETE", `/${KEY}`)).status).toBe(202);
      expect(await run.carried.out).toBe("deleted");

      const batch = { v: 1, generation: "0".repeat(32), seq: 1, challenge: "1".repeat(64), record: { type: "user", text: "hi" }, bot: KEY };
      await expect(run.history.archive(address, batch, async () => {}, KEY)).rejects.toThrow("history_grant_missing");
      expect(await run.history.storedGrantCid(address, KEY)).toBeUndefined();
      const again = await run.call("POST", `/${KEY}/history/grant`, grant);
      expect([again.status, [...run.entries.keys()]]).toEqual([404, []]);
    } finally { await run.close(); }
  });

  test("what deleting does NOT do: the node refuses the backend's revocation, so the delegation stays known to the node, and the record keeps its id", async () => {
    const run = await world();
    try {
      const grant = await grantFor(KEY);
      const { cid } = secretsOf(grant);
      expect((await run.call("POST", "", { name: "Research", shape: "sprout", colour: "teal" })).status).toBe(201);
      expect((await run.call("POST", `/${KEY}/history/grant`, grant)).status).toBe(204);
      expect((await run.call("DELETE", `/${KEY}`)).status).toBe(202);
      expect(await run.carried.out).toBe("deleted");

      // One revocation was asked for and refused. Nothing the backend can do removes the delegation from the node.
      expect(run.node.revocationsAsked).toEqual([cid]);
      // Its id, and only its id, stays in the record, so that the owner, who can revoke it, can be told which one.
      expect((await run.registry.read(session)).deleted).toEqual([{ key: KEY, name: "Research", revoke: { cid } }]);
    } finally { await run.close(); }
  });

  test("Main's grant, and another bot's, are untouched by the deletion", async () => {
    const run = await world();
    try {
      await run.history.accept(address, await grantFor());
      expect((await run.call("POST", "", { name: "Research", shape: "sprout", colour: "teal" })).status).toBe(201);
      expect((await run.call("POST", `/${KEY}/history/grant`, await grantFor(KEY))).status).toBe(204);
      expect([...run.entries.keys()].sort()).toEqual([storedAt(), storedAt(KEY)].sort());
      expect((await run.call("DELETE", `/${KEY}`)).status).toBe(202);
      expect(await run.carried.out).toBe("deleted");
      expect([...run.entries.keys()]).toEqual([storedAt()]);
    } finally { await run.close(); }
  });
});
