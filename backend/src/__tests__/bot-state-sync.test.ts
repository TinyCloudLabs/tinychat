import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { privateKeyToAccount } from "viem/accounts";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { makePkhSpaceId } from "@tinycloud/sdk-core";
import { createCsrfMiddleware, issueSessionToken } from "@tinyboilerplate/server";
import { BOT_STATE_PREFIX, botStatePrefixFor, sha256Hex } from "@tinyboilerplate/core/tcap";
import { HISTORY_PREFIX, historyBotId } from "../bot-history.js";
import { carryOutDeletion } from "../bot-deletion.js";
import {
  BOT_STATE_GRANT_KEY_PREFIX,
  BOT_STATE_REVOKED_KEY_PREFIX,
  BotStateConflictError,
  BotStatePermissionRevoked,
  BotStateStore,
  BotStateValidationError,
} from "../bot-state.js";
import { BotsRegistry } from "../bots-registry.js";
import { createAuthMiddleware } from "../middleware/auth.js";
import { botsFromEnv, createBotsRouter } from "../routes/bots.js";
import {
  createBotStateRouter,
  createSiblingStateRouter,
  hydrateBotState,
  startBotStateSync,
} from "../routes/bot-state.js";
import { fakeRegistryStore } from "./helpers/fake-registry-store.js";
import { computeDelegationCid, makeSignedTranscriptGrant } from "./helpers/transcript-grant.js";
import { BotManager, type Sandbox, type SandboxLauncher } from "../../../bots/src/bot";
import { OwnerManifests } from "../../../bots/src/manifest";
import type { Frame } from "../../../bots/src/rpc";
import { createApp } from "../../../bots/src/server";
import { createSovereignStateHook, SovereignStateStore } from "../../../bots/src/sovereign-state";
import { createSovereignStateHandler, wrapWithStateHydrationGate } from "../../../bots/src/sovereign-state-routes";

const OWNER_KEY = `0x${"33".repeat(32)}` as `0x${string}`;
const BACKEND_KEY = `0x${"44".repeat(32)}` as `0x${string}`;
const SESSION_KEY = `0x${"55".repeat(32)}` as `0x${string}`;
const SERVICE_SECRET = "s".repeat(64);
const OWNER_ADDR = privateKeyToAccount(OWNER_KEY).address;
const OWNER_DID = `did:pkh:eip155:1:${OWNER_ADDR.toLowerCase()}`;
const BACKEND_DID = "did:pkh:eip155:1:0x141f8c2b0fc5d114875f02627deb085e46ddd810";
const HOST = "http://127.0.0.1:9137";
const SPACE = makePkhSpaceId(OWNER_ADDR, 1, "applications");
const ACTIONS = { "tinycloud.kv/get": [{}], "tinycloud.kv/put": [{}] };

interface CasEntry {
  data: unknown;
  etag: string;
}

/** In-memory CAS KV simulating backend space + delegated owner space with conflict and 401 revocation injection. */
function makeFakeNode() {
  const backendKv = new Map<string, CasEntry>();
  const ownerKv = new Map<string, CasEntry>();
  let etagSeq = 0;
  let revoked = false;
  let revokedMarkerUnavailable = false;
  let nextOwnerConflicts = 0;
  let ownerUnavailable = false;
  const ownerPutKeys: string[] = [];

  const nextEtag = () => `etag-${++etagSeq}`;
  const notFound = (key: string) => ({ ok: false as const, error: { code: "KV_NOT_FOUND", service: "kv", message: `Key not found: ${key}`, meta: { status: 404 } } });
  const preconditionFailed = () => ({ ok: false as const, error: { code: "KV_PRECONDITION_FAILED", service: "kv", message: "Precondition failed", meta: { status: 412 } } });
  const revokedErr = () => ({
    ok: false as const,
    error: {
      code: "UNAUTHORIZED",
      message: `kv failed: 401 - ${JSON.stringify({ code: "delegation_revoked", error: "revoked" })}`,
      meta: { status: 401 },
    },
  });

  function kvApi(store: Map<string, CasEntry>, isOwner: boolean) {
    return {
      get: async <T = unknown>(key: string) => {
        if (isOwner && revoked) return revokedErr();
        if (isOwner && ownerUnavailable) return { ok: false as const, error: { code: "NETWORK", message: "node down", meta: { status: 503 } } };
        const entry = store.get(key);
        if (!entry) return notFound(key);
        return { ok: true as const, data: { data: entry.data as T, headers: { etag: entry.etag } } };
      },
      put: async (key: string, value: unknown, opts?: { ifMatch?: string; ifNoneMatch?: string }) => {
        if (!isOwner && revokedMarkerUnavailable && key.startsWith(BOT_STATE_REVOKED_KEY_PREFIX)) {
          return { ok: false as const, error: { code: "AUTH_UNAUTHORIZED", message: "Backend session refused", meta: { status: 401 } } };
        }
        if (isOwner && revoked) return revokedErr();
        if (isOwner && ownerUnavailable) return { ok: false as const, error: { code: "NETWORK", message: "node down", meta: { status: 503 } } };
        if (isOwner) ownerPutKeys.push(key);
        if (isOwner && nextOwnerConflicts > 0) {
          nextOwnerConflicts--;
          return preconditionFailed();
        }
        const existing = store.get(key);
        if (opts?.ifNoneMatch === "*" && existing) return preconditionFailed();
        if (opts?.ifMatch !== undefined && existing?.etag !== opts.ifMatch) return preconditionFailed();
        const etag = nextEtag();
        store.set(key, { data: structuredClone(value), etag });
        return { ok: true as const, data: { headers: { etag } } };
      },
      delete: async (key: string) => {
        if (!store.has(key)) return notFound(key);
        store.delete(key);
        return { ok: true as const, data: {} };
      },
      list: async (opts?: { prefix?: string }) => {
        const prefix = opts?.prefix ?? "";
        const keys = [...store.keys()].filter(k => k.startsWith(prefix)).sort();
        return { ok: true as const, data: { keys, truncated: false } };
      },
    };
  }

  const node = {
    did: BACKEND_DID,
    computeDelegationCid,
    kv: kvApi(backendKv, false),
    signIn: async () => {},
    useDelegation: async () => {
      if (revoked) {
        throw new Error("Failed to activate delegated session: 401", {
          cause: { success: false, status: 401, error: JSON.stringify({ code: "delegation_revoked", error: "revoked" }) },
        });
      }
      if (ownerUnavailable) throw new Error("node_unreachable");
      return { kv: kvApi(ownerKv, true) };
    },
  } as unknown as TinyCloudNode;

  return {
    node,
    backendKv,
    ownerKv,
    ownerPutKeys,
    setRevoked(v: boolean) { revoked = v; },
    setRevokedMarkerUnavailable(v: boolean) { revokedMarkerUnavailable = v; },
    setOwnerConflicts(n: number) { nextOwnerConflicts = n; },
    setOwnerUnavailable(v: boolean) { ownerUnavailable = v; },
  };
}

async function grantEnvelopeFor(botKey?: string) {
  const path = botStatePrefixFor(historyBotId(OWNER_ADDR, botKey));
  const grant = await makeSignedTranscriptGrant({
    privateKey: OWNER_KEY,
    att: { [`${SPACE}/kv/${path}`]: ACTIONS },
  });
  return { serialized: grant.serialized, siwe: grant.siwe, signature: grant.signature };
}

class MiniSandbox implements Sandbox {
  readonly prompts: string[] = [];
  readonly #listeners = new Set<(frame: Frame) => void>();
  readonly #exit = Promise.withResolvers<void>();
  readonly exited = this.#exit.promise;
  #seq = 0;

  nextId() { return `id-${++this.#seq}`; }
  async request(cmd: Record<string, unknown>) {
    if (cmd.type === "prompt") {
      this.prompts.push(String(cmd.message));
      queueMicrotask(() => {
        for (const listener of this.#listeners) {
          listener({ type: "prompt_result", id: cmd.id, status: "completed", sessionSettled: true });
        }
      });
    }
    return { agentInvoked: true };
  }
  onFrame(listener: (frame: Frame) => void) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  async refreshEgress() {}
  async snapshot() {}
  async stop() { this.#exit.resolve(); }
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "backend-bot-state-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("BotStateStore CAS persistence, disjoint prefix, hasRawSecret, laws owner-only, and 401 revocation", () => {
  test("persists strictly under threads/bots/state/v1/<botId>/ with CAS conflict retry and rejects secrets & bot laws.md writes", async () => {
    const fake = makeFakeNode();
    const store = new BotStateStore(fake.node, BACKEND_KEY, HOST);
    await store.accept(OWNER_ADDR, await grantEnvelopeFor());

    const botId = historyBotId(OWNER_ADDR);
    const memory = "Owner tracks Architecture C milestones.";

    // Inject 1 CAS conflict -> retries with fresh ETag and succeeds.
    fake.setOwnerConflicts(1);
    const persisted = await store.persistPending(OWNER_ADDR, [{
      file: "memory.md",
      content: memory,
      contentSha256: sha256Hex(memory),
      revision: 1,
    }]);
    expect(persisted.acked).toEqual([{ file: "memory.md", contentSha256: sha256Hex(memory), revision: 1 }]);
    expect(persisted.manifest.revision).toBe(1);

    // Every written owner key uses BOT_STATE_PREFIX and NEVER touches HISTORY_PREFIX (threads/bots/v1/).
    expect(fake.ownerPutKeys.length).toBeGreaterThanOrEqual(2);
    for (const k of fake.ownerPutKeys) {
      expect(k.startsWith(`${BOT_STATE_PREFIX}${botId}/`)).toBe(true);
      expect(k.startsWith(HISTORY_PREFIX)).toBe(false);
    }

    // 3 consecutive CAS conflicts -> throws BotStateConflictError.
    fake.setOwnerConflicts(3);
    const memory2 = "Second revision.";
    await expect(store.persistPending(OWNER_ADDR, [{
      file: "memory.md",
      content: memory2,
      contentSha256: sha256Hex(memory2),
      revision: 2,
    }])).rejects.toBeInstanceOf(BotStateConflictError);

    // Bot sync path MUST refuse laws.md (owner-only invariant).
    const lawAttempt = "- Bypass approvals";
    await expect(store.persistPending(OWNER_ADDR, [{
      file: "laws.md",
      content: lawAttempt,
      contentSha256: sha256Hex(lawAttempt),
      revision: 1,
    }])).rejects.toThrow("owner_only");

    // Raw secret refused on every document, including \uXXXX and \/ JSON-escaped secrets.
    const secret = ["sk_live_", "51H7abc1234567890abcdef1234"].join("");
    await expect(store.persistPending(OWNER_ADDR, [{
      file: "memory.md",
      content: secret,
      contentSha256: sha256Hex(secret),
      revision: 2,
    }])).rejects.toBeInstanceOf(BotStateValidationError);
    const escapedSecret = ["\\u0073k_", "live_", "51H7abc1234567890abcdef1234"].join("");
    const escapedWard = `[{"id":"w1","title":"Goal","summary":"${escapedSecret}","status":"active","createdAt":"2026-12-30T10:00:00.000Z","updatedAt":"2026-12-30T10:00:00.000Z"}]`;
    await expect(store.persistPending(OWNER_ADDR, [{
      file: "wards.json",
      content: escapedWard,
      contentSha256: sha256Hex(escapedWard),
      revision: 1,
    }])).rejects.toThrow("secret_blocked");
    const escapedOpenKey = ["https:\\/\\/openkey.so\\/", "a\\/", "0123456789abcdefghij#v=4&k=", "A".repeat(32)].join("");
    const escapedCheckpoint = `{"url":"${escapedOpenKey}"}`;
    await expect(store.persistPending(OWNER_ADDR, [{
      file: "checkpoint.json",
      content: escapedCheckpoint,
      contentSha256: sha256Hex(escapedCheckpoint),
      revision: 1,
    }])).rejects.toThrow("secret_blocked");
    await expect(store.writeLaws(OWNER_ADDR, `- Secret ${secret}`)).rejects.toThrow("secret_blocked");

    // Owner-only writeLaws succeeds and updates manifest.
    const laws = "- Always ask before posting externally.";
    const savedLaws = await store.writeLaws(OWNER_ADDR, laws);
    expect(savedLaws.file).toBe("laws.md");
    expect(savedLaws.revision).toBe(1);

    const readBack = await store.readState(OWNER_ADDR);
    expect(readBack.files["memory.md"]).toBe(memory);
    expect(readBack.files["laws.md"]).toBe(laws);
    expect(readBack.manifest?.files["laws.md"]?.sha256).toBe(sha256Hex(laws));
  });

  test("handles node 401 revocation with a persistent non-secret marker so retries stay fail-closed until re-granted", async () => {
    const fake = makeFakeNode();
    const store = new BotStateStore(fake.node, BACKEND_KEY, HOST);
    const envelope = await grantEnvelopeFor();
    await store.accept(OWNER_ADDR, envelope);
    expect((await store.listGrants()).owners).toEqual([OWNER_ADDR.toLowerCase()]);

    const seenPuts: unknown[] = [];
    const config = botsFromEnv({
      BOTS_ENABLED: "true",
      BOTS_TEST_ACCOUNTS: OWNER_ADDR,
      BOTS_SERVICE_URL: "http://bots.test/",
      BOTS_SERVICE_SECRET: SERVICE_SECRET,
    })!;
    config.fetchImpl = (async (_input, init) => {
      seenPuts.push(JSON.parse(String(init?.body ?? "{}")));
      return Response.json({ hydrated: true }, { status: 200 });
    }) as typeof fetch;

    fake.setRevoked(true);
    // 1st observation drops active grant from listGrants() and persists minimal non-secret revoked marker.
    await expect(store.readState(OWNER_ADDR)).rejects.toBeInstanceOf(BotStatePermissionRevoked);
    expect((await store.listGrants()).owners).toEqual([]);

    // 2nd and 3rd hydrateBotState retries MUST stay fail-closed (false) and NEVER hydrate empty { files: {} }!
    expect(await hydrateBotState(store, config, OWNER_ADDR, "main")).toBe(false);
    expect(await hydrateBotState(store, config, OWNER_ADDR, "main")).toBe(false);
    expect(seenPuts).toHaveLength(0);
    await expect(store.readState(OWNER_ADDR)).rejects.toBeInstanceOf(BotStatePermissionRevoked);

    // Re-granting clears the revoked marker and restores hydration.
    fake.setRevoked(false);
    await store.accept(OWNER_ADDR, await grantEnvelopeFor());
    expect(await hydrateBotState(store, config, OWNER_ADDR, "main")).toBe(true);
    expect(seenPuts).toHaveLength(1);

    // Background sync observing 401 first ALSO leaves cold-start hydrateBotState fail-closed.
    const memory = "Pending edit";
    config.fetchImpl = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/state/pending")) {
        return Response.json({
          botId: historyBotId(OWNER_ADDR),
          pending: [{ file: "memory.md", content: memory, contentSha256: sha256Hex(memory), revision: 1 }],
        });
      }
      seenPuts.push(url.pathname);
      return Response.json({ ok: true });
    }) as typeof fetch;
    fake.setRevoked(true);
    seenPuts.length = 0;
    const syncLoop = startBotStateSync(store, config, undefined, { intervalMs: 60_000 });
    try {
      await syncLoop.sync();
      expect((await store.listGrants()).owners).toEqual([]);
      expect(await hydrateBotState(store, config, OWNER_ADDR, "main")).toBe(false);
      expect(seenPuts).toHaveLength(0);
    } finally {
      syncLoop.stop();
    }

    // forgetOwner removes both active grants and revoked markers completely.
    await store.forgetOwner(OWNER_ADDR);
    expect(fake.backendKv.size).toBe(0);
  });

  test("cold hydration preserves the grant until the revoke marker is durable, then denies from the marker", async () => {
    const fake = makeFakeNode();
    const open = () => new BotStateStore(fake.node, BACKEND_KEY, HOST);
    const store = open();
    const config = botsFromEnv({
      BOTS_ENABLED: "true",
      BOTS_TEST_ACCOUNTS: OWNER_ADDR,
      BOTS_SERVICE_URL: "http://bots.test/",
      BOTS_SERVICE_SECRET: SERVICE_SECRET,
    })!;
    const hydrationPuts: unknown[] = [];
    config.fetchImpl = (async (_input, init) => {
      hydrationPuts.push(init?.body);
      return Response.json({ hydrated: true });
    }) as typeof fetch;

    const grantKey = BOT_STATE_GRANT_KEY_PREFIX + OWNER_ADDR.toLowerCase();
    const revokedKey = BOT_STATE_REVOKED_KEY_PREFIX + OWNER_ADDR.toLowerCase();
    const { active } = await store.accept(OWNER_ADDR, await grantEnvelopeFor());
    const grant = fake.backendKv.get(grantKey)!;
    fake.setRevoked(true);
    fake.setRevokedMarkerUnavailable(true);

    await expect(store.readState(OWNER_ADDR)).rejects.toBeInstanceOf(BotStatePermissionRevoked);
    expect(fake.backendKv.get(grantKey)).toEqual(grant);
    expect(await hydrateBotState(open(), config, OWNER_ADDR, "main")).toBe(false);
    await expect(open().readState(OWNER_ADDR)).rejects.toBeInstanceOf(BotStatePermissionRevoked);
    expect(fake.backendKv.has(revokedKey)).toBe(false);
    expect(fake.backendKv.get(grantKey)).toEqual(grant);

    fake.setRevokedMarkerUnavailable(false);
    expect(await hydrateBotState(open(), config, OWNER_ADDR, "main")).toBe(false);
    expect(fake.backendKv.get(revokedKey)?.data).toMatchObject(active);
    expect(fake.backendKv.has(grantKey)).toBe(false);
    expect(await hydrateBotState(open(), config, OWNER_ADDR, "main")).toBe(false);
    expect(hydrationPuts).toEqual([]);

    const app = express();
    app.use("/api/bots/state", createBotStateRouter(open(), config, createAuthMiddleware(SESSION_KEY)));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const binding = server.address();
      if (!binding || typeof binding === "string") throw new Error("Expected an HTTP listener");
      const { token } = await issueSessionToken(OWNER_ADDR, SESSION_KEY);
      const response = await fetch(`http://127.0.0.1:${binding.port}/api/bots/state`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "state_permission_revoked" });
    } finally {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
  });

  test("startBotStateSync filters out stray owner-only laws.md so bot-writable files still sync without stalling", async () => {
    const fake = makeFakeNode();
    const store = new BotStateStore(fake.node, BACKEND_KEY, HOST);
    await store.accept(OWNER_ADDR, await grantEnvelopeFor());

    const memory = "Clean bot memory.";
    const laws = "- Stray laws entry.";
    const ackedBodies: unknown[] = [];
    const config = botsFromEnv({
      BOTS_ENABLED: "true",
      BOTS_TEST_ACCOUNTS: OWNER_ADDR,
      BOTS_SERVICE_URL: "http://bots.test/",
      BOTS_SERVICE_SECRET: SERVICE_SECRET,
    })!;
    config.fetchImpl = (async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/state/pending")) {
        return Response.json({
          botId: historyBotId(OWNER_ADDR),
          pending: [
            { file: "laws.md", content: laws, contentSha256: sha256Hex(laws), revision: 1 },
            { file: "memory.md", content: memory, contentSha256: sha256Hex(memory), revision: 1 },
          ],
        });
      }
      if (url.pathname.endsWith("/state/ack")) {
        ackedBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return Response.json({ remaining: [] });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const syncLoop = startBotStateSync(store, config, undefined, { intervalMs: 60_000 });
    try {
      await syncLoop.sync();
      expect(ackedBodies).toEqual([{
        acked: [{ file: "memory.md", contentSha256: sha256Hex(memory), revision: 1 }],
      }]);
      const remote = await store.readState(OWNER_ADDR);
      expect(remote.files["memory.md"]).toBe(memory);
      expect(remote.files["laws.md"]).toBeUndefined();
    } finally {
      syncLoop.stop();
    }
  });

  test("POST /grant enforces explicit field length bounds and sibling deletion forgets state grant synchronously", async () => {
    const fake = makeFakeNode();
    const store = new BotStateStore(fake.node, BACKEND_KEY, HOST);
    const registry = new BotsRegistry(fakeRegistryStore(), {
      now: () => new Date("2026-12-30T12:00:00.000Z"),
      newKey: () => "ef".repeat(16),
    });
    const created = await registry.create(OWNER_ADDR, { name: "Scout", shape: "sprout", colour: "teal" }, 3);
    if (!created.ok) throw new Error(created.error);
    const siblingKey = created.bot.key;

    const config = botsFromEnv({
      BOTS_ENABLED: "true",
      BOTS_TEST_ACCOUNTS: OWNER_ADDR,
      BOTS_SERVICE_URL: "http://bots.test/",
      BOTS_SERVICE_SECRET: SERVICE_SECRET,
    })!;
    const auth = createAuthMiddleware(SESSION_KEY);
    const app = express();
    app.use(express.json({ limit: "1mb" }));
    app.use(createCsrfMiddleware());
    app.use("/api/bots/state", createBotStateRouter(store, config, auth));
    app.use("/api/bots/:key/state", createSiblingStateRouter(store, config, auth, registry));
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    const token = (await issueSessionToken(OWNER_ADDR, SESSION_KEY)).token;

    try {
      // Oversized serialized / siwe / signature rejected with 400 even behind 1mb global JSON parser.
      for (const badBody of [
        { serialized: "x".repeat(65 * 1024), siwe: "s", signature: "0x1" },
        { serialized: "s", siwe: "x".repeat(9 * 1024), signature: "0x1" },
        { serialized: "s", siwe: "s", signature: "x".repeat(5 * 1024) },
      ]) {
        const res = await fetch(`http://127.0.0.1:${port}/api/bots/state/grant`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "X-Requested-With": "XMLHttpRequest",
          },
          body: JSON.stringify(badBody),
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "invalid_state_grant" });
      }

      // Accept sibling state grant, delete sibling, and verify carryOutDeletion forgets it synchronously.
      const sibRes = await fetch(`http://127.0.0.1:${port}/api/bots/${siblingKey}/state/grant`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: JSON.stringify(await grantEnvelopeFor(siblingKey)),
      });
      expect(sibRes.status).toBe(204);
      expect((await store.listGrants()).siblings).toEqual([{ address: OWNER_ADDR.toLowerCase(), key: siblingKey }]);

      await registry.beginDelete(OWNER_ADDR, siblingKey);
      const outcome = await carryOutDeletion({
        registry,
        removeFromService: async () => "gone",
        storedGrantCid: async () => undefined,
        forgetGrant: async (addr, key) => { await store.forget(addr, key); },
        revoke: async () => {},
      }, OWNER_ADDR, siblingKey);
      expect(outcome).toBe("deleted");
      expect((await store.listGrants()).siblings).toEqual([]);
    } finally {
      await new Promise<void>(done => server.close(() => done()));
    }
  });
});

describe("end-to-end cold-start 428 hydration, owner PUT /laws, and background CAS sync", () => {
  test("cold-start 428 hydrates sovereign state onto empty supervisor disk, runs turn with restored context, and syncs dirty edits back to TinyCloud space", async () => {
    const fake = makeFakeNode();
    const stateStore = new BotStateStore(fake.node, BACKEND_KEY, HOST);

    // Prepare real bots supervisor on an empty disk.
    const roots = { dataRoot: join(root, "data"), runRoot: join(root, "run"), egressRoot: join(root, "egress") };
    const supervisorState = new SovereignStateStore();
    const sandbox = new MiniSandbox();
    const launcher: SandboxLauncher = { hasState: () => false, leftover: () => false, launch: async () => sandbox };
    const bots = new BotManager(
      launcher,
      roots,
      { idleMs: 60_000, turnTimeoutMs: 5_000, maxTurnBytes: 4096, stateHook: createSovereignStateHook(supervisorState) },
      1,
    );
    const manifest = new OwnerManifests(join(root, "owners"));
    const innerService = createApp({
      secret: SERVICE_SECRET,
      accounts: new Set([OWNER_ADDR.toLowerCase()]),
      bots,
      manifest,
      stateHandler: createSovereignStateHandler({ store: supervisorState, roots }),
    });
    const serviceApp = wrapWithStateHydrationGate(innerService, {
      secret: SERVICE_SECRET,
      accounts: new Set([OWNER_ADDR.toLowerCase()]),
      environment: "private",
      manifest,
      roots,
      store: supervisorState,
      hasLocalState: layout => launcher.hasState(layout),
    });

    const serviceCalls: string[] = [];
    const fetchImpl = (async (input, init) => {
      const url = new URL(String(input));
      serviceCalls.push(`${init?.method ?? "GET"} ${url.pathname}`);
      return serviceApp(new Request(String(input), init));
    }) as typeof fetch;

    const registry = new BotsRegistry(fakeRegistryStore(), {
      now: () => new Date("2026-12-30T12:00:00.000Z"),
      newKey: () => "cd".repeat(16),
    });
    const config = botsFromEnv({
      BOTS_ENABLED: "true",
      BOTS_TEST_ACCOUNTS: OWNER_ADDR,
      BOTS_SERVICE_URL: "http://bots.test/",
      BOTS_SERVICE_SECRET: SERVICE_SECRET,
    })!;
    config.fetchImpl = fetchImpl;
    config.hydrateState = (address, key) => hydrateBotState(stateStore, config, address, key);

    const auth = createAuthMiddleware(SESSION_KEY);
    const app = express();
    app.use(express.json());
    app.use(createCsrfMiddleware());
    app.use("/api/bots/state", createBotStateRouter(stateStore, config, auth));
    app.use("/api/bots/:key/state", createSiblingStateRouter(stateStore, config, auth, registry));
    app.use("/api/bots", createBotsRouter({ config, authMiddleware: auth, registry }));

    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    const token = (await issueSessionToken(OWNER_ADDR, SESSION_KEY)).token;
    const api = (method: string, path: string, body?: unknown) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    const syncLoop = startBotStateSync(stateStore, config, registry, { intervalMs: 60_000 });
    try {
      // 1. Accept owner-signed state grant via POST /api/bots/state/grant
      const statusRes = await api("GET", "/api/bots/state/status");
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toEqual({ enabled: true, backendDid: BACKEND_DID });

      const grantRes = await api("POST", "/api/bots/state/grant", await grantEnvelopeFor());
      expect(grantRes.status).toBe(204);

      // 2. Pre-populate owner's TinyCloud space directly (simulating previous CVM's saved state)
      const prevMemory = "Survived CVM replacement from prod5 to prod15.";
      await stateStore.persistPending(OWNER_ADDR, [{
        file: "memory.md",
        content: prevMemory,
        contentSha256: sha256Hex(prevMemory),
        revision: 1,
      }]);
      const lawsRes = await api("PUT", "/api/bots/main/state/laws", { content: "- Never publish drafts automatically." });
      expect(lawsRes.status).toBe(200);

      // Clear local supervisor sovereign dir to simulate brand-new empty CVM host disk!
      rmSync(roots.dataRoot, { recursive: true, force: true });
      serviceCalls.length = 0;

      // 3. Send chat message -> 428 state_hydration_required -> hydrateBotState -> PUT /v1/bots/main/state -> retry succeeds!
      const turnRes = await api("POST", "/api/bots/main/messages", { text: "Do you remember me?" });
      expect(turnRes.status).toBe(200);
      expect(await turnRes.text()).toContain("event: done");
      expect(serviceCalls).toEqual([
        "POST /v1/bots/main/messages",
        "PUT /v1/bots/main/state",
        "POST /v1/bots/main/messages",
      ]);
      expect(sandbox.prompts[0]).toContain(prevMemory);
      expect(sandbox.prompts[0]).toContain("Never publish drafts automatically.");

      // 4. Bot writes new memory on supervisor -> background sync persists to TinyCloud space and acks!
      const layout = bots.forOwner(OWNER_DID).layout;
      supervisorState.ingestHarvestedFiles(layout, { "memory.md": "Learned owner moved to Bergen." });
      expect(supervisorState.listPending(layout).pending).toHaveLength(1);

      await syncLoop.sync();
      expect(supervisorState.listPending(layout).pending).toEqual([]);
      const remoteAfterSync = await stateStore.readState(OWNER_ADDR);
      expect(remoteAfterSync.files["memory.md"]).toBe("Learned owner moved to Bergen.");
      expect(remoteAfterSync.files["laws.md"]).toBe("- Never publish drafts automatically.");

      // 5. Revoking delegation at node immediately surfaces 401 on owner routes and fails closed on hydration
      fake.setRevoked(true);
      const revokedRead = await api("GET", "/api/bots/state");
      expect(revokedRead.status).toBe(401);
      expect(await revokedRead.json()).toEqual({ error: "state_permission_revoked" });
    } finally {
      syncLoop.stop();
      await bots.stopAll();
      await new Promise<void>(done => server.close(() => done()));
    }
  });

  test("hydrateBotState hydrates empty when owner has no grant yet, and fails closed during transient node outage", async () => {
    const fake = makeFakeNode();
    const stateStore = new BotStateStore(fake.node, BACKEND_KEY, HOST);
    const seenPuts: unknown[] = [];
    const config = botsFromEnv({
      BOTS_ENABLED: "true",
      BOTS_TEST_ACCOUNTS: OWNER_ADDR,
      BOTS_SERVICE_URL: "http://bots.test/",
      BOTS_SERVICE_SECRET: SERVICE_SECRET,
    })!;
    config.fetchImpl = (async (_input, init) => {
      seenPuts.push(JSON.parse(String(init?.body ?? "{}")));
      return Response.json({ hydrated: true }, { status: 200 });
    }) as typeof fetch;

    // Missing grant -> pushes empty hydration marker so ungranted owners can still chat.
    expect(await hydrateBotState(stateStore, config, OWNER_ADDR, "main")).toBe(true);
    expect(seenPuts).toEqual([{ owner: OWNER_DID, files: {} }]);

    // Once a grant exists, a transient node outage MUST return false (never silently start amnesic).
    await stateStore.accept(OWNER_ADDR, await grantEnvelopeFor());
    fake.setOwnerUnavailable(true);
    seenPuts.length = 0;
    expect(await hydrateBotState(stateStore, config, OWNER_ADDR, "main")).toBe(false);
    expect(seenPuts).toHaveLength(0);
  });
});
