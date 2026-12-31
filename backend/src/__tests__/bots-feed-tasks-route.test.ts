import { afterEach, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { z } from "zod";
import { feedPostsView, feedTaskAcceptV2 } from "@tinyboilerplate/core";
import { createCsrfMiddleware, issueSessionToken } from "@tinyboilerplate/server";
import { createApp } from "../../../bots/src/server";
import { PrivateFeedPosts } from "../../../bots/src/feed-posts";
import { botIdFor } from "../../../bots/src/owner";
import { FeedTaskScheduler } from "../../../bots/src/feed-tasks";
import { sealedGrantStore } from "../../../bots/src/secret-store";
import { BotsRegistry, registryKey } from "../bots-registry.js";
import { fakeRegistryStore } from "./helpers/fake-registry-store.js";
import { createApiBodyParser } from "../body-parsing.js";
import { createAuthMiddleware } from "../middleware/auth.js";
import { botsFromEnv, BotsCallGate, createBotsRouter } from "../routes/bots.js";

const key = "0x" + "03".repeat(32);
const address = "0x" + "aA".repeat(20);
const other = "0x" + "22".repeat(20);
const secret = "private-test-" + "x".repeat(64);
const task = { id: "c".repeat(32), prompt: "What needs my decision?", cadence: "weekdays", time: "07:30", zone: "America/Chicago" };
const view = { tasks: [{ ...task, nextAt: 1797507000000, state: "scheduled", result: null }] };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

// Network at both ends: the browser's real session middleware, the service's signed-call verifier,
// then a local Unix socket standing in for the private gateway. This never launches a chat sandbox.
async function setup(
  respond: (req: Request) => Response | Promise<Response> = () => Response.json(view),
  resource: "feed-tasks" | "feed-posts" = "feed-tasks",
  registry?: BotsRegistry,
) {
  const dir = mkdtempSync(join(tmpdir(), "tc-tasks-"));
  const socket = join(dir, "control.sock");
  const calls: { method: string; path: string; body: unknown; auth: string | null }[] = [];
  const control = Bun.serve({ unix: socket, async fetch(request) {
    calls.push({
      method: request.method, path: new URL(request.url).pathname, auth: request.headers.get("authorization"),
      body: request.method === "PUT" ? await request.clone().json() : null,
    });
    return respond(request);
  } });
  const service = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createApp({
    secret, accounts: new Set([address.toLowerCase()]), feedTasksControlSocket: socket,
    bots: { forOwner() { throw new Error("Tasks must not start a sandbox"); } },
  }) });
  let erasing = false;
  const config = botsFromEnv({
    BOTS_ENABLED: "true", BOTS_TEST_ACCOUNTS: address, BOTS_SERVICE_SECRET: secret,
    BOTS_SERVICE_URL: `http://127.0.0.1:${service.port}`,
  })!;
  const gate = config.callGate = new BotsCallGate({ pending: () => erasing, erasedSince: () => false });
  const app = express();
  app.use(createApiBodyParser());
  app.use(createCsrfMiddleware());
  app.use("/api/bots", createBotsRouter({ config, registry, authMiddleware: createAuthMiddleware(key) }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await service.stop(true);
    await control.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/bots/main/${resource}`;
  const send = async (body?: unknown, options: { address?: string; query?: string; csrf?: boolean; signal?: AbortSignal; mixed?: boolean; accept?: string } = {}) => {
    const { token } = await issueSessionToken(options.address ?? address, key);
    const accept = options.mixed ? feedTaskAcceptV2 : options.accept;
    return fetch(url + (options.query ?? ""), {
      method: body === undefined ? "GET" : "PUT", signal: options.signal,
      headers: {
        authorization: `Bearer ${token}`, "content-type": "application/json",
        "x-tinycloud-owner": `did:pkh:eip155:1:${other}`,
        ...(accept === undefined ? {} : { accept }),
        ...(options.csrf === false ? {} : { "X-Requested-With": "XMLHttpRequest" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  };
  return { calls, gate, config, url, send, erase: () => { erasing = true; } };
}

test("Main Feed schedules use only the authenticated owner, without forwarding a browser or service credential to the socket", async () => {
  const { calls, send } = await setup();
  const path = "/feed-tasks/" + encodeURIComponent("did:pkh:eip155:1:" + address.toLowerCase());
  const commands = [{ action: "create", ...task }, ...["pause", "resume", "remove"].map(action => ({ action, id: task.id }))];
  for (const command of [undefined, ...commands]) {
    const response = await send(command);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(view);
  }
  expect(calls).toEqual([
    { method: "GET", path, body: null, auth: null },
    ...commands.map(body => ({ method: "PUT", path, body, auth: null })),
  ]);
});

test("the owner route preserves an explicit meeting topic in both directions and rejects ambiguous changes", async () => {
  const meetingQuery = "Orchard rollout";
  const mixed = { tasks: [...view.tasks, { ...view.tasks[0], id: "b".repeat(32), meetingQuery }] };
  const { calls, send } = await setup(() => Response.json(mixed));
  const create = { action: "create", ...task, id: "b".repeat(32), meetingQuery };
  expect(await (await send({ ...create, meetingQuery: "  Orchard rollout " }, { mixed: true })).json()).toEqual(mixed);
  expect((await send(create)).status).toBe(400);
  for (const body of [
    { ...create, meetingQuery: " " }, { ...create, meetingQuery: "x" }, { ...create, meetingQuery: "x".repeat(81) },
    { ...create, meetingQuery: "x\ny" }, { ...create, meetingQuery: null }, { ...create, meetingQuery: "名".repeat(80), prompt: "x".repeat(220) },
    { action: "resume", id: task.id, meetingQuery },
  ]) expect((await send(body, { mixed: true })).status).toBe(400);
  expect(calls.map(call => call.body)).toEqual([create]);
  expect(calls[0]?.path).toStartWith("/feed-tasks/v2/");
  expect(await (await send()).json()).toEqual(view);
});

test("legacy lists and commands stay Feed-only without bypassing the shared limit or mutating meeting jobs", async () => {
  const owner = "did:pkh:eip155:1:" + address.toLowerCase();
  const dir = mkdtempSync(join(tmpdir(), "tc-task-version-"));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  const worker = new FeedTaskScheduler(sealedGrantStore(dir, new Uint8Array(32).fill(17)), new Set([owner]), {
    async run() { throw new Error("not due"); },
  });
  const { send } = await setup(request => worker.control(request));
  const mixed = { mixed: true };
  const create = { action: "create", ...task };
  const prep = { ...create, id: "b".repeat(32), meetingQuery: "Orchard rollout" };
  expect((await send(create)).status).toBe(200);
  expect((await send(prep, mixed)).status).toBe(200);
  expect(await (await send(undefined, mixed)).json()).toMatchObject({ tasks: [{ id: task.id }, { id: prep.id, meetingQuery: prep.meetingQuery }] });
  expect(await (await send()).json()).toMatchObject({ tasks: [{ id: task.id }] });
  for (const action of ["pause", "resume", "remove"]) expect((await send({ action, id: prep.id })).status).toBe(400);
  expect((await send({ ...create, id: prep.id })).status).toBe(400);
  expect(await (await send({ action: "pause", id: task.id })).json()).toMatchObject({ tasks: [{ state: "paused" }] });
  for (const prefix of ["a", "d", "e"]) expect((await send({ ...create, id: prefix.repeat(32) })).status).toBe(200);
  expect((await send({ ...create, id: "f".repeat(32) })).status).toBe(400);
  expect((await send({ action: "remove", id: prep.id }, mixed)).status).toBe(200);
  expect((await send({ ...create, id: "f".repeat(32) })).status).toBe(200);
});

test("rejects account, CSRF, scope, invalid input and erase violations before the private gateway", async () => {
  const { config, url, calls, send, erase } = await setup();
  const create = { action: "create", ...task };
  expect((await fetch(url)).status).toBe(401);
  expect((await send(create, { csrf: false })).status).toBe(403);
  expect((await send(create, { address: other })).status).toBe(404);
  expect((await send(undefined, { query: "?owner=ignored" })).status).toBe(400);
  for (const body of [
    { ...create, owner: other }, { ...create, time: "25:00" }, { ...create, cadence: "hourly" },
    { ...create, zone: "Invalid/Zone" }, { ...create, prompt: "名".repeat(220) },
    { ...create, prompt: "\u0020" }, { action: "run", id: task.id }, { action: "pause", id: task.id, prompt: "no" },
  ]) expect((await send(body)).status).toBe(400);
  config.environment = "regular";
  expect((await send(create)).status).toBe(404);
  config.environment = "private";
  erase();
  expect((await send(create)).status).toBe(503);
  expect((await send()).status).toBe(503);
  expect(calls).toHaveLength(0);
});

test("a disconnect during a signed write keeps deletion waiting for the service", async () => {
  let entered!: () => void;
  let finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const hold = new Promise<void>(resolve => { finish = resolve; });
  const { send, gate, erase } = await setup(async () => { entered(); await hold; return Response.json(view); });
  const controller = new AbortController();
  const writing = send({ action: "create", ...task }, { signal: controller.signal }).catch(() => undefined);
  try {
    await started;
    controller.abort();
    await writing;
    erase();
    const settled = gate.settle(address);
    expect(await Promise.race([settled, Bun.sleep(30).then(() => "held")])).toBe("held");
    finish();
    expect(await settled).toBe(true);
  } finally { finish(); }
});

test("a missing feature is hidden, and the proxy cannot leak malformed responses or service errors", async () => {
  const replies = [
    ...[404, 400, 503].map(status => Response.json({ secret: "hidden" }, { status })),
    Response.json({ ...view, token: "hidden" }),
    Response.json({ tasks: [{ ...view.tasks[0], unexpected: "hidden" }] }),
  ];
  const { send } = await setup(() => replies.shift()!);
  for (const status of [404, 400, 502, 502, 502]) {
    const response = await send();
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain("hidden");
  }
});

test("schedule via One, restart without a browser, then fetch the persisted result from the owner route", async () => {
  const owner = "did:pkh:eip155:1:" + address.toLowerCase();
  const dir = mkdtempSync(join(tmpdir(), "tc-task-restart-"));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse("2026-12-17T13:29:00Z");
  const calls: string[] = [];
  const open = () => new FeedTaskScheduler(sealedGrantStore(dir, new Uint8Array(32).fill(17)), new Set([owner]), {
    async run(who, assignment) {
      calls.push(who);
      expect(assignment.prompt).toBe(task.prompt);
      return "Review the proposed lease.";
    },
  }, () => now);
  let worker = open();
  const { send } = await setup(request => worker.control(request));
  const created = await send({ action: "create", ...task });
  expect(created.status).toBe(200);
  expect(await created.json()).toMatchObject({ tasks: [{ nextAt: now + 60_000, state: "scheduled" }] });
  worker.stop();
  now += 60_000;
  worker = open();
  await worker.tick();
  worker.stop();
  worker = open();
  await worker.tick();
  expect(calls).toEqual([owner]);
  const result = await send();
  expect(await result.json()).toMatchObject({ tasks: [{ result: { at: now, text: "Review the proposed lease." }, nextAt: now + 86_400_000 }] });
  expect(await (await send({ action: "remove", id: task.id })).json()).toEqual({ tasks: [] });
});

const post = {
  id: "3".repeat(32), bot: "main", topic: "meeting", intent: "suggest",
  title: "Test meeting", body: "A private draft", state: "pending", createdAt: 1797507000000, publishedAt: null,
};
const rule = { bot: "main", topic: "meeting", mode: "ask" };
const posts = { posts: [post], rules: [rule] };
const mode = { ...rule, action: "set_mode", mode: "auto" };

test("Feed reviews sign the owner from the browser session, sharing no browser or service credential with the socket", async () => {
  const { calls, send } = await setup(() => Response.json(posts), "feed-posts", new BotsRegistry(fakeRegistryStore()));
  const path = "/feed-posts/" + encodeURIComponent("did:pkh:eip155:1:" + address.toLowerCase());
  const changes = [mode, ...["approve", "dismiss", "remove"].map(action => ({ action, id: post.id }))];
  for (const change of [undefined, ...changes]) {
    const response = await send(change);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual(posts);
  }
  expect(calls).toEqual([
    { method: "GET", path, body: null, auth: null },
    ...changes.map(body => ({ method: "PUT", path, body, auth: null })),
  ]);
});

test("only active private assistants registered to this owner can receive a Feed posting rule", async () => {
  const store = fakeRegistryStore();
  const registry = new BotsRegistry(store);
  const { calls, send } = await setup(() => Response.json(posts), "feed-posts", registry);
  const row = await registry.read(address);
  const sibling = "a".repeat(32);
  const change = { ...mode, bot: sibling };
  const bot = { ...row.bots[0], key: sibling, name: "Scout" };
  const seed = (owner: string, updates: Partial<typeof bot>) => {
    store.rows.set(registryKey(owner), { value: JSON.stringify({ ...row, bots: [...row.bots, { ...bot, ...updates }] }), version: 1 });
  };
  seed(other, {});
  expect((await send(change)).status).toBe(409);
  seed(address, { environment: "regular" });
  expect((await send(change)).status).toBe(409);
  seed(address, { state: "suspended" });
  expect((await send(change)).status).toBe(409);
  seed(address, { state: "deleting", deletingSince: "2026-12-17T00:00:00Z" });
  expect((await send(change)).status).toBe(409);
  seed(address, {});
  store.down = true;
  expect((await send(change)).status).toBe(503);
  expect(calls).toHaveLength(0);
  store.down = false;
  expect((await send(change)).status).toBe(200);
  expect(calls.map(call => call.body)).toEqual([change]);
});

test("owner Feed control cannot submit card text, bypass CSRF, switch owners, or act during erasure", async () => {
  const { config, url, calls, send, erase } = await setup(() => Response.json(posts), "feed-posts");
  const approve = { action: "approve", id: post.id };
  expect((await fetch(url)).status).toBe(401);
  expect((await send(approve, { csrf: false })).status).toBe(403);
  expect((await send(approve, { address: other })).status).toBe(404);
  expect((await send(undefined, { query: "?owner=ignored" })).status).toBe(400);
  expect((await send(mode)).status).toBe(404); // No registry.
  for (const change of [
    { ...approve, owner: other }, { ...approve, body: "replace" }, { ...approve, id: "1" },
    { action: "publish", ...post }, { ...mode, bot: "*" }, { ...mode, topic: "*" }, { ...mode, mode: "allow" },
    { action: "create", ...task },
  ]) expect((await send(change)).status).toBe(400);
  config.environment = "regular";
  expect((await send(approve)).status).toBe(404);
  config.environment = "private";
  erase();
  expect((await send(approve)).status).toBe(503);
  expect((await send()).status).toBe(503);
  expect(calls).toHaveLength(0);
});

test("private posts pass safe statuses only and reject unexpected fields or inconsistent review state", async () => {
  const replies = [
    ...[404, 400, 409, 503].map(status => Response.json({ secret: "hidden" }, { status })),
    Response.json({ ...posts, token: "hidden" }),
    Response.json({ ...posts, posts: [{ ...post, token: "hidden" }] }),
    Response.json({ ...posts, posts: [{ ...post, state: "published" }] }),
  ];
  const { send } = await setup(() => replies.shift()!, "feed-posts");
  for (const status of [404, 400, 409, 502, 502, 502, 502]) {
    const response = await send({ action: "dismiss", id: post.id });
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.text()).not.toContain("hidden");
  }
});

// Exact installed-client response schema from b93e5f684, before structured reports.
const legacyFeedPostsView = (() => {
  const id = z.string().regex(/^[0-9a-f]{32}$/);
  const bot = z.union([z.literal("main"), id]);
  const topic = z.enum(["meeting", "conversation", "article", "other"]);
  const mode = z.enum(["off", "ask", "auto", "proactive"]);
  const rule = z.object({ bot, topic, mode }).strict();
  const at = z.number().int().positive().max(8_640_000_000_000_000);
  const post = z.object({
    id, bot, topic, title: z.string().min(1).max(140), body: z.string().min(1).max(3000),
    createdAt: at, state: z.enum(["pending", "published"]),
    intent: z.enum(["post", "suggest"]), publishedAt: at.nullable(),
  }).strict().refine(value => (value.state === "pending") === (value.publishedAt === null));
  return z.object({
    posts: z.array(post).max(40),
    rules: z.array(rule).max(128),
  }).strict();
})();

test("persisted Feed reports negotiate GET and PUT without changing the legacy view or stored data", async () => {
  const owner = "did:pkh:eip155:1:" + address.toLowerCase();
  const dir = mkdtempSync(join(tmpdir(), "tc-post-compat-"));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  const now = 1797507000000;
  const open = () => new PrivateFeedPosts(sealedGrantStore(dir, new Uint8Array(32).fill(17)), new Set([owner]), () => now);
  let gateway = open();
  const { send } = await setup(request => gateway.control(request), "feed-posts", new BotsRegistry(fakeRegistryStore()));
  const reports = "application/vnd.tinycloud.feed-posts.v2+json";
  const review = async (change?: unknown, accept?: string) => {
    const response = await send(change, { accept });
    expect(response.status).toBe(200);
    const parsed = (accept === reports ? feedPostsView : legacyFeedPostsView).parse(await response.json());
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")?.split(",").map(value => value.trim().toLowerCase())).toContain("accept");
    return parsed;
  };
  const draft = { topic: "meeting", title: "Test meeting", body: "Review the proposed lease.", intent: "post" } as const;
  const report = { why: "Prepare for the meeting.", found: "A draft lease.", meaning: "The terms are still open.", nextStep: "Review the dates." };
  const otherDraft = { ...draft, title: "Other meeting" };
  expect(gateway.submit(botIdFor(owner), "main", draft)).toEqual({ state: "published" });
  expect(gateway.submit(botIdFor(owner), "main", { ...otherDraft, report })).toEqual({ state: "published" });
  gateway = open();

  const legacy = await review();
  const state = { bot: "main", state: "published", createdAt: now, publishedAt: now };
  expect(legacy.posts).toMatchObject([{ ...otherDraft, ...state }, { ...draft, ...state }]);
  const remove = { action: "remove", id: legacy.posts[1]!.id };
  expect(await review(remove)).toEqual({ posts: [legacy.posts[0]], rules: [] });

  gateway = open();
  const full = { ...legacy.posts[0], report };
  expect(await review(undefined, reports)).toEqual({ posts: [full], rules: [] });
  expect(await review(mode, reports)).toEqual({ posts: [full], rules: [{ ...rule, mode: "auto" }] });

  const unknown = "application/vnd.tinycloud.feed-posts.v3+json";
  expect(await review(undefined, unknown)).toEqual({
    posts: [legacy.posts[0]], rules: [{ ...rule, mode: "auto" }],
  });
  expect(await review({ ...mode, mode: "direct" }, unknown)).toEqual({ posts: [legacy.posts[0]], rules: [] });
});

test("owner reviews survive a gateway restart, keep the exact private draft and persist a topic rule", async () => {
  const owner = "did:pkh:eip155:1:" + address.toLowerCase();
  const dir = mkdtempSync(join(tmpdir(), "tc-post-restart-"));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  const open = () => new PrivateFeedPosts(sealedGrantStore(dir, new Uint8Array(32).fill(17)), new Set([owner]));
  let gateway = open();
  const { send } = await setup(request => gateway.control(request), "feed-posts", new BotsRegistry(fakeRegistryStore()));
  const review = async (change?: unknown) => {
    const response = await send(change);
    expect(response.status).toBe(200);
    return feedPostsView.parse(await response.json());
  };

  const draft = { topic: "meeting", title: "Test meeting", body: "Review the proposed lease.", intent: "post" } as const;
  await review({ ...mode, mode: "ask" });
  gateway = open();
  expect(gateway.submit(botIdFor(owner), "main", draft)).toMatchObject({ state: "pending" });
  gateway = open();
  const pending = await review();
  expect(pending.posts).toMatchObject([{ ...draft, bot: "main", state: "pending", publishedAt: null }]);
  const id = pending.posts[0]!.id;
  expect((await review({ action: "approve", id })).posts).toMatchObject([{ ...draft, id, state: "published" }]);
  gateway = open();
  expect((await review()).posts).toMatchObject([{ ...draft, id, state: "published" }]);
  expect((await review({ action: "remove", id })).posts).toEqual([]);

  await review(mode);
  gateway = open();
  expect((await review()).posts).toEqual([]);
  expect(gateway.submit(botIdFor(owner), "main", { ...draft, title: "New meeting" })).toMatchObject({ state: "published" });
  expect(gateway.submit(botIdFor(owner), "main", { ...draft, topic: "article", intent: "suggest" })).toMatchObject({ state: "published" });
  expect(gateway.submit(botIdFor(owner), "main", { ...draft, title: "Idea", intent: "suggest" })).toMatchObject({ state: "pending" });
  await review({ ...mode, mode: "direct" });
  gateway = open();
  expect((await review()).rules).toEqual([]);
  expect(gateway.submit(botIdFor(owner), "main", { ...draft, title: "Idea", intent: "suggest" })).toMatchObject({ state: "pending" });
  expect(gateway.submit(botIdFor(owner), "main", { ...draft, title: "New idea", intent: "suggest" })).toMatchObject({ state: "published" });
});
