import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GatewayConfig, PINNED_UPSTREAM } from "../config";
import { eraseFeedPosts, startFeedPosts } from "../feed-post-runtime";
import { PrivateFeedPosts, POST_TOOL, isFeedPolicy } from "../feed-posts";
import { Gateway } from "../gateway";
import { botIdFor } from "../owner";
import type { GrantStore } from "../secret-store";

const cfg: GatewayConfig = {
  egressRoot: "/egress", modelKey: "fixture", upstream: PINNED_UPSTREAM, models: ["z-ai/glm-5.2"],
  maxTokens: 100, botDailyTokens: 1000, globalDailyTokens: 1500,
  maxBodyBytes: 4096, maxResponseBytes: 1024 * 1024,
  connectTimeoutMs: 1000, totalTimeoutMs: 5000, bodyTimeoutMs: 30_000, budgetFile: "/unused",
};
const owner = "did:pkh:eip155:1:0x" + "1".repeat(40);
const other = "did:pkh:eip155:1:0x" + "2".repeat(40);
const token = "b".repeat(64);
const key = "a".repeat(32);
const main = botIdFor(owner);
const sibling = botIdFor(owner, key);
const card = { topic: "meeting", intent: "post", title: "Budget decision", body: "Wait until Friday.\nRecheck projections." };
const owners = new Set([owner, other]);
const memory = (): GrantStore => ({ load: () => [], save() {}, remove() {} });
const control = (posts: PrivateFeedPosts, command?: unknown, who = owner) =>
  posts.control(new Request("http://gateway/feed-posts/" + encodeURIComponent(who),
    command ? { method: "PUT", body: JSON.stringify(command) } : {}));
const mode = (mode: string, bot = "main", topic = "meeting") => ({ action: "set_mode", bot, topic, mode });
type View = { posts: { id: string; state: string; bot: string }[]; rules: unknown[] };
const view = async (posts: PrivateFeedPosts, who = owner) => (await (await control(posts, undefined, who)).json()) as View;
type Reply = { error?: { message: string }; result?: { tools?: { name: string }[]; content?: { type: string; text: string }[]; isError?: boolean } };
function setup() {
  let clock = Date.now();
  const posts = new PrivateFeedPosts(memory(), owners);
  const gateway = new Gateway(cfg, { now: () => clock, privateFeed: posts });
  gateway.setToken(main, token);
  gateway.setToken(sibling, token, main, key);
  const rpc = async (id: string, args?: unknown, path = "/v1/mcp/app") => {
    const response = await gateway.handle(id, new Request("http://gateway" + path, {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: args ? "tools/call" : "tools/list",
        params: args ? { name: POST_TOOL, arguments: args } : {} }),
    }));
    expect(response.status).toBe(200);
    return await response.json() as Reply;
  };
  const names = async (id: string, path?: string) => (await rpc(id, undefined, path)).result!.tools!.map(t => t.name);
  const send = async (id: string, args: unknown = card) => (await rpc(id, args)).result!;
  return { gateway, posts, names, send, rpc, expire() { clock += 901_000; } };
}

test("only enrolled private app identities can discover or use posting", async () => {
  const { gateway, names, rpc, send, posts } = setup();
  expect(await names(main)).toContain(POST_TOOL);
  expect(await names(sibling)).toContain(POST_TOOL);
  expect(await names(main, "/v1/mcp")).not.toContain(POST_TOOL);
  expect((await rpc(main, card, "/v1/mcp")).error).toBeDefined();
  const outsider = "3".repeat(64);
  gateway.setToken(outsider, token);
  expect(await names(outsider)).not.toContain(POST_TOOL);
  gateway.setToken(sibling, token, main, "c".repeat(32));
  expect(await names(sibling)).not.toContain(POST_TOOL);
  expect(gateway.beginTurn(sibling, true)).toBeUndefined();
  expect((await send(sibling)).isError).toBe(true);
  gateway.beginTurn(main, true);
  for (const extra of [{ bot: key }, { owner: other }, { state: "published" }, { url: "https://example.org" }]) {
    expect((await send(main, { ...card, ...extra })).isError).toBe(true);
  }
  expect((await view(posts)).posts).toEqual([]);
});

test("only a current owner turn can post, even when re-registering a warm sandbox", async () => {
  const { gateway, send, expire, posts } = setup();
  expect((await send(main)).isError).toBe(true);
  gateway.beginTurn(main, false);
  expect((await send(main)).isError).toBe(true);
  gateway.beginTurn(main, true);
  expire();
  expect((await send(main)).isError).toBe(true);
  gateway.beginTurn(main, true);
  await gateway.endTurn(main);
  expect((await send(main)).isError).toBe(true);
  gateway.beginTurn(main, true);
  gateway.setToken(main, token);
  expect((await send(main)).isError).toBe(true);
  gateway.beginTurn(main, true);
  const inflight = send(main);
  gateway.beginTurn(main, true);
  expect((await inflight).isError).toBe(true);
  expect((await view(posts)).posts).toEqual([]);
});

test("gateway derives the author and returns no other cards, identifiers or owner data", async () => {
  const { gateway, send, posts } = setup();
  expect((await control(posts, mode("auto"))).status).toBe(200);
  gateway.beginTurn(sibling, true);
  gateway.beginTurn(main, true);
  const submitted = await send(sibling);
  expect(submitted.content).toEqual([{ type: "text", text: JSON.stringify({ state: "published" }) }]);
  expect((await send(main)).content![0]!.text).toBe(JSON.stringify({ state: "published" }));
  expect((await send(main, { ...card, topic: "article", intent: "suggest" })).content![0]!.text).toContain("published");
  expect((await view(posts)).posts.map(p => [p.bot, p.state])).toEqual([
    ["main", "published"], ["main", "published"], [key, "published"],
  ]);
  expect(await view(posts, other)).toEqual({ posts: [], rules: [] });
});

test("only fixed policy fields and values may reach the owner-turn prompt", () => {
  const policy = { meeting: "off", conversation: "ask", article: "auto", other: "direct" };
  expect(isFeedPolicy(policy)).toBe(true);
  for (const invalid of [null, [], {}, { ...policy, extra: "untrusted topic" }, { ...policy, meeting: "untrusted topic" }]) {
    expect(isFeedPolicy(invalid)).toBe(false);
  }
});

test("existing automatic and proactive rules retain review, limits and live revocation", async () => {
  const { gateway, send, posts } = setup();
  await control(posts, mode("proactive", key));
  await control(posts, mode("auto", key, "article"));
  expect(gateway.beginTurn(main, true)).toEqual({ meeting: "direct", article: "direct", conversation: "direct", other: "direct" });
  expect(gateway.beginTurn(sibling, false)).toBeUndefined();
  expect(gateway.beginTurn(sibling, true)).toEqual({ meeting: "proactive", article: "auto", conversation: "direct", other: "direct" });
  const idea = { ...card, topic: "article", intent: "suggest" };
  expect((await send(sibling, idea)).content![0]!.text).toContain("pending");
  expect((await send(sibling, { ...idea, title: "Another" })).isError).toBe(true);
  expect((await send(sibling)).content![0]!.text).toContain("pending");
  await control(posts, mode("off", key));
  expect((await send(sibling)).isError).toBe(true);
  expect((await send(sibling, { ...card, topic: "other" })).content![0]!.text).toContain("published");
  expect((await send(sibling, { ...card, title: "Fourth", topic: "other" })).isError).toBe(true);
  expect(gateway.beginTurn(sibling, true)?.meeting).toBe("off");
  expect((await view(posts)).posts).toHaveLength(3);
});

test("retries cannot promote drafts, duplicate suggestions or undo a decision", async () => {
  const posts = new PrivateFeedPosts(memory(), owners);
  await control(posts, mode("ask"));
  expect(posts.submit(main, "main", card)).toEqual({ state: "pending" });
  const id = (await view(posts)).posts[0]!.id;
  await control(posts, mode("auto"));
  expect(posts.submit(main, "main", card)).toEqual({ state: "pending" });
  expect((await control(posts, { action: "approve", id }, other)).status).toBe(409);
  expect((await control(posts, { action: "approve", id })).status).toBe(200);
  expect((await control(posts, { action: "dismiss", id })).status).toBe(409);
  expect(posts.submit(main, "main", { ...card, intent: "suggest" })).toHaveProperty("error");
  expect((await view(posts)).posts).toHaveLength(1);
  const stale = control(posts, mode("auto", key));
  posts.erase(owner);
  expect((await stale).status).toBe(409);
  expect(await view(posts)).toEqual({ posts: [], rules: [] });
});

test("malformed text and full inboxes fail without evicting any existing card", async () => {
  const posts = new PrivateFeedPosts(memory(), owners);
  for (const fields of [{ body: "\u202efake" }, { title: "one\ntwo" }, { title: " " }, { title: "x".repeat(141) },
    { body: "y".repeat(3001) }, { topic: "all" }, { intent: "publish" }]) {
    expect(posts.submit(main, "main", { ...card, ...fields })).toHaveProperty("error");
  }
  await control(posts, mode("ask"));
  const insert = (index: number) => posts.submit(main, "main", { ...card, title: "Card " + index });
  for (let i = 0; i < 12; i++) expect(insert(i)).toEqual({ state: "pending" });
  expect(insert(12)).toHaveProperty("error");
  await control(posts, mode("auto"));
  for (let i = 12; i < 40; i++) expect(insert(i)).toEqual({ state: "published" });
  expect(insert(40)).toHaveProperty("error");
  expect((await view(posts)).posts).toHaveLength(40);
});

test("a failed rule save blocks further automatic posts for that account", async () => {
  const store = memory();
  const posts = new PrivateFeedPosts(store, owners);
  await control(posts, mode("auto"));
  store.save = () => { throw new Error("disk full"); };
  expect((await control(posts, mode("off"))).status).toBe(503);
  store.save = () => {};
  expect(posts.submit(main, "main", card)).toHaveProperty("error");
  expect(posts.tool(main)).toBeUndefined();
  expect(posts.submit(botIdFor(other), "main", card)).toEqual({ state: "published" });
});

test("encrypted state survives restart, rejects a bad key or damaged data and erases with the pilot off", async () => {
  const root = mkdtempSync(join(tmpdir(), "one-private-posts-"));
  const start = (value = 31) => startFeedPosts(root, owners, async () => new Uint8Array(32).fill(value));
  let runtime = await start();
  try {
    expect(runtime.posts.submit(main, "main", card)).toEqual({ state: "published" });
    await control(runtime.posts, mode("off"));
    const file = join(root, "feed-posts-v1", main + ".json");
    const sealed = readFileSync(file, "utf8");
    for (const value of [card.title, owner, "meeting"]) expect(sealed).not.toContain(value);
    await expect(start()).rejects.toThrow("feed_posts_locked");
    runtime.stop();
    runtime = await start();
    expect((await view(runtime.posts)).posts).toHaveLength(1);
    expect(runtime.posts.submit(main, "main", card)).toHaveProperty("error");
    runtime.stop();
    runtime = await start(32);
    expect((await control(runtime.posts)).status).toBe(503);
    runtime.stop();
    writeFileSync(file, "{");
    runtime = await start();
    expect((await control(runtime.posts)).status).toBe(503);
    runtime.stop();
    eraseFeedPosts(root, owner);
    expect(existsSync(file)).toBe(false);
  } finally {
    runtime.stop();
    rmSync(root, { force: true, recursive: true });
  }
});
