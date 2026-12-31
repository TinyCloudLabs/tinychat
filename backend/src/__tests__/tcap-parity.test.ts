import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import express from "express";
import { createCsrfMiddleware, issueSessionToken } from "@tinyboilerplate/server";
import * as coreRoot from "@tinyboilerplate/core";
import * as coreTcap from "@tinyboilerplate/core/tcap";
import { createAuthMiddleware } from "../middleware/auth.js";
import { BotsRegistry } from "../bots-registry.js";
import { botsFromEnv, createBotsRouter, type BotsConfig } from "../routes/bots.js";
import { fakeRegistryStore } from "./helpers/fake-registry-store.js";
import { AskStore } from "../../../bots/src/asks";
import { BotManager, type SandboxLauncher } from "../../../bots/src/bot";
import { PrivateFeedPosts } from "../../../bots/src/feed-posts";
import { botLayout } from "../../../bots/src/layout";
import { OwnerManifests } from "../../../bots/src/manifest";
import { botIdFor } from "../../../bots/src/owner";
import { createApp } from "../../../bots/src/server";
import { regularApp } from "../../../bots-regular/src/app";

const SESSION_KEY = `0x${"03".repeat(32)}`;
const OWNER_ADDR = "0xAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaa";
const OWNER_DID = `did:pkh:eip155:1:${OWNER_ADDR.toLowerCase()}`;
const SECRET = "t".repeat(64);
const ASK_ID = "0123456789abcdef01234567";
const REPO_ROOT = resolve(import.meta.dir, "../../..");

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "backend-tcap-parity-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function mountRouter(fetchImpl: typeof fetch, extra: Partial<BotsConfig> = {}) {
  const config = botsFromEnv({
    BOTS_ENABLED: "true",
    BOTS_TEST_ACCOUNTS: OWNER_ADDR,
    BOTS_SERVICE_URL: "http://bots.test/",
    BOTS_SERVICE_SECRET: SECRET,
  })!;
  const app = express();
  app.use(express.json());
  app.use(createCsrfMiddleware());
  app.use("/api/bots", createBotsRouter({
    config: { ...config, ...extra, fetchImpl },
    authMiddleware: createAuthMiddleware(SESSION_KEY),
  }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolveListening => server.once("listening", resolveListening));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}/api/bots/main`;
  const send = async (method: string, path: string, body?: unknown) => fetch(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "X-Requested-With": "XMLHttpRequest",
      authorization: `Bearer ${(await issueSessionToken(OWNER_ADDR, SESSION_KEY)).token}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { send, close: () => new Promise<void>(done => server.close(() => done())) };
}

describe("TCAP v1 package mirror and exports", () => {
  it("exports @tinyboilerplate/core/tcap identically to @tinyboilerplate/core and bots/src/tcap", () => {
    expect(coreTcap.TCAP_VERSION).toBe(1);
    expect(coreTcap.TCAP_CARD_UNDO_SECONDS).toBe(6);
    expect(coreTcap.BOT_STATE_PREFIX).toBe("xyz.tinycloud.tinychat/threads/bots/state/v1/");
    expect(coreRoot.computeAskTermsOf).toBe(coreTcap.computeAskTermsOf);
    expect(coreRoot.computeActionTermsOf).toBe(coreTcap.computeActionTermsOf);
    expect(coreRoot.canSnoozeCard).toBe(coreTcap.canSnoozeCard);
    expect(coreRoot.hasRawSecret).toBe(coreTcap.hasRawSecret);

    for (const file of ["index.ts", "runtime.ts", "sha256.ts", "state.ts", "terms.ts"]) {
      const botsBytes = readFileSync(join(REPO_ROOT, "bots/src/tcap", file));
      const coreBytes = readFileSync(join(REPO_ROOT, "packages/core/src/tcap", file));
      expect(Buffer.compare(botsBytes, coreBytes)).toBe(0);
    }
  });
});

describe("backend end-to-end exact-terms parity across private (bots/) and regular (bots-regular/)", () => {
  for (const environment of ["private", "regular"] as const) {
    it(`round-trips termsOf and enforces 409 terms_changed end-to-end against real ${environment} runtime`, async () => {
      const envDir = join(root, environment);
      const roots = { dataRoot: join(envDir, "data"), runRoot: join(envDir, "run"), egressRoot: join(envDir, "egress") };
      const launcher: SandboxLauncher = { hasState: () => false, leftover: () => false, launch: async () => { throw new Error("unused"); } };
      const bots = new BotManager(launcher, roots, { idleMs: 60_000, turnTimeoutMs: 5_000, maxTurnBytes: 4096 }, 1);
      const manifest = new OwnerManifests(join(envDir, "owners"));

      const store = new AskStore(botLayout(botIdFor(OWNER_DID), roots));
      store.ingest([{ id: ASK_ID, question: "Confirm deployment?", choices: ["Proceed", "Hold"], askedAt: Date.now(), outside: false }]);

      const upstreamApp = environment === "private"
        ? createApp({ secret: SECRET, accounts: new Set([OWNER_ADDR.toLowerCase()]), bots, manifest, environment: "private", acceptLegacyOwnerHeader: false })
        : regularApp({ secret: SECRET, accounts: new Set([OWNER_ADDR.toLowerCase()]), bots, manifest });

      const fetchImpl = (async (input, init) => upstreamApp(new Request(String(input), init))) as typeof fetch;
      const run = await mountRouter(fetchImpl, { environment });
      try {
        // 1. GET /requests exposes canonical termsOf matching coreTcap.computeAskTermsOf
        const listRes = await run.send("GET", "/requests");
        expect(listRes.status).toBe(200);
        const { requests } = await listRes.json() as { requests: Array<{ id: string; state: string; termsOf?: string; expiresAt: string; question: string; choices: string[]; outside: boolean }> };
        expect(requests).toHaveLength(1);
        const expectedTerms = coreTcap.computeAskTermsOf({
          id: ASK_ID,
          question: "Confirm deployment?",
          choices: ["Proceed", "Hold"],
          outside: false,
          expiresAt: requests[0]!.expiresAt,
        });
        expect(requests[0]!.termsOf).toBe(expectedTerms);

        // 2. Malformed termsOf is rejected at backend with 400 invalid
        const badTerms = await run.send("POST", `/requests/${ASK_ID}/answer`, { decision: "answer", choice: 0, termsOf: "not-hex" });
        expect(badTerms.status).toBe(400);
        expect(await badTerms.json()).toEqual({ error: "invalid" });

        // 3. Stale termsOf returns 409 terms_changed without mutating state
        const staleRes = await run.send("POST", `/requests/${ASK_ID}/answer`, { decision: "answer", choice: 0, termsOf: "0".repeat(64) });
        expect(staleRes.status).toBe(409);
        expect(await staleRes.json()).toEqual({ error: "terms_changed" });
        const afterStale = await (await run.send("GET", "/requests")).json() as { requests: Array<{ state: string }> };
        expect(afterStale.requests[0]!.state).toBe("pending");

        // 4. Matching termsOf succeeds with 200 answered
        const okRes = await run.send("POST", `/requests/${ASK_ID}/answer`, { decision: "answer", choice: 0, termsOf: expectedTerms });
        expect(okRes.status).toBe(200);
        expect(await okRes.json()).toMatchObject({ id: ASK_ID, state: "answered", answer: "Proceed", undelivered: true });
      } finally {
        await run.close();
      }
    });
  }

  it("refuses malformed upstream termsOf as 502 and forwards valid decline with termsOf", async () => {
    const seen: string[] = [];
    const badRun = await mountRouter((async () => Response.json({
      requests: [{
        id: ASK_ID, kind: "ask", state: "pending",
        askedAt: "2026-12-30T12:00:00.000Z", expiresAt: "2026-12-31T12:00:00.000Z",
        outside: false, question: "Q?", choices: [], termsOf: "INVALID_HEX",
      }],
    })) as typeof fetch);
    try {
      expect((await badRun.send("GET", "/requests")).status).toBe(502);
    } finally {
      await badRun.close();
    }

    const validTerms = "a".repeat(64);
    const declineRun = await mountRouter((async (_input, init) => {
      seen.push(String(init?.body ?? ""));
      return Response.json({
        id: ASK_ID, kind: "ask", state: "declined",
        askedAt: "2026-12-30T12:00:00.000Z", expiresAt: "2026-12-31T12:00:00.000Z",
        outside: false, resolvedAt: "2026-12-30T12:01:00.000Z", undelivered: true,
      });
    }) as typeof fetch);
    try {
      const res = await declineRun.send("POST", `/requests/${ASK_ID}/answer`, { decision: "decline", termsOf: validTerms });
      expect(res.status).toBe(200);
      expect(seen).toEqual([JSON.stringify({ decision: "decline", termsOf: validTerms })]);
    } finally {
      await declineRun.close();
    }
  });
});

describe("backend BotsConfig.hydrateState seam (Slice 1B pre-launch hydration)", () => {
  it("retries once after calling hydrateState on 428 state_hydration_required", async () => {
    let attempts = 0;
    const hydratedCalls: Array<{ address: string; key: string }> = [];
    const fetchImpl = (async () => {
      attempts++;
      if (attempts === 1) {
        return Response.json({ error: "state_hydration_required" }, { status: 428 });
      }
      return new Response('event: done\ndata: {"messageId":"b-1"}\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    const run = await mountRouter(fetchImpl, {
      hydrateState: async (address, key) => {
        hydratedCalls.push({ address, key });
        return true;
      },
    });
    try {
      const res = await run.send("POST", "/messages", { text: "hello" });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('event: done');
      expect(attempts).toBe(2);
      expect(hydratedCalls).toEqual([{ address: OWNER_ADDR.toLowerCase(), key: "main" }]);
    } finally {
      await run.close();
    }
  });

  it("does not retry when hydrateState returns false", async () => {
    let attempts = 0;
    const fetchImpl = (async () => {
      attempts++;
      return Response.json({ error: "state_hydration_required" }, { status: 428 });
    }) as typeof fetch;

    const run = await mountRouter(fetchImpl, { hydrateState: async () => false });
    try {
      const res = await run.send("POST", "/messages", { text: "hello" });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("bot_unavailable");
      expect(attempts).toBe(1);
    } finally {
      await run.close();
    }
  });

  it("does not fall through into restoreHistory when hydrateState returns false on an archive-enrolled sibling", async () => {
    let upstreamCalls = 0;
    let hydrateCalls = 0;
    let restoreCalls = 0;
    const registry = new BotsRegistry(fakeRegistryStore(), {
      now: () => new Date("2026-12-30T12:00:00.000Z"),
      newKey: () => "ab".repeat(16),
    });
    const created = await registry.create(OWNER_ADDR, { name: "Scout", shape: "sprout", colour: "teal", archiveHistory: true }, 3);
    if (!created.ok) throw new Error(created.error);
    const siblingKey = created.bot.key;

    const fetchImpl = (async () => {
      upstreamCalls++;
      return Response.json({ error: "state_hydration_required" }, { status: 428 });
    }) as typeof fetch;

    const config = botsFromEnv({
      BOTS_ENABLED: "true",
      BOTS_TEST_ACCOUNTS: OWNER_ADDR,
      BOTS_SERVICE_URL: "http://bots.test/",
      BOTS_SERVICE_SECRET: SECRET,
    })!;
    const app = express();
    app.use(express.json());
    app.use(createCsrfMiddleware());
    app.use("/api/bots", createBotsRouter({
      config: {
        ...config,
        fetchImpl,
        hydrateState: async () => { hydrateCalls++; return false; },
        restoreHistory: async () => { restoreCalls++; return true; },
      },
      authMiddleware: createAuthMiddleware(SESSION_KEY),
      registry,
      historyEnabled: true,
    }));
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolveListening => server.once("listening", resolveListening));
    try {
      const port = (server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/api/bots/${siblingKey}/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
          authorization: `Bearer ${(await issueSessionToken(OWNER_ADDR, SESSION_KEY)).token}`,
        },
        body: JSON.stringify({ text: "hello" }),
      });
      expect(res.status).toBe(200);
      const sse = await res.text();
      expect(sse).toContain("bot_unavailable");
      expect(sse).not.toContain("history_unavailable");
      expect(hydrateCalls).toBe(1);
      expect(restoreCalls).toBe(0);
      expect(upstreamCalls).toBe(1);
    } finally {
      await new Promise<void>(done => server.close(() => done()));
    }
  });

  it("validates PrivateFeedPosts 4-part report cards against @tinyboilerplate/core feedPostsView schema", async () => {
    const owners = new Set([OWNER_DID]);
    const posts = new PrivateFeedPosts({ load: () => [], save() {}, remove() {} }, owners);
    const report = {
      why: "Weekly sync covered Q1 hiring and cloud budget.",
      found: "Three engineering offers are ready; infra spend dropped 14%.",
      meaning: "Hiring can proceed within the approved runway.",
      nextStep: "Approve the two staff offers before Friday.",
    };
    expect(posts.submit(botIdFor(OWNER_DID), "main", {
      topic: "meeting",
      intent: "post",
      title: "Q1 hiring & budget brief",
      body: "Summary from Tuesday's leadership sync.",
      report,
    })).toEqual({ state: "published" });
    const res = await posts.control(new Request("http://gateway/feed-posts/" + encodeURIComponent(OWNER_DID)));
    expect(res.status).toBe(200);
    const parsed = coreRoot.feedPostsView.parse(await res.json());
    expect(parsed.posts).toHaveLength(1);
    expect(parsed.posts[0]?.report).toEqual(report);
  });
});
