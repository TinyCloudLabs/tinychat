import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { createCsrfMiddleware, issueSessionToken } from "@tinyboilerplate/server";
import { CONNECTOR_SCHEMA } from "../../../packages/core/src/connector-meeting.js";
import { createApiBodyParser } from "../body-parsing.js";
import { BotsRegistry } from "../bots-registry.js";
import { createBotsServiceGuardRouter } from "../bots-service-routes.js";
import { signedCallHeader, verifyCall, NonceGuard } from "../bots-signed-call.js";
import { createAuthMiddleware } from "../middleware/auth.js";
import { createBotsRouter, BotsCallGate, type BotsConfig } from "../routes/bots.js";
import { createSiblingMeetingRouter, createSiblingMeetingInternalRouter, meetingAuthority } from "../routes/sibling-meeting-reads.js";
import { createTrustBotReadsInternalRouter, TRUSTBOT_READS_INTERNAL_PREFIX } from "../routes/trustbot-reads.js";
import type { ReadAudit, ReadAuditAttempt } from "../trustbot-reads/audit.js";
import { ReadGrantRefused, type TrustBotReadGrants } from "../trustbot-reads/grants.js";
import { fakeRegistryStore } from "./helpers/fake-registry-store.js";
import { MeetingDesk } from "../../../bots/src/meeting-reads";
import { botIdFor } from "../../../bots/src/owner";

const address = "0x" + "a".repeat(40);
const stranger = "0x" + "b".repeat(40);
const did = (who: string) => "did:pkh:eip155:1:" + who;
const sessionKey = "0x" + "03".repeat(32);
const callSecret = "c".repeat(64);
const first = "1".repeat(32);
const second = "2".repeat(32);
const conversation = "3".repeat(32);
const find = "tinycloud_find_meetings";
const read = "tinycloud_read_meeting";
const headers = { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" };
const stop: (() => void)[] = [];
afterEach(() => { while (stop.length) stop.pop()!(); });

async function fixture(saveFirst = false) {
  const kv = fakeRegistryStore();
  let next = 0;
  const registry = new BotsRegistry(kv, { newKey: () => String(++next).repeat(32) });
  for (const name of ["First", "Second"]) await registry.create(address, {
    name, shape: "pebble", colour: "slate", ...(name === "First" && saveFirst ? { archiveHistory: true } : {}),
  }, 3);
  const state = {
    area: "on" as "on" | "off" | "ended", standing: false, disabled: false, down: false, erasing: false,
    auditError: "" as "" | "begin" | "settle", duringRead: undefined as (() => Promise<void>) | undefined,
    duringSettle: undefined as (() => Promise<void>) | undefined,
    reads: 0, activations: 0, attempts: [] as ReadAuditAttempt[], outcomes: [] as string[],
    turns: [] as { bot?: string; body: Record<string, unknown> }[],
  };
  const db = new Database(":memory:");
  for (const { sql } of CONNECTOR_SCHEMA) db.run(sql);
  db.run("INSERT INTO connector_meeting (id,source,source_id,title,started_at,participants,summary_overview,metadata,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    ["test-meeting", "fireflies", "test-call", "Synthetic planning", "2026-02-01T10:00:00Z", "[]", "Synthetic action", "{}", "2026-02-01", "2026-02-01"]);
  const grants = {
    async status() {
      if (state.down) throw new Error("unavailable");
      return { areas: { meetings: state.area }, disabledAreas: state.disabled ? ["meetings"] : [] };
    },
    async access(who: string, area: string) {
      if (who !== address || area !== "meetings") throw new Error("unexpected access");
      state.activations++;
      if (!state.standing && state.area !== "on") throw new ReadGrantRefused(state.area);
      return {
        sql: { db: () => ({ query: async (sql: string, params: string[]) => {
          state.reads++;
          const hook = state.duringRead;
          state.duringRead = undefined;
          await hook?.();
          return { ok: true, data: { rows: db.query(sql).values(...params) } };
        } }) },
        kv: { get: async () => ({ ok: false, error: { code: "KV_NOT_FOUND" } }) },
      };
    },
    forgetActivation() {},
  } as unknown as TrustBotReadGrants;
  const audit = {
    async begin(attempt) {
      if (state.auditError === "begin") throw new Error("unavailable");
      state.attempts.push(attempt);
      return "attempt";
    },
    async settle(_id, outcome) {
      await state.duringSettle?.();
      if (state.auditError === "settle") throw new Error("unavailable");
      state.outcomes.push(outcome);
    },
    async summary() { throw new Error("unexpected"); },
  } satisfies ReadAudit;
  const config: BotsConfig = {
    serviceSecret: "s".repeat(64), serviceUrl: "http://bots.test", postTimeoutMs: 2000, accountAllowed: () => true,
    callGate: new BotsCallGate({ pending: () => state.erasing, erasedSince: () => false }),
    fetchImpl: (async (input, init) => {
      const body = String(init!.body);
      const signature = new Headers(init!.headers).get("authorization");
      const claims = verifyCall(signature, { method: "POST", path: new URL(String(input)).pathname, body },
        { secret: config.serviceSecret, direction: "to-service", environment: "private", nonces: new NonceGuard() });
      state.turns.push({ bot: claims?.bot, body: JSON.parse(body) });
      return new Response('data: {"type":"done"}\n\n', { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch,
  };
  const auth = createAuthMiddleware(sessionKey);
  const options = { config, registry, grants, audit, auth, callSecret };
  const app = express();
  app.use(createBotsServiceGuardRouter());
  app.use(createApiBodyParser());
  app.use(createCsrfMiddleware());
  app.use(TRUSTBOT_READS_INTERNAL_PREFIX, createTrustBotReadsInternalRouter(options));
  app.use("/api/bots", createSiblingMeetingRouter(options));
  app.use("/api/internal/bots", createSiblingMeetingInternalRouter(options));
  app.use("/api/bots", createBotsRouter({
    config, authMiddleware: auth, registry, meetingsAvailable: async who => await meetingAuthority(grants, who) === "on",
  }));
  const server = app.listen(0, "127.0.0.1");
  stop.push(() => { server.close(); db.close(); });
  await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const session = async (path: string, method: string, input?: unknown, who = address) => {
    const authorization = "Bearer " + (await issueSessionToken(who, sessionKey)).token;
    return fetch(base + "/api/bots/" + path, { method, headers: { ...headers, authorization }, body: JSON.stringify(input) });
  };
  const set = (key = first, allowed = true, expectedRevision = 0, who = address) =>
    session(key + "/reads/meetings", "PUT", { allowed, expectedRevision }, who);
  const get = (key = first, who = address) => session(key + "/reads/meetings", "GET", undefined, who);
  async function enable(key = first, revision = 0) {
    const response = await set(key, true, revision);
    expect(response.status).toBe(200);
    const saved = await response.json() as { revision: number };
    expect(saved).toMatchObject({ allowed: true, effective: "on" });
    expect(saved.revision).toBeGreaterThan(revision);
    return saved.revision;
  }
  const signed = (revision: number, opts: {
    key?: string; tool?: string; signer?: string; who?: string; chat?: string; args?: unknown; extra?: object; tamper?: boolean;
  } = {}) => {
    const key = opts.key ?? first;
    const path = "/api/internal/bots/" + key + "/reads/" + (opts.tool ?? find);
    const body = JSON.stringify({ revision, conversation: opts.chat ?? conversation, args: opts.args ?? {}, ...opts.extra });
    const authorization = signedCallHeader(callSecret, {
      direction: "to-backend", environment: "private", owner: did(opts.who ?? address), bot: opts.signer ?? key, method: "POST", path, body,
    });
    return () => fetch(base + path, { method: "POST", headers: { ...headers, authorization }, body: opts.tamper ? body + " " : body });
  };
  const message = async (key: string) => {
    const response = await session(key + "/messages", "POST", { text: "Synthetic request", meetingReadRevision: 999 });
    await response.text();
    return state.turns.at(-1)!;
  };
  return { base, state, registry, kv, get, set, enable, session, signed, message };
}

test("new bots are off, a switch is conditional and local to one bot and the authenticated owner", async () => {
  const { get, set, session, enable, base, state, registry } = await fixture();
  expect(await (await get()).json()).toEqual({ allowed: false, effective: "off", revision: 0 });
  expect((await fetch(base + "/api/bots/" + first + "/reads/meetings")).status).toBe(401);
  expect((await get("main")).status).toBe(404);
  expect((await set(first, true, 0, stranger)).status).toBe(404);
  expect((await session(first + "/reads/meetings", "PUT", { allowed: true, expectedRevision: 0, owner: address })).status).toBe(400);
  expect((await session(first + "/reads/meetings", "PUT", { enabled: true })).status).toBe(400);
  expect(state.activations).toBe(0);
  const revision = await enable();
  expect((await set(first, false, 0)).status).toBe(409);
  expect(await (await get(second)).json()).toEqual({ allowed: false, effective: "off", revision: 0 });
  await registry.update(address, first, { name: "Renamed" });
  expect(await (await get()).json()).toEqual({ allowed: true, effective: "on", revision });
  expect(state.reads).toBe(0);
});

test("explicit off wins over standing access, new grants require authority, and disabling works offline", async () => {
  const { state, get, set, enable, signed } = await fixture();
  state.area = "off";
  state.standing = true;
  expect(await (await set()).json()).toEqual({ error: "meetings_off" });
  state.area = "ended";
  state.standing = false;
  expect(await (await set()).json()).toEqual({ error: "meetings_ended" });
  state.down = true;
  expect(await (await set()).json()).toEqual({ error: "meetings_unavailable" });
  state.down = false;
  state.standing = true;
  const revision = await enable();
  state.disabled = true;
  expect(await (await signed(revision)()).json()).toEqual({ ok: false, error: "off" });
  expect(await (await get()).json()).toEqual({ allowed: true, effective: "off", revision });
  state.down = true;
  const off = await (await set(first, false, revision)).json() as { revision: number };
  expect(off).toMatchObject({ allowed: false, effective: "off" });
  expect(off.revision).toBeGreaterThan(revision);
  state.down = false;
  state.disabled = false;
  expect(await (await signed(revision)()).json()).toEqual({ ok: false, error: "off" });
  expect(state.reads).toBe(0);
});

test("only the owner's signed private turn carries an effective permission, never a browser-provided revision", async () => {
  const { state, enable, message } = await fixture();
  expect((await message(first)).body.meetingReadRevision).toBeUndefined();
  const revision = await enable();
  expect(await message(first)).toMatchObject({ bot: first, body: { meetingReadRevision: revision } });
  expect((await message(second)).body.meetingReadRevision).toBeUndefined();
  expect((await message("main")).body.meetingReadRevision).toBeUndefined();
  state.area = "off";
  expect((await message(first)).body.meetingReadRevision).toBeUndefined();
  state.down = true;
  expect((await message(first)).body.meetingReadRevision).toBeUndefined();
});

test("the gateway cannot cross owners, bots, tools or revisions, replay a request, or add fields", async () => {
  const { state, enable, signed, kv } = await fixture();
  const revision = await enable();
  for (const tool of ["read_status", "list_feed_cards", "read_telegram_chat", "read_vault_file", "web_search", find + "?extra=1"]) {
    expect((await signed(revision, { tool })()).status).toBe(403);
  }
  for (const signer of ["main", second]) expect((await signed(revision, { signer })()).status).toBe(401);
  expect((await signed(revision, { key: "main", signer: first })()).status).toBe(401);
  expect((await signed(revision, { tamper: true })()).status).toBe(401);
  expect((await signed(revision, { extra: { owner: did(address) } })()).status).toBe(400);
  expect((await signed(revision, { chat: "" })()).status).toBe(400);
  for (const request of [signed(revision + 1), signed(revision, { key: second }), signed(revision, { who: stranger })]) {
    expect(await (await request()).json()).toEqual({ ok: false, error: "off" });
  }
  expect(state.reads).toBe(0);
  expect(kv.rows.size).toBe(1);
  const once = signed(revision);
  expect(await (await once()).json()).toMatchObject({ ok: true });
  expect((await once()).status).toBe(401);
  expect(state.reads).toBeGreaterThan(0);
  expect(state.attempts.at(-1)).toEqual({ owner: did(address), bot: first, area: "meetings", tool: find, at: expect.any(String) });
  expect(state.outcomes.at(-1)).toBe("ok");
});

test("the real gateway's signed sibling turn receives evidence, then a revocation stops that same turn", async () => {
  const { base, state, enable, set, message } = await fixture();
  const revision = await enable();
  const { body } = await message(first);
  const scope = { owner: did(address), key: first, revision: body.meetingReadRevision as number, conversation, nonce: "a".repeat(64) };
  const id = botIdFor(scope.owner, first);
  const marks: Record<string, string> = {};
  const desk = new MeetingDesk({
    backendOrigin: base, backendCallSecret: callSecret,
    store: { load: () => ({}), save: value => { Object.assign(marks, value); } },
  });
  desk.push(id, { areas: [], conversation });
  const ask = () => desk.siblingMeeting(id, find, {}, scope, () => true);
  expect((await ask()).content[0]?.text).toContain("Synthetic planning");
  expect(marks[id]).toBe(conversation);
  const reads = state.reads;
  expect((await set(first, false, revision)).status).toBe(200);
  expect((await ask()).isError).toBe(true);
  expect(state.reads).toBe(reads);
});

test("a revocation racing the final audit write still withholds the result", async () => {
  const { state, enable, set, signed } = await fixture();
  const revision = await enable();
  state.duringSettle = async () => { await set(first, false, revision); };
  expect(await (await signed(revision)()).json()).toEqual({ ok: false, error: "off" });
});

test("owner authority is checked again after retrieval and expiration does not re-enable a bot", async () => {
  const { state, enable, signed, get } = await fixture();
  const revision = await enable();
  state.duringRead = async () => { state.area = "ended"; };
  expect(await (await signed(revision)()).json()).toEqual({ ok: false, error: "ended" });
  expect(await (await get()).json()).toEqual({ allowed: true, effective: "ended", revision });
  const reads = state.reads;
  expect(await (await signed(revision)()).json()).toEqual({ ok: false, error: "ended" });
  expect(state.reads).toBe(reads);
});

test("a stale enable cannot resurrect a stop committed while the registry write was pending", async () => {
  const { enable, set, get, kv, registry } = await fixture();
  kv.beforePut = async () => {
    const saved = await registry.setMeetingReads(address, first, true, 0);
    if (typeof saved === "string") throw new Error("failed fixture setup");
    await registry.setMeetingReads(address, first, false, saved.revision);
  };
  expect(await (await set()).json()).toEqual({ error: "conflict" });
  const saved = await (await get()).json() as { allowed: boolean; revision: number };
  expect(saved.allowed).toBeFalse();
  expect(await enable(first, saved.revision)).toBeGreaterThan(saved.revision);
});

test("a selected meeting is private to one bot, conversation and grant revision", async () => {
  const { enable, set, signed } = await fixture();
  const revision = await enable();
  const other = await enable(second);
  const found = await (await signed(revision, { args: { selectFirst: true } })()).json();
  expect(found).toMatchObject({ ok: true, text: expect.stringContaining("Synthetic planning") });
  const selected = { tool: read, args: { focus: "summary" } };
  expect(await (await signed(revision, selected)()).json()).toMatchObject({ ok: true, text: expect.stringContaining("Synthetic action") });
  expect(await (await signed(other, { ...selected, key: second })()).json()).toMatchObject({ ok: false });
  expect(await (await signed(revision, { ...selected, chat: "4".repeat(32) })()).json()).toMatchObject({ ok: false });
  const disabled = await (await set(first, false, revision)).json() as { revision: number };
  const renewed = await enable(first, disabled.revision);
  expect(await (await signed(revision)()).json()).toEqual({ ok: false, error: "off" });
  expect(await (await signed(renewed, selected)()).json()).toMatchObject({ ok: false });
});

test("revoke during a read withholds its result, deletion and erase reject further reads", async () => {
  const { state, set, signed, registry, enable } = await fixture();
  const revision = await enable();
  state.duringRead = async () => { await set(first, false, revision); };
  expect(await (await signed(revision)()).json()).toEqual({ ok: false, error: "off" });
  expect(state.outcomes.at(-1)).toBe("off");
  await registry.beginDelete(address, first);
  expect((await set(first, true, revision)).status).toBe(404);
  const reads = state.reads;
  expect(await (await signed(revision)()).json()).toEqual({ ok: false, error: "off" });
  state.erasing = true;
  expect((await signed(revision)()).status).toBe(503);
  expect(state.reads).toBe(reads);
});

test("a failed audit never returns meeting evidence, a failed registry never opens access", async () => {
  const { state, enable, signed, kv } = await fixture();
  const revision = await enable();
  for (const failure of ["begin", "settle"] as const) {
    state.auditError = failure;
    expect(await (await signed(revision)()).json()).toEqual({ ok: false, error: "unavailable" });
    if (failure === "begin") expect(state.reads).toBe(0);
  }
  state.auditError = "";
  kv.down = true;
  expect(await (await signed(revision)()).json()).toEqual({ ok: false, error: "unavailable" });
});

test("saving private history and allowing meeting reads are independent choices across roster writes", async () => {
  const { registry, enable, set, get } = await fixture(true);
  const preference = async () => (await registry.read(address)).bots.find(bot => bot.key === first)?.archiveHistory;
  expect(await preference()).toBe(true);
  expect(await (await get()).json()).toMatchObject({ allowed: false });
  const revision = await enable();
  await registry.update(address, first, { name: "Research" });
  expect(await preference()).toBe(true);
  expect((await set(first, false, revision)).status).toBe(200);
  expect(await preference()).toBe(true);
  expect((await registry.read(address)).bots.find(bot => bot.key === second)?.archiveHistory).toBeUndefined();
});
