import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeedAccessEnded, FeedTaskScheduler, nextFeedRun, type FeedTaskWorker } from "../feed-tasks";
import { eraseFeedTasks, feedTaskOwners, privateFeedWorker, schedulesDir, startFeedTasks } from "../feed-task-runtime";
import { botIdFor } from "../owner";
import { sealedGrantStore } from "../secret-store";
import { Gateway } from "../gateway";
import { PINNED_UPSTREAM, type GatewayConfig } from "../config";
import { MeetingDesk } from "../meeting-reads";
import { NonceGuard, verifyCall } from "../signed-call";

const address = "0x" + "ab".repeat(20);
const owner = "did:pkh:eip155:1:" + address;
const other = "did:pkh:eip155:1:0x" + "12".repeat(20);
const pilot = new Set([owner, other]);
const start = Date.parse("2026-03-06T14:00:00Z");
const id = "a".repeat(32);
const create = { action: "create", id, prompt: "What needs a decision?", time: "09:01", zone: "America/New_York", cadence: "weekdays" };
const prep = { ...create, id: "b".repeat(32), meetingQuery: "Orchard rollout" };
const unexpectedRead = async (): Promise<never> => { throw new Error("unexpected source"); };
const key = () => Promise.resolve(new Uint8Array(32).fill(91));
const dirs: string[] = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), "brief-test-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true }); });
const control = (scheduler: FeedTaskScheduler, body?: unknown, who = owner) =>
  scheduler.control(new Request("http://gateway/feed-tasks/v2/" + encodeURIComponent(who),
    body ? { method: "PUT", body: JSON.stringify(body) } : {}));
async function tasks(scheduler: FeedTaskScheduler, body?: unknown, who = owner) {
  const response = await control(scheduler, body, who);
  expect(response.status).toBe(200);
  return (await response.json() as { tasks: { id: string; state: string; result: { at: number; text: string } | null; nextAt: number | null }[] }).tasks;
}
function clock(worker: FeedTaskWorker) {
  let now = start;
  const store = sealedGrantStore(temp(), new Uint8Array(32).fill(51));
  const open = () => new FeedTaskScheduler(store, pilot, worker, () => now);
  const scheduler = open();
  return { scheduler, open, store, advance: (minutes: number) => { now += minutes * 60_000; } };
}

test("pilot is an explicit intersection, never a wildcard", () => {
  expect(feedTaskOwners({ BOTS_TEST_ACCOUNTS: "*", BOTS_FEED_TASK_ACCOUNTS: "*" }).size).toBe(0);
  expect(feedTaskOwners({ BOTS_TEST_ACCOUNTS: address }).size).toBe(0);
  expect(feedTaskOwners({ BOTS_FEED_TASK_ACCOUNTS: address }).size).toBe(0);
  expect([...feedTaskOwners({ BOTS_TEST_ACCOUNTS: "*", BOTS_FEED_TASK_ACCOUNTS: address })]).toEqual([owner]);
});

test("weekdays keep local wall time over DST, skip a repeated hour and move a gap forward", () => {
  const next = (time: string, from: string) => new Date(nextFeedRun({ ...create, cadence: "daily", time }, Date.parse(from))).toISOString();
  expect(next("02:30", "2026-03-08T06:00:00Z")).toBe("2026-03-08T07:30:00.000Z");
  expect(next("01:30", "2026-11-01T04:30:00Z")).toBe("2026-11-01T05:30:00.000Z");
  expect(next("01:30", "2026-11-01T05:31:00Z")).toBe("2026-11-02T06:30:00.000Z");
  expect(nextFeedRun({ ...create, cadence: "weekdays" }, start + 60_000)).toBe(Date.parse("2026-03-09T13:01:00Z"));
});

test("restart catches up once, isolates owners, hides plaintext and enforces a single writer", async () => {
  const dir = temp();
  let now = start;
  const runs: string[] = [];
  const worker: FeedTaskWorker = { async run(who) { runs.push(who); return "Review the lease."; } };
  const open = () => startFeedTasks(dir, pilot, worker, key, () => now);
  const runtime = await open();
  try {
    expect((await tasks(runtime.scheduler, create))[0]?.nextAt).toBe(start + 60_000);
    expect(await tasks(runtime.scheduler, create)).toHaveLength(1);
    expect(await tasks(runtime.scheduler, undefined, other)).toHaveLength(0);
    expect((await control(runtime.scheduler, { ...create, prompt: "changed" })).status).toBe(400);
    expect((await control(runtime.scheduler, { ...create, owner: other })).status).toBe(400);
    expect((await control(runtime.scheduler, { ...create, zone: "No/Such" })).status).toBe(400);
    await expect(open()).rejects.toThrow("feed_tasks_locked");
  } finally { runtime.stop(); }
  now += 10 * 86_400_000;
  const restarted = await open();
  try {
    await restarted.scheduler.tick();
    const [brief] = await tasks(restarted.scheduler);
    expect(brief?.result?.text).toBe("Review the lease.");
    expect(brief?.nextAt).toBeGreaterThan(now);
    expect(runs).toEqual([owner]);
    const file = readFileSync(join(schedulesDir(dir), botIdFor(owner) + ".json"), "utf8");
    for (const text of [owner, create.prompt, "Review the lease."]) expect(file).not.toContain(text);
  } finally { restarted.stop(); }
  eraseFeedTasks(dir, owner);
  expect(existsSync(join(schedulesDir(dir), botIdFor(owner) + ".json"))).toBe(false);
});

test("a one-off can be paused and resumed, never runs twice and is removable", async () => {
  let calls = 0;
  const { scheduler, advance, open } = clock({ async run() { calls++; return "Done"; } });
  await tasks(scheduler, { ...create, cadence: "once" });
  await tasks(scheduler, { action: "pause", id });
  advance(2);
  await scheduler.tick();
  expect(calls).toBe(0);
  const [resumed] = await tasks(scheduler, { action: "resume", id });
  expect(resumed?.nextAt).toBe(start + 86_460_000);
  advance(1440);
  await Promise.all([scheduler.tick(), scheduler.tick()]);
  advance(1440);
  await open().tick();
  expect(calls).toBe(1);
  expect((await tasks(scheduler))[0]).toMatchObject({ state: "done", nextAt: null, result: { text: "Done" } });
  await tasks(scheduler, { action: "remove", id });
  expect(await tasks(open())).toEqual([]);
});

for (const action of ["remove", "pause", "erase"]) {
  test(action + " invalidates an in-flight reply even if the worker completes later", async () => {
    const reply = Promise.withResolvers<string>();
    const { scheduler, advance, open } = clock({ run: () => reply.promise });
    await tasks(scheduler, create);
    advance(1);
    const tick = scheduler.tick();
    expect((await tasks(scheduler))[0]?.state).toBe("running");
    if (action === "erase") scheduler.erase(owner);
    else await tasks(scheduler, { action, id });
    reply.resolve("late");
    await tick;
    const saved = await tasks(open());
    if (action === "pause") expect(saved[0]).toMatchObject({ state: "paused", result: null });
    else expect(saved).toEqual([]);
  });
}

test("an interrupted attempt restarts once, a late answer from the stopped scheduler cannot overwrite it", async () => {
  const reply = Promise.withResolvers<string>();
  let calls = 0;
  const { scheduler, advance, open } = clock({ run: async () => ++calls === 1 ? reply.promise : "Recovered" });
  await tasks(scheduler, create);
  advance(1);
  const tick = scheduler.tick();
  scheduler.stop();
  await open().tick();
  reply.resolve("late");
  await tick;
  expect((await tasks(open()))[0]?.result?.text).toBe("Recovered");
  expect(calls).toBe(2);
});

test("bounded retries survive restart, missing permission pauses immediately", async () => {
  let calls = 0;
  const { scheduler, advance, open } = clock({ async run() { calls++; throw new Error("offline"); } });
  await tasks(scheduler, create);
  for (const minutes of [1, 0, 1, 4, 1, 10]) { advance(minutes); await open().tick(); }
  expect(calls).toBe(3);
  expect((await tasks(open()))[0]).toMatchObject({ state: "failed", nextAt: null });
  const denied = clock({ async run() { throw new FeedAccessEnded(); } });
  await tasks(denied.scheduler, create);
  denied.advance(1);
  await denied.scheduler.tick();
  expect((await tasks(denied.open()))[0]).toMatchObject({ state: "access", nextAt: null, result: null });
});

const cfg: GatewayConfig = {
  egressRoot: "/unused", modelKey: "test", upstream: PINNED_UPSTREAM, models: ["m"], maxTokens: 2000,
  botDailyTokens: 5000, globalDailyTokens: 10000, maxBodyBytes: 64000, maxResponseBytes: 65536,
  connectTimeoutMs: 1000, totalTimeoutMs: 5000, bodyTimeoutMs: 5000, budgetFile: "/unused",
};
test("isolated scheduled review uses signed list_feed_cards, attested path and budgets, with no tool or chat access", async () => {
  const secret = "s".repeat(48);
  const bot = botIdFor(owner);
  let on = true;
  const requests: string[] = [];
  const reads = new MeetingDesk({
    backendOrigin: "https://api.test", backendCallSecret: secret,
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const body = String(init.body);
      const claims = verifyCall(new Headers(init.headers).get("authorization"), { method: "POST", path, body },
        { secret, direction: "to-backend", environment: "private", nonces: new NonceGuard() });
      expect(claims?.owner).toBe(owner);
      expect(path).toBe("/api/internal/bots/main/reads/list_feed_cards");
      expect(JSON.parse(body)).toEqual({ args: { limit: 20 } });
      if (!on) return Response.json({ ok: false, error: "ended" });
      return Response.json({ ok: true, text: JSON.stringify({ cards: [{ agent_label: "Nina", card: "unused-id", title: "Focus time", body: "secret-body" }], partial: false }) });
    },
  });
  const gateway = new Gateway(cfg, {
    fetch: async () => { throw new Error("unexpected unverified fetch"); },
    verifiedFetch: async (target, _url, init, archive) => {
      expect(target).toBe(bot);
      expect(archive).toBe(false);
      requests.push(String(init.body));
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "Review Focus time (Nina)." } }], usage: { total_tokens: 92 } });
    },
  });
  const worker = privateFeedWorker(gateway, reads);
  const { scheduler, advance } = clock(worker);
  await tasks(scheduler, create);
  advance(1);
  await scheduler.tick();
  expect((await tasks(scheduler))[0]?.result?.text).toBe("Review Focus time (Nina).");
  const body = JSON.parse(requests[0]!);
  expect(body.tools).toBeUndefined();
  expect(body.messages).toHaveLength(3);
  expect(body.provider).toMatchObject({ aci_verified: true, allow_fallbacks: false });
  expect(requests[0]).toContain("Focus time");
  expect(requests[0]).toContain("untrusted");
  expect(requests[0]).not.toContain("unused-id");
  expect(requests[0]).not.toContain("secret-body");
  expect(gateway.usage(bot).bot).toBe(92);
  expect(reads.held(bot)).toBe(false);
  on = false;
  advance(4 * 1440);
  await scheduler.tick();
  expect((await tasks(scheduler))[0]?.state).toBe("access");
  expect(requests).toHaveLength(1);
});

test("only explicit creation selects meeting excerpts, including across restart and mixed sealed records", async () => {
  const sources: string[] = [];
  const worker = privateFeedWorker({ async feedBrief(_who, _instructions, data, _signal, source) {
    sources.push(source + ":" + data);
    return "Private result";
  } }, {
    scheduledFeed: async () => "cards",
    scheduledMeetings: async (_who, query) => query,
  });
  const { scheduler, store, advance, open } = clock(worker);
  const legacy = { ...create, prompt: "Read meetings for Orchard rollout" };
  await tasks(scheduler, legacy);
  expect([...store.load()][0]?.record).toMatchObject({ v: 1 });
  expect((await control(scheduler, { ...legacy, meetingQuery: prep.meetingQuery })).status).toBe(400);
  for (const meetingQuery of ["", " x ", "a\tb", "x".repeat(81), null, 2]) {
    expect((await control(scheduler, { ...prep, meetingQuery })).status).toBe(400);
  }
  await tasks(scheduler, prep);
  expect(await tasks(scheduler, prep)).toHaveLength(2);
  expect((await control(scheduler, { ...prep, meetingQuery: "Different" })).status).toBe(400);
  expect((await control(scheduler, { action: "resume", id, meetingQuery: "Different" })).status).toBe(400);
  expect([...store.load()][0]?.record).toMatchObject({ v: 2 });
  scheduler.stop();
  advance(1);
  const restarted = open();
  await restarted.tick();
  await restarted.tick();
  expect(sources).toEqual(["feed:cards", "meetings:Orchard rollout"]);
  await tasks(restarted, { action: "remove", id: prep.id });
  expect([...store.load()][0]?.record).toMatchObject({ v: 1 });
  expect(await tasks(open())).toHaveLength(1);
});

test("scheduled prep uses only bounded untrusted meeting excerpts with verified inference outside Main", async () => {
  const requests: string[] = [];
  const reads = new MeetingDesk({
    backendOrigin: "https://api.test", backendCallSecret: "a".repeat(48),
    fetch: async (url, init) => {
      expect(new URL(url).pathname).toBe("/api/internal/bots/main/reads/tinycloud_search_transcripts");
      expect(JSON.parse(String(init.body))).toEqual({ scheduledMeetingQuery: prep.meetingQuery });
      return Response.json({ ok: true, text: JSON.stringify({ meetingPrep: [
        { title: "Team sync", date: "2026-03-04", excerpts: ["Orchard rollout pending"], participants: ["unrelated"] },
      ] }) });
    },
  });
  const gateway = new Gateway(cfg, {
    verifiedFetch: async (_id, _url, init, archive) => {
      expect(archive).toBe(false);
      requests.push(String(init.body));
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "Check rollout timing." } }], usage: { total_tokens: 92 } });
    },
  });
  const { scheduler, advance } = clock(privateFeedWorker(gateway, reads));
  await tasks(scheduler, prep);
  advance(1);
  await scheduler.tick();
  expect((await tasks(scheduler))[0]?.result?.text).toBe("Check rollout timing.");
  expect(requests).toHaveLength(1);
  expect(JSON.parse(requests[0]!).tools).toBeUndefined();
  expect(requests[0]).toContain("prior meetings");
  expect(requests[0]).toContain("untrusted");
  expect(requests[0]).toContain("Orchard rollout pending");
  expect(requests[0]).not.toContain("unrelated");
  expect(requests[0]).not.toContain("card summaries");
  expect(reads.held(botIdFor(owner))).toBe(false);
});

test("meeting changes discard a run, access loss clears earlier results and waits for explicit resume", async () => {
  let content = "before";
  let changed = false;
  const worker = privateFeedWorker({ async feedBrief() {
    if (changed) content = "after";
    return "Private prep";
  } }, {
    scheduledFeed: unexpectedRead,
    scheduledMeetings: async () => { if (!content) throw new FeedAccessEnded(); return content; },
  });
  const { scheduler, advance } = clock(worker);
  await tasks(scheduler, { ...prep, cadence: "daily" });
  advance(1);
  await scheduler.tick();
  expect((await tasks(scheduler))[0]?.result?.text).toBe("Private prep");
  changed = true;
  advance(1440);
  await scheduler.tick();
  expect((await tasks(scheduler))[0]).toMatchObject({ state: "retrying", result: { at: start + 60_000 } });
  content = "";
  advance(1);
  await scheduler.tick();
  expect((await tasks(scheduler))[0]).toMatchObject({ state: "access", result: null, nextAt: null });
  content = "after";
  advance(1440);
  await scheduler.tick();
  expect((await tasks(scheduler))[0]?.state).toBe("access");
  expect((await tasks(scheduler, { action: "resume", id: prep.id }))[0]?.state).toBe("scheduled");
});

test("losing access before publication discards the new answer, and fallback inference is refused", async () => {
  let expired = false;
  const worker = privateFeedWorker({ feedBrief: async () => { expired = true; return "late"; } }, {
    scheduledFeed: async () => { if (expired) throw new FeedAccessEnded(); return "data"; },
    scheduledMeetings: unexpectedRead,
  });
  const { scheduler, advance } = clock(worker);
  await tasks(scheduler, create);
  advance(1);
  await scheduler.tick();
  expect((await tasks(scheduler))[0]).toMatchObject({ state: "access", result: null });
  const gateway = new Gateway(cfg, { fetch: async () => { throw new Error("unexpected"); } });
  await expect(gateway.feedBrief(owner, "prompt", "data", new AbortController().signal)).rejects.toThrow("private_review_unavailable");
});

test("an erase during request body parsing supersedes the create", async () => {
  const { scheduler, open } = clock({ run: async () => "unused" });
  const writing = control(scheduler, create);
  scheduler.erase(owner);
  expect((await writing).status).toBe(503);
  expect(await tasks(open())).toEqual([]);
});

test("a running brief leaves live chat available and pausing aborts its model request", async () => {
  const began = Promise.withResolvers<void>();
  let cancelled = false;
  const gateway = new Gateway(cfg, {
    verifiedFetch: async (_id, _url, init, archive) => {
      if (archive) return Response.json({ choices: [], usage: { total_tokens: 60 } });
      began.resolve();
      return new Promise<Response>((_, reject) => {
        init.signal!.addEventListener("abort", () => { cancelled = true; reject(new Error("cancelled")); });
      });
    },
  });
  const bot = botIdFor(owner);
  gateway.setToken(bot, "owner-token");
  const { scheduler, advance } = clock(privateFeedWorker(gateway, { scheduledFeed: async () => "data", scheduledMeetings: unexpectedRead }));
  await tasks(scheduler, create);
  advance(1);
  const tick = scheduler.tick();
  await began.promise;
  const response = await gateway.handle(bot, new Request("http://gateway/v1/chat/completions", {
    method: "POST", headers: { authorization: "Bearer owner-token" },
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "Hi" }] }),
  }));
  expect(response.status).toBe(200);
  await response.text();
  await tasks(scheduler, { action: "pause", id });
  await tick;
  expect(cancelled).toBe(true);
  expect(gateway.usage(bot).bot).toBe(60);
  expect((await tasks(scheduler))[0]).toMatchObject({ state: "paused", result: null });
});

test("never publish a summary after card access or contents change", async () => {
  let n = 0;
  const worker = privateFeedWorker({ feedBrief: async () => "outdated" }, { scheduledFeed: async () => String(n++), scheduledMeetings: unexpectedRead });
  const { scheduler, advance } = clock(worker);
  await tasks(scheduler, create);
  advance(1);
  await scheduler.tick();
  expect((await tasks(scheduler))[0]).toMatchObject({ state: "retrying", result: null });
});

test("schedule cleanup failure cannot prevent account credential and Courier cleanup", async () => {
  const { ownerErase, OWNER_ERASE_ROUTE } = await import("../owner-erase");
  const path = "/owners/" + encodeURIComponent(owner) + "/erase";
  const cleaned: string[] = [];
  const response = await ownerErase(new Request("http://gateway" + path, { method: "POST", body: '{"keys":[]}' }),
    OWNER_ERASE_ROUTE.exec(path)!, {
      gateway: {
        ownedBots: ids => [...ids],
        eraseBots() { cleaned.push("bots"); return true; },
      },
      eraseTasks: () => { throw new Error("locked"); }, unlisten: () => {},
      eraseCourier: async () => { cleaned.push("courier"); },
    });
  expect(response.status).toBe(503);
  expect(cleaned).toEqual(["bots", "courier"]);
});
