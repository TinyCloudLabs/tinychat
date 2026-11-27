import { describe, expect, test } from "bun:test";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { createCsrfMiddleware, issueSessionToken } from "@tinyboilerplate/server";
import { createApiBodyParser } from "../body-parsing.js";
import { createAuthMiddleware } from "../middleware/auth.js";
import { ACCOUNT_ERASE_LIMIT, ACCOUNT_ERASE_PATHS, ACCOUNT_ERASE_SESSION_LIMIT, applyRateLimiters, bucketFor, SESSION_LIMITS } from "../rate-limits.js";
import { ACCOUNT_ERASE_PATH, createAccountEraseRouter } from "../routes/account-erase.js";
import type { EraseOutcome } from "../services/erase-address.js";
import { EraseStore } from "../services/erase-store.js";
import { MemoryEraseKv } from "./erase-memory-kv.js";

const KEY = "synthetic-session-signing-key";
const A = "0x7d033300000000000000000000000000000073f2";
const B = "0xb1b1b10000000000000000000000000000001111";
const CSRF = { "X-Requested-With": "XMLHttpRequest" };

async function withApp<T>(
  erase: { eraseAddress(address: string): Promise<EraseOutcome> },
  options: { store?: EraseStore; limited?: boolean },
  run: (
    post: (token: string | undefined, init?: { body?: unknown; query?: string; csrf?: boolean }) => Promise<Response>,
    other: (token: string) => Promise<Response>,
  ) => Promise<T>,
): Promise<T> {
  const app = express();
  app.use(createApiBodyParser());
  app.use(createCsrfMiddleware());
  if (options.limited) applyRateLimiters(app, { sessionKey: KEY });
  const eraseStore = options.store ?? new EraseStore(new MemoryEraseKv());
  // The erase route refuses a tombstoned session only once its erase is finished; every other route refuses it throughout.
  app.use(ACCOUNT_ERASE_PATH, createAccountEraseRouter({
    authMiddleware: createAuthMiddleware(KEY, { erased: { sessionRefused: (address, issuedAt) => eraseStore.sessionRefusedOnceFinished(address, issuedAt) } }),
    erase,
  }));
  app.get("/api/other", createAuthMiddleware(KEY, options.store ? { erased: options.store } : {}), (_req, res) => { res.json({ ok: true }); });
  const listening = Promise.withResolvers<Server>();
  const server = app.listen(0, () => listening.resolve(server));
  await listening.promise;
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  try {
    return await run((token, init = {}) => fetch(`${base}${ACCOUNT_ERASE_PATH}${init.query ?? ""}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(init.csrf === false ? {} : CSRF), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(init.body ?? {}),
    }), (token) => fetch(`${base}/api/other`, { headers: { Authorization: `Bearer ${token}` } }));
  } finally {
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
}

const outcome = (status: EraseOutcome["status"]): EraseOutcome => ({ status, steps: [{ step: "read-back", status: status === "complete" ? "ok" : "failed" }] });
const session = async (address: string) => (await issueSessionToken(address, KEY)).token;

describe("POST /api/account/erase", () => {
  test("erases the session's address and answers 200 when the read-back is clean", async () => {
    const seen: string[] = [];
    await withApp({ eraseAddress: async (address) => { seen.push(address); return outcome("complete"); } }, {}, async (post) => {
      const response = await post(await session(A));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "complete", steps: [{ step: "read-back", status: "ok" }] });
    });
    expect(seen).toEqual([A]);
  });

  test("answers 202 with the step list while something remains", async () => {
    await withApp({ eraseAddress: async () => outcome("pending") }, {}, async (post) => {
      const response = await post(await session(A));
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ status: "pending" });
    });
  });

  test("answers 503 when nothing could be recorded", async () => {
    await withApp({ eraseAddress: async () => { throw new Error("storage down"); } }, {}, async (post) => {
      const response = await post(await session(A));
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "erase_unavailable" });
    });
  });

  test("an address in the body or the query is never used", async () => {
    const seen: string[] = [];
    await withApp({ eraseAddress: async (address) => { seen.push(address); return outcome("complete"); } }, {}, async (post) => {
      await post(await session(A), { body: { address: B, owner: B }, query: `?address=${B}` });
    });
    expect(seen).toEqual([A]);
  });

  test("a request with no session, a bad session or no CSRF header erases nothing", async () => {
    const seen: string[] = [];
    await withApp({ eraseAddress: async (address) => { seen.push(address); return outcome("complete"); } }, {}, async (post) => {
      expect((await post(undefined)).status).toBe(401);
      expect((await post("not-a-token")).status).toBe(401);
      expect((await post(await session(A), { csrf: false })).status).toBe(403);
    });
    expect(seen).toEqual([]);
  });

  test("a session the erase itself tombstoned can retry it while the erase is unfinished, and every other route refuses that session", async () => {
    const now = Date.now();
    const store = new EraseStore(new MemoryEraseKv(), { now: () => now });
    await store.writeTombstone(A, now + 60_000);
    await store.writePending(A, { v: 1, receiptId: "r1", eventId: null, startedAt: now, attempts: 1, nextAt: now, settleAt: null, steps: [] });
    const seen: string[] = [];
    await withApp({ eraseAddress: async (address) => { seen.push(address); return outcome("complete"); } }, { store }, async (post, other) => {
      const token = await session(A);
      expect((await other(token)).status).toBe(401);
      expect((await post(token)).status).toBe(200);
    });
    expect(seen).toEqual([A]);
  });

  test("a session issued ahead of a finished erase cannot erase the account again, so a stolen old bearer cannot wipe a new account", async () => {
    const now = Date.now();
    const store = new EraseStore(new MemoryEraseKv(), { now: () => now });
    const stolen = await session(A);
    await store.writeTombstone(A, now + 60_000);
    const seen: string[] = [];
    await withApp({ eraseAddress: async (address) => { seen.push(address); return outcome("complete"); } }, { store }, async (post) => {
      const response = await post(stolen);
      expect(response.status).toBe(401);
      expect(response.headers.get("X-TinyCloud-Session-Rejected")).toBe("1");
    });
    expect(seen).toEqual([]);
  });

  test("a session issued after the erase finished can erase the re-created account", async () => {
    const now = Date.now();
    const store = new EraseStore(new MemoryEraseKv(), { now: () => now });
    await store.writeTombstone(A, now - 60_000);
    const seen: string[] = [];
    await withApp({ eraseAddress: async (address) => { seen.push(address); return outcome("complete"); } }, { store }, async (post) => {
      expect((await post(await session(A))).status).toBe(200);
    });
    expect(seen).toEqual([A]);
  });
});

describe("the erase's rate limit", () => {
  test("has its own bucket, in every spelling of the path", () => {
    expect(ACCOUNT_ERASE_PATHS).toEqual(["/api/account/erase"]);
    for (const path of ["/api/account/erase", "/API/account//erase", "/api/account/erase/"]) {
      expect([path, bucketFor("POST", path)]).toEqual([path, "accountErase"]);
    }
    expect(bucketFor("POST", "/api/account/erased")).toBe("global");
    expect(SESSION_LIMITS.accountErase).toBe(ACCOUNT_ERASE_SESSION_LIMIT);
    expect(ACCOUNT_ERASE_SESSION_LIMIT).toBeLessThan(ACCOUNT_ERASE_LIMIT);
  });

  test("refuses a session after its own ceiling, and another session is unaffected", async () => {
    await withApp({ eraseAddress: async () => outcome("complete") }, { limited: true }, async (post) => {
      const token = await session(A);
      for (let i = 0; i < ACCOUNT_ERASE_SESSION_LIMIT; i++) expect((await post(token)).status).toBe(200);
      expect((await post(token)).status).toBe(429);
      expect((await post(await session(B))).status).toBe(200);
    });
  });
});
