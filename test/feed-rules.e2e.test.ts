// The owner's approved Feed rules in real Chromium: a rule is approved from the suggestion, answers the next card it
// covers, says so with a link to revoke it, and ends when it is revoked. The page runs the real Home feed and store
// (frontend/src/harness/homeFeedOutboxHarness.ts); this test serves it and plays the node: SQL over HTTP on SQLite.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import {
  appendFeedResponse, feedResourceNames, initializeFeedDatabases, listFeedResponses, publishFeedCard, readFeedResponsePayload,
  type FeedCard, type FeedDatabase,
} from "@tinycloud/sdk-services/feed";
import type { OutboxPageApi } from "../frontend/src/harness/homeFeedOutboxHarness";

setDefaultTimeout(60_000);

declare global { interface Window { harness: OutboxPageApi } }

const HOME_FEED_RESOURCE = "xyz.tinycloud.tinychat/home_feed";
type Params = (string | number | null)[];
type Statement = { sql: string; params?: Params };

const databases = new Map<string, Database>();
function database(space: string, resource: string) {
  const key = `${space}|${resource}`;
  let found = databases.get(key);
  if (!found) { found = new Database(":memory:"); databases.set(key, found); }
  return found;
}
function run(db: Database, op: string, sql: string, params: Params) {
  const statement = db.query(sql);
  if (op === "query") {
    const rows = statement.values(...params);
    return { columns: statement.columnNames, rows, rowCount: rows.length };
  }
  const result = statement.run(...params);
  return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) };
}
function batch(db: Database, statements: Statement[]) {
  db.exec("BEGIN");
  try { const results = statements.map((item) => run(db, "execute", item.sql, item.params ?? [])); db.exec("COMMIT"); return { results }; }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}
function handle(space: string, resource: string): FeedDatabase {
  const db = database(space, resource);
  return {
    query: async (sql: string, params: Params = []) => ({ ok: true, data: run(db, "query", sql, params) }),
    execute: async (sql: string, params: Params = []) => ({ ok: true, data: run(db, "execute", sql, params) }),
    batch: async (statements: Statement[]) => ({ ok: true, data: batch(db, statements) }),
  } as unknown as FeedDatabase;
}

let server: ReturnType<typeof Bun.serve>;
let chrome: Browser;

beforeAll(async () => {
  const frontend = new URL("../frontend/", import.meta.url).pathname;
  const built = await Bun.build({
    entrypoints: [`${frontend}src/harness/homeFeedOutboxHarness.ts`],
    root: frontend,
    target: "browser",
    define: { "import.meta.env": JSON.stringify({ VITE_FEED_RULE_APPROVAL_ENABLED: "true" }), "process.env.NODE_ENV": '"production"' },
  });
  if (!built.success) throw new Error(built.logs.join("\n"));
  const bundle = await built.outputs[0]!.text();
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/bundle.js") return new Response(bundle, { headers: { "content-type": "text/javascript" } });
      if (url.pathname !== "/sql") return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Home</title><script type="module" src="/bundle.js"></script>', { headers: { "content-type": "text/html" } });
      const body = await request.json() as { space: string; resource: string; op: string; sql?: string; params?: Params; statements?: Statement[] };
      const db = database(body.space, body.resource);
      try { return Response.json({ ok: true, data: body.op === "batch" ? batch(db, body.statements!) : run(db, body.op, body.sql!, body.params ?? []) }); }
      catch (error) { return Response.json({ ok: false, error: { code: "SQL_ERROR", message: String(error) } }); }
    },
  });
  chrome = await chromium.launch({ headless: true });
}, 120_000);

afterAll(async () => {
  await Promise.race([chrome?.close(), Bun.sleep(10_000)]);
  server?.stop(true);
  for (const db of databases.values()) db.close();
});

function value<T>(result: { ok: boolean; data?: T; error?: { message?: string } }): T {
  if (!result.ok) throw new Error(result.error?.message);
  return result.data as T;
}
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const card = (cardId: string, title: string, payload: Record<string, unknown> = {}): FeedCard => ({
  cardId, revision: 1, issuanceId: `${cardId}-1`, kind: "decision", needsResponse: true, title, body: "One small change.", urgency: 1, createdAt: minutesAgo(30),
  choices: [{ id: "ok", label: "Looks good" }, { id: "hold", label: "Hold" }], payload: { type: "review", project: "website", priority: 3, outward: false, destructive: false, summary: title, ...payload },
});

async function open(context: BrowserContext, space: string): Promise<Page> {
  const page = await context.newPage();
  page.on("pageerror", (error) => console.log(`[pageerror] ${error.message}`));
  await page.goto(`${server.url}?space=${encodeURIComponent(space)}`);
  await page.waitForFunction(() => "harness" in window);
  await page.evaluate(() => window.harness.mount());
  return page;
}

/** An agent with three cards the owner answered the same way. */
async function setUp(context: BrowserContext) {
  const space = `rules-${crypto.randomUUID()}`;
  const names = value(feedResourceNames("xyz.tinycloud.tinychat/feed", "browseragent"));
  const output = handle(space, names.outputResource);
  const responses = handle(space, names.responseResource);
  value(await initializeFeedDatabases({ output, responses }));
  for (const [index, id] of ["one", "two", "three"].entries()) {
    value(await publishFeedCard(output, card(id, `Review change ${id}?`)));
    value(await appendFeedResponse(output, responses, { cardId: id, revision: 1, issuanceId: `${id}-1`, responseId: `tap-${id}`, kind: "answer", choiceId: "ok", createdAt: minutesAgo(20 - index) }));
  }
  // The page's own Home store creates the registry schema; the agent goes in once it exists.
  const first = await open(context, space);
  await first.locator("#home-empty-title").waitFor();
  const registry = database(space, HOME_FEED_RESOURCE);
  for (let attempt = 0; attempt < 200 && !registry.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'feed_agents'").get(); attempt++) await Bun.sleep(50);
  registry.query("INSERT INTO feed_agents (agent_id,agent_did,label,output_resource,response_resource,authorization_json) VALUES (?,?,?,?,?,?)")
    .run("browseragent", "did:key:browser-agent", "Web agent", names.outputResource, names.responseResource, "{}");
  await first.close();
  return {
    space, publish: async (next: FeedCard) => { value(await publishFeedCard(output, next)); },
    /** What the agent reads for one card. */
    async answers(cardId: string) {
      const rows = value(await listFeedResponses(responses)).filter((response) => response.cardId === cardId && response.kind !== "message");
      return Promise.all(rows.map(async (row) => ({ kind: row.kind, choiceId: row.choiceId, payload: value(await readFeedResponsePayload(responses, row))?.type })));
    },
  };
}

test("approve a rule, see it used with its revoke link, revoke it: the next card waits", async () => {
  const context = await chrome.newContext({ viewport: { width: 420, height: 900 } });
  const agent = await setUp(context);
  await agent.publish(card("before", "Pick a headline?", { project: "blog" }));

  const page = await open(context, agent.space);
  await page.getByRole("button", { name: "Review rule" }).click();
  await page.getByText("Approve this rule?").waitFor();
  await page.getByRole("button", { name: "Approve rule" }).click();
  await page.getByText("Rule approved.").waitFor();
  expect(await agent.answers("before")).toEqual([]);
  await page.close();

  // The agent asks twice more: one card the rule covers, one it never may.
  await agent.publish(card("covered", "Review the new footer?"));
  await agent.publish(card("urgent", "Review the outage fix?", { priority: 0 }));
  // Two tabs at once.
  const [tab, other] = await Promise.all([open(context, agent.space), open(context, agent.space)]);
  const update = tab.locator("[data-rule-uses]");
  await update.getByText("Review the new footer?").waitFor();
  expect(await update.textContent()).toContain("Your rule answered “Looks good” · Web agent");
  await other.locator("[data-rule-uses]").waitFor();
  expect(await agent.answers("covered")).toEqual([{ kind: "answer", choiceId: "ok", payload: "feed.rule-answer" }]);
  expect(await agent.answers("urgent")).toEqual([]);
  expect(await agent.answers("before")).toEqual([]);
  await other.close();

  const link = update.getByRole("link", { name: "Revoke rule" });
  expect(await link.getAttribute("href")).toMatch(/\?rules=[0-9a-f-]{36}$/);
  await link.click();
  await tab.getByRole("button", { name: /^Revoke rule: Answer “Looks good”/ }).click();
  await tab.locator('[aria-label="Ended rules"]').waitFor();
  await agent.publish(card("after", "Review the new header?"));
  await tab.close();

  const later = await open(context, agent.space);
  await later.getByRole("button", { name: /Review the new header\?/ }).first().waitFor();
  // The update is still there until the owner is done with it.
  await later.locator("[data-rule-uses]").waitFor();
  await later.getByRole("button", { name: "Got it: Review the new footer?" }).click();
  await later.locator("[data-rule-uses]").waitFor({ state: "detached" });
  expect(await agent.answers("after")).toEqual([]);
  expect(await agent.answers("covered")).toHaveLength(1);
  await context.close();
});
