import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { feedPostsAcceptV2 } from "@tinyboilerplate/core";
import { createCsrfMiddleware, issueSessionToken } from "@tinyboilerplate/server";
import { createAuthMiddleware } from "../middleware/auth.js";
import { botsFromEnv, createBotsRouter, type BotsConfig } from "../routes/bots.js";
import { actionBinding, ActionStore } from "../../../bots/src/actions";
import { AskStore, EXPIRY_MS } from "../../../bots/src/asks";
import { BotManager, type SandboxLauncher } from "../../../bots/src/bot";
import { botLayout } from "../../../bots/src/layout";
import { OwnerManifests } from "../../../bots/src/manifest";
import { botIdFor } from "../../../bots/src/owner";
import { createApp } from "../../../bots/src/server";
import { TCAP_MAX_CARD_COMMENTS, TCAP_SNOOZE_DEADLINE_BUFFER_MS } from "../../../bots/src/tcap/index";
import { regularApp } from "../../../bots-regular/src/app";

const SESSION_KEY = `0x${"03".repeat(32)}`;
const OWNER_ADDR = "0xAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaa";
const OTHER_ADDR = "0x2222222222222222222222222222222222222222";
const OWNER_DID = `did:pkh:eip155:1:${OWNER_ADDR.toLowerCase()}`;
const BOT_ID = botIdFor(OWNER_DID);
const SECRET = "c".repeat(64);
const ASK_ID = "a".repeat(24);
const IMMINENT_ASK_ID = "b".repeat(24);
const SECRET_ID = "c".repeat(24);
const ACTION_ID = "d".repeat(24);
const FAKE_SECRET_TOKEN = ["sk", "proj", "0123456789abcdef01234567"].join("-");

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "backend-card-invariants-"));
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
  await new Promise<void>(resolve => server.once("listening", resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}/api/bots/main`;
  const send = async (
    method: string,
    path: string,
    body?: unknown,
    address = OWNER_ADDR,
    extraHeaders: Record<string, string> = {},
  ) => fetch(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "X-Requested-With": "XMLHttpRequest",
      authorization: `Bearer ${(await issueSessionToken(address, SESSION_KEY)).token}`,
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { base, send, close: () => new Promise<void>(done => server.close(() => done())) };
}

describe("backend card invariants routes (/comment, /snooze, report cards)", () => {
  for (const environment of ["private", "regular"] as const) {
    it(`proxies snooze, hard-blocks secrets/actions/imminent deadlines, and persists non-answering comments on ${environment}`, async () => {
      const envDir = join(root, environment);
      const roots = { dataRoot: join(envDir, "data"), runRoot: join(envDir, "run"), egressRoot: join(envDir, "egress") };
      const launcher: SandboxLauncher = { hasState: () => false, leftover: () => false, launch: async () => { throw new Error("unused"); } };
      const bots = new BotManager(launcher, roots, { idleMs: 60_000, turnTimeoutMs: 5_000, maxTurnBytes: 4096 }, 1);
      const manifest = new OwnerManifests(join(envDir, "owners"));

      const now = Date.now();
      const layout = botLayout(BOT_ID, roots);
      const askStore = new AskStore(layout);
      const actionStore = new ActionStore(layout);

      askStore.ingest([
        { id: ASK_ID, question: "Pick launch day?", choices: ["Tue", "Thu"], askedAt: now, outside: false },
        // Asked ~23h ago -> expires in ~1h (< 2h buffer) -> imminent deadline!
        { id: IMMINENT_ASK_ID, question: "Urgent sign-off?", choices: ["Yes", "No"], askedAt: now - (EXPIRY_MS - TCAP_SNOOZE_DEADLINE_BUFFER_MS / 2), outside: false },
        { kind: "secret", id: SECRET_ID, name: "OPENAI_API_KEY", why: "Summarize notes.", sites: ["api.openai.com"], askedAt: now, outside: false },
      ]);
      const scPayload = {
        kind: "secret_call" as const,
        secretId: "f".repeat(24),
        secretName: "LINEAR_KEY",
        method: "POST" as const,
        url: "https://api.linear.app/graphql",
        host: "api.linear.app",
        path: "/graphql",
        headers: [["content-type", "application/json"]] as [string, string][],
      };
      actionStore.ingest([
        { ...scPayload, id: ACTION_ID, binding: actionBinding(BOT_ID, BOT_ID, scPayload), askedAt: now, outside: false },
      ]);

      const upstreamApp = environment === "private"
        ? createApp({ secret: SECRET, accounts: new Set([OWNER_ADDR.toLowerCase()]), bots, manifest, environment: "private", acceptLegacyOwnerHeader: false })
        : regularApp({ secret: SECRET, accounts: new Set([OWNER_ADDR.toLowerCase()]), bots, manifest });

      const run = await mountRouter((async (input, init) => upstreamApp(new Request(String(input), init))) as typeof fetch, { environment });
      try {
        // Unauthorized / disabled accounts rejected.
        expect((await run.send("POST", `/requests/${ASK_ID}/snooze`, { until: new Date(now + 3_600_000).toISOString() }, OTHER_ADDR)).status).toBe(404);
        expect((await run.send("POST", `/requests/${ASK_ID}/comment`, { text: "Note" }, OTHER_ADDR)).status).toBe(404);

        // Eligible ask snoozes cleanly and round-trips through GET /requests.
        const until = new Date(now + 3_600_000).toISOString();
        const snoozeRes = await run.send("POST", `/requests/${ASK_ID}/snooze`, { until });
        expect(snoozeRes.status).toBe(200);
        expect(await snoozeRes.json()).toMatchObject({ id: ASK_ID, state: "pending", snoozedUntil: until });

        // Hard-blocked on secret, secret_call action, and imminent deadline -> 400 snooze_blocked.
        const secretSnooze = await run.send("POST", `/requests/${SECRET_ID}/snooze`, { until });
        expect(secretSnooze.status).toBe(400);
        expect(await secretSnooze.json()).toEqual({ error: "snooze_blocked", reason: "secret_request" });

        const actionSnooze = await run.send("POST", `/requests/${ACTION_ID}/snooze`, { until });
        expect(actionSnooze.status).toBe(400);
        expect(await actionSnooze.json()).toEqual({ error: "snooze_blocked", reason: "secret_call" });

        const imminentSnooze = await run.send("POST", `/requests/${IMMINENT_ASK_ID}/snooze`, { until: new Date(now + 600_000).toISOString() });
        expect(imminentSnooze.status).toBe(400);
        expect(await imminentSnooze.json()).toEqual({ error: "snooze_blocked", reason: "imminent_deadline" });

        // Unsnooze clears snoozedUntil.
        const unsnoozeRes = await run.send("POST", `/requests/${ASK_ID}/snooze`, { until: null });
        expect(unsnoozeRes.status).toBe(200);
        const unsnoozed = await unsnoozeRes.json() as Record<string, unknown>;
        expect(unsnoozed.snoozedUntil).toBeUndefined();

        // Non-answering comments never change state from pending and never enable appReply delivery.
        const commentRes = await run.send("POST", `/requests/${ASK_ID}/comment`, { text: "Checking with team first." });
        expect(commentRes.status).toBe(200);
        expect(await commentRes.json()).toMatchObject({
          request: { id: ASK_ID, state: "pending", comments: [{ author: "owner", text: "Checking with team first." }] },
          comment: { author: "owner", text: "Checking with team first." },
        });
        expect((await run.send("POST", "/messages", { appReply: { requestId: ASK_ID } })).status).toBe(409);

        // Action comment works and keeps action pending.
        const actionComment = await run.send("POST", `/requests/${ACTION_ID}/comment`, { text: "Confirm target project." });
        expect(actionComment.status).toBe(200);
        expect(await actionComment.json()).toMatchObject({
          request: { id: ACTION_ID, state: "pending", comments: [{ author: "owner", text: "Confirm target project." }] },
        });

        // Raw secret in comment refused with 400 secret_blocked.
        const badSecret = await run.send("POST", `/requests/${ASK_ID}/comment`, { text: `Here is ${FAKE_SECRET_TOKEN}` });
        expect(badSecret.status).toBe(400);
        expect(await badSecret.json()).toEqual({ error: "secret_blocked" });

        // 10-comment cap returns 409 limit_reached on the 11th.
        for (let i = 1; i < TCAP_MAX_CARD_COMMENTS; i++) {
          expect((await run.send("POST", `/requests/${ASK_ID}/comment`, { text: `Extra ${i}` })).status).toBe(200);
        }
        const overLimit = await run.send("POST", `/requests/${ASK_ID}/comment`, { text: "Too many" });
        expect(overLimit.status).toBe(409);
        expect(await overLimit.json()).toEqual({ error: "limit_reached" });

        // GET /requests returns comments cleanly on both ask and action.
        const listed = await (await run.send("GET", "/requests")).json() as { requests: Array<{ id: string; state: string; comments?: unknown[] }> };
        expect(listed.requests.find(r => r.id === ASK_ID)?.comments).toHaveLength(TCAP_MAX_CARD_COMMENTS);
        expect(listed.requests.find(r => r.id === ACTION_ID)?.comments).toHaveLength(1);
        expect(listed.requests.find(r => r.id === ASK_ID)?.state).toBe("pending");
        expect(listed.requests.find(r => r.id === ACTION_ID)?.state).toBe("pending");
      } finally {
        await run.close();
        await bots.stopAll();
      }
    });
  }

  it("validates request bodies and rejects malformed upstream comment/snooze/report payloads", async () => {
    const run = await mountRouter((async () => Response.json({
      posts: [{
        id: "a".repeat(32),
        bot: "main",
        topic: "meeting",
        title: "Brief",
        body: "Summary",
        createdAt: Date.now(),
        state: "published",
        intent: "post",
        publishedAt: Date.now(),
        report: {
          why: "Checked weekly KPIs.",
          found: "Latency improved 18%.",
          meaning: "No scaling work needed this week.",
          nextStep: "Keep current cluster size.",
        },
      }],
      rules: [],
    })) as typeof fetch);
    try {
      // Valid 4-part report card round-trips cleanly through /feed-posts for v2 opt-in clients.
      const feedRes = await run.send("GET", "/feed-posts", undefined, OWNER_ADDR, { accept: feedPostsAcceptV2 });
      expect(feedRes.status).toBe(200);
      const feedBody = await feedRes.json() as { posts: Array<{ report?: Record<string, string> }> };
      expect(feedBody.posts[0]!.report?.nextStep).toBe("Keep current cluster size.");

      // Malformed /comment and /snooze bodies fail before reaching upstream.
      expect((await run.send("POST", `/requests/${ASK_ID}/comment`, { text: "" })).status).toBe(400);
      expect((await run.send("POST", `/requests/${ASK_ID}/comment`, { text: "hi", extra: 1 })).status).toBe(400);
      expect((await run.send("POST", "/requests/not-hex/comment", { text: "hi" })).status).toBe(404);
      expect((await run.send("POST", `/requests/${ASK_ID}/snooze`, { until: "not-a-date" })).status).toBe(400);
      expect((await run.send("POST", `/requests/${ASK_ID}/snooze`, { until: null, extra: true })).status).toBe(400);
      expect((await run.send("POST", "/requests/not-hex/snooze", { until: null })).status).toBe(404);
    } finally {
      await run.close();
    }

    // Invalid upstream report shape returns 502.
    const badReport = await mountRouter((async () => Response.json({
      posts: [{
        id: "a".repeat(32), bot: "main", topic: "meeting", title: "Brief", body: "Summary",
        createdAt: Date.now(), state: "published", intent: "post", publishedAt: Date.now(),
        report: { why: "Only one field" },
      }],
      rules: [],
    })) as typeof fetch);
    try {
      expect((await badReport.send("GET", "/feed-posts")).status).toBe(502);
    } finally {
      await badReport.close();
    }
  });
});
