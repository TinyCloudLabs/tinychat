// The Home feed's page-close outbox in real Chromium. The page runs the real Home feed and store
// (frontend/src/harness/homeFeedOutboxHarness.ts); this test serves it and plays the node: SQL over HTTP on SQLite,
// with a write that can be held back. A tab is closed during the 5 s undo, or right after it while
// the write is still in flight, then Home is opened again in the same browser profile.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { OPENKEY_ONE_TAP_VALID_RECORD } from "../frontend/src/feed/sitrep.conformance";
import { FROZEN_SITREP_RECORDS } from "../frontend/src/feed/sitrep.fixtures";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright";
import {
  appendFeedMessage, feedResourceNames, initializeFeedDatabases, listFeedResponses, publishFeedCard, readFeedResponsePayload,
  type FeedCard, type FeedDatabase, type FeedResponse,
} from "@tinycloud/sdk-services/feed";
import type { OutboxPageApi } from "../frontend/src/harness/homeFeedOutboxHarness";

setDefaultTimeout(60_000);

declare global { interface Window { harness: OutboxPageApi } }

const HOME_FEED_RESOURCE = "xyz.tinycloud.tinychat/home_feed";
type Params = (string | number | null)[];
type Statement = { sql: string; params?: Params };

/** One SQLite database per space and resource, as the node keeps them. */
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
function handle(space: string, resource: string): FeedDatabase {
  const db = database(space, resource);
  return {
    query: async (sql: string, params: Params = []) => ({ ok: true, data: run(db, "query", sql, params) }),
    execute: async (sql: string, params: Params = []) => ({ ok: true, data: run(db, "execute", sql, params) }),
    async batch(statements: Statement[]) {
      db.exec("BEGIN");
      try { const results = statements.map((item) => run(db, "execute", item.sql, item.params ?? [])); db.exec("COMMIT"); return { ok: true, data: { results } }; }
      catch (error) { db.exec("ROLLBACK"); throw error; }
    },
  } as unknown as FeedDatabase;
}

/** Writes to a responses database wait this long first (a slow node), and are dropped if the page is gone by then. */
let writeDelayMs = 0;
/** Settles when a held-back write reaches the node, and when it has then landed or been dropped. */
let writeArrived = Promise.withResolvers<void>();
let heldBackWrite = Promise.withResolvers<"landed" | "dropped">();
/** Every response write that reached SQLite, in order. */
const landed: { space: string; at: number }[] = [];

let server: ReturnType<typeof Bun.serve>;
let chrome: Browser;
let bundle: string;
const shots = process.env.FEED_DONE_SHOTS;
const css = process.env.FEED_DONE_CSS;
const baseline = process.env.FEED_DONE_BASELINE;

beforeAll(async () => {
  const frontend = new URL("../frontend/", import.meta.url).pathname;
  const built = await Bun.build({
    entrypoints: [`${frontend}src/harness/homeFeedOutboxHarness.ts`],
    root: frontend,
    target: "browser",
    define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' },
  });
  if (!built.success) throw new Error(built.logs.join("\n"));
  bundle = await built.outputs[0]!.text();
  const baselineBundle = baseline ? await Bun.file(baseline).text() : undefined;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/bundle.js") return new Response(bundle, { headers: { "content-type": "text/javascript" } });
      if (url.pathname === "/baseline.js" && baselineBundle) return new Response(baselineBundle, { headers: { "content-type": "text/javascript" } });
      if (url.pathname === "/feed.css" && css) return new Response(Bun.file(css), { headers: { "content-type": "text/css" } });
      if (url.pathname !== "/sql") return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Feed</title>${css ? '<link rel="stylesheet" href="/feed.css"><script>document.documentElement.classList.toggle("dark",matchMedia("(prefers-color-scheme: dark)").matches)</script>' : '<style>.hidden{display:none}.pointer-events-none{pointer-events:none}</style>'}<script type="module" src="${url.searchParams.has("baseline") ? "/baseline.js" : "/bundle.js"}"></script>`, { headers: { "content-type": "text/html" } });
      const body = await request.json() as { space: string; resource: string; op: string; sql?: string; params?: Params; statements?: Statement[] };
      const db = database(body.space, body.resource);
      try {
        if (body.op !== "batch") return Response.json({ ok: true, data: run(db, body.op, body.sql!, body.params ?? []) });
        if (body.resource.includes("/feed_responses_") && writeDelayMs > 0) {
          writeArrived.resolve();
          await Bun.sleep(writeDelayMs);
          // The tab closed while this write was on its way: it never reached the node.
          if (request.signal.aborted) { heldBackWrite.resolve("dropped"); return new Response(null, { status: 499 }); }
          heldBackWrite.resolve("landed");
        }
        db.exec("BEGIN");
        try {
          const results = body.statements!.map((item) => run(db, "execute", item.sql, item.params ?? []));
          db.exec("COMMIT");
          if (body.resource.includes("/feed_responses_")) landed.push({ space: body.space, at: Date.now() });
          return Response.json({ ok: true, data: { results } });
        } catch (error) { db.exec("ROLLBACK"); throw error; }
      } catch (error) {
        return Response.json({ ok: false, error: { code: "SQL_ERROR", message: String(error) } });
      }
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

const CARD: FeedCard = { cardId: "flight", revision: 1, issuanceId: "flight-1", kind: "ask", needsResponse: true, title: "Book the Thursday flight?", body: "The 09:10 has two seats left.", urgency: 2, createdAt: new Date().toISOString(),
  choices: [{ id: "go", label: "Go" }, { id: "hold", label: "Hold" }] };

/** A space with one connected agent and its card, seeded as the agent would publish it. */
async function seed(space: string, card = CARD, publisher = { id: "browseragent", did: "did:key:browser-agent", label: "Travel agent" }) {
  const names = value(feedResourceNames("xyz.tinycloud.tinychat/feed", publisher.id));
  const output = handle(space, names.outputResource);
  const responses = handle(space, names.responseResource);
  value(await initializeFeedDatabases({ output, responses }));
  value(await publishFeedCard(output, card));
  // The page's own Home store creates the registry schema; the agent row goes in once it exists.
  return { output, responses, register() {
    database(space, HOME_FEED_RESOURCE).query("INSERT INTO feed_agents (agent_id,agent_did,label,output_resource,response_resource,authorization_json) VALUES (?,?,?,?,?,?)")
      .run(publisher.id, publisher.did, publisher.label, names.outputResource, names.responseResource, "{}");
  } };
}

/**
 * Polls the page from the test until `check` holds. The page's clock is faked, and Playwright's
 * own waitForFunction polls on that clock's animation frames.
 */
async function until(page: Page, check: () => boolean, what: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await page.evaluate(check)) return;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function open(context: BrowserContext, space: string, mount = true, useBaseline = false): Promise<Page> {
  const page = await context.newPage();
  page.on("pageerror", (error) => console.log(`[pageerror] ${error.message}`));
  await page.goto(`${server.url}?space=${encodeURIComponent(space)}${useBaseline ? "&baseline" : ""}`, { waitUntil: "domcontentloaded" });
  await until(page, () => "harness" in window, "the harness");
  if (mount) await page.evaluate(() => window.harness.mount());
  return page;
}
async function stored(responses: FeedDatabase): Promise<FeedResponse[]> {
  return value(await listFeedResponses(responses));
}
/** A first visit creates the space's registry; the agent registers; then the owner opens Home and sees the card. */
async function registerAgent(context: BrowserContext, space: string, agent: { register(): void }) {
  const setup = await open(context, space);
  // The heading's line shows while loading too; the empty card shows once the store has loaded.
  await setup.locator("#home-empty-title").waitFor();
  // The page reads before it creates: on a new space the registry exists once its first read has failed and the batch has run.
  const registry = database(space, HOME_FEED_RESOURCE);
  for (let attempt = 0; attempt < 200 && !registry.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'feed_agents'").get(); attempt++) await Bun.sleep(50);
  agent.register();
  await setup.close();
}
async function firstVisit(context: BrowserContext, space: string, agent: { register(): void }) {
  await registerAgent(context, space, agent);
  const page = await open(context, space);
  // Needs you opens its first card (TC-2941); a card shown as a row opens with a tap.
  const go = page.getByRole("button", { name: /^Go/ });
  const row = page.getByRole("button", { name: "Travel agent. Book the Thursday flight?", exact: true });
  await Promise.race([go.waitFor(), row.waitFor()]);
  if (!(await go.isVisible())) await row.click();
  await go.waitFor();
  return page;
}

describe("Home's page-close outbox in Chromium", () => {
  for (const when of ["during the 5 s undo", "right after the undo, with the write still in flight"] as const) {
    test(`closing the tab ${when}: reopening Home stores the answer exactly once, with its original responseId`, async () => {
      const space = `outbox-${crypto.randomUUID()}`;
      const agent = await seed(space);
      const context = await chrome.newContext();
      // The page's clock is driven by the test, so the 5 s undo takes no real time.
      await context.clock.install();
      const page = await firstVisit(context, space, agent);

      await page.getByRole("button", { name: /^Go/ }).click();
      let heldBack: "landed" | "dropped" | undefined;
      if (when === "during the 5 s undo") await page.clock.runFor(1500);
      else {
        writeDelayMs = 1500;
        writeArrived = Promise.withResolvers();
        heldBackWrite = Promise.withResolvers();
        // The countdown ends and the write leaves; the node is slow to take it.
        await page.clock.runFor(5000);
        await writeArrived.promise;
        await until(page, () => Object.keys(window.harness.outbox()).length === 1, "the held answer");
      }
      await page.close({ runBeforeUnload: true });
      if (writeDelayMs) { heldBack = await heldBackWrite.promise; writeDelayMs = 0; }
      const landedBeforeReopen = landed.filter((write) => write.space === space).length;

      const reopened = await open(context, space, false);
      const held = await reopened.evaluate(() => window.harness.outbox());
      // The closing tab's own write never reached the node: what follows is the resend path, not the dedupe path.
      expect(landedBeforeReopen).toBe(0);
      if (when !== "during the 5 s undo") expect(heldBack).toBe("dropped");
      console.log(`[${when}] in-flight write: ${heldBack ?? "none"}; writes landed before reopening: ${landedBeforeReopen}; held at reopen: ${JSON.stringify(Object.values(held))}`);
      expect(Object.keys(held)).toHaveLength(1);
      const entry = JSON.parse(Object.values(held)[0]!) as { responseId: string; choiceId: string };
      expect(entry.choiceId).toBe("go");

      await reopened.evaluate(() => window.harness.mount());
      await until(reopened, () => Object.keys(window.harness.outbox()).length === 0, "the outbox to empty");
      // An answered card leaves Needs you: it is in Pending, short until tapped open.
      await reopened.getByRole("button", { name: /^Travel agent\. Book the Thursday flight\?/ }).click();
      await reopened.getByText("You chose Go.").waitFor();
      await reopened.getByText("Sent when you opened TinyCloud One again.").waitFor();
      const rows = await stored(agent.responses);
      console.log(`[${when}] stored after reopening: ${JSON.stringify(rows.map((row) => [row.responseId, row.kind, row.choiceId]))}`);
      expect(rows.map((row) => [row.responseId, row.kind, row.choiceId])).toEqual([[entry.responseId, "answer", "go"]]);
      expect(await reopened.evaluate(() => window.harness.outbox())).toEqual({});
      await context.close();
    });
  }

  test("a card replaced before Home reopens gets no write, and its refusal line shows", async () => {
    const space = `outbox-${crypto.randomUUID()}`;
    const agent = await seed(space);
    const context = await chrome.newContext();
    await context.clock.install();
    const page = await firstVisit(context, space, agent);

    await page.getByRole("button", { name: /^Go/ }).click();
    await page.clock.runFor(1500);
    await page.close({ runBeforeUnload: true });
    value(await publishFeedCard(agent.output, { ...CARD, revision: 2, issuanceId: "flight-2", title: "Book the Friday flight?" }));

    const reopened = await open(context, space, false);
    expect(Object.keys(await reopened.evaluate(() => window.harness.outbox()))).toHaveLength(1);
    await reopened.evaluate(() => window.harness.mount());
    const line = reopened.getByText("This card changed. Answer the newer version.");
    await line.waitFor();
    console.log(`[replaced] refusal line: ${JSON.stringify(await line.textContent())}`);
    expect(await line.textContent()).toBe("Not sent: Go. This card changed. Answer the newer version.");
    await reopened.getByRole("button", { name: "Show the newer version" }).waitFor();
    expect(await stored(agent.responses)).toEqual([]);
    expect(await reopened.evaluate(() => window.harness.outbox())).toEqual({});
    await context.close();
  });
});

const APPROVAL = "Approve itinerary access?";
const NEXT = "Keep the morning train?";
const CODE = "DEMO-8462";
function request(codeExpected = true, expiresIn = 90_000, status: "open" | "expired" = "open", from = "Travel agent"): FeedCard {
  const now = Date.now();
  const issuedAt = new Date(now - 120_000).toISOString();
  const record = { ...OPENKEY_ONE_TAP_VALID_RECORD, title: APPROVAL, from, status, body: "Read access for the demo trip.",
    permissions: "Read demo itineraries", createdAt: issuedAt, updatedAt: issuedAt, issuedAt, codeExpected, expiresAt: new Date(now + expiresIn).toISOString(),
    ...(codeExpected ? { url: "https://openkey.so/delegate?fixture=demo" } : {}) };
  return { ...CARD, kind: "approval", cardId: "itinerary-access", issuanceId: "access-1", choices: undefined, title: APPROVAL,
    body: record.body, createdAt: new Date(now - 60_000).toISOString(), payload: { sitrep: { version: 1, record } } };
}

async function shot(page: Page, mode: string, state: string, directory = shots) {
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, `${mode}-${state}.png`), animations: "disabled", timeout: 20_000 });
}

const layouts = shots ? ["desktop-light", "desktop-dark", "phone-light", "phone-dark"] : ["desktop-light", "phone-light"];

async function showApproval(page: Page, control: Locator) {
  // On phones the first card can already be open when the registry read arrives.
  const row = page.locator("[data-card-row]").filter({ hasText: APPROVAL });
  await row.or(control).filter({ visible: true }).first().waitFor();
  if (await row.isVisible() && !(await control.isVisible())) await row.press("Enter");
  await control.waitFor();
}

function cardRow(page: Page, title: string, agent = "Travel agent") {
  return page.getByRole("button", { name: `${agent}. ${title}` });
}

function commentField(page: Page) {
  return page.getByRole("textbox", { name: /^Leave a comment for/ });
}

async function editComment(page: Page) {
  const field = commentField(page);
  if (!(await field.isVisible())) await page.getByRole("button", { name: /^Leave a comment for/ }).press("Enter");
  await field.waitFor();
  return field;
}

async function openQuestion(page: Page, title = CARD.title, agent = "Travel agent") {
  const row = cardRow(page, title, agent);
  const expanded = page.locator("article").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
  await row.or(expanded).filter({ visible: true }).first().waitFor();
  if (await row.isVisible()) await row.press("Enter");
  return editComment(page);
}

async function closeQuestion(page: Page, title = CARD.title) {
  const dialog = page.getByRole("dialog", { name: title, exact: true });
  if (await dialog.isVisible()) await dialog.getByRole("button", { name: "Close", exact: true }).press("Enter");
  else await page.locator("[data-card-fold]").press("Enter");
  await commentField(page).waitFor({ state: "hidden" });
  await page.locator("[data-desktop-card-dim]").first().waitFor({ state: "detached" });
}

function draftBrowser(phone = false) {
  return chrome.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1360, height: 950 },
    isMobile: phone, hasTouch: phone, reducedMotion: "reduce" });
}

for (const phone of [false, true]) test(`Feed comment drafts survive folding, Decide and Chat (${phone ? "phone" : "wide"})`, async () => {
  for (const useBaseline of baseline ? [true, false] : [false]) {
    const context = await draftBrowser(phone);
    try {
      const space = `draft-journey-${crypto.randomUUID()}`;
      const agent = await seed(space);
      value(await publishFeedCard(agent.output, { ...CARD, title: NEXT, cardId: "train", issuanceId: "train-1" }));
      await registerAgent(context, space, agent);
      const page = await open(context, space, true, useBaseline);
      page.setDefaultTimeout(7500);
      const note = "Please check whether the fare includes a bag.";
      await (await openQuestion(page)).fill(note);
      await closeQuestion(page);
      expect(await (await openQuestion(page, NEXT)).inputValue()).toBe("");
      await closeQuestion(page, NEXT);
      expect(await (await openQuestion(page)).inputValue()).toBe(useBaseline ? "" : note);
      await closeQuestion(page);
      const decide = page.getByRole("button", { name: /^Decide view:/ });
      await decide.press("Enter");
      expect(await (await openQuestion(page)).inputValue()).toBe(useBaseline ? "" : note);
      await closeQuestion(page);
      await decide.press("Enter");
      expect(await decide.getAttribute("aria-pressed")).toBe("false");
      await page.evaluate(() => window.harness.showChat());
      await page.getByRole("main").getByText("Chat", { exact: true }).waitFor();
      await page.evaluate(() => window.harness.mount());
      const field = await openQuestion(page);
      await shot(page, `${useBaseline ? "main" : "draft"}-${phone ? "phone" : "wide"}`, "after-chat", process.env.FEED_DRAFT_SHOTS);
      expect(await field.inputValue()).toBe(useBaseline ? "" : note);
      expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(note);
      await field.fill("");
      await closeQuestion(page);
      expect(await (await openQuestion(page)).inputValue()).toBe("");
      expect(await stored(agent.responses)).toEqual([]);
    } finally { await context.close(); }
  }
});

test("Feed comment drafts clear on account switch, sign-out, reload and tab close", async () => {
  const context = await draftBrowser();
  try {
    const a = `draft-a-${crypto.randomUUID()}`;
    const b = `draft-b-${crypto.randomUUID()}`;
    for (const space of [a, b]) await registerAgent(context, space, await seed(space));
    const page = await open(context, a);
    page.setDefaultTimeout(7500);
    await (await openQuestion(page)).fill("For the first account only.");
    await page.evaluate(() => window.harness.showChat());
    await page.evaluate(() => window.harness.mount());
    expect(await (await openQuestion(page)).inputValue()).toBe("For the first account only.");
    const signIn = (space: string) => page.evaluate((next) => window.harness.signIn(next), space);
    await signIn(b);
    expect(await (await openQuestion(page)).inputValue()).toBe("");
    await (await editComment(page)).fill("For the second account only.");
    await signIn(a);
    expect(await (await openQuestion(page)).inputValue()).toBe("");
    await (await editComment(page)).fill("Draft before sign-out.");
    await page.evaluate(() => window.harness.signOut());
    await page.getByText("Signed out", { exact: true }).waitFor();
    await signIn(a);
    expect(await (await openQuestion(page)).inputValue()).toBe("");
    await (await editComment(page)).fill("Draft before reload.");
    await page.reload();
    await until(page, () => "harness" in window, "the harness");
    await page.evaluate(() => window.harness.mount());
    expect(await (await openQuestion(page)).inputValue()).toBe("");
    await (await editComment(page)).fill("Draft before closing the tab.");
    await page.close();
    expect(await (await openQuestion(await open(context, a))).inputValue()).toBe("");
  } finally { await context.close(); }
});

test("Feed comment drafts distinguish agents with identical card identities", async () => {
  const context = await draftBrowser();
  try {
    const space = `draft-agents-${crypto.randomUUID()}`;
    const travel = await seed(space);
    const rail = await seed(space, CARD, { id: "railagent", did: "did:key:rail-agent", label: "Rail agent" });
    await registerAgent(context, space, { register() { travel.register(); rail.register(); } });
    const page = await open(context, space);
    page.setDefaultTimeout(7500);
    await (await openQuestion(page)).fill("Only for the travel agent.");
    await closeQuestion(page);
    const other = await openQuestion(page, CARD.title, "Rail agent");
    expect(await other.inputValue()).toBe("");
    await other.fill("Only for the rail agent.");
    await closeQuestion(page);
    expect(await (await openQuestion(page)).inputValue()).toBe("Only for the travel agent.");
  } finally { await context.close(); }
});

test("Feed comment drafts follow a reply-only revision, not a new question or its History row", async () => {
  const context = await draftBrowser();
  try {
    const space = `draft-question-${crypto.randomUUID()}`;
    const agent = await seed(space);
    const page = await firstVisit(context, space, agent);
    page.setDefaultTimeout(7500);
    const note = "Only hold a Thursday seat.";
    await (await editComment(page)).fill(note);
    await closeQuestion(page);
    const publish = async (card: FeedCard) => {
      value(await publishFeedCard(agent.output, card));
      await page.evaluate(() => window.harness.notify());
    };
    const reply = { ...CARD, revision: 2, issuanceId: "flight-2", payload: { replies: [{ text: "The fare includes a bag." }] } };
    await publish(reply);
    await page.locator('[data-card-key*="flight-2"]').first().waitFor({ state: "attached" });
    expect(await (await openQuestion(page)).inputValue()).toBe(note);
    await closeQuestion(page);
    const newQuestion = { ...CARD, revision: 3, issuanceId: "flight-3", title: "Book the Friday flight?" };
    await publish(newQuestion);
    const newer = page.getByRole("button", { name: "Show the newer version", exact: true });
    const newRow = cardRow(page, newQuestion.title);
    await newer.or(newRow).filter({ visible: true }).first().waitFor();
    if (await newer.isVisible()) await newer.press("Enter");
    expect(await (await openQuestion(page, newQuestion.title)).inputValue()).toBe("");
    await closeQuestion(page, newQuestion.title);
    await publish({ ...newQuestion, revision: 4, issuanceId: "flight-4", needsResponse: false,
      payload: { resolution: { state: "superseded", reason: "This trip is cancelled." } } });
    const history = page.getByRole("region", { name: "History" });
    const toggle = history.locator("[data-history-toggle]");
    await toggle.waitFor();
    if (await toggle.getAttribute("aria-expanded") === "false") await toggle.press("Enter");
    await history.locator('[data-card-key*="flight-4"]').waitFor();
    expect(await history.getByText("Unsent comment", { exact: true }).count()).toBe(0);
    expect(await history.getByText(note, { exact: true }).count()).toBe(0);
    expect(await stored(agent.responses)).toEqual([]);
  } finally { await context.close(); }
});

for (const phone of [true, false]) test(`Feed draft and sent conversation stay separate through rewrite and expiry (${phone ? "phone" : "wide"})`, async () => {
  const context = await draftBrowser(phone);
  try {
    const space = `draft-and-conversation-${crypto.randomUUID()}`;
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    const first = { ...CARD, payload: { expiresAt } };
    const agent = await seed(space, first);
    const sent = "The fare includes a checked bag.";
    const reply = "The second bag costs extra.";
    const draft = "Check the allowance for a stroller.";
    value(await appendFeedMessage(agent.output, agent.responses, { cardId: first.cardId, revision: first.revision, issuanceId: first.issuanceId,
      responseId: "bag-note", kind: "message", text: sent, createdAt: new Date().toISOString() }));
    await registerAgent(context, space, agent);
    const page = await open(context, space, false);
    page.setDefaultTimeout(7500);
    await page.clock.install();
    await page.evaluate(() => window.harness.mount());
    await (await openQuestion(page)).fill(draft);
    await page.evaluate(() => window.harness.showChat());
    await page.getByRole("main").getByText("Chat", { exact: true }).waitFor();
    await page.evaluate(() => window.harness.mount());
    expect(await (await openQuestion(page)).inputValue()).toBe(draft);

    value(await publishFeedCard(agent.output, { ...first, revision: 2, issuanceId: "flight-2", createdAt: new Date().toISOString(),
      payload: { expiresAt, replies: [{ id: "bag-reply", text: reply }] } }));
    await page.evaluate(() => window.harness.notify());
    await page.getByText(reply, { exact: true }).waitFor();
    expect(await (await editComment(page)).inputValue()).toBe(draft);
    const thread = page.getByRole("region", { name: "Comments", exact: true }).locator("ol > li");
    expect(await thread.getByText(sent, { exact: true }).count()).toBe(1);
    expect(await thread.getByText(draft, { exact: true }).count()).toBe(0);
    expect((await stored(agent.responses)).map(({ text, revision }) => [text, revision])).toEqual([[sent, 1]]);

    await closeQuestion(page);
    await page.clock.fastForward(121_000);
    const history = page.getByRole("region", { name: "History" });
    const toggle = history.locator("[data-history-toggle]");
    if (await toggle.getAttribute("aria-expanded") === "false") await toggle.press("Enter");
    await history.locator("[data-card-row]").filter({ hasText: first.title }).press("Enter");
    await page.getByText(/^This card is now expired/).waitFor();
    expect(await (await editComment(page)).inputValue()).toBe("");
    expect(await thread.getByText(sent, { exact: true }).count()).toBe(1);
    await page.evaluate(() => window.harness.showChat());
    await page.getByRole("main").getByText("Chat", { exact: true }).waitFor();

    const next = { ...CARD, revision: 3, issuanceId: "flight-3", title: "Book the Friday flight?",
      createdAt: new Date(Date.parse(expiresAt) + 1_000).toISOString() };
    value(await publishFeedCard(agent.output, next));
    await page.evaluate(() => { window.harness.mount(); window.harness.notify(); });
    expect(await (await openQuestion(page, next.title)).inputValue()).toBe("");
    expect(await thread.getByText(sent, { exact: true }).count()).toBe(0);
    expect(await thread.getByText(reply, { exact: true }).count()).toBe(0);
    expect((await stored(agent.responses)).map(({ text, revision }) => [text, revision])).toEqual([[sent, 1]]);
  } finally { await context.close(); }
});

for (const state of ["open", "folded", "in Chat"]) test(`Feed discards a comment draft when its card expires ${state}`, async () => {
  const context = await draftBrowser(true);
  try {
    const space = `draft-expiry-${crypto.randomUUID()}`;
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    const agent = await seed(space, { ...CARD, payload: { expiresAt } });
    await registerAgent(context, space, agent);
    const page = await open(context, space, false);
    page.setDefaultTimeout(7500);
    await page.clock.install();
    await page.evaluate(() => window.harness.mount());
    await (await openQuestion(page)).fill("Check whether the fare includes a bag.");
    if (state !== "open") await closeQuestion(page);
    if (state === "in Chat") await page.evaluate(() => window.harness.showChat());
    await page.clock.fastForward(121_000);
    if (state === "in Chat") await page.evaluate(() => window.harness.mount());
    const expired = page.getByText(/^This card is now expired/);
    if (state === "open") {
      await expired.waitFor();
      await closeQuestion(page);
    }
    const history = page.getByRole("region", { name: "History" });
    const toggle = history.locator("[data-history-toggle]");
    await toggle.waitFor();
    if (await toggle.getAttribute("aria-expanded") === "false") await toggle.press("Enter");
    await history.locator("[data-card-row]").filter({ hasText: CARD.title }).press("Enter");
    await expired.waitFor();
    const field = await editComment(page);
    expect(await field.inputValue()).toBe("");
    expect(await stored(agent.responses)).toEqual([]);
    if (state === "open") {
      const late = "Is the fare still available?";
      await field.fill(late);
      await page.getByRole("button", { name: "Send", exact: true }).press("Enter");
      await page.clock.fastForward(5000);
      await history.locator("[data-mine]:not([data-outgoing])").getByText(late, { exact: true }).waitFor();
      expect((await stored(agent.responses)).map(({ text }) => text)).toEqual([late]);
    }
  } finally { await context.close(); }
});

for (const committed of [true, false]) test(`Feed comment ${committed ? "committed without a reply never becomes a draft" : "late failure after unmount never overwrites later typing"}`, async () => {
  const context = await draftBrowser();
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<void>();
  let dropReads = false;
  try {
    await context.route(new URL("/sql", server.url).href, async (route) => {
      const { resource, op, statements } = route.request().postDataJSON() as { resource: string; op: string; statements?: Statement[] };
      if (!resource.includes("/feed_responses_")) return route.continue();
      const lost = () => route.fulfill({ json: { ok: false, error: { code: "NETWORK_ERROR", message: "Local test transport failed" } } });
      if (statements?.some(({ sql }) => sql.startsWith("INSERT INTO feed_responses"))) {
        started.resolve();
        await release.promise;
        if (committed) {
          await route.fetch();
          dropReads = true;
        }
        await lost();
        failed.resolve();
        return;
      }
      if (dropReads && op === "query") return lost();
      return route.continue();
    });
    const space = `draft-send-${crypto.randomUUID()}`;
    const agent = await seed(space);
    const page = await firstVisit(context, space, agent);
    page.setDefaultTimeout(7500);
    const note = "Check the fare.";
    const later = "Also check the baggage allowance.";
    await (await editComment(page)).fill(note);
    await page.clock.install();
    await page.getByRole("button", { name: "Send", exact: true }).press("Enter");
    expect(await commentField(page).inputValue()).toBe("");
    await page.clock.fastForward(5000);
    await started.promise;
    if (!committed) await commentField(page).fill(later);
    else {
      release.resolve();
      await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
    }
    await closeQuestion(page);
    dropReads = false;
    await page.evaluate(() => window.harness.notify());
    const field = await openQuestion(page);
    if (committed) await page.locator("[data-mine]").getByText(note, { exact: true }).waitFor();
    else { release.resolve(); await failed.promise; }
    expect(await field.inputValue()).toBe(committed ? "" : later);
    expect((await stored(agent.responses)).map(({ text }) => text)).toEqual(committed ? [note] : []);
    expect(await page.getByRole("button", { name: "Retry", exact: true }).count()).toBe(0);
    await field.fill("");
    await closeQuestion(page);
    expect(await (await openQuestion(page)).inputValue()).toBe("");
  } finally { release.resolve(); await context.close(); }
});

test("Feed OpenKey comment stays independent of an earlier arrow send", async () => {
  const context = await draftBrowser();
  const failArrow = Promise.withResolvers<void>();
  const arrowStarted = Promise.withResolvers<void>();
  const allowApprovalComment = Promise.withResolvers<void>();
  const approvalCommentStarted = Promise.withResolvers<void>();
  const arrow = "Check the fare.";
  const approval = "Use the morning flight.";
  try {
    await context.route(new URL("/sql", server.url).href, async (route) => {
      const { statements } = route.request().postDataJSON() as { statements?: Statement[] };
      if (statements?.some(({ params }) => params?.some((part) => typeof part === "string" && part.includes(`"text":"${arrow}"`)))) {
        arrowStarted.resolve();
        await failArrow.promise;
        return route.fulfill({ json: { ok: false, error: { code: "NETWORK_ERROR", message: "Local test transport failed" } } });
      }
      if (statements?.some(({ params }) => params?.some((part) => typeof part === "string" && part.includes(`"text":"${approval}"`)))) {
        approvalCommentStarted.resolve();
        await allowApprovalComment.promise;
      }
      return route.continue();
    });
    const space = `draft-overlap-${crypto.randomUUID()}`;
    const agent = await seed(space, request(false));
    await registerAgent(context, space, agent);
    const page = await open(context, space);
    page.setDefaultTimeout(7500);
    await (await openQuestion(page, APPROVAL)).fill(arrow);
    await page.getByRole("button", { name: "Send", exact: true }).press("Enter");
    await closeQuestion(page, APPROVAL);
    await arrowStarted.promise;
    const cardField = await openQuestion(page, APPROVAL);
    expect(await cardField.inputValue()).toBe("");
    await cardField.fill(approval);
    await page.getByRole("button", { name: "I approved in OpenKey", exact: true }).press("Enter");
    await page.getByRole("button", { name: "Send now", exact: true }).press("Enter");
    const done = page.locator("[data-openkey-done]");
    const field = done.getByRole("textbox", { name: "Comment" });
    expect(await field.inputValue()).toBe(approval);
    await done.getByRole("button", { name: "OK", exact: true }).press("Enter");
    await approvalCommentStarted.promise;
    const failed = page.waitForResponse((response) => response.url().endsWith("/sql") && response.request().postData()?.includes(arrow) === true);
    failArrow.resolve();
    await failed;
    expect(await field.inputValue()).toBe(approval);
    expect(await done.getByText(arrow, { exact: true }).count()).toBe(0);
    allowApprovalComment.resolve();
    await done.waitFor({ state: "hidden" });
    expect((await stored(agent.responses)).map(({ kind }) => kind)).toEqual(["answer", "message"]);
  } finally { failArrow.resolve(); allowApprovalComment.resolve(); await context.close(); }
});

test("Feed sending an OpenKey comment leaves a different card's draft alone", async () => {
  const context = await draftBrowser();
  try {
    const space = `draft-approval-${crypto.randomUUID()}`;
    const agent = await seed(space, request(false));
    value(await publishFeedCard(agent.output, CARD));
    await registerAgent(context, space, agent);
    const page = await open(context, space);
    page.setDefaultTimeout(7500);
    const other = "Check the baggage allowance separately.";
    const note = "Please use the Thursday itinerary.";
    await (await openQuestion(page)).fill(other);
    await closeQuestion(page);
    await (await openQuestion(page, APPROVAL)).fill(note);
    await page.getByRole("button", { name: "I approved in OpenKey", exact: true }).press("Enter");
    await page.getByRole("button", { name: "Send now", exact: true }).press("Enter");
    const done = page.locator("[data-openkey-done]");
    expect(await done.getByRole("textbox", { name: "Comment" }).inputValue()).toBe(note);
    await done.getByRole("button", { name: "OK", exact: true }).press("Enter");
    await done.waitFor({ state: "hidden" });
    if (await page.getByRole("dialog", { name: CARD.title, exact: true }).isVisible()) await closeQuestion(page);
    expect(await (await openQuestion(page)).inputValue()).toBe(other);
    expect((await stored(agent.responses)).map(({ kind }) => kind)).toEqual(["answer", "message"]);
  } finally { await context.close(); }
});

async function openPendingApprovalComment(page: Page) {
  const pending = page.getByRole("region", { name: "Pending" });
  const toggle = pending.getByRole("button", { name: /^Pending/ });
  await toggle.waitFor();
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.press("Enter");
  await pending.locator("[data-card-row]").filter({ hasText: APPROVAL }).tap();
  return editComment(page);
}

for (const exit of ["empty OK", "Discard", "OK with text", "empty X"]) test(`Feed transfers its draft to the OpenKey result window: ${exit}`, async () => {
  const context = await draftBrowser(true);
  try {
    const space = `draft-transfer-${crypto.randomUUID()}`;
    const agent = await seed(space, request(false));
    await registerAgent(context, space, agent);
    const page = await open(context, space);
    page.setDefaultTimeout(7500);
    const note = "Please use the Thursday itinerary.";
    await (await openQuestion(page, APPROVAL)).fill(note);
    await page.getByRole("button", { name: "I approved in OpenKey", exact: true }).press("Enter");
    await page.getByRole("button", { name: "Send now", exact: true }).press("Enter");
    const done = page.locator("[data-openkey-done]");
    const comment = done.getByRole("textbox", { name: "Comment" });
    await comment.waitFor();
    expect(await comment.inputValue()).toBe(note);
    const later = "Check the fare on a different flight.";
    let peer: Page | undefined;
    if (exit === "OK with text") {
      // A second view of the same card shares the account's drafts, but not the modal.
      const popup = page.waitForEvent("popup");
      await page.evaluate(() => window.harness.showPeer(window.open("")!.document.body));
      peer = await popup;
      peer.setDefaultTimeout(7500);
      if (css) await peer.addStyleTag({ url: new URL("/feed.css", server.url).href });
      const field = await openPendingApprovalComment(peer);
      expect(await field.inputValue()).toBe("");
      await field.fill(later);
      await page.bringToFront();
      expect(await comment.inputValue()).toBe(note);
    }
    if (exit.startsWith("empty")) await comment.fill("");
    if (exit === "Discard" || exit === "empty X") {
      await done.getByRole("button", { name: "Close", exact: true }).press("Enter");
      if (exit === "Discard") await done.getByRole("button", { name: "Discard", exact: true }).press("Enter");
    } else await done.getByRole("button", { name: "OK", exact: true }).press("Enter");
    await done.waitFor({ state: "hidden" });
    if (peer) {
      await page.evaluate(() => window.harness.showPeer());
      await peer.close();
    }
    await page.evaluate(() => { window.harness.showChat(); window.harness.mount(); });
    expect(await (await openPendingApprovalComment(page)).inputValue()).toBe(exit === "OK with text" ? later : "");
    const rows = await stored(agent.responses);
    expect(rows.map(({ kind }) => kind)).toEqual(exit === "OK with text" ? ["answer", "message"] : ["answer"]);
    if (exit === "OK with text") {
      expect(value(await readFeedResponsePayload(agent.responses, rows[1]!))).toMatchObject({ data: { text: note } });
    }
  } finally { await context.close(); }
});

for (const mode of layouts) test(`OpenKey code input Enter carries the draft and defers the next decision (${mode})`, async () => {
  const phone = mode.startsWith("phone");
  const context = await chrome.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1360, height: 950 },
    isMobile: phone, hasTouch: phone, colorScheme: mode.endsWith("dark") ? "dark" : "light", reducedMotion: "reduce" });
  try {
    const space = `done-enter-${crypto.randomUUID()}`;
    const agent = await seed(space, request(true, 90_000, "open", "Trip coordinator"));
    value(await publishFeedCard(agent.output, { ...CARD, title: NEXT }));
    await registerAgent(context, space, agent);
    const page = await open(context, space);
    page.setDefaultTimeout(4500);
    const code = page.getByRole("textbox", { name: "Approval code" });
    await showApproval(page, code);
    await page.getByRole("button", { name: /^Leave a comment for/ }).press("Enter");
    const note = "Please use the Thursday itinerary.";
    await page.getByRole("textbox", { name: /^Leave a comment for/ }).fill(note);
    await code.fill(CODE);
    await code.press("Enter");
    expect(await page.getByRole("dialog", { name: NEXT }).count()).toBe(0);
    await page.getByRole("button", { name: "Send now", exact: true }).waitFor();
    await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
    await page.keyboard.press("Enter");
    const done = page.locator("[data-openkey-done]");
    const comment = done.getByRole("textbox", { name: "Comment" });
    expect(await comment.inputValue()).toBe(note);
    await until(page, () => {
      const focused = document.activeElement;
      return matchMedia("(pointer: coarse)").matches
        ? !!focused?.closest("[data-openkey-done]") && focused?.tagName !== "TEXTAREA" && focused?.getAttribute("aria-label") !== "Close"
        : focused?.tagName === "TEXTAREA" && !!focused.closest("[data-openkey-done]");
    }, "focus in the approval result");
    await done.getByText(/Verified source: Travel agent/).waitFor();
    await shot(page, mode, "approval-window");
    await comment.press("Escape");
    await done.getByRole("status").filter({ hasText: "Discard your unsent comment?" }).waitFor();
    if (css) {
      const keep = await done.getByRole("button", { name: "Keep editing" }).boundingBox();
      const discard = await done.getByRole("button", { name: "Discard", exact: true }).boundingBox();
      expect(keep && discard && keep.x + keep.width <= discard.x && discard.x + discard.width <= page.viewportSize()!.width).toBe(true);
    }
    await shot(page, mode, "discard-comment");
    await comment.fill("");
    await done.getByRole("button", { name: "OK", exact: true }).waitFor();
    await comment.fill(note);
    await done.getByRole("button", { name: "OK", exact: true }).press("Enter");
    await done.waitFor({ state: "hidden" });
    if (!phone) await page.getByRole("dialog", { name: NEXT }).waitFor();
    const rows = await stored(agent.responses);
    expect(rows.map((row) => row.kind)).toEqual(["answer", "message"]);
    expect(value(await readFeedResponsePayload(agent.responses, rows[1]!))).toMatchObject({ data: { text: note } });
  } finally { await context.close(); }
});

for (const [expiry, status] of [["past date", "open"], ["expired status", "expired"], ["during undo", "open"], ["after fresh link", "open"]] as const) {
  test(`Declining an OpenKey request with ${expiry} uses the regular confirmation`, async () => {
    const order: unknown[] = [];
    for (const useBaseline of baseline ? [true, false] : [false]) {
      const context = await chrome.newContext({ viewport: { width: 1360, height: 950 }, reducedMotion: "reduce" });
      try {
        const space = `done-expiry-${crypto.randomUUID()}`;
        const agent = await seed(space, request(true, expiry === "during undo" || status === "expired" ? 90_000 : -60_000, status));
        await registerAgent(context, space, agent);
        const page = await open(context, space, true, useBaseline);
        page.setDefaultTimeout(7500);
        const filters = page.locator('button[aria-controls="home-feed-filters"]');
        if (expiry !== "during undo") {
          await filters.press("Enter");
          await page.getByRole("button", { name: /^Expired \(/ }).press("Enter");
          await filters.press("Enter");
        } else {
          await page.clock.install();
        }
        const decline = page.getByRole("button", { name: "Decline", exact: true });
        await showApproval(page, decline);
        const sendNow = page.getByRole("button", { name: "Send now", exact: true });
        const sent = page.getByText("Sent to Travel agent", { exact: true }).first();
        if (expiry === "after fresh link") {
          await page.getByRole("button", { name: "Request fresh link", exact: true }).press("Enter");
          await sendNow.press("Enter");
          await sent.waitFor();
          await sent.waitFor({ state: "hidden", timeout: 7500 });
          await filters.press("Enter");
          await page.getByRole("button", { name: /^Expired(?: \(\d+\))?$/ }).press("Enter");
          await filters.press("Enter");
          if (!(await decline.isVisible())) {
            await page.getByRole("button", { name: /^Pending/ }).press("Enter");
            await page.getByRole("button", { name: /Approve itinerary access/ }).press("Enter");
          }
        }
        await decline.press("Enter");
        if (expiry === "during undo") await page.clock.fastForward(91_000);
        else await sendNow.press("Enter");
        const done = page.locator("[data-openkey-done]");
        await Promise.race([sent.waitFor(), done.waitFor()]);
        expect(await done.count()).toBe(0);
        expect(await sent.isVisible()).toBe(true);
        const actions = (await stored(agent.responses)).map((row) => row.kind);
        expect(actions).toEqual(expiry === "after fresh link" ? ["answer", "followup"] : ["answer"]);
        if (useBaseline) order.push(...actions);
        else if (baseline) expect(actions).toEqual(order);
      } finally { await context.close(); }
    }
  });
}
for (const mode of layouts) test(`OpenKey result counts an over-limit comment without cutting it (${mode})`, async () => {
  const phone = mode.startsWith("phone");
  const context = await chrome.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1360, height: 950 },
    isMobile: phone, hasTouch: phone, colorScheme: mode.endsWith("dark") ? "dark" : "light", reducedMotion: "reduce" });
  try {
    const space = `done-length-${crypto.randomUUID()}`;
    const agent = await seed(space, request(false));
    await registerAgent(context, space, agent);
    const page = await open(context, space);
    page.setDefaultTimeout(4500);
    const confirm = page.getByRole("button", { name: "I approved in OpenKey", exact: true });
    await showApproval(page, confirm);
    await page.getByRole("button", { name: /^Leave a comment for/ }).press("Enter");
    const note = "Please use the Thursday itinerary. ".repeat(80).slice(0, 2505);
    await page.getByRole("textbox", { name: /^Leave a comment for/ }).fill(note);
    if (css) await confirm.click();
    else await confirm.press("Enter");
    await page.getByRole("button", { name: "Send now", exact: true }).press("Enter");
    const done = page.locator("[data-openkey-done]");
    const comment = done.getByRole("textbox", { name: "Comment" });
    expect(await comment.inputValue()).toBe(note);
    await done.getByRole("status").filter({ hasText: "2,505 / 2,500 · 5 over" }).waitFor();
    expect(await done.getByRole("button", { name: "OK", exact: true }).isDisabled()).toBe(true);
    await shot(page, mode, "comment-too-long");
    await comment.fill(note.slice(0, 2500));
    expect(await done.getByRole("button", { name: "OK", exact: true }).isEnabled()).toBe(true);
  } finally { await context.close(); }
});

for (const mode of layouts) test(`OpenKey done window keeps the unsent draft and retries only the comment (${mode})`, async () => {
  const phone = mode.startsWith("phone");
  const context = await chrome.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1360, height: 950 },
    isMobile: phone, hasTouch: phone, colorScheme: mode.endsWith("dark") ? "dark" : "light", reducedMotion: "reduce" });
  let fail = "answer";
  let commentAttempts = 0;
  let gate = Promise.withResolvers<void>();
  let reached = Promise.withResolvers<void>();
  const draft = "Please use the Thursday itinerary.";
  try {
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === "https://openkey.so" && url.pathname === "/delegate") return route.fulfill({ contentType: "text/html", body: `<!doctype html><button>Approve demo request</button><script>
        const params = new URLSearchParams(location.search);
        function send(type, extra) { parent.postMessage({type:"openkey:approval:" + type,protocolVersion:1,requestId:params.get("requestId"),...extra},params.get("origin")); }
        send("ready");
        document.querySelector("button").onclick = () => send("result",{outcome:"approved",shortCode:${JSON.stringify(CODE)}});
        </script>` });
      if (url.origin !== server.url.origin) return route.abort();
      if (url.pathname === "/sql" && route.request().method() === "POST") {
        const { statements, resource } = route.request().postDataJSON() as { statements?: Statement[]; resource: string };
        if (fail && resource.includes("/feed_responses_") && statements?.some(({ params }) => params?.some((part) =>
          typeof part === "string" && part.includes(`"kind":"${fail}"`)))) {
          if (fail === "message") commentAttempts++;
          reached.resolve();
          await gate.promise;
          return route.fulfill({ json: { ok: false, error: { code: "NETWORK_ERROR", message: "Local test write failed" } } });
        }
      }
      return route.continue();
    });
    const space = `done-${crypto.randomUUID()}`;
    const agent = await seed(space, request());
    value(await publishFeedCard(agent.output, { ...CARD, title: NEXT }));
    if (!phone) value(await publishFeedCard(agent.output, { ...CARD, cardId: "hotel", issuanceId: "hotel-1", title: "Keep the hotel?" }));
    await registerAgent(context, space, agent);
    const page = await open(context, space);
    page.setDefaultTimeout(7500);
    const code = page.getByRole("textbox", { name: "Approval code" });
    await showApproval(page, code);
    await page.getByRole("button", { name: /^Leave a comment for/ }).press("Enter");
    await page.getByRole("textbox", { name: /^Leave a comment for/ }).fill(draft);
    await shot(page, mode, "request");
    await page.clock.install();
    const begin = async () => {
      const submit = page.getByRole("button", { name: "Send code", exact: true });
      if (css) await submit.click();
      else await submit.press("Enter");
      await page.getByRole("button", { name: "Undo", exact: true }).waitFor();
      expect(await code.isVisible()).toBe(false);
      expect(await page.getByRole("button", { name: "Drop this card", exact: true }).isVisible()).toBe(false);
      expect(await page.getByRole("button", { name: "Ask me later", exact: true }).isVisible()).toBe(false);
      expect(await page.getByRole("dialog", { name: NEXT }).count()).toBe(0);
    };
    if (phone) {
      await code.fill(CODE);
      await begin();
      await shot(page, mode, "undo");
      await page.getByRole("button", { name: "Undo", exact: true }).press("Enter");
      await code.waitFor();
      expect(await code.inputValue()).toBe(CODE);
      expect(await stored(agent.responses)).toEqual([]);
      await begin();
      await page.getByRole("button", { name: "Send now", exact: true }).press("Enter");
    } else {
      await page.getByRole("link", { name: "Open in OpenKey" }).click();
      await page.frameLocator("iframe").getByRole("button", { name: "Approve demo request" }).click();
    }
    await reached.promise;
    await page.getByText("Sending…", { exact: true }).first().waitFor();
    expect(await page.getByRole("link", { name: "Open in OpenKey" }).isVisible()).toBe(false);
    expect(await page.getByRole("dialog", { name: NEXT }).count()).toBe(0);
    await shot(page, mode, "saving");
    gate.resolve();
    await page.getByText(/Your answer (?:isn't sent yet|wasn't saved)/).waitFor();
    expect(await code.inputValue()).toBe(CODE);
    expect(await code.isEditable()).toBe(true);
    await shot(page, mode, "answer-failed");
    fail = "";
    await begin();
    await shot(page, mode, "undo");
    await page.getByRole("button", { name: "Send now", exact: true }).press("Enter");
    const done = page.locator("[data-openkey-done]");
    await done.getByText("Answer saved.", { exact: true }).waitFor();
    expect(await done.getAttribute("data-vaul-drawer") !== null).toBe(phone);
    expect(await page.getByRole("heading", { name: APPROVAL, exact: true }).count()).toBe(1);
    expect(await done.getByText(CODE, { exact: true }).isVisible()).toBe(true);
    expect(await done.getByText(/Read demo itineraries/).isVisible()).toBe(true);
    expect(await done.getByRole("button", { name: "Show less" }).count()).toBe(0);
    const comment = done.getByRole("textbox", { name: "Comment" });
    expect(await comment.inputValue()).toBe(draft);
    await shot(page, mode, "saved");
    const [answer] = await stored(agent.responses);
    expect(value(await readFeedResponsePayload(agent.responses, answer!))).toMatchObject({ type: "sitrep.answer", data: { action: "code", text: CODE } });
    const ok = done.getByRole("button", { name: "OK", exact: true });
    if (css) {
      const box = await ok.boundingBox();
      expect(box && box.y + box.height <= page.viewportSize()!.height).toBe(true);
    }
    gate = Promise.withResolvers<void>();
    reached = Promise.withResolvers<void>();
    fail = "message";
    await ok.dblclick();
    await reached.promise;
    expect(await comment.isEditable()).toBe(false);
    expect(await done.getByRole("button", { name: "Close", exact: true }).isVisible()).toBe(false);
    await page.keyboard.press("Escape");
    expect(await done.isVisible()).toBe(true);
    gate.resolve();
    await done.getByRole("alert").waitFor();
    expect(await done.getByRole("alert").count()).toBe(1);
    expect(commentAttempts).toBe(1);
    expect(await comment.inputValue()).toBe(draft);
    await shot(page, mode, "comment-failed");
    fail = "";
    await ok.press("Enter");
    await done.waitFor({ state: "hidden" });
    if (!phone) await page.getByRole("dialog", { name: NEXT }).waitFor();
    const rows = await stored(agent.responses);
    expect(rows.map((item) => item.kind)).toEqual(["answer", "message"]);
    expect(value(await readFeedResponsePayload(agent.responses, rows[1]!))).toMatchObject({ data: { text: draft } });
    await shot(page, mode, "after-ok");
  } finally { gate.resolve(); await context.close(); }
});

const scenarios = [["decline", "desktop-light"], ["confirm", "desktop-light"], ["background", "phone-light"], ["away", "desktop-light"],
  ["finished with draft", "desktop-light"], ["finished without draft", "phone-light"],
  ["reload", "phone-light"], ["fresh link", "desktop-light"], ["expired", "desktop-light"]] as const;
for (const [scenario, initialMode] of scenarios) for (const mode of shots ? layouts : [initialMode]) {
  const phone = mode.startsWith("phone");
  test(`OpenKey ${scenario} follows the normal Feed lifecycle (${mode})`, async () => {
    const context = await chrome.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1360, height: 950 },
      isMobile: phone, hasTouch: phone, colorScheme: mode.endsWith("dark") ? "dark" : "light", reducedMotion: "reduce" });
    try {
      const space = `done-${crypto.randomUUID()}`;
      const card = request(scenario !== "confirm" && scenario !== "reload", scenario === "fresh link" ? -60_000 : 90_000);
      const agent = await seed(space, card);
      if (scenario !== "decline") value(await publishFeedCard(agent.output, { ...CARD, title: NEXT }));
      await registerAgent(context, space, agent);
      const page = await open(context, space);
      page.setDefaultTimeout(7500);
      if (scenario === "fresh link") {
        const filters = page.locator('button[aria-controls="home-feed-filters"]');
        await filters.press("Enter");
        await page.getByRole("button", { name: /^Expired \(/ }).press("Enter");
        await filters.press("Enter");
      }
      const button = scenario === "fresh link" ? "Request fresh link" : scenario === "decline" ? "Decline" : scenario === "confirm" || scenario === "reload" ? "I approved in OpenKey" : "Send code";
      const choice = page.getByRole("button", { name: button, exact: true });
      await showApproval(page, choice);
      if (button === "Send code" || scenario === "decline") await page.getByRole("textbox", { name: "Approval code" }).fill(CODE);
      if (scenario === "decline") {
        await page.getByRole("button", { name: /^Leave a comment for/ }).press("Enter");
        await page.getByRole("textbox", { name: /^Leave a comment for/ }).fill("Not for this trip.");
      }
      if (scenario === "confirm" && !phone) await page.getByRole("switch", { name: "Next decision" }).press("Enter");
      if (scenario === "expired") await page.clock.install();
      await choice.press("Enter");
      if (scenario === "background") {
        await page.locator("[data-card-row]").filter({ hasText: NEXT }).press("Enter");
        await page.getByRole("button", { name: /^Go/ }).first().waitFor();
      }
      if (scenario === "away") await page.getByRole("button", { name: "Agents", exact: true }).press("Enter");
      if (scenario === "expired") {
        await page.clock.fastForward(91_000);
        await page.getByText("This approval expired before it was sent. Nothing was sent.").waitFor();
        expect(await stored(agent.responses)).toEqual([]);
        expect(await page.locator("[data-openkey-done]").count()).toBe(0);
        await shot(page, mode, "expired-during-undo");
        return;
      }
      if (scenario !== "away") await page.getByRole("button", { name: "Send now", exact: true }).press("Enter");
      const done = page.locator("[data-openkey-done]");
      if (scenario === "fresh link" || scenario === "background" || scenario === "away") {
        await page.getByText("Sent to Travel agent", { exact: true }).first().waitFor();
        expect(await done.count()).toBe(0);
        if (scenario === "background") expect(await page.getByRole("button", { name: /^Go/ }).first().isVisible()).toBe(true);
        await shot(page, mode, scenario === "fresh link" ? "fresh-link-sent" : `${scenario}-sent`);
      } else {
        await done.getByText(scenario === "decline" ? "Approval declined" : "Approved in OpenKey", { exact: true }).waitFor();
        const draft = done.getByRole("textbox", { name: "Comment" });
        if (scenario === "decline") {
          expect(await done.getByText(CODE, { exact: true }).count()).toBe(0);
          await shot(page, mode, "declined");
          await draft.press("Escape");
          await done.getByRole("status").filter({ hasText: "Discard your unsent comment?" }).waitFor();
          await shot(page, mode, "confirm-discard");
          await done.getByRole("button", { name: "Keep editing" }).press("Enter");
          expect(await draft.inputValue()).toBe("Not for this trip.");
          if (css) {
            if (phone) await page.touchscreen.tap(8, 8);
            else await page.mouse.click(8, 8);
            await done.getByRole("status").filter({ hasText: "Discard your unsent comment?" }).waitFor();
            await done.getByRole("button", { name: "Keep editing" }).press("Enter");
          }
          await done.getByRole("button", { name: "Close", exact: true }).press("Enter");
          await done.getByRole("button", { name: "Discard", exact: true }).press("Enter");
          await done.waitFor({ state: "hidden" });
          await shot(page, mode, "closed-with-x");
        } else if (scenario === "confirm") {
          if (!phone) expect(await done.getByRole("switch").isChecked()).toBe(false);
          await shot(page, mode, "confirmed-without-code");
          await done.getByRole("button", { name: "OK", exact: true }).press("Enter");
          await done.waitFor({ state: "hidden" });
          await until(page, () => !!document.activeElement?.closest("main"), "focus back in the Feed");
          expect(await page.getByRole("dialog", { name: NEXT }).count()).toBe(0);
        } else if (scenario === "finished with draft" || scenario === "finished without draft") {
          const note = scenario === "finished with draft" ? "Only for the Thursday itinerary." : "";
          if (note) await draft.fill(note);
          const [answer] = await stored(agent.responses);
          const updatedAt = new Date(Date.parse(answer!.createdAt) + 500).toISOString();
          const record = { ...OPENKEY_ONE_TAP_VALID_RECORD, status: "done", title: APPROVAL, updatedAt };
          value(await publishFeedCard(agent.output, { ...card, revision: 2, issuanceId: "access-2", needsResponse: false,
            payload: { sitrep: { version: 1, record } } }));
          await page.evaluate(() => window.harness.notify());
          await page.locator('[data-card-key*="access-2"]').first().waitFor({ state: "attached" });
          const copy = done.getByText(/You can copy your comment/);
          const ok = done.getByRole("button", { name: "OK", exact: true });
          const next = done.getByRole("switch", { name: "Next decision" });
          expect(await draft.inputValue()).toBe(note);
          if (note) {
            await copy.waitFor();
            expect(await ok.isDisabled()).toBe(true);
            expect(await next.count()).toBe(0);
            expect(await draft.isEditable()).toBe(true);
            await shot(page, mode, "finished-with-text");
            await draft.fill("   ");
          } else {
            await shot(page, mode, "finished-without-text");
          }
          expect(await copy.count()).toBe(0);
          expect(await ok.isEnabled()).toBe(true);
          if (!phone) expect(await next.isChecked()).toBe(true);
          await ok.press("Enter");
          await done.waitFor({ state: "hidden" });
          if (!phone) await page.getByRole("dialog", { name: NEXT }).waitFor();
        } else {
          const second = await chrome.newContext();
          try {
            const other = await open(second, space, true, !!baseline);
            const pending = async (target: Page) => {
              await target.getByRole("button", { name: /^Pending/ }).press("Enter");
              await target.getByRole("button", { name: /Approve itinerary access/ }).press("Enter");
              await target.getByText(/You confirmed approval in OpenKey/).waitFor();
              expect(await target.locator("[data-openkey-done]").count()).toBe(0);
            };
            await pending(other);
            await page.reload();
            await until(page, () => "harness" in window, "the harness");
            await page.evaluate(() => window.harness.mount());
            await pending(page);
            await shot(page, mode, "pending-after-reload");
            await page.getByRole("button", { name: /^Leave a comment for/ }).press("Enter");
            await page.getByRole("textbox", { name: /^Leave a comment for/ }).fill("After reopening.");
            await page.clock.install();
            await page.getByRole("button", { name: "Send", exact: true }).press("Enter");
            await page.clock.fastForward(5000);
            await page.locator("[data-mine]").getByText("Sent", { exact: true }).waitFor();
            const [, comment] = await stored(agent.responses);
            expect(value(await readFeedResponsePayload(agent.responses, comment!))).toMatchObject({ type: "sitrep.thread", data: { text: "After reopening." } });
            await shot(page, mode, "pending-comment-sent");
          } finally { await second.close(); }
        }
      }
      const rows = await stored(agent.responses);
      expect(rows.map((row) => row.kind)).toEqual(scenario === "reload" ? ["answer", "message"] : ["answer"]);
      expect(value(await readFeedResponsePayload(agent.responses, rows[0]!))).toMatchObject({ data: {
        action: scenario === "fresh link" ? "reissue" : scenario === "decline" ? "decline" : scenario === "confirm" || scenario === "reload" ? "done" : "code",
      } });
    } finally { await context.close(); }
  });
}

for (const distraction of ["Agents", "another card", "background", "another field", "another dialog"] as const) {
  test.skipIf(!baseline)(`A comment draft after ${distraction} follows the regular card lifecycle`, async () => {
    for (const useBaseline of [true, false]) {
      const context = await chrome.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
      try {
        if (distraction === "another field" || distraction === "another dialog") {
          await context.route(new URL("/", server.url).href + "?*", async (route) => {
            const response = await route.fetch();
            await route.fulfill({ response, body: `${await response.text()}
              <label>Shell note <input></label><button onclick="this.nextElementSibling.showModal()">Open shell dialog</button>
              <dialog aria-label="Shell dialog"><form method="dialog"><button>Close shell dialog</button></form></dialog>` });
          });
        }
        const space = `done-move-${crypto.randomUUID()}`;
        const agent = await seed(space, request(false));
        if (distraction === "another card") value(await publishFeedCard(agent.output, { ...CARD, title: NEXT }));
        await registerAgent(context, space, agent);
        const page = await open(context, space, true, useBaseline);
        page.setDefaultTimeout(7500);
        const confirm = page.getByRole("button", { name: "I approved in OpenKey", exact: true });
        await showApproval(page, confirm);
        await page.getByRole("button", { name: /^Leave a comment for/ }).press("Enter");
        await page.getByRole("textbox", { name: /^Leave a comment for/ }).fill("Only for the Thursday trip.");
        await page.clock.install();
        await confirm.press("Enter");
        const agents = page.getByRole("button", { name: "Agents", exact: true });
        if (distraction === "Agents") await agents.press("Enter");
        else if (distraction === "another card") await page.locator("[data-card-row]").filter({ hasText: NEXT }).press("Enter");
        else if (distraction === "another field") {
          await page.getByRole("textbox", { name: "Shell note" }).fill("A different draft.");
        } else if (distraction === "another dialog") await page.getByRole("button", { name: "Open shell dialog" }).press("Enter");
        else await page.evaluate(() => {
          Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await page.clock.fastForward(5000);
        await page.locator("[data-send-pills]").getByText("Sent to Travel agent", { exact: true }).first().waitFor();
        expect(await page.locator("[data-openkey-done]").count()).toBe(0);
        if (distraction === "Agents") await agents.press("Enter");
        else if (distraction === "another dialog") await page.getByRole("button", { name: "Close shell dialog" }).press("Enter");
        else if (distraction === "another field") expect(await page.getByRole("textbox", { name: "Shell note" }).inputValue()).toBe("A different draft.");
        await page.getByRole("button", { name: /^Pending/ }).press("Enter");
        await page.getByRole("button", { name: /Approve itinerary access/ }).press("Enter");
        const comment = page.getByRole("textbox", { name: /^Leave a comment for/ });
        if (!(await comment.isVisible())) await page.getByRole("button", { name: /^Leave a comment for/ }).press("Enter");
        const draft = await comment.inputValue();
        expect((await stored(agent.responses)).map(({ kind }) => kind)).toEqual(["answer"]);
        if (useBaseline) {
          expect(["", "Only for the Thursday trip."]).toContain(draft);
        } else {
          // Draft retention is the only intentional difference after the same approval path.
          expect(draft).toBe("Only for the Thursday trip.");
        }
        console.log(`Draft after ${distraction} (${useBaseline ? "origin/main" : "candidate"}): ${draft ? "retained" : "empty"}`);
      } finally { await context.close(); }
    }
  });
}

for (const distraction of ["window blur", "hidden tab", "another field", "hidden at save", "focused field at save", "open dialog at save"] as const) {
  test(`OpenKey result follows the current view after ${distraction}`, async () => {
    const context = await chrome.newContext({ viewport: { width: 1360, height: 950 }, reducedMotion: "reduce" });
    try {
      if (distraction === "another field" || distraction === "focused field at save" || distraction === "open dialog at save") {
        await context.route(new URL("/", server.url).href + "?*", async (route) => {
          const response = await route.fetch();
          await route.fulfill({ response, body: `${await response.text()}
            <label>Shell note <input></label><button onclick="this.nextElementSibling.showModal()">Open shell dialog</button>
            <dialog aria-label="Shell dialog"><form method="dialog"><button>Close shell dialog</button></form></dialog>` });
        });
      }
      const space = `done-focus-${crypto.randomUUID()}`;
      const agent = await seed(space, request(false));
      value(await publishFeedCard(agent.output, { ...CARD, title: NEXT }));
      await registerAgent(context, space, agent);
      const page = await open(context, space);
      page.setDefaultTimeout(4500);
      const confirm = page.getByRole("button", { name: "I approved in OpenKey", exact: true });
      await showApproval(page, confirm);
      const note = "Please use the Thursday itinerary.";
      await page.getByRole("button", { name: /^Leave a comment for/ }).press("Enter");
      await page.getByRole("textbox", { name: /^Leave a comment for/ }).fill(note);
      await page.clock.install();
      await confirm.press("Enter");
      await page.getByRole("button", { name: "Undo", exact: true }).waitFor();
      const shellNote = page.getByRole("textbox", { name: "Shell note" });
      if (distraction === "window blur") {
        await page.evaluate(() => {
          window.dispatchEvent(new Event("blur"));
          window.dispatchEvent(new Event("focus"));
        });
      } else if (distraction === "hidden tab" || distraction === "hidden at save") {
        await page.evaluate(({ returnNow }) => {
          Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
          document.dispatchEvent(new Event("visibilitychange"));
          if (returnNow) {
            Reflect.deleteProperty(document, "visibilityState");
            document.dispatchEvent(new Event("visibilitychange"));
          }
        }, { returnNow: distraction === "hidden tab" });
      } else if (distraction === "open dialog at save") {
        await page.getByRole("button", { name: "Open shell dialog" }).press("Enter");
      } else {
        await shellNote.fill("Different note");
        if (distraction === "another field") await shellNote.press("Tab");
      }
      await page.clock.fastForward(5000);
      const done = page.locator("[data-openkey-done]");
      const next = page.getByRole("dialog", { name: NEXT });
      if (distraction.endsWith("at save")) {
        await page.locator("[data-send-pills]").getByText("Sent to Travel agent", { exact: true }).waitFor({ state: "attached" });
        expect(await done.count()).toBe(0);
        expect(await next.count()).toBe(0);
        if (distraction === "hidden at save") {
          await page.evaluate(() => {
            Reflect.deleteProperty(document, "visibilityState");
            document.dispatchEvent(new Event("visibilitychange"));
          });
        } else if (distraction === "focused field at save") {
          expect(await shellNote.evaluate((input) => document.activeElement === input)).toBe(true);
          expect(await shellNote.inputValue()).toBe("Different note");
          await shellNote.press("Tab");
        } else {
          await page.getByRole("dialog", { name: "Shell dialog" }).waitFor();
          await page.getByRole("button", { name: "Close shell dialog" }).press("Enter");
        }
      } else {
        expect(await done.getByRole("textbox", { name: "Comment" }).inputValue()).toBe(note);
        expect(await next.count()).toBe(0);
        await done.getByRole("button", { name: "OK", exact: true }).press("Enter");
      }
      await next.waitFor();
      expect(await done.count()).toBe(0);
      expect((await stored(agent.responses)).map(({ kind }) => kind)).toEqual(distraction.endsWith("at save") ? ["answer"] : ["answer", "message"]);
    } finally { await context.close(); }
  });
}

test("OpenKey outbox recovery never opens the done window", async () => {
  const context = await chrome.newContext({ viewport: { width: 1360, height: 900 }, reducedMotion: "reduce" });
  try {
    const space = `done-outbox-${crypto.randomUUID()}`;
    const agent = await seed(space, request());
    await registerAgent(context, space, agent);
    const page = await open(context, space);
    const code = page.getByRole("textbox", { name: "Approval code" });
    await showApproval(page, code);
    await code.fill(CODE);
    await page.getByRole("button", { name: "Send code", exact: true }).press("Enter");
    await page.getByRole("button", { name: "Undo", exact: true }).waitFor();
    await page.close({ runBeforeUnload: true });
    const reopened = await open(context, space);
    reopened.setDefaultTimeout(7500);
    await reopened.getByText("Sent to Travel agent", { exact: true }).first().waitFor();
    const pending = reopened.getByRole("button", { name: /^Pending/ });
    const row = reopened.getByRole("button", { name: /^Travel agent\. Approve itinerary access/ });
    await Promise.race([row.waitFor(), pending.waitFor()]);
    if (!(await row.isVisible())) await pending.press("Enter");
    await row.press("Enter");
    await reopened.getByText(/Approval code sent/).first().waitFor();
    expect(await reopened.locator("[data-openkey-done]").count()).toBe(0);
    expect((await stored(agent.responses)).map(({ kind }) => kind)).toEqual(["answer"]);
  } finally { await context.close(); }
});

test.skipIf(!baseline)("Origin/main parity: card faces, undo, saving and stored responses", async () => {
  const traces: Record<string, unknown> = {};
  const actions: Record<string, string> = { plain: "Go", ask: "Quick option", task: "Mark done", approval: "Give the go", claim: "Keep claim", hold: "Ask to lift the hold", openkey: "Send code" };
  const date = new Date();
  const openkey = request();
  for (const useBaseline of [true, false]) {
    const context = await chrome.newContext({ viewport: { width: 1360, height: 950 }, reducedMotion: "reduce" });
    let pause: PromiseWithResolvers<void> | undefined;
    try {
      await context.route("**/sql", async (route) => {
        const { resource, statements } = route.request().postDataJSON() as { resource: string; statements?: Statement[] };
        if (pause && resource.includes("/feed_responses_") && statements?.length) await pause.promise;
        return route.continue();
      });
      const space = `done-parity-${crypto.randomUUID()}`;
      const agent = await seed(space);
      const cards = [["plain", CARD], ...FROZEN_SITREP_RECORDS.map((sample) => {
        const at = date.toISOString();
        const record = { ...sample, createdAt: at, updatedAt: at, ...(sample.kind === "ask" ? { askedAt: at } : {}) };
        return [sample.kind, { ...CARD, cardId: sample.id, issuanceId: `${sample.id}-1`, kind: sample.kind, choices: undefined, title: sample.title,
          needsResponse: Boolean(actions[sample.kind]), createdAt: at, payload: { sitrep: { version: 1, record } } }] as const;
      }), ["openkey", openkey]] as const;
      for (const [kind, card] of cards) if (kind !== "plain") value(await publishFeedCard(agent.output, card));
      await registerAgent(context, space, agent);
      const page = await open(context, space, true, useBaseline);
      page.setDefaultTimeout(7500);
      await page.clock.setFixedTime(date);
      await page.locator("[data-card-row]").first().waitFor();
      for (const [kind, card] of cards) {
        const row = page.locator(`[data-card-key=${JSON.stringify(JSON.stringify(["browseragent", card.cardId, card.revision, card.issuanceId]))}] [data-card-row]`);
        if (!(await row.isVisible())) {
          const history = page.locator('[data-history-toggle][aria-expanded="false"]');
          if (await history.isVisible()) await history.press("Enter");
        }
        const shown = await row.isVisible();
        const trace: unknown[] = [shown];
        if (shown) {
          await row.press("Enter");
          const dialog = page.getByRole("dialog", { name: card.title, exact: true });
          const article = page.getByRole("article").filter({ has: page.getByRole("heading", { name: card.title, exact: true }) }).first();
          const action = actions[kind];
          if (action) {
            await article.waitFor();
            const next = page.getByRole("switch", { name: "Next decision" });
            if (await next.getAttribute("aria-checked", { timeout: 500 }).catch(() => null) === "true") await next.press("Enter");
            if (kind === "openkey") await article.getByRole("textbox", { name: "Approval code" }).fill(CODE);
            trace.push(await article.getByRole("button").allTextContents());
            await article.getByRole("button", { name: new RegExp(`^${action}`) }).first().press("Enter");
            const undo = page.getByRole("button", { name: "Undo", exact: true });
            await undo.waitFor();
            trace.push(await dialog.isVisible(), await row.isVisible(), (await undo.locator("..").innerText()).replace(/\d+/g, ""));
            pause = Promise.withResolvers<void>();
            await page.getByRole("button", { name: "Send now", exact: true }).press("Enter");
            const sending = page.locator("[data-send-pills]").getByText("Sending…", { exact: true });
            await sending.waitFor();
            trace.push(await dialog.isVisible(), await row.isVisible(), await sending.innerText(), (await stored(agent.responses)).map(({ cardId, kind }) => [cardId, kind]));
            pause.resolve();
            pause = undefined;
            if (kind === "openkey") {
              await page.locator("[data-openkey-done]").getByRole("button", { name: "OK", exact: true }).press("Enter");
              await page.locator("[data-openkey-done]").waitFor({ state: "hidden" });
            } else await page.locator("[data-send-pills]").getByText("Sending…", { exact: true }).waitFor({ state: "hidden" });
          } else trace.push(await dialog.isVisible(), await article.isVisible());
          await page.keyboard.press("Escape");
        }
        if (useBaseline) traces[kind] = trace;
        else expect(trace).toEqual(traces[kind]);
      }
      const records = await Promise.all((await stored(agent.responses)).map(async (row) => {
        const payload = row.payloadType ? value(await readFeedResponsePayload(agent.responses, row)) : null;
        return [row.cardId, row.revision, row.issuanceId, row.kind, row.choiceId, row.text, payload];
      }));
      if (useBaseline) traces.records = records;
      else expect(records).toEqual(traces.records);
    } finally { pause?.resolve(); await context.close(); }
  }
}, 120_000);

test.skipIf(!baseline)("An arrow-send failure while the approval moves behaves as on origin/main", async () => {
  const traces: unknown[] = [];
  for (const useBaseline of [true, false]) {
    const context = await chrome.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
    try {
      const space = `done-arrow-${crypto.randomUUID()}`;
      const agent = await seed(space, request());
      const failed = Promise.withResolvers<void>();
      await context.route("**/sql", async (route) => {
        const { statements, resource } = route.request().postDataJSON() as { statements?: Statement[]; resource: string };
        if (resource.includes("/feed_responses_") && statements?.some(({ params }) => params?.some((part) =>
          typeof part === "string" && part.includes('"kind":"message"')))) {
          failed.resolve();
          return route.fulfill({ json: { ok: false, error: { code: "NETWORK_ERROR", message: "Local test write failed" } } });
        }
        return route.continue();
      });
      await registerAgent(context, space, agent);
      const page = await open(context, space, true, useBaseline);
      page.setDefaultTimeout(7500);
      const code = page.getByRole("textbox", { name: "Approval code" });
      await showApproval(page, code);
      const draft = "A comment sent using the arrow.";
      await page.getByRole("button", { name: /^Leave a comment for/ }).press("Enter");
      await page.getByRole("textbox", { name: /^Leave a comment for/ }).fill(draft);
      await page.clock.install();
      await page.getByRole("button", { name: "Send", exact: true }).press("Enter");
      await code.fill(CODE);
      await page.getByRole("button", { name: "Send code", exact: true }).press("Enter");
      await page.getByRole("button", { name: "Send now", exact: true }).press("Enter");
      const done = page.locator("[data-openkey-done]");
      expect(await done.getByRole("textbox", { name: "Comment" }).inputValue()).toBe("");
      await done.getByRole("button", { name: "OK", exact: true }).press("Enter");
      await failed.promise;
      await page.clock.fastForward(5000);
      const trace = [await page.getByText(draft, { exact: true }).isVisible(), await page.getByText("Couldn't send", { exact: true }).isVisible(),
        (await stored(agent.responses)).map(({ kind }) => kind)];
      if (useBaseline) traces.push(...trace);
      else expect(trace).toEqual(traces);
      console.log(`Arrow-send failure (${useBaseline ? "origin/main" : "candidate"}): ${JSON.stringify(trace)}`);
    } finally { await context.close(); }
  }
}, 40_000);
