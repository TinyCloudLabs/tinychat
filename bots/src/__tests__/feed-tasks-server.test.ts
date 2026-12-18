import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server";
import { signedCallHeader, type Environment } from "../signed-call";

const address = "0x" + "11".repeat(20);
const owner = "did:pkh:eip155:1:" + address;
const secret = "tasks-server-test-" + "x".repeat(64);
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function request(options: { method?: string; bot?: string; query?: string; body?: string; environment?: Environment; as?: string } = {}) {
  const { method = "GET", bot = "main", query = "", body, environment = "private", as = owner } = options;
  const path = `/v1/bots/${bot}/feed-tasks${query}`;
  return new Request("http://bots" + path, { method, body, headers: {
    authorization: signedCallHeader(secret, { direction: "to-service", environment, owner: as, bot, method, path, body }),
  } });
}

function setup(environment: Environment = "private", enabled = true) {
  const dir = mkdtempSync(join(tmpdir(), "feed-tasks-"));
  const socket = join(dir, "control.sock");
  const calls: string[] = [];
  const control = Bun.serve({ unix: socket, async fetch(req) {
    calls.push(await req.text());
    return Response.json({ tasks: [] });
  } });
  cleanup.push(async () => { await control.stop(true); rmSync(dir, { recursive: true, force: true }); });
  const app = createApp({
    secret, environment, accounts: new Set([address]), acceptLegacyOwnerHeader: true,
    feedTasksControlSocket: enabled ? socket : undefined,
    bots: { forOwner() { throw new Error("Schedules never start a sandbox"); } },
    manifest: { stateOf: () => "active", announce: () => "active", markRemoved() {} },
  });
  return { app, calls };
}

test("only signed, allowed, private Main calls reach the Feed scheduling socket", async () => {
  const { app, calls } = setup();
  const legacy = new Request(request().url, { headers: { authorization: `Bearer ${secret}`, "x-tinycloud-owner": owner } });
  expect((await app(legacy)).status).toBe(401);
  expect((await app(request({ as: "did:pkh:eip155:1:0x" + "22".repeat(20) }))).status).toBe(401);
  expect((await app(request({ bot: "b".repeat(32) }))).status).toBe(404);
  expect((await app(request({ query: "?extra=1" }))).status).toBe(400);
  expect((await app(request({ method: "POST" }))).status).toBe(404);
  const wrongBody = request({ method: "PUT", body: "{}" });
  expect((await app(new Request(wrongBody.url, { method: "PUT", body: "{ }", headers: wrongBody.headers }))).status).toBe(401);
  const old = request();
  expect((await app(new Request(old.url + "/v2", old))).status).toBe(401);
  expect(calls).toHaveLength(0);
  expect((await setup("regular").app(request({ environment: "regular" }))).status).toBe(404);
  expect((await setup("private", false).app(request())).status).toBe(404);
});

test("the supervisor enforces the control socket's byte limit and forwards a signed change only once", async () => {
  const { app, calls } = setup();
  for (const body of ["", "名".repeat(171)]) expect((await app(request({ method: "PUT", body }))).status).toBe(400);
  const body = JSON.stringify({ action: "pause", id: "c".repeat(32) }).padEnd(512);
  const signed = request({ method: "PUT", body });
  const replay = signed.clone();
  expect((await app(signed)).status).toBe(200);
  expect((await app(replay)).status).toBe(401);
  expect(calls).toEqual([body]);
});
