// May one bot message another? (TC-3325) The route a bots service asks. It answers only a call signed with the
// backend's own call secret, for exactly this path and these bytes.
import { describe, expect, test } from "bun:test";
import express from "express";
import { createCsrfMiddleware, issueSessionToken } from "@tinyboilerplate/server";
import { signedCallHeader, type Call } from "../bots-signed-call.js";
import { BotsRegistry } from "../bots-registry.js";
import { admitSecretFromEnv, BOTS_ADMIT_PATH, createBotsAdmitRouter } from "../routes/bots-admit.js";
import { fakeRegistryStore } from "./helpers/fake-registry-store.js";

const SECRET = "backend-call-secret-not-real";
const SERVICE_SECRET = "bots-service-secret-not-real";
const ADDRESS = `0x${"a".repeat(40)}`;
const OWNER = `did:pkh:eip155:1:${ADDRESS}`;
const OTHER_OWNER = `did:pkh:eip155:1:0x${"b".repeat(40)}`;
const A = "1".repeat(32);
const B = "2".repeat(32);
const PAUSED = "5".repeat(32);
const REGULAR = "7".repeat(32);
const T0 = "2026-11-19T00:00:00.000Z";
const bot = (key: string, extra: Record<string, unknown> = {}) => ({ key, name: `Bot ${key[0]}`, shape: "pebble", colour: "blue", environment: "private", state: "active", createdAt: T0, ...extra });

/** The real route as the backend mounts it: before any body parser and before the CSRF check. */
async function setup(options: { secret?: string | undefined; down?: boolean } = {}) {
  const kv = fakeRegistryStore();
  kv.rows.set(`bots/registry/${ADDRESS}`, { version: 1, value: JSON.stringify({ v: 1, seq: 5, deleted: [],
    bots: [bot("main", { name: "Main" }), bot(A), bot(B), bot(PAUSED, { state: "suspended" }), bot(REGULAR, { environment: "regular" })] }) });
  kv.down = options.down ?? false;
  const asked: string[] = [];
  const real = new BotsRegistry(kv);
  const registry = { admit: (...args: Parameters<BotsRegistry["admit"]>) => { asked.push(args.join(" ")); return real.admit(...args); } };
  const app = express();
  app.use(createBotsAdmitRouter({ secret: "secret" in options ? options.secret : SECRET, registry }));
  app.use(express.json());
  app.use(createCsrfMiddleware());
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const listening = server.address();
  if (listening === null || typeof listening === "string") throw new Error("no port");
  const url = `http://127.0.0.1:${listening.port}${BOTS_ADMIT_PATH}`;
  return { kv, asked, url, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

const bodyFor = (sourceKey: string, targetKey: string, owner = OWNER) => JSON.stringify({ owner, sourceKey, targetKey });
/** A call as the service's gateway makes it. `over` changes what is signed, not what is sent. */
function signed(body: string, sourceKey: string, over: Partial<Call> = {}, secret = SECRET, now?: number): Record<string, string> {
  const call: Call = { direction: "to-backend", environment: "private", owner: OWNER, bot: sourceKey, method: "POST", path: BOTS_ADMIT_PATH, body, ...over };
  return { authorization: signedCallHeader(secret, call, now), "content-type": "application/json" };
}
const ask = async (url: string, body: string, headers: Record<string, string>) => {
  const response = await fetch(url, { method: "POST", headers, body });
  const text = await response.text();
  // An answer from the route is JSON or empty. Anything else (a framework's own error page) is given back as text.
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return [response.status, parsed] as const;
};

describe("may one bot message another, asked by a bots service", () => {
  test("two active bots of the same owner and environment: yes, and the owner and the sender are the signed ones", async () => {
    const run = await setup();
    try {
      const body = bodyFor(A, B);
      expect(await ask(run.url, body, signed(body, A))).toEqual([200, { admitted: true }]);
      expect(run.asked).toEqual([`${ADDRESS} ${A} ${B} private`]);
    } finally { await run.close(); }
  });

  test("the record's refusals are passed on, with their reason", async () => {
    const run = await setup();
    try {
      const cases: Array<[source: string, target: string, reason: string]> = [
        [A, "9".repeat(32), "unknown_target"],
        ["9".repeat(32), B, "unknown_source"],
        [A, PAUSED, "target_not_active"],
        [PAUSED, A, "source_not_active"],
        [A, REGULAR, "different_environment"],
        ["main", "main", "same_bot"],
      ];
      for (const [source, target, reason] of cases) {
        const body = bodyFor(source, target);
        expect([source, target, ...(await ask(run.url, body, signed(body, source)))]).toEqual([source, target, 200, { admitted: false, reason }]);
      }
    } finally { await run.close(); }
  });

  test("a service of one environment may not ask about a bot of the other", async () => {
    const run = await setup();
    try {
      const body = bodyFor(REGULAR, "main");
      expect(await ask(run.url, body, signed(body, REGULAR))).toEqual([200, { admitted: false, reason: "unknown_source" }]);
      const fromRegular = bodyFor(A, B);
      expect(await ask(run.url, fromRegular, signed(fromRegular, A, { environment: "regular" }))).toEqual([200, { admitted: false, reason: "unknown_source" }]);
    } finally { await run.close(); }
  });

  test("a call that is not signed for exactly this is not answered, and the record is never asked", async () => {
    const run = await setup();
    try {
      const body = bodyFor(A, B);
      const refused: Array<[what: string, headers: Record<string, string>, sent?: string]> = [
        ["no signature", { "content-type": "application/json" }],
        ["the bots service's own secret", signed(body, A, {}, SERVICE_SECRET)],
        ["a bearer secret", { authorization: `Bearer ${SECRET}`, "content-type": "application/json" }],
        ["a call signed for the other direction", signed(body, A, { direction: "to-service" })],
        ["a call signed for another path", signed(body, A, { path: "/admit" })],
        ["a call signed for another method", signed(body, A, { method: "GET" })],
        ["a body changed after signing", signed(body, A), bodyFor(A, PAUSED)],
        ["a signature that has expired", signed(body, A, {}, SECRET, Date.now() - 10 * 60_000)],
      ];
      for (const [what, headers, sent] of refused) {
        expect([what, ...(await ask(run.url, sent ?? body, headers))]).toEqual([what, 401, null]);
      }
      expect(run.asked).toEqual([]);
    } finally { await run.close(); }
  });

  test("a signature is good for one call", async () => {
    const run = await setup();
    try {
      const body = bodyFor(A, B);
      const headers = signed(body, A);
      expect((await ask(run.url, body, headers))[0]).toBe(200);
      expect(await ask(run.url, body, headers)).toEqual([401, null]);
      expect(run.asked).toHaveLength(1);
    } finally { await run.close(); }
  });

  test("the body may only repeat what was signed: another owner, another sender, a fourth field or not JSON is refused", async () => {
    const run = await setup();
    try {
      const bodies = [
        bodyFor(A, B, OTHER_OWNER),
        bodyFor(B, A),
        JSON.stringify({ owner: OWNER, sourceKey: A, targetKey: B, environment: "private" }),
        JSON.stringify({ owner: OWNER, sourceKey: A }),
        JSON.stringify({ owner: OWNER, sourceKey: A, targetKey: 5 }),
        "not json",
      ];
      for (const body of bodies) {
        // Each is signed correctly for its own bytes, as the sender A of OWNER.
        expect([body, ...(await ask(run.url, body, signed(body, A)))]).toEqual([body, 400, { error: "invalid" }]);
      }
      expect(run.asked).toEqual([]);
    } finally { await run.close(); }
  });

  test("a signed-in user cannot ask: a session is not a signature", async () => {
    const run = await setup();
    try {
      const body = bodyFor(A, B);
      const session = (await issueSessionToken(ADDRESS, `0x${"03".repeat(32)}`)).token;
      expect(await ask(run.url, body, { authorization: `Bearer ${session}`, "content-type": "application/json", "X-Requested-With": "XMLHttpRequest" })).toEqual([401, null]);
      expect(run.asked).toEqual([]);
    } finally { await run.close(); }
  });

  test("with no call secret configured nothing is answered, however it is signed", async () => {
    for (const secret of [undefined, ""]) {
      const run = await setup({ secret });
      try {
        const body = bodyFor(A, B);
        expect(await ask(run.url, body, signed(body, A))).toEqual([401, null]);
        expect(await ask(run.url, body, signed(body, A, {}, ""))).toEqual([401, null]);
        expect(run.asked).toEqual([]);
      } finally { await run.close(); }
    }
  });

  test("when the record cannot be read the answer is a refusal, never a yes and never an error", async () => {
    const run = await setup({ down: true });
    try {
      const body = bodyFor(A, B);
      expect(await ask(run.url, body, signed(body, A))).toEqual([200, { admitted: false, reason: "unavailable" }]);
    } finally { await run.close(); }
  });

  test("an owner that is not written the one canonical way is not answered, and the record is never asked", async () => {
    const run = await setup();
    try {
      const odd = `did:pkh:eip155:1:${ADDRESS.toUpperCase().replace("0X", "0x")}`;
      const body = bodyFor(A, B, odd);
      // A signature for such an owner does not verify at all: the refusal comes before this route looks at the body.
      expect(await ask(run.url, body, signed(body, A, { owner: odd }))).toEqual([401, null]);
      expect(run.asked).toEqual([]);
    } finally { await run.close(); }
  });

  test("a body longer than the three fields can be is refused before anything is checked", async () => {
    const run = await setup();
    try {
      const body = JSON.stringify({ owner: OWNER, sourceKey: A, targetKey: B, pad: "x".repeat(600) });
      const [status] = await ask(run.url, body, signed(body, A));
      expect(status).toBe(413);
      expect(run.asked).toEqual([]);
    } finally { await run.close(); }
  });
});

describe("the call secret, read from the environment", () => {
  test("a value as long as the bots service itself requires is used exactly as it is", () => {
    const value = ` ${"k".repeat(42)}`;
    expect(admitSecretFromEnv({ BOTS_BACKEND_CALL_SECRET: value })).toBe(value);
  });

  test("none, an empty one, or one shorter than the bots service would accept means there is none", () => {
    expect(admitSecretFromEnv({})).toBeUndefined();
    expect(admitSecretFromEnv({ BOTS_BACKEND_CALL_SECRET: "" })).toBeUndefined();
    expect(admitSecretFromEnv({ BOTS_BACKEND_CALL_SECRET: "k".repeat(42) })).toBeUndefined();
  });
});
