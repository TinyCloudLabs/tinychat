import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { actionBinding, type ActionPayload } from "../actions";
import { AskStore, EXPIRY_MS, type NewAsk, parseAnswerInput } from "../asks";
import { Bot, BotManager, RunningLimit, type Sandbox, type SandboxLauncher, type TurnSink } from "../bot";
import { botLayout } from "../layout";
import { OwnerManifests } from "../manifest";
import { botIdFor } from "../owner";
import type { Frame } from "../rpc";
import { createApp, INTERNAL_SYSTEM_OWNER, TCAP_CAPABILITIES_PATH } from "../server";
import { signedCallHeader } from "../signed-call";
import {
  BOT_STATE_PREFIX,
  botStateKey,
  botStatePrefixFor,
  canonicalJson,
  canSnoozeCard,
  checkSnoozeCard,
  computeActionTermsOf,
  computeAskTermsOf,
  defaultRuntimeDescriptor,
  hasRawSecret,
  isOwnerOnlyStateFile,
  isSovereignStateFile,
  isTcapCardComment,
  isTcapReportCard,
  isTcapRuntimeDescriptor,
  OWNER_ONLY_STATE_FILES,
  privacyRegimeForProvider,
  sha256CanonicalJson,
  sha256Hex,
  SOVEREIGN_STATE_FILES,
  TCAP_CARD_UNDO_SECONDS,
  TCAP_SNOOZE_DEADLINE_BUFFER_MS,
  TCAP_VERSION,
} from "../tcap/index";

const TCAP_FILES = ["index.ts", "runtime.ts", "sha256.ts", "state.ts", "terms.ts"] as const;
const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BOTS_TCAP_DIR = join(REPO_ROOT, "bots/src/tcap");
const CORE_TCAP_DIR = join(REPO_ROOT, "packages/core/src/tcap");

const T0 = Date.parse("2026-12-30T12:00:00.000Z");
const BOT_ID = "c".repeat(64);
const OWNER_ID = "a".repeat(64);
const ASK_A = "a".repeat(24);
const SECRET = "s".repeat(64);
const OWNER_DID = `did:pkh:eip155:1:0x${"11".repeat(20)}`;
const OTHER_DID = `did:pkh:eip155:1:0x${"22".repeat(20)}`;
const SIBLING_KEY = "b".repeat(32);

describe("TCAP v1 mirror parity and zero-dependency invariant", () => {
  test("bots/src/tcap/*.ts and packages/core/src/tcap/*.ts are byte-for-byte identical", () => {
    const botsFiles = readdirSync(BOTS_TCAP_DIR).sort();
    const coreFiles = readdirSync(CORE_TCAP_DIR).sort();
    expect(botsFiles).toEqual([...TCAP_FILES]);
    expect(coreFiles).toEqual([...TCAP_FILES]);

    for (const file of TCAP_FILES) {
      const botsBytes = readFileSync(join(BOTS_TCAP_DIR, file));
      const coreBytes = readFileSync(join(CORE_TCAP_DIR, file));
      expect(Buffer.compare(botsBytes, coreBytes)).toBe(0);

      // Must remain pure zero-dependency TypeScript (no node:* or external package imports).
      const source = botsBytes.toString("utf8");
      const importTargets = [...source.matchAll(/^\s*(?:import|export)\b[^"']*from\s+["']([^"']+)["']/gm)].map(m => m[1]!);
      for (const target of importTargets) {
        expect(target.startsWith("./")).toBe(true);
      }
      expect(source).not.toContain("node:");
    }
  });
});

describe("TCAP v1 SHA-256 and canonical JSON", () => {
  test("matches NIST vectors and node:crypto across empty, short, multi-block, and UTF-8 inputs", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

    const samples = [
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(64),
      "a".repeat(1000),
      "Oslo — Zürich — 東京 — 🔐",
    ];
    for (const sample of samples) {
      const expected = createHash("sha256").update(sample, "utf8").digest("hex");
      expect(sha256Hex(sample)).toBe(expected);
      expect(sha256Hex(new TextEncoder().encode(sample))).toBe(expected);
    }
  });

  test("canonicalJson sorts keys deterministically and ignores undefined properties", () => {
    const a = { z: 1, a: { d: "x", b: true, c: undefined }, m: [1, undefined, -0] };
    const b = { m: [1, null, 0], a: { b: true, d: "x" }, z: 1 };
    expect(canonicalJson(a)).toBe('{"a":{"b":true,"d":"x"},"m":[1,null,0],"z":1}');
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(sha256CanonicalJson(a)).toBe(sha256CanonicalJson(b));
  });
});

describe("TCAP v1 exact-terms digests, snooze policy, report cards, and comments", () => {
  test("computeAskTermsOf is deterministic, normalizes expiresAt, and changes on any term change", () => {
    const base = {
      id: ASK_A,
      question: "Which city should I book?",
      choices: ["Oslo", "Bergen"],
      outside: false,
      expiresAt: T0 + EXPIRY_MS,
    };
    const fromNumber = computeAskTermsOf(base);
    const fromIso = computeAskTermsOf({ ...base, expiresAt: new Date(T0 + EXPIRY_MS).toISOString() });
    expect(fromNumber).toMatch(/^[0-9a-f]{64}$/);
    expect(fromNumber).toBe(fromIso);

    // Every displayed term changes the digest, including choice ordering.
    expect(computeAskTermsOf({ ...base, id: "b".repeat(24) })).not.toBe(fromNumber);
    expect(computeAskTermsOf({ ...base, question: "Which city?" })).not.toBe(fromNumber);
    expect(computeAskTermsOf({ ...base, choices: ["Bergen", "Oslo"] })).not.toBe(fromNumber);
    expect(computeAskTermsOf({ ...base, outside: true })).not.toBe(fromNumber);
    expect(computeAskTermsOf({ ...base, expiresAt: T0 + EXPIRY_MS + 1000 })).not.toBe(fromNumber);
    // Out-of-range finite timestamps degrade cleanly without throwing RangeError.
    expect(computeAskTermsOf({ ...base, expiresAt: 1e20 })).toMatch(/^[0-9a-f]{64}$/);
    expect(computeAskTermsOf({ ...base, expiresAt: -1e20 })).toMatch(/^[0-9a-f]{64}$/);
  });

  test("computeActionTermsOf stays byte-for-byte aligned with actions.ts actionBinding", () => {
    const messageBots: ActionPayload = {
      kind: "message_bots",
      targets: ["b".repeat(32), "a".repeat(32)],
      text: "Status update by 15:00 — 東京",
    };
    expect(computeActionTermsOf(OWNER_ID, BOT_ID, messageBots)).toBe(actionBinding(OWNER_ID, BOT_ID, messageBots));

    const secretCallWithBody: ActionPayload = {
      kind: "secret_call",
      secretId: "f".repeat(24),
      secretName: "STRIPE_API_KEY",
      method: "POST",
      url: "https://api.stripe.com/v1/charges",
      host: "api.stripe.com",
      path: "/v1/charges",
      headers: [["X-Idempotency-Key", "abc"], ["Content-Type", "application/json"], ["x-idempotency-key", "aaa"]],
      body: '{"amount":500}',
    };
    expect(computeActionTermsOf(OWNER_ID, BOT_ID, secretCallWithBody)).toBe(actionBinding(OWNER_ID, BOT_ID, secretCallWithBody));

    const secretCallNoBody: ActionPayload = {
      kind: "secret_call",
      secretId: "e".repeat(24),
      secretName: "LINEAR_API_KEY",
      method: "DELETE",
      url: "https://api.linear.app/graphql",
      host: "api.linear.app",
      path: "/graphql",
      headers: [],
    };
    expect(computeActionTermsOf(OWNER_ID, BOT_ID, secretCallNoBody)).toBe(actionBinding(OWNER_ID, BOT_ID, secretCallNoBody));
  });

  test("canSnoozeCard enforces hard blocks on secrets, actions, deadlines, and imminent expiry", () => {
    expect(TCAP_CARD_UNDO_SECONDS).toBe(6);
    const farExpiry = T0 + 24 * 60 * 60_000;
    const soonExpiry = T0 + TCAP_SNOOZE_DEADLINE_BUFFER_MS; // exactly 2h -> blocked
    const justOverTwoHours = T0 + TCAP_SNOOZE_DEADLINE_BUFFER_MS + 1;

    expect(canSnoozeCard({ kind: "ask", expiresAt: farExpiry, until: T0 + 3_600_000 }, T0)).toBe(true);
    expect(canSnoozeCard({ kind: "ask", expiresAt: justOverTwoHours }, T0)).toBe(true);
    expect(canSnoozeCard({ kind: "ask", expiresAt: new Date(farExpiry).toISOString() }, T0)).toBe(true);

    expect(checkSnoozeCard({ kind: "secret", expiresAt: farExpiry }, T0)).toEqual({ allowed: false, reason: "secret_request" });
    expect(checkSnoozeCard({ kind: "action", action: "secret_call", expiresAt: farExpiry }, T0)).toEqual({ allowed: false, reason: "secret_call" });
    expect(checkSnoozeCard({ kind: "action", action: "message_bots", expiresAt: farExpiry }, T0)).toEqual({ allowed: false, reason: "permission_action" });
    expect(checkSnoozeCard({ kind: "ask", expiresAt: farExpiry, deadline: true }, T0)).toEqual({ allowed: false, reason: "explicit_deadline" });
    expect(checkSnoozeCard({ kind: "ask", expiresAt: soonExpiry }, T0)).toEqual({ allowed: false, reason: "imminent_deadline" });
    expect(checkSnoozeCard({ kind: "ask", expiresAt: farExpiry, until: T0 }, T0)).toEqual({ allowed: false, reason: "invalid_until" });
    expect(checkSnoozeCard({ kind: "ask", expiresAt: farExpiry, until: farExpiry }, T0)).toEqual({ allowed: false, reason: "invalid_until" });
  });

  test("report card and card comment validators accept clean payloads and reject invalid shapes", () => {
    expect(isTcapReportCard({ why: "Daily check", found: "3 updates", meaning: "On track", nextStep: "Review PR" })).toBe(true);
    expect(isTcapReportCard({ why: "", found: "a", meaning: "b", nextStep: "c" })).toBe(false);
    expect(isTcapReportCard({ why: "a", found: "b", meaning: "c", nextStep: "d", extra: "e" })).toBe(false);

    expect(isTcapCardComment({ id: "0123abcd", author: "owner", text: "Can you clarify option 2?", at: "2026-12-30T12:00:00.000Z" })).toBe(true);
    expect(isTcapCardComment({ id: "../bad", author: "owner", text: "hi", at: "2026-12-30T12:00:00.000Z" })).toBe(false);
    expect(isTcapCardComment({ id: "0123", author: "owner", text: " ", at: "2026-12-30T12:00:00.000Z" })).toBe(false);
  });
});

describe("TCAP v1 sovereign state constants and hasRawSecret guard", () => {
  test("prefixes, file allowlists, and owner-only files match contract", () => {
    expect(BOT_STATE_PREFIX).toBe("xyz.tinycloud.tinychat/threads/bots/state/v1/");
    expect(botStatePrefixFor(BOT_ID)).toBe(`xyz.tinycloud.tinychat/threads/bots/state/v1/${BOT_ID}/`);
    expect(botStateKey(BOT_ID, "laws.md")).toBe(`xyz.tinycloud.tinychat/threads/bots/state/v1/${BOT_ID}/laws.md`);
    expect(SOVEREIGN_STATE_FILES).toEqual(["manifest.json", "memory.md", "laws.md", "wards.json", "checkpoint.json"]);
    expect(OWNER_ONLY_STATE_FILES).toEqual(["laws.md"]);
    expect(isSovereignStateFile("memory.md")).toBe(true);
    expect(isSovereignStateFile("../escape.md")).toBe(false);
    expect(isOwnerOnlyStateFile("laws.md")).toBe(true);
    expect(isOwnerOnlyStateFile("memory.md")).toBe(false);
  });

  test("hasRawSecret rejects raw secret classes and allows ordinary notes and digests", () => {
    const blocked = [
      ["-----BEGIN ", "RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA"].join(""),
      ["-----BEGIN ", "PGP PRIVATE KEY BLOCK-----\nmQENBF"].join(""),
      ["eyJ", "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.", "eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0.", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"].join(""),
      ["key is sk", "-ant-", "api03-1234567890abcdefghijklmno"].join(""),
      ["openai sk", "-proj-", "1234567890abcdefghijklmnop"].join(""),
      ["stripe ", "sk_live_", "51H7abc1234567890abcdef1234"].join(""),
      ["stripe ", "sk_test_", "51H7abc1234567890abcdef1234"].join(""),
      ["stripe ", "rk_live_", "51H7abc1234567890abcdef1234"].join(""),
      ["stripe ", "whsec_", "1234567890abcdef123456"].join(""),
      ["github gh", "p_", "1234567890abcdefghijklmno12345"].join(""),
      ["aws AK", "IA", "IOSFODNN7EXAMPLE"].join(""),
      ["Authorization: Bear", "er abcdef1234567890abcdef1234567890"].join(""),
      ["bear", "er abcdef1234567890abcdef1234567890"].join(""),
      ["Bear", "er abcdefghijklmnopqrs="].join(""),
      ["TinyCloud-Sign", "ed eyJ2IjoxLCJkaXIiOiJ0byJ9.AbCdEfGhIjKlMnOpQrStUvWx"].join(""),
      // Production OpenKey one-tap and approval links
      ["https://openkey.so/", "a/", "0123456789abcdefghij234567#v=4&", "k=", "A".repeat(43), "&c=bafkrei", "a".repeat(52)].join(""),
      ["https://openkey.so/", "a/", "req12345678#k"].join(""),
      ["https://openkey.so/", "%61/", "req12345678"].join(""),
      ["https://openkey.so/", "approve/", "c".repeat(16)].join(""),
      ["https://openkey.so/connect?", "token", "=", "d".repeat(16)].join(""),
      ["https://openkey.so/connect?", "p", "=", "e".repeat(16)].join(""),
      // TinyCloud Share links and fragments
      ["https://tinycloud.one/s/abc123#", "tc1=", "a".repeat(24)].join(""),
      ["https://tinycloud.one/s/abc123#", "v=4&p=", "b".repeat(24)].join(""),
      ["https://tinycloud.one/s/abc123#", "v=4&c=abc&k=", "c".repeat(24)].join(""),
      ["https://tinycloud.one/s/abc123#", "k=", "d".repeat(24), "&v=4"].join(""),
      ["https://share.tinycloud.one/s/abc123#", "e".repeat(24)].join(""),
      ["https://share.tinycloud.xyz/s/12345#", "a".repeat(24)].join(""),
      ["https://example.com/file#", "key", "=", "b".repeat(24)].join(""),
      `private_key=0x${"a1".repeat(32)}`,
      ["postgres://", "admin", ":", "placeholderpass", "@db.example.com:5432/prod"].join(""),
    ];
    for (const sample of blocked) {
      expect(hasRawSecret(sample)).toBe(true);
    }

    const allowed = [
      "",
      "Owner prefers morning briefings before 08:30 Europe/Oslo.",
      "Use OPENAI_API_KEY via call_with_secret when summarizing notes.",
      `SHA-256 digest: ${"ab".repeat(32)}`,
      "UUID: 550e8400-e29b-41d4-a716-446655440000",
      "Docs at https://openkey.so, https://openkey.so/delegate, https://openkey.so/device, and https://example.com/guide#overview",
    ];
    for (const sample of allowed) {
      expect(hasRawSecret(sample)).toBe(false);
    }
  });

  test("hasRawSecret runs in linear time (< 50 ms) on 64 KiB adversarial URL inputs", () => {
    const adversarial = [
      "https://openkey.so/?".repeat(3_200),
      "https://openkey.so/" + "?".repeat(64_000),
      "https://openkey.so/" + "?".repeat(64_000) + "a",
      "https://" + "share.tinycloud.xyz".repeat(3_300),
    ];
    for (const input of adversarial) {
      const started = performance.now();
      expect(hasRawSecret(input)).toBe(false);
      expect(performance.now() - started).toBeLessThan(50);
    }
  });
});

describe("AskStore exact-terms enforcement", () => {
  let root: string;
  let clock: number;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tcap-asks-"));
    clock = T0;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const store = () => new AskStore(botLayout(BOT_ID, { dataRoot: join(root, "data"), runRoot: join(root, "run"), egressRoot: join(root, "egress") }), () => clock);
  const newAsk = (id = ASK_A, over: Partial<NewAsk> = {}): NewAsk => ({
    id,
    question: "Book Oslo or Bergen?",
    choices: ["Oslo", "Bergen"],
    askedAt: clock,
    outside: false,
    ...over,
  });

  test("parseAnswerInput accepts optional valid 64-hex termsOf and rejects malformed termsOf", () => {
    const valid = "a".repeat(64);
    expect(parseAnswerInput({ decision: "answer", answer: "Oslo", termsOf: valid })).toEqual({ decision: "answer", answer: "Oslo", termsOf: valid });
    expect(parseAnswerInput({ decision: "answer", choice: 0, termsOf: valid })).toEqual({ decision: "answer", choice: 0, termsOf: valid });
    expect(parseAnswerInput({ decision: "decline", termsOf: valid })).toEqual({ decision: "decline", termsOf: valid });

    for (const bad of [
      { decision: "answer", answer: "Oslo", termsOf: "short" },
      { decision: "answer", answer: "Oslo", termsOf: "A".repeat(64) },
      { decision: "answer", answer: "Oslo", termsOf: 123 },
      { decision: "decline", termsOf: "not-hex" },
      { decision: "stop", termsOf: valid },
      { decision: "retry", termsOf: valid },
    ]) {
      expect(parseAnswerInput(bad)).toBeUndefined();
    }
  });

  test("stale termsOf returns terms_changed without mutating state; matching termsOf succeeds", () => {
    store().ingest([newAsk()]);
    const [pending] = store().list();
    expect(pending?.kind).toBe("ask");
    if (pending?.kind !== "ask") throw new Error("expected ask");
    expect(pending.termsOf).toBe(computeAskTermsOf({
      id: ASK_A,
      question: "Book Oslo or Bergen?",
      choices: ["Oslo", "Bergen"],
      outside: false,
      expiresAt: clock + EXPIRY_MS,
    }));

    const stale = "0".repeat(64);
    expect(store().answer(ASK_A, { decision: "answer", choice: 0, termsOf: stale })).toEqual({ ok: false, error: "terms_changed" });
    expect(store().answer(ASK_A, { decision: "decline", termsOf: stale })).toEqual({ ok: false, error: "terms_changed" });
    // Still pending and untouched.
    expect(store().list()[0]).toMatchObject({ id: ASK_A, state: "pending", termsOf: pending.termsOf });

    const answered = store().answer(ASK_A, { decision: "answer", choice: 1, termsOf: pending.termsOf });
    expect(answered).toMatchObject({ ok: true, request: { id: ASK_A, state: "answered", answer: "Bergen", undelivered: true } });
    // Resolved question no longer carries termsOf.
    if (answered.ok && answered.request.kind === "ask") expect(answered.request.termsOf).toBeUndefined();
  });
});

describe("server signed GET /v1/tcap/capabilities, 409 terms_changed, and stateHandler seam", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tcap-server-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("GET /v1/tcap/capabilities requires signed auth, returns exact descriptor, and blocks replays/legacy auth", async () => {
    const descriptor = defaultRuntimeDescriptor("private", {
      runtime: "phala-tdx",
      teeHost: true,
      privacyRegime: privacyRegimeForProvider("tinycloud-hosted"),
    });
    const app = createApp({
      secret: SECRET,
      accounts: new Set([OWNER_DID.slice(-42)]),
      acceptLegacyOwnerHeader: true,
      runtimeDescriptor: descriptor,
      bots: { forOwner: () => ({ send: async () => {}, list: async () => [] }) },
    });

    // Non-GET -> 405
    expect((await app(new Request(`http://bots${TCAP_CAPABILITIES_PATH}`, { method: "POST" }))).status).toBe(405);
    // Unsigned or legacy bearer -> 401
    expect((await app(new Request(`http://bots${TCAP_CAPABILITIES_PATH}`))).status).toBe(401);
    expect((await app(new Request(`http://bots${TCAP_CAPABILITIES_PATH}`, {
      headers: { authorization: `Bearer ${SECRET}`, "x-tinycloud-owner": OWNER_DID },
    }))).status).toBe(401);

    // Unlisted owner -> 401
    const otherAuth = signedCallHeader(SECRET, {
      direction: "to-service", environment: "private", owner: OTHER_DID, bot: "main", method: "GET", path: TCAP_CAPABILITIES_PATH,
    });
    expect((await app(new Request(`http://bots${TCAP_CAPABILITIES_PATH}`, { headers: { authorization: otherAuth } }))).status).toBe(401);

    // Wrong environment -> 401
    const wrongEnvAuth = signedCallHeader(SECRET, {
      direction: "to-service", environment: "regular", owner: INTERNAL_SYSTEM_OWNER, bot: "main", method: "GET", path: TCAP_CAPABILITIES_PATH,
    });
    expect((await app(new Request(`http://bots${TCAP_CAPABILITIES_PATH}`, { headers: { authorization: wrongEnvAuth } }))).status).toBe(401);

    // Valid system-signed call -> 200 with exact descriptor
    const sysAuth = signedCallHeader(SECRET, {
      direction: "to-service", environment: "private", owner: INTERNAL_SYSTEM_OWNER, bot: "main", method: "GET", path: TCAP_CAPABILITIES_PATH,
    });
    const res = await app(new Request(`http://bots${TCAP_CAPABILITIES_PATH}`, { headers: { authorization: sysAuth } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const payload = await res.json();
    expect(isTcapRuntimeDescriptor(payload)).toBe(true);
    expect(payload).toEqual({
      tcapVersion: TCAP_VERSION,
      runtime: "phala-tdx",
      environment: "private",
      teeHost: true,
      privacyRegime: "tee",
      capabilities: {
        exactTerms: true,
        sovereignState: false,
        cardInvariants: true,
        reportCards: false,
        backgroundWakes: true,
      },
    });

    // Private runtime with feedTasksControlSocket advertises reportCards: true.
    const privateFeedApp = createApp({
      secret: SECRET,
      accounts: new Set([OWNER_DID.slice(-42)]),
      feedTasksControlSocket: "/tmp/unused-control.sock",
      bots: { forOwner: () => ({ send: async () => {}, list: async () => [] }) },
    });
    const feedCapAuth = signedCallHeader(SECRET, {
      direction: "to-service", environment: "private", owner: INTERNAL_SYSTEM_OWNER, bot: "main", method: "GET", path: TCAP_CAPABILITIES_PATH,
    });
    const feedCap = await (await privateFeedApp(new Request(`http://bots${TCAP_CAPABILITIES_PATH}`, { headers: { authorization: feedCapAuth } }))).json() as { capabilities: { cardInvariants: boolean; reportCards: boolean } };
    expect(feedCap.capabilities.cardInvariants).toBe(true);
    expect(feedCap.capabilities.reportCards).toBe(true);

    // Replay rejected -> 401
    expect((await app(new Request(`http://bots${TCAP_CAPABILITIES_PATH}`, { headers: { authorization: sysAuth } }))).status).toBe(401);

    // Allowed owner call also succeeds
    const ownerAuth = signedCallHeader(SECRET, {
      direction: "to-service", environment: "private", owner: OWNER_DID, bot: "main", method: "GET", path: TCAP_CAPABILITIES_PATH,
    });
    expect((await app(new Request(`http://bots${TCAP_CAPABILITIES_PATH}`, { headers: { authorization: ownerAuth } }))).status).toBe(200);
  });

  test("POST /v1/bots/main/requests/:id/answer maps terms_changed to HTTP 409", async () => {
    const roots = { dataRoot: join(root, "data"), runRoot: join(root, "run"), egressRoot: join(root, "egress") };
    const launcher: SandboxLauncher = { hasState: () => false, leftover: () => false, launch: async () => { throw new Error("unused"); } };
    const bots = new BotManager(launcher, roots, { idleMs: 60_000, turnTimeoutMs: 5_000, maxTurnBytes: 4096 }, 1);
    const app = createApp({ secret: SECRET, accounts: "*", bots });

    const store = new AskStore(botLayout(botIdFor(OWNER_DID), roots));
    store.ingest([{ id: ASK_A, question: "Proceed?", choices: ["Yes", "No"], askedAt: Date.now(), outside: false }]);

    const signedReq = (method: string, path: string, bodyObj?: unknown) => {
      const body = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);
      const authorization = signedCallHeader(SECRET, {
        direction: "to-service", environment: "private", owner: OWNER_DID, bot: "main", method, path, body,
      });
      return app(new Request(`http://bots${path}`, {
        method,
        headers: { authorization, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body } : {}),
      }));
    };

    const listed = await (await signedReq("GET", "/v1/bots/main/requests")).json() as { requests: Array<{ id: string; termsOf?: string }> };
    const termsOf = listed.requests[0]?.termsOf;
    expect(termsOf).toMatch(/^[0-9a-f]{64}$/);

    // Stale digest -> 409 terms_changed
    const staleRes = await signedReq("POST", `/v1/bots/main/requests/${ASK_A}/answer`, { decision: "answer", choice: 0, termsOf: "0".repeat(64) });
    expect(staleRes.status).toBe(409);
    expect(await staleRes.json()).toEqual({ error: "terms_changed" });

    // Matching digest -> 200 answered
    const okRes = await signedReq("POST", `/v1/bots/main/requests/${ASK_A}/answer`, { decision: "answer", choice: 0, termsOf });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({ id: ASK_A, state: "answered", answer: "Yes" });
  });

  test("AppOptions.stateHandler delegates signed /v1/bots/:key/state* and returns 404 when unconfigured", async () => {
    const manifest = new OwnerManifests(join(root, "owners"));
    manifest.announce(OWNER_DID, SIBLING_KEY, "active", 1);
    const dummyBots = {
      forOwner: () => ({ send: async () => {}, list: async () => [] }),
      forBot: () => ({ send: async () => {}, list: async () => [] }),
    };

    const withoutHandler = createApp({ secret: SECRET, accounts: "*", bots: dummyBots, manifest });
    const reqWithout = (path: string) => new Request(`http://bots${path}`, {
      headers: {
        authorization: signedCallHeader(SECRET, {
          direction: "to-service", environment: "private", owner: OWNER_DID, bot: "main", method: "GET", path,
        }),
      },
    });
    expect((await withoutHandler(reqWithout("/v1/bots/main/state"))).status).toBe(404);

    const seen: Array<{ owner: string; key: string; subpath: string; method: string }> = [];
    const withHandler = createApp({
      secret: SECRET,
      accounts: "*",
      acceptLegacyOwnerHeader: true,
      bots: dummyBots,
      manifest,
      // Even with an explicit runtimeDescriptor, mounting stateHandler syncs capabilities.sovereignState to true.
      runtimeDescriptor: defaultRuntimeDescriptor("private", { runtime: "phala-tdx", teeHost: true }),
      stateHandler: ({ req, owner, key, subpath }) => {
        seen.push({ owner, key, subpath, method: req.method });
        return Response.json({ ok: true, key, subpath });
      },
    });

    // Legacy header is refused on /state routes even when acceptLegacyOwnerHeader is true.
    expect((await withHandler(new Request("http://bots/v1/bots/main/state", {
      headers: { authorization: `Bearer ${SECRET}`, "x-tinycloud-owner": OWNER_DID },
    }))).status).toBe(401);

    // Capabilities advertises sovereignState: true automatically when stateHandler is mounted.
    const capRes = await withHandler(new Request(`http://bots${TCAP_CAPABILITIES_PATH}`, {
      headers: {
        authorization: signedCallHeader(SECRET, {
          direction: "to-service", environment: "private", owner: INTERNAL_SYSTEM_OWNER, bot: "main", method: "GET", path: TCAP_CAPABILITIES_PATH,
        }),
      },
    }));
    expect((await capRes.json() as { capabilities: { sovereignState: boolean } }).capabilities.sovereignState).toBe(true);

    for (const [method, bot, path] of [
      ["GET", "main", "/v1/bots/main/state"],
      ["GET", "main", "/v1/bots/main/state/pending"],
      ["PUT", SIBLING_KEY, `/v1/bots/${SIBLING_KEY}/state/laws`],
    ] as const) {
      const auth = signedCallHeader(SECRET, {
        direction: "to-service", environment: "private", owner: OWNER_DID, bot, method, path,
      });
      const r = await withHandler(new Request(`http://bots${path}`, { method, headers: { authorization: auth } }));
      expect(r.status).toBe(200);
    }
    expect(seen).toEqual([
      { owner: OWNER_DID, key: "main", subpath: "", method: "GET" },
      { owner: OWNER_DID, key: "main", subpath: "/pending", method: "GET" },
      { owner: OWNER_DID, key: SIBLING_KEY, subpath: "/laws", method: "PUT" },
    ]);
  });
});

describe("Bot disjoint extension seams (stateHook and idleOverrideMs)", () => {
  class MiniSandbox implements Sandbox {
    readonly prompts: string[] = [];
    readonly #listeners = new Set<(frame: Frame) => void>();
    readonly #exit = Promise.withResolvers<void>();
    readonly exited = this.#exit.promise;
    readonly #onSnapshot?: () => void;
    readonly #settleImmediate: boolean;
    stopped = false;
    #seq = 0;

    constructor(opts: { settleImmediate?: boolean; onSnapshot?: () => void } = {}) {
      this.#settleImmediate = opts.settleImmediate ?? true;
      this.#onSnapshot = opts.onSnapshot;
    }

    nextId() { return `id-${++this.#seq}`; }
    async request(cmd: Record<string, unknown>) {
      if (cmd.type === "prompt") {
        this.prompts.push(String(cmd.message));
        queueMicrotask(() => {
          for (const listener of this.#listeners) {
            listener({ type: "prompt_result", id: cmd.id, status: "completed", sessionSettled: this.#settleImmediate });
          }
        });
      }
      return { agentInvoked: true };
    }
    emit(frame: Frame) {
      for (const listener of this.#listeners) listener(frame);
    }
    onFrame(listener: (frame: Frame) => void) {
      this.#listeners.add(listener);
      return () => this.#listeners.delete(listener);
    }
    async refreshEgress() {}
    async snapshot() { this.#onSnapshot?.(); }
    async stop() { this.stopped = true; this.#exit.resolve(); }
  }

  test("invokes onLaunchHydrate with owner, snapshots before afterTurnSettled, and stops immediately when idleOverrideMs is 0", async () => {
    const events: string[] = [];
    const hydratedOwners: Array<string | undefined> = [];
    const sandbox = new MiniSandbox({ onSnapshot: () => events.push("snapshot") });
    const launcher: SandboxLauncher = {
      hasState: () => false,
      leftover: () => false,
      launch: async () => {
        events.push("launch");
        return sandbox;
      },
    };
    const bot = new Bot(
      botLayout(BOT_ID, { dataRoot: "/d", runRoot: "/r", egressRoot: "/e" }),
      launcher,
      {
        idleMs: 600_000,
        turnTimeoutMs: 5_000,
        maxTurnBytes: 4096,
        stateHook: {
          onLaunchHydrate: async (_layout, owner) => {
            hydratedOwners.push(owner);
            events.push("hydrate");
          },
          beforeTurnPrompt: async (ctx, prompt) => {
            events.push(`before:${ctx.mode}`);
            return `<sovereign_state/>\n${prompt}`;
          },
          afterTurnSettled: async ctx => { events.push(`after:${ctx.mode}`); },
        },
      },
      new RunningLimit(1),
    );

    const sink: TurnSink = { status() {}, delta() {}, done() {}, error() {} };
    await bot.send("check status", sink, OWNER_DID, undefined, "owner", undefined, false, undefined, {
      idleOverrideMs: 0,
      turnMode: "background",
    });
    await sandbox.exited;

    expect(sandbox.prompts).toEqual(["<sovereign_state/>\ncheck status"]);
    expect(sandbox.stopped).toBe(true);
    expect(hydratedOwners).toEqual([OWNER_DID]);
    expect(events).toEqual(["hydrate", "launch", "before:background", "snapshot", "after:background"]);
  });

  test("threads owner DID into onLaunchHydrate for sibling bots and snapshots before deferred session_settled hook", async () => {
    const events: string[] = [];
    const hydratedOwners: Array<{ botKey?: string; owner?: string }> = [];
    const settledDone = Promise.withResolvers<void>();
    const sandbox = new MiniSandbox({ settleImmediate: false, onSnapshot: () => events.push("snapshot") });
    const launcher: SandboxLauncher = {
      hasState: () => false,
      leftover: () => false,
      launch: async () => {
        events.push("launch");
        return sandbox;
      },
    };
    const manager = new BotManager(
      launcher,
      { dataRoot: "/d", runRoot: "/r", egressRoot: "/e" },
      {
        idleMs: 600_000,
        turnTimeoutMs: 5_000,
        maxTurnBytes: 4096,
        stateHook: {
          onLaunchHydrate: async (layout, owner) => {
            hydratedOwners.push({ botKey: layout.botKey, owner });
            events.push("hydrate");
          },
          beforeTurnPrompt: async (ctx, prompt) => {
            events.push(`before:${ctx.owner}`);
            return prompt;
          },
          afterTurnSettled: async ctx => {
            events.push(`after:${ctx.owner}`);
            settledDone.resolve();
          },
        },
      },
      1,
    );
    try {
      const sibling = manager.forBot(OWNER_DID, SIBLING_KEY);
      const sink: TurnSink = { status() {}, delta() {}, done() {}, error() {} };
      await sibling.send("sibling task", sink, OWNER_DID);
      expect(events).toEqual(["hydrate", "launch", `before:${OWNER_DID}`]);

      sandbox.emit({ type: "session_settled" });
      await settledDone.promise;
      expect(hydratedOwners).toEqual([{ botKey: SIBLING_KEY, owner: OWNER_DID }]);
      expect(events).toEqual(["hydrate", "launch", `before:${OWNER_DID}`, "snapshot", `after:${OWNER_DID}`]);
    } finally {
      await manager.stopAll();
    }
  });
});
