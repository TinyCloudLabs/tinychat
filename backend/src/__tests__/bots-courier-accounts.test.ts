// BOTS_TEST_ACCOUNTS end to end: a signed-in owner's request through the backend's Courier routes, the bots service's
// signed-call handler, the gateway's control socket and the gateway's own Courier, with a real signed grant.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { createCsrfMiddleware, issueSessionToken } from "@tinyboilerplate/server";
import { fixtureSigner, signedGrant } from "../../../bots/src/__tests__/courier-fixtures";
import { startCourierGateway } from "../../../bots/src/courier/runtime";
import { Gateway } from "../../../bots/src/gateway";
import { MeetingDesk } from "../../../bots/src/meeting-reads";
import { accountList } from "../../../bots/src/owner";
import { createApp } from "../../../bots/src/server";
import { createAuthMiddleware } from "../middleware/auth.js";
import { botOwnerDid, botsFromEnv, botsServiceHeaders } from "../routes/bots.js";
import { createBotsCourierRouter } from "../routes/bots-courier.js";

const SESSION_KEY = `0x${"03".repeat(32)}`;
const SECRET = "courier-accounts-test-" + "x".repeat(48);
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const run of cleanup.splice(0).reverse()) await run(); });

/** The backend and the bots service as one deploy sets them up: the same BOTS_TEST_ACCOUNTS value on both sides. */
async function deploy(accounts: string | undefined) {
  const root = mkdtempSync(join(tmpdir(), "courier-accounts-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const realFetch = globalThis.fetch;
  const fetched = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
    if (host === "dstack") return Response.json({ key: "42".repeat(32) });
    if (host === "gateway" || host === "127.0.0.1") return realFetch(input, init);
    throw new Error("no other host in this test");
  }) as unknown as typeof fetch);
  cleanup.push(() => fetched.mockRestore());

  const cfg = { egressRoot: "/unused", modelKey: "fixture", upstream: "https://model.test", models: ["m"], maxTokens: 100, botDailyTokens: 100, globalDailyTokens: 1000, maxBodyBytes: 4096, maxResponseBytes: 4096, connectTimeoutMs: 1000, totalTimeoutMs: 5000, bodyTimeoutMs: 1000, budgetFile: join(root, "budget.json") };
  const courier = await startCourierGateway({
    cfg, gateway: new Gateway(cfg, { fetch: async () => Response.json({}) }),
    reads: new MeetingDesk({ backendOrigin: "https://backend.test", backendCallSecret: SECRET, fetch: async () => Response.json({ ok: true, text: "unused" }) }),
    env: { BOTS_TEST_ACCOUNTS: accounts }, sealKey: async () => new Uint8Array(32).fill(7),
  });
  cleanup.push(() => courier.stop());
  const socket = join(root, "control.sock");
  const control = Bun.serve({ unix: socket, fetch: async req => await courier.control(req) ?? new Response(null, { status: 404 }) });
  cleanup.push(() => control.stop(true));
  const service = createApp({
    secret: SECRET, accounts: accountList(accounts), acceptLegacyOwnerHeader: false, courierControlSocket: socket,
    bots: { forOwner: () => { throw new Error("Courier settings must not start a sandbox"); } },
  } as unknown as Parameters<typeof createApp>[0]);
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => service(new Request(String(input), init))) as typeof fetch;

  const env = { BOTS_ENABLED: "true", BOTS_SERVICE_URL: "http://bots.test/", BOTS_SERVICE_SECRET: SECRET };
  const configured = botsFromEnv({ ...env, BOTS_TEST_ACCOUNTS: accounts });
  const app = express();
  app.use(express.json());
  app.use(createCsrfMiddleware());
  app.use("/courier", createBotsCourierRouter({ config: configured && { ...configured, fetchImpl }, auth: createAuthMiddleware(SESSION_KEY), enabled: true }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  cleanup.push(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address() as { port: number };

  const api = async (address: string, method: string, path: string, body?: unknown) => fetch(`http://127.0.0.1:${port}/courier${path}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { "content-type": "application/json", "X-Requested-With": "XMLHttpRequest", authorization: `Bearer ${(await issueSessionToken(address, SESSION_KEY)).token}` },
  });
  /** The same signed call, sent past the backend's own list, to see what the service and the gateway answer. */
  const signed = botsFromEnv({ ...env, BOTS_TEST_ACCOUNTS: "*" })!;
  const past = async (address: string) => {
    const url = "http://bots.test/v1/bots/main/courier/identity";
    const gateway = await courier.control(new Request(`http://gateway/courier/${encodeURIComponent(botOwnerDid(address))}/identity`));
    return { service: (await service(new Request(url, { headers: botsServiceHeaders(signed, botOwnerDid(address), "GET", url) }))).ok, gateway: gateway!.ok };
  };
  return { api, past };
}

async function expectServed(run: Awaited<ReturnType<typeof deploy>>, who: Awaited<ReturnType<typeof signedGrant>>) {
  const identity = await run.api(who.address, "GET", "/identity");
  expect(identity.status).toBe(200);
  expect((await identity.json() as { did: string }).did).toBe(who.grant.raw.verificationMethod.split("#")[0]!);
  const put = await run.api(who.address, "PUT", "/grant", who.grant);
  expect(put.status).toBe(200);
  expect(await (await run.api(who.address, "GET", "/grant")).json()).toEqual({ expiresAt: who.grant.expiresAt });
  expect(await (await run.api(who.address, "GET", "/peers")).json()).toEqual({ peers: [] });
  expect(await (await run.api(who.address, "GET", "/threads")).json()).toEqual({ threads: [] });
  expect(await run.past(who.address)).toEqual({ service: true, gateway: true });
}

async function expectRefused(run: Awaited<ReturnType<typeof deploy>>, who: Awaited<ReturnType<typeof signedGrant>>) {
  for (const path of ["/identity", "/grant", "/peers", "/threads"]) expect((await run.api(who.address, "GET", path)).status).toBe(404);
  expect((await run.api(who.address, "PUT", "/grant", who.grant)).status).toBe(404);
  expect(await run.past(who.address)).toEqual({ service: false, gateway: false });
}

describe("BOTS_TEST_ACCOUNTS for Courier, through backend, service and gateway", () => {
  test("* admits every signed-in owner: identity, grant, peers and conversations answer for each of them", async () => {
    const run = await deploy("*");
    const [first, second] = [await signedGrant({ name: "first" }), await signedGrant({ name: "second" })];
    await expectServed(run, first);
    // The second owner has their own Courier key and does not see the first owner's grant.
    expect(second.grant.raw.verificationMethod).not.toBe(first.grant.raw.verificationMethod);
    expect(await (await run.api(second.address, "GET", "/grant")).json()).toEqual({ expiresAt: null });
    await expectServed(run, second);
  });

  test("* counts anywhere in the list", async () => {
    const run = await deploy(`0x${"ab".repeat(20)}, *`);
    await expectServed(run, await signedGrant({ name: "other" }));
  });

  test("an explicit list admits the named owners, in any letter case, and nobody else", async () => {
    const run = await deploy(` ${(await fixtureSigner("named").getAddress()).toUpperCase().replace("0X", "0x")} ,`);
    await expectServed(run, await signedGrant({ name: "named" }));
    await expectRefused(run, await signedGrant({ name: "other" }));
  });

  test("an empty or missing list admits nobody", async () => {
    for (const accounts of ["", " , ", undefined]) {
      const run = await deploy(accounts);
      await expectRefused(run, await signedGrant({ name: "named" }));
      for (const step of cleanup.splice(0).reverse()) await step();
    }
  });
});
