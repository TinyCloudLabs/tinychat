import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server";
import { signedCallHeader, type Environment } from "../signed-call";

const address = "0x" + "11".repeat(20);
const owner = "did:pkh:eip155:1:" + address;
const secret = "posts-server-test-" + "x".repeat(64);

function request(options: { bot?: string; query?: string; body?: string; environment?: Environment; as?: string } = {}) {
  const { bot = "main", query = "", body, environment = "private", as = owner } = options;
  const method = body === undefined ? "GET" : "PUT";
  const path = `/v1/bots/${bot}/feed-posts${query}`;
  return new Request("http://bots" + path, { method, body, headers: {
    authorization: signedCallHeader(secret, { direction: "to-service", environment, owner: as, bot, method, path, body }),
  } });
}

function setup(socket?: string, environment: Environment = "private") {
  return createApp({
    secret, environment, accounts: new Set([address]), acceptLegacyOwnerHeader: true,
    feedTasksControlSocket: socket,
    bots: { forOwner() { throw new Error("Feed review must never start a sandbox"); } },
    manifest: { stateOf: () => "active", announce: () => "active", markRemoved() {} },
  });
}

test("Main Feed post controls reject legacy, cross-owner, sibling and unsigned substitution requests", async () => {
  const app = setup("/unused");
  const legacy = new Request(request().url, { headers: { authorization: `Bearer ${secret}`, "x-tinycloud-owner": owner } });
  expect((await app(legacy)).status).toBe(401);
  expect((await app(request({ as: "did:pkh:eip155:1:0x" + "22".repeat(20) }))).status).toBe(401);
  expect((await app(request({ bot: "b".repeat(32) }))).status).toBe(404);
  expect((await app(request({ query: "?extra=1" }))).status).toBe(400);
  expect((await setup("/unused", "regular")(request({ environment: "regular" }))).status).toBe(404);
  expect((await setup()(request())).status).toBe(404);
  const original = request({ body: "{}" });
  expect((await app(new Request(original.url, { method: "PUT", body: "{ }", headers: original.headers }))).status).toBe(401);
  expect((await app(new Request(original.url.replace("feed-posts", "feed-tasks"), original))).status).toBe(401);
  for (const body of ["", "名".repeat(171)]) expect((await app(request({ body }))).status).toBe(400);
});

test("a signed post decision reaches the gateway once, with a non-cacheable response", async () => {
  const dir = mkdtempSync(join(tmpdir(), "feed-posts-"));
  const socket = join(dir, "control.sock");
  const calls: string[] = [];
  const control = Bun.serve({ unix: socket, async fetch(req) {
    calls.push(await req.text());
    return Response.json({ posts: [], rules: [] });
  } });
  try {
    const app = setup(socket);
    const body = JSON.stringify({ action: "approve", id: "c".repeat(32) }).padEnd(512);
    const signed = request({ body });
    const replay = signed.clone();
    const response = await app(signed);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ posts: [], rules: [] });
    expect((await app(replay)).status).toBe(401);
    expect(calls).toEqual([body]);
  } finally {
    await control.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
