import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actionBinding, ActionStore } from "../actions";
import { AskStore, EXPIRY_MS, type NewAsk, type NewSecret, requestsFile } from "../asks";
import { BotManager, type SandboxLauncher } from "../bot";
import { botLayout } from "../layout";
import { OwnerManifests } from "../manifest";
import { botIdFor } from "../owner";
import { createApp } from "../server";
import { signedCallHeader } from "../signed-call";
import {
  computeAskTermsOf, TCAP_MAX_CARD_COMMENT_CHARS, TCAP_MAX_CARD_COMMENTS, TCAP_SNOOZE_DEADLINE_BUFFER_MS,
} from "../tcap/index";

const T0 = Date.parse("2026-12-30T12:00:00.000Z");
const HOUR = 3_600_000;
const OWNER_ADDR = "0x" + "1".repeat(40);
const OWNER_DID = `did:pkh:eip155:1:${OWNER_ADDR}`;
const BOT_ID = botIdFor(OWNER_DID);
const SECRET = "s".repeat(64);
const ASK_ID = "a".repeat(24);
const SECRET_ID = "b".repeat(24);
const MSG_ACTION_ID = "c".repeat(24);
const SECRET_CALL_ID = "d".repeat(24);
const SIBLING_KEY = "e".repeat(32);

// Synthetic test vectors built dynamically so secret scanners never see literal credentials.
const FAKE_API_KEY = ["sk", "proj", "0123456789abcdef01234567"].join("-");
const FAKE_OPENKEY_LINK = ["https://openkey.so", "a", "approvaltoken1234"].join("/");
const FAKE_SHARE_LINK = ["https://share.tinycloud.xyz/doc", "tc1=" + "a".repeat(24)].join("#");

let root: string;
let clock: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "asks-card-invariants-"));
  clock = T0;
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const roots = () => ({ dataRoot: join(root, "data"), runRoot: join(root, "run"), egressRoot: join(root, "egress") });
const layout = () => botLayout(BOT_ID, roots());
const askStore = () => new AskStore(layout(), () => clock);
const actionStore = () => new ActionStore(layout(), () => clock);

const sampleAsk = (id = ASK_ID, over: Partial<NewAsk> = {}): NewAsk => ({
  id,
  question: "Should we book Friday?",
  choices: ["Yes", "No"],
  askedAt: clock,
  outside: false,
  ...over,
});

const sampleSecret = (id = SECRET_ID): NewSecret => ({
  kind: "secret",
  id,
  name: "OPENAI_API_KEY",
  why: "Summarize documents.",
  sites: ["api.openai.com"],
  askedAt: clock,
  outside: false,
});

describe("AskStore snooze invariants", () => {
  test("snoozes an eligible pending ask, preserves exact termsOf, clears on wake or null, and auto-expires snooze", () => {
    askStore().ingest([sampleAsk()]);
    const before = askStore().list()[0]!;
    expect(before.kind).toBe("ask");
    const expectedTerms = computeAskTermsOf({
      id: ASK_ID,
      question: "Should we book Friday?",
      choices: ["Yes", "No"],
      outside: false,
      expiresAt: T0 + EXPIRY_MS,
    });
    expect(before.kind === "ask" && before.termsOf).toBe(expectedTerms);

    const until = new Date(T0 + 2 * HOUR).toISOString();
    const snoozed = askStore().snooze(ASK_ID, until);
    expect(snoozed.ok).toBe(true);
    if (snoozed.ok && snoozed.request.kind === "ask") {
      expect(snoozed.request.state).toBe("pending");
      expect(snoozed.request.snoozedUntil).toBe(until);
      expect(snoozed.request.termsOf).toBe(expectedTerms);
    }

    // Snoozing never produces an app reply or marks undelivered.
    expect(askStore().reply(ASK_ID)).toBeUndefined();

    // Clearing snooze via null restores active pending view immediately.
    const cleared = askStore().snooze(ASK_ID, null);
    expect(cleared.ok).toBe(true);
    if (cleared.ok && cleared.request.kind === "ask") {
      expect(cleared.request.snoozedUntil).toBeUndefined();
    }

    // Re-snooze and advance clock past snoozedUntil -> auto-clears on read.
    expect(askStore().snooze(ASK_ID, until).ok).toBe(true);
    clock = T0 + 2 * HOUR;
    const woke = askStore().list()[0]!;
    expect(woke.kind === "ask" && woke.snoozedUntil).toBeUndefined();
  });

  test("hard-blocks snooze on secret requests and imminent deadlines (<= 2h remaining)", () => {
    askStore().ingest([sampleAsk(), sampleSecret()]);
    const until = new Date(T0 + HOUR).toISOString();

    const secretSnooze = askStore().snooze(SECRET_ID, until);
    expect(secretSnooze).toEqual({ ok: false, error: "snooze_blocked", reason: "secret_request" });

    // Even clearing snooze on a secret request is blocked.
    expect(askStore().snooze(SECRET_ID, null)).toEqual({ ok: false, error: "snooze_blocked", reason: "secret_request" });

    // Move clock to exact 2h buffer boundary before expiry -> hard-blocked with imminent_deadline.
    clock = T0 + EXPIRY_MS - TCAP_SNOOZE_DEADLINE_BUFFER_MS;
    const boundaryUntil = new Date(clock + 30 * 60_000).toISOString();
    expect(askStore().snooze(ASK_ID, boundaryUntil)).toEqual({
      ok: false,
      error: "snooze_blocked",
      reason: "imminent_deadline",
    });

    // Rejects past or post-expiry snooze timestamps cleanly.
    clock = T0;
    expect(askStore().snooze(ASK_ID, new Date(T0 - 1_000).toISOString())).toMatchObject({ ok: false, error: "invalid" });
    expect(askStore().snooze(ASK_ID, new Date(T0 + EXPIRY_MS).toISOString())).toMatchObject({ ok: false, error: "invalid" });
  });
});

describe("AskStore and ActionStore non-answering comments", () => {
  test("attaches comments without changing pending state, enforcing 10-comment and 500-char caps and refusing secrets", () => {
    askStore().ingest([sampleAsk()]);

    // Refuses secrets in comments without adding anything.
    for (const secretText of [`Use ${FAKE_API_KEY}`, `Approve at ${FAKE_OPENKEY_LINK}`, `See ${FAKE_SHARE_LINK}`]) {
      expect(askStore().comment(ASK_ID, secretText)).toEqual({ ok: false, error: "secret_blocked" });
    }
    // Refuses empty, blank, or >500-char comments.
    expect(askStore().comment(ASK_ID, "   ")).toEqual({ ok: false, error: "invalid" });
    expect(askStore().comment(ASK_ID, "a".repeat(TCAP_MAX_CARD_COMMENT_CHARS + 1))).toEqual({ ok: false, error: "invalid" });

    // Adds up to 10 comments (including exact 500-char comment), never changing pending state or triggering reply.
    for (let i = 0; i < TCAP_MAX_CARD_COMMENTS; i++) {
      const text = i === 0 ? "x".repeat(TCAP_MAX_CARD_COMMENT_CHARS) : `Note ${i + 1}`;
      const res = askStore().comment(ASK_ID, text);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.request.state).toBe("pending");
        expect(res.request.undelivered).toBeUndefined();
        expect(res.comment.author).toBe("owner");
        expect(res.request.comments).toHaveLength(i + 1);
      }
    }
    expect(askStore().reply(ASK_ID)).toBeUndefined();

    // 11th comment is refused with limit_reached.
    expect(askStore().comment(ASK_ID, "One too many")).toEqual({ ok: false, error: "limit_reached" });

    // Answering wipes comments from storage so owner text never outlives pending state.
    const answered = askStore().answer(ASK_ID, { decision: "answer", choice: 0 });
    expect(answered.ok).toBe(true);
    expect(readFileSync(requestsFile(layout()), "utf8")).not.toContain("Note 2");
    expect(askStore().comment(ASK_ID, "After resolve")).toEqual({ ok: false, error: "not_pending" });
  });

  test("ActionStore comments work on message_bots and secret_call without approving or executing them", () => {
    const msgPayload = { kind: "message_bots" as const, targets: [SIBLING_KEY], text: "Check weekly summary." };
    const scPayload = {
      kind: "secret_call" as const,
      secretId: "f".repeat(24),
      secretName: "LINEAR_KEY",
      method: "POST" as const,
      url: "https://api.linear.app/graphql",
      host: "api.linear.app",
      path: "/graphql",
      headers: [["content-type", "application/json"]] as [string, string][],
      body: '{"query":"mutation { ok }"}',
    };
    actionStore().ingest([
      { ...msgPayload, id: MSG_ACTION_ID, binding: actionBinding(BOT_ID, BOT_ID, msgPayload), askedAt: clock, outside: false },
      { ...scPayload, id: SECRET_CALL_ID, binding: actionBinding(BOT_ID, BOT_ID, scPayload), askedAt: clock, outside: true },
    ]);

    for (const id of [MSG_ACTION_ID, SECRET_CALL_ID]) {
      expect(actionStore().comment(id, `Key: ${FAKE_API_KEY}`)).toEqual({ ok: false, error: "secret_blocked" });
      const res = actionStore().comment(id, "Wait until after standup.");
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.request.state).toBe("pending");
        expect(res.request.undelivered).toBeUndefined();
        expect(res.request.comments).toHaveLength(1);
        expect(res.comment.text).toBe("Wait until after standup.");
      }
      expect(actionStore().reply(id)).toBeUndefined();
    }

    // Limit of 10 comments enforced on ActionStore too.
    for (let i = 1; i < TCAP_MAX_CARD_COMMENTS; i++) {
      expect(actionStore().comment(MSG_ACTION_ID, `Follow-up ${i}`).ok).toBe(true);
    }
    expect(actionStore().comment(MSG_ACTION_ID, "Overflow")).toEqual({ ok: false, error: "limit_reached" });
  });
});

describe("bots HTTP server signed /comment and /snooze routes", () => {
  function buildServer() {
    const launcher: SandboxLauncher = { hasState: () => false, leftover: () => false, launch: async () => { throw new Error("unused"); } };
    const bots = new BotManager(launcher, roots(), { idleMs: 60_000, turnTimeoutMs: 5_000, maxTurnBytes: 4096 }, 1);
    const manifest = new OwnerManifests(join(root, "owners"));
    const app = createApp({
      secret: SECRET,
      accounts: new Set([OWNER_ADDR]),
      bots,
      manifest,
      environment: "private",
      acceptLegacyOwnerHeader: true,
    });
    const signedReq = (path: string, body: unknown, bot = "main") => {
      const payload = JSON.stringify(body);
      const auth = signedCallHeader(SECRET, {
        direction: "to-service",
        environment: "private",
        owner: OWNER_DID,
        bot,
        method: "POST",
        path,
        body: payload,
      });
      return app(new Request(`http://bots${path}`, {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: payload,
      }));
    };
    return { app, bots, signedReq };
  }

  test("requires signed calls and enforces snooze blocks and non-answering comments across ask, secret, and action cards", async () => {
    const now = Date.now();
    const liveAskStore = new AskStore(layout());
    const liveActionStore = new ActionStore(layout());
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
    liveAskStore.ingest([
      { id: ASK_ID, question: "Proceed with release?", choices: ["Yes", "Hold"], askedAt: now, outside: false },
      { kind: "secret", id: SECRET_ID, name: "OPENAI_API_KEY", why: "Summarize.", sites: ["api.openai.com"], askedAt: now, outside: false },
    ]);
    liveActionStore.ingest([
      { ...scPayload, id: SECRET_CALL_ID, binding: actionBinding(BOT_ID, BOT_ID, scPayload), askedAt: now, outside: false },
    ]);

    const { app, bots, signedReq } = buildServer();
    try {
      // Unsigned legacy header is rejected on /comment and /snooze.
      const legacyHeaders = { authorization: `Bearer ${SECRET}`, "x-tinycloud-owner": OWNER_DID, "content-type": "application/json" };
      expect((await app(new Request(`http://bots/v1/bots/main/requests/${ASK_ID}/comment`, { method: "POST", headers: legacyHeaders, body: JSON.stringify({ text: "hi" }) }))).status).toBe(401);
      expect((await app(new Request(`http://bots/v1/bots/main/requests/${ASK_ID}/snooze`, { method: "POST", headers: legacyHeaders, body: JSON.stringify({ until: new Date(now + HOUR).toISOString() }) }))).status).toBe(401);

      // Eligible ask snoozes cleanly with 200.
      const until = new Date(now + 2 * HOUR).toISOString();
      const snoozeOk = await signedReq(`/v1/bots/main/requests/${ASK_ID}/snooze`, { until });
      expect(snoozeOk.status).toBe(200);
      expect(await snoozeOk.json()).toMatchObject({ id: ASK_ID, state: "pending", snoozedUntil: until });

      // Secret request and secret_call action are hard-blocked with 400 snooze_blocked.
      const secretBlocked = await signedReq(`/v1/bots/main/requests/${SECRET_ID}/snooze`, { until });
      expect(secretBlocked.status).toBe(400);
      expect(await secretBlocked.json()).toEqual({ error: "snooze_blocked", reason: "secret_request" });

      const actionBlocked = await signedReq(`/v1/bots/main/requests/${SECRET_CALL_ID}/snooze`, { until });
      expect(actionBlocked.status).toBe(400);
      expect(await actionBlocked.json()).toEqual({ error: "snooze_blocked", reason: "secret_call" });

      // Comment succeeds on both ask and secret_call while keeping state === "pending".
      const commentAsk = await signedReq(`/v1/bots/main/requests/${ASK_ID}/comment`, { text: "Need Q4 numbers first." });
      expect(commentAsk.status).toBe(200);
      expect(await commentAsk.json()).toMatchObject({
        request: { id: ASK_ID, state: "pending" },
        comment: { author: "owner", text: "Need Q4 numbers first." },
      });

      const commentAction = await signedReq(`/v1/bots/main/requests/${SECRET_CALL_ID}/comment`, { text: "Double-check path." });
      expect(commentAction.status).toBe(200);
      expect(await commentAction.json()).toMatchObject({
        request: { id: SECRET_CALL_ID, state: "pending" },
        comment: { author: "owner", text: "Double-check path." },
      });

      // Comment containing raw secret returns 400 secret_blocked.
      const secretComment = await signedReq(`/v1/bots/main/requests/${ASK_ID}/comment`, { text: `Token ${FAKE_API_KEY}` });
      expect(secretComment.status).toBe(400);
      expect(await secretComment.json()).toEqual({ error: "secret_blocked" });
    } finally {
      await bots.stopAll();
    }
  });
});
