import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { issueSessionToken, verifySessionClaims } from "@tinyboilerplate/server";
import { createAuthMiddleware } from "../middleware/auth.js";
import { ConnectorQueue } from "../services/connector-queue.js";
import { FirefliesDirectImporter } from "../services/fireflies-import-executor.js";
import { EraseService } from "../services/erase-address.js";
import { EraseStore, SESSION_LIFETIME_MS } from "../services/erase-store.js";
import { MemoryEraseKv } from "./erase-memory-kv.js";

const KEY = "synthetic-session-signing-key";
const A = "0x7d033300000000000000000000000000000073f2";
const B = "0xb1b1b10000000000000000000000000000001111";
const DAY = 24 * 60 * 60_000;

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A signed bearer with an exact `iat` (Unix seconds), or none. */
function bearer(address: string, iat: number | undefined): string {
  const head = b64({ alg: "HS256" });
  const body = b64({ sub: address, address, ...(iat === undefined ? {} : { iat }), exp: Math.floor(Date.now() / 1000) + 3600 });
  return `${head}.${body}.${createHmac("sha256", KEY).update(`${head}.${body}`).digest("base64url")}`;
}

async function withApp<T>(erased: EraseStore | undefined, run: (call: (path: string, token: string | undefined) => Promise<Response>) => Promise<T>): Promise<T> {
  const app = express();
  const auth = createAuthMiddleware(KEY, erased ? { erased } : {});
  // Three kinds of authenticated route share the one middleware: a read, a write, and a streaming (SSE) response.
  app.get("/read", auth, (req, res) => { res.json({ address: req.user?.address }); });
  app.post("/write", auth, (req, res) => { res.json({ address: req.user?.address }); });
  app.get("/stream", auth, (_req, res) => { res.set("Content-Type", "text/event-stream"); res.end("data: x\n\n"); });
  const listening = Promise.withResolvers<Server>();
  const server = app.listen(0, () => listening.resolve(server));
  await listening.promise;
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  try {
    return await run((path, token) => fetch(`${base}${path}`, {
      method: path === "/write" ? "POST" : "GET", headers: token ? { Authorization: `Bearer ${token}` } : {},
    }));
  } finally {
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
}

const seconds = (ms: number) => Math.floor(ms / 1000);

describe("verifySessionClaims", () => {
  test("returns the issue time of the bearer, in seconds", async () => {
    const issued = await issueSessionToken(A, KEY);
    const claims = await verifySessionClaims(issued.token, KEY);
    expect(claims.address).toBe(A);
    expect(Math.abs((claims.issuedAt ?? 0) - seconds(Date.now()))).toBeLessThan(5);
  });

  test("leaves issuedAt out when the bearer has none", async () => {
    const claims = await verifySessionClaims(bearer(A, undefined), KEY);
    expect(claims).toEqual({ address: A });
  });
});

describe("an erased address is refused on every authenticated path", () => {
  test("a session issued ahead of the erase is refused, on a read, a write and a stream", async () => {
    const now = Date.now();
    const store = new EraseStore(new MemoryEraseKv(), { now: () => now });
    await store.writeTombstone(A, now);
    await withApp(store, async (call) => {
      for (const path of ["/read", "/write", "/stream"]) {
        const response = await call(path, bearer(A, seconds(now) - 60));
        expect([path, response.status]).toEqual([path, 401]);
        expect(response.headers.get("x-tinycloud-session-rejected")).toBe("1");
        expect(await response.json()).toMatchObject({ error: "invalid_token" });
      }
    });
  });

  test("a session issued after the erase passes, so a re-registered wallet can sign in again", async () => {
    const now = Date.now();
    const store = new EraseStore(new MemoryEraseKv(), { now: () => now });
    await store.writeTombstone(A, now - 10_000);
    await withApp(store, async (call) => {
      const response = await call("/read", bearer(A, seconds(now)));
      expect(response.status).toBe(200);
    });
  });

  test("a bearer without an issue time is refused for 30 days after the erase, then released", async () => {
    let now = Date.now();
    const store = new EraseStore(new MemoryEraseKv(), { now: () => now });
    await store.writeTombstone(A, now);
    await withApp(store, async (call) => {
      expect((await call("/read", bearer(A, undefined))).status).toBe(401);
      now += SESSION_LIFETIME_MS - 1;
      expect((await call("/read", bearer(A, undefined))).status).toBe(401);
      now += 1;
      expect((await call("/read", bearer(A, undefined))).status).toBe(200);
    });
  });

  test("another address is not affected, and no tombstone store changes nothing", async () => {
    const now = Date.now();
    const store = new EraseStore(new MemoryEraseKv(), { now: () => now });
    await store.writeTombstone(A, now);
    await withApp(store, async (call) => {
      expect((await call("/read", bearer(B, seconds(now) - 60))).status).toBe(200);
    });
    await withApp(undefined, async (call) => {
      expect((await call("/read", bearer(A, seconds(now) - 60))).status).toBe(200);
      expect((await call("/read", undefined)).status).toBe(401);
    });
  });

  test("a tombstone is answered from memory: no storage read per request", async () => {
    const kv = new MemoryEraseKv();
    const now = Date.now();
    const store = new EraseStore(kv, { now: () => now });
    await store.writeTombstone(A, now);
    const gets = { count: 0 };
    const get = kv.get.bind(kv);
    kv.get = async (key) => { gets.count++; return get(key); };
    kv.list = async () => { gets.count++; return []; };
    await withApp(store, async (call) => {
      for (let i = 0; i < 5; i++) await call("/read", bearer(A, seconds(now) - 60));
    });
    expect(gets.count).toBe(0);
  });
});

describe("the tombstones are loaded before the server listens", () => {
  test("every stored tombstone refuses its address after a load", async () => {
    const kv = new MemoryEraseKv();
    const now = Date.now();
    await new EraseStore(kv, { now: () => now }).writeTombstone(A, now);
    const restarted = new EraseStore(kv, { now: () => now });
    expect(restarted.sessionRefused(A, seconds(now) - 60)).toBe(false);
    await restarted.loadTombstones();
    expect(restarted.sessionRefused(A, seconds(now) - 60)).toBe(true);
  });

  test("a listing that fails refuses to boot", async () => {
    const kv = new MemoryEraseKv();
    kv.failList = (prefix) => prefix === "erased/";
    await expect(new EraseStore(kv).loadTombstones()).rejects.toThrow("list_failed");
    const service = new EraseService({ store: new EraseStore(kv), kv, steps: [], roots: [] });
    await expect(service.init()).rejects.toThrow("list_failed");
  });

  test("a pending listing that fails refuses to boot", async () => {
    const kv = new MemoryEraseKv();
    kv.failList = (prefix) => prefix === "erasure/pending/";
    const service = new EraseService({ store: new EraseStore(kv), kv, steps: [], roots: [] });
    await expect(service.init()).rejects.toThrow("list_failed");
  });

  test("a tombstone row that cannot be read as one refuses, from the load", async () => {
    const kv = new MemoryEraseKv();
    kv.rows.set(`erased/${A}`, "garbage");
    const now = Date.now();
    const store = new EraseStore(kv, { now: () => now });
    await store.loadTombstones();
    expect(store.sessionRefused(A, seconds(now) - 60)).toBe(true);
  });

  test("the tombstone outlives the longest renewal lease, and the prune then removes it from memory too", async () => {
    const kv = new MemoryEraseKv();
    let now = Date.now();
    const store = new EraseStore(kv, { now: () => now });
    await store.writeTombstone(A, now);
    // Past a bearer's 30 days and a 90-day lease: a device restored through that lease is still refused.
    now += 91 * DAY;
    expect(await store.pruneTombstones()).toBe(0);
    expect(store.deletedAt(A)).not.toBeNull();
    now += DAY;
    expect(await store.pruneTombstones()).toBe(1);
    expect(store.sessionRefused(A, seconds(now) - 60 * 60)).toBe(false);
  });
});

describe("work already in flight when the erase happens writes nothing for the erased past", () => {
  const initial = Date.parse("2026-11-12T12:00:00Z");
  function storage() {
    const data = new Map<string, unknown>();
    const node = {
      kv: {
        async get(key: string) { return data.has(key) ? { ok: true, data: { data: data.get(key) } } : null; },
        async put(key: string, value: unknown) { data.set(key, value); return { ok: true }; },
        async delete(key: string) { data.delete(key); return { ok: true }; },
      },
    };
    return { data, node };
  }

  test("a queued delivery received at or before the erase is dropped at the flush", async () => {
    const f = storage();
    const store = new EraseStore(new MemoryEraseKv(), { now: () => initial });
    await store.writeTombstone(A, initial);
    const queue = new ConnectorQueue(f.node as never, {
      now: () => initial, flushWindowMs: 0, isErased: (address, receivedAt) => store.erasedSince(address, receivedAt),
    });
    expect(await queue.enqueue("fireflies", A, { meetingId: "in-flight", kind: "summary" })).toEqual({ status: "dropped", depth: 0 });
    expect(await queue.list("fireflies", A)).toEqual([]);
    expect([...f.data.keys()].filter((key) => key.startsWith("webhooks/"))).toEqual([]);
  });

  test("a delivery received after the erase is kept, and another address is untouched", async () => {
    const f = storage();
    const store = new EraseStore(new MemoryEraseKv(), { now: () => initial });
    await store.writeTombstone(A, initial - 1);
    const queue = new ConnectorQueue(f.node as never, {
      now: () => initial, flushWindowMs: 0, isErased: (address, receivedAt) => store.erasedSince(address, receivedAt),
    });
    expect((await queue.enqueue("fireflies", A, { meetingId: "fresh", kind: "summary" })).status).not.toBe("dropped");
    await store.writeTombstone(B, initial);
    expect((await queue.enqueue("fireflies", "0xc1c1c10000000000000000000000000000002222", { meetingId: "other", kind: "summary" })).status).not.toBe("dropped");
  });

  function importer(erased: (address: string, receivedAtMs: number) => boolean, calls: string[]) {
    return new FirefliesDirectImporter({
      delegate: { node: { computeDelegationCid: () => "cid" }, createScopedNode: () => ({}) } as never,
      grantStore: { loadActive: async () => { calls.push("grant"); return { state: "active", verified: {} }; } } as never,
      configuredHost: "https://tee.node.tinycloud.xyz",
      isErased: erased,
      // The purge ledger and the deleted-meeting markers hold nothing for this account.
      control: { readLedger: async () => ({ status: "absent" }), readDeleted: async () => false },
      checkMeetingsGrant: async () => { calls.push("checkMeetingsGrant"); throw new Error("stop here"); },
      perUserSpacingMs: 0,
      now: () => initial,
      log: () => {},
    });
  }

  test("the Fireflies importer drops a meeting received at or before the erase before any Fireflies or node call", async () => {
    const calls: string[] = [];
    const result = await importer(() => true, calls).handleWebhook({ address: A, meetingId: "m", receivedAt: new Date(initial).toISOString() });
    expect(result).toMatchObject({ handled: true, outcome: "tombstoned" });
    expect(calls).toEqual(["grant"]);
  });

  test("the importer goes on for a meeting received after the erase", async () => {
    const calls: string[] = [];
    const store = new EraseStore(new MemoryEraseKv(), { now: () => initial });
    await store.writeTombstone(A, initial - 1);
    await importer((address, at) => store.erasedSince(address, at), calls).handleWebhook({ address: A, meetingId: "m", receivedAt: new Date(initial).toISOString() }).catch(() => undefined);
    expect(calls).toContain("checkMeetingsGrant");
  });
});
