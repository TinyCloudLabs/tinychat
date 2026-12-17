import { afterEach, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { createCsrfMiddleware, issueSessionToken } from "@tinyboilerplate/server";
import { createApp } from "../../../bots/src/server";
import { FeedTaskScheduler } from "../../../bots/src/feed-tasks";
import { sealedGrantStore } from "../../../bots/src/secret-store";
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
async function setup(respond: (req: Request) => Response | Promise<Response> = () => Response.json(view)) {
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
  app.use("/api/bots", createBotsRouter({ config, authMiddleware: createAuthMiddleware(key) }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await service.stop(true);
    await control.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/bots/main/feed-tasks`;
  const send = async (body?: unknown, options: { address?: string; query?: string; csrf?: boolean; signal?: AbortSignal } = {}) => {
    const { token } = await issueSessionToken(options.address ?? address, key);
    return fetch(url + (options.query ?? ""), {
      method: body === undefined ? "GET" : "PUT", signal: options.signal,
      headers: {
        authorization: `Bearer ${token}`, "content-type": "application/json",
        "x-tinycloud-owner": `did:pkh:eip155:1:${other}`,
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
