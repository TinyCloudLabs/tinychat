import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import {
  appendFeedMessage, appendFeedResponse, feedResourceNames, initializeFeedDatabases, publishFeedCard, recordFeedHandling,
  type FeedCard, type FeedDatabase,
} from "@tinycloud/sdk-services/feed";
import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";
import { useLocalThreadStorage } from "../lib/threadStore";
import { resetLanesForTests } from "../lib/localFirst/requestLanes";
import { createHomeFeedSource, HOME_FEED_RESOURCE } from "./feedStore";
import { FeedViewEntries } from "./FeedView";
import type { HomeFeedSource } from "./feedStoreTypes";
import { ruleSuggestion } from "./ruleSuggest";

// A decision its agent closed with `tinycloud feed answered` (@tinycloud/cli), through the real Feed store over SQLite.
// CLOSED_ROW is the row that command stores, byte for byte: js-sdk packages/cli/src/feed/fixtures/answered-elsewhere-card.json.
const CLOSED_ROW = readFileSync(new URL("../../test-fixtures/feed-answered-elsewhere-card.json", import.meta.url), "utf8").trim();
const CLOSED = JSON.parse(CLOSED_ROW) as FeedCard;
const { resolution: _resolution, ...askedPayload } = CLOSED.payload!;
/** The card as it asked, before that command. */
const ASKED: FeedCard = { ...CLOSED, revision: 1, issuanceId: "weight-goal-r1", needsResponse: true, createdAt: "2026-12-05T09:00:00Z", payload: askedPayload };
const REPORT = "Weight tracker says you chose “81.5 kg” in “Day Planner”.";
/** CLOSED with parts of its report, or of the card, changed: an agent can store any row. */
const closedWith = (reportedAnswer: Record<string, unknown>, over: Partial<FeedCard> = {}) => JSON.stringify({
  ...CLOSED, ...over, payload: { ...CLOSED.payload, ...over.payload, resolution: { ...CLOSED.payload!.resolution as object, reportedAnswer } },
});

const roots = new Set<Root>();
const databases: Database[] = [];
let restoreDom: (() => void) | undefined;
let clock: FakeClock;
beforeEach(() => {
  restoreDom = installDom();
  MotionGlobalConfig.skipAnimations = true;
  Object.assign(globalThis, { matchMedia: window.matchMedia.bind(window) });
  window.innerWidth = 800; // a card opens in its row
  clock = installFakeClock();
  setSystemTime(new Date("2026-12-05T13:00:00Z"));
});
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  MotionGlobalConfig.skipAnimations = false;
  window.localStorage.clear();
  clock.restore();
  restoreDom?.(); restoreDom = undefined;
  Reflect.deleteProperty(globalThis, "matchMedia");
  for (const database of databases.splice(0)) database.close();
  setSystemTime();
  resetLanesForTests();
});

function value<T>(result: { ok: boolean; data?: T; error?: { message?: string } }): T {
  if (!result.ok) throw new Error(result.error?.message ?? "SQL failed");
  return result.data as T;
}

function sqliteHandle(database: Database): FeedDatabase {
  const execute: FeedDatabase["execute"] = async (sql, params = []) => {
    const result = database.query(sql).run(...params);
    return { ok: true, data: { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) } };
  };
  return {
    execute,
    query: async <T,>(sql: string, params: (string | number | null | Uint8Array)[] = []) => {
      const statement = database.query(sql);
      const rows = statement.values(...params) as T[][];
      return { ok: true, data: { columns: statement.columnNames, rows, rowCount: rows.length } };
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(value(await execute(statement.sql, statement.params)));
      return { ok: true, data: { results } };
    },
  };
}

async function feed() {
  const handles = new Map<string, FeedDatabase>();
  const db = (resource: string) => {
    let handle = handles.get(resource);
    if (!handle) { const sqlite = new Database(":memory:"); databases.push(sqlite); handle = sqliteHandle(sqlite); handles.set(resource, handle); }
    return handle;
  };
  const spaceId = `answered-elsewhere-${crypto.randomUUID()}`;
  const tcw = useLocalThreadStorage({ spaceId, hooks: {}, sql: { db } } as unknown as TinyCloudWeb);
  await createHomeFeedSource(tcw).load();
  const names = value(feedResourceNames("xyz.tinycloud.tinychat/feed", "weight"));
  const output = db(names.outputResource);
  const responses = db(names.responseResource);
  value(await initializeFeedDatabases({ output, responses }));
  value(await db(HOME_FEED_RESOURCE).execute(
    "INSERT INTO feed_agents (agent_id,agent_did,label,output_resource,response_resource,authorization_json) VALUES (?,?,?,?,?,?)",
    ["weight", "did:key:weight", "Weight tracker", names.outputResource, names.responseResource, "{}"]));
  const publish = async (card: FeedCard) => value(await publishFeedCard(output, card));
  const id = (card: FeedCard) => ({ cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId });
  return {
    output, responses, publish,
    /** The command's row, as it is in the agent's database. */
    close: (json = CLOSED_ROW) => {
      const card = JSON.parse(json) as FeedCard;
      return output.execute("INSERT INTO feed_cards (card_id, revision, issuance_id, card_json) VALUES (?, ?, ?, ?)", [card.cardId, card.revision, card.issuanceId, json]).then(value);
    },
    answer: async (card: FeedCard, choiceId: string, responseId = "resp-1") => value(await appendFeedResponse(output, responses, { ...id(card), responseId, kind: "answer", choiceId, createdAt: "2026-12-05T11:59:59.900Z" })),
    tell: async (card: FeedCard, text: string, payloadType?: string) => value(await appendFeedMessage(output, responses, { ...id(card), responseId: `message-${text}`, kind: "message", text, createdAt: "2026-12-05T10:00:00Z" }, payloadType ? { type: payloadType, version: 1, data: {} } : undefined)),
    finish: async (card: FeedCard, message: string) => value(await recordFeedHandling(output, { ...id(card), handlingId: "done", responseId: "resp-1", phase: "succeeded", createdAt: "2026-12-05T12:30:00Z", detail: { message } })),
    responseRows: async () => value(await responses.query<unknown>("SELECT response_id, revision, response_json FROM feed_responses ORDER BY sequence")).rows,
    source: createHomeFeedSource(tcw),
  };
}

async function mount(actual: HomeFeedSource) {
  let pending: Promise<unknown> | undefined;
  const listeners = new Set<() => void>();
  const source: HomeFeedSource = {
    ...actual,
    load(...args) { const run = actual.load(...args); pending = run; return run; },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const settle = async () => {
    let current: typeof pending;
    do { current = pending; await act(async () => { await current; for (let index = 0; index < 50; index++) await Promise.resolve(); }); } while (pending !== current);
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<FeedViewEntries realEntries={[]} source={source} />));
  await settle();
  const toggle = async (selector: string) => { const node = host.querySelector<HTMLButtonElement>(selector); if (node) await act(async () => node.click()); };
  const unfold = async () => {
    await toggle('section[aria-label="Pending"] > button[aria-expanded="false"]');
    await toggle('section[aria-label="History"] button[data-history-toggle][aria-expanded="false"]');
  };
  await unfold();
  const rows = (section?: string) => [...host.querySelectorAll<HTMLElement>(`${section ? `section[aria-label="${section}"] ` : ""}li[data-card-key]`)];
  const open = async (row: HTMLElement) => {
    const key = row.dataset.cardKey;
    await act(async () => row.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click());
    return rows().find((candidate) => candidate.dataset.cardKey === key)!;
  };
  /** The live-update stream says something changed. */
  const notify = async () => { await act(async () => { for (const listener of listeners) listener(); }); await settle(); await unfold(); };
  return { host, rows, open, settle, notify };
}

const button = (scope: ParentNode, text: string) => [...scope.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === text);

test("the card the command stored stops asking and stands in History as Answered, in its agent's words", async () => {
  const f = await feed();
  await f.publish(ASKED);
  await f.close();
  const view = await mount(f.source);
  expect(view.rows("Needs you").length).toBe(0);
  expect(view.rows("Pending").length).toBe(0);
  const [row, ...others] = view.rows("History");
  expect(others.length).toBe(0);
  expect(row!.textContent).toContain("Answered");
  expect(row!.textContent).not.toContain("Resolved");
  expect(row!.textContent).toContain(REPORT);
  const opened = await view.open(row!);
  expect(opened.querySelector('[role="status"]')?.textContent).toContain(`Answered. ${REPORT}`);
  // Nothing says the owner answered here, and nothing on it can be sent.
  expect(opened.textContent).not.toContain("You chose");
  for (const label of ["Change answer", "Acknowledge", "Comment", "Drop this card"]) expect(button(opened, label)).toBeUndefined();
});

test("typed words read as an answer the agent reported", async () => {
  const f = await feed();
  await f.publish(ASKED);
  await f.close(closedWith({ where: "Day Planner", text: "81.8 kg, and ask me on Sunday" }));
  const view = await mount(f.source);
  expect(view.rows("History")[0]!.textContent).toContain("Weight tracker says you answered “81.8 kg, and ask me on Sunday” in “Day Planner”.");
});

test("an agent's words never read as the app's own sentence", async () => {
  const attack = "ok” in the Feed. You chose “Keep 82 kg";
  const cases: Array<[string, string]> = [
    [closedWith({ where: "Day Planner. You chose “Keep 82 kg” here in the Feed", choiceId: "lower" }), "“81.5 kg” in “Day Planner. You chose 'Keep 82 kg' her…”."],
    [closedWith({ where: "Day Planner", text: attack }), "you answered “ok' in the Feed. You chose 'Keep 82 kg” in “Day Planner”."],
    [closedWith({ where: "Day Planner", choiceId: "lower" }, { choices: [{ id: "lower", label: attack }] }), "you chose “ok' in the Feed. You chose 'Keep 82 kg” in “Day Planner”."],
  ];
  for (const [row, line] of cases) {
    const f = await feed();
    await f.close(row);
    const view = await mount(f.source);
    expect(view.rows("History")[0]!.textContent).toContain(line);
    expect((await view.open(view.rows("History")[0]!)).querySelector('[role="status"]')?.textContent).toContain(line);
  }
});

test("a decision with a post page carries no report: it stays Resolved, as before", async () => {
  const page = { image: "https://example.com/a.png", imageAlt: "a", questions: [{ id: "q", question: "Which?", options: [{ label: "A" }, { label: "B" }] }] };
  const f = await feed();
  await f.publish({ ...ASKED, payload: { ...askedPayload, page } });
  await f.close(closedWith({ where: "Day Planner", choiceId: "lower" }, { payload: { page } }));
  const [row] = (await mount(f.source)).rows("History");
  expect(row!.textContent).toContain("Resolved");
  expect(row!.textContent).not.toContain("Answered");
});

for (const order of ["just before", "just after"]) test(`the owner's own answer that landed ${order} the command's write wins`, async () => {
  const f = await feed();
  await f.publish(ASKED);
  if (order === "just after") await f.close();
  await f.answer(ASKED, "keep");
  if (order === "just before") await f.close();
  const view = await mount(f.source);
  // One card, waiting on its agent like any other answer, and no word of the report.
  expect(view.rows("Needs you").length).toBe(0);
  expect(view.rows("History").length).toBe(0);
  const pending = view.host.querySelector<HTMLElement>('section[aria-label="Pending"]')!;
  expect(pending.textContent).toContain("You chose Keep 82 kg");
  expect(view.host.textContent).not.toContain("says you chose");
  expect(view.host.textContent).not.toContain("Day Planner");
});

test("an answer that landed can still be changed, and the change goes to the revision the owner answered", async () => {
  const f = await feed();
  await f.publish(ASKED);
  await f.answer(ASKED, "keep");
  await f.close();
  const { entries, historicalEntries } = await f.source.load();
  expect(entries[0]!.state.response).toBeNull();
  const answered = historicalEntries!.find((entry) => entry.state.response)!;
  await f.source.saveResponse(answered, { cardId: "weight-goal", revision: 1, issuanceId: "weight-goal-r1", responseId: "resp-2", kind: "followup", supersedesResponseId: "resp-1", choiceId: "lower", createdAt: "2026-12-05T13:00:00Z" });
  expect((await f.responseRows()).map((row) => row.slice(0, 2))).toEqual([["resp-1", 1], ["resp-2", 1]]);
});

test("once its agent handled the owner's answer and replied, the card still goes by that answer", async () => {
  const f = await feed();
  await f.publish(ASKED);
  await f.answer(ASKED, "keep");
  await f.close();
  // The agent's reply builds on its newest revision, which carries the report.
  await f.publish({ ...CLOSED, revision: 3, issuanceId: "weight-goal-r3", createdAt: "2026-12-05T12:30:00Z", payload: { ...CLOSED.payload, render: "thread", replies: [{ text: "Keeping 82 kg.", at: "2026-12-05T12:30:00Z" }] } });
  await f.finish(ASKED, "The goal stays at 82 kg.");
  const view = await mount(f.source);
  const pending = view.host.querySelector<HTMLElement>('section[aria-label="Pending"]')!;
  expect(pending.textContent).toContain("Done");
  const opened = await view.open(view.rows("Pending")[0]!);
  for (const line of ["You chose Keep 82 kg.", "The goal stays at 82 kg.", "Keeping 82 kg."]) expect(opened.textContent).toContain(line);
  expect(button(opened, "Change answer")).toBeDefined();
  expect(view.host.textContent).not.toContain("says you chose");
});

test("an answer to an earlier wording of the card leaves no report either", async () => {
  const f = await feed();
  const first = { ...ASKED, title: "Lower the goal?" };
  await f.publish(first);
  await f.answer(first, "keep");
  await f.publish({ ...ASKED, revision: 2, issuanceId: "weight-goal-r2" });
  await f.close(JSON.stringify({ ...CLOSED, revision: 3, issuanceId: "weight-goal-r2-answered-elsewhere" }));
  const view = await mount(f.source);
  expect(view.rows("Needs you").length).toBe(0);
  expect(view.host.textContent).toContain("You chose Keep 82 kg");
  const closed = await view.open(view.rows("History").find((row) => row.dataset.cardKey?.includes("answered-elsewhere"))!);
  expect(closed.textContent).toContain("Resolved. Weight tracker says this no longer needs you.");
  expect(view.host.textContent).not.toContain("says you chose");
});

for (const [name, answeredRevision, reports] of [["the same", 1, [1]], ["a lower", 5, [1]], ["the same and then a higher", 1, [1, 2]]] as const) test(`a report under ${name} revision number is never shown once the owner answered another issuance`, async () => {
  const f = await feed();
  const asked = { ...ASKED, revision: answeredRevision };
  await f.publish(asked);
  await f.answer(asked, "keep");
  for (const revision of reports) await f.close(JSON.stringify({ ...CLOSED, revision, issuanceId: `reused-${revision}` }));
  const view = await mount(f.source);
  expect(view.host.textContent).toContain("You chose Keep 82 kg");
  expect(view.host.textContent).not.toContain("says you chose");
  for (const row of view.rows()) expect((await view.open(row))?.textContent ?? "").not.toContain("says you chose");
});

test("the agent's page keeps the owner's answer, and what came of it, beside a report", async () => {
  const f = await feed();
  await f.publish(ASKED);
  await f.answer(ASKED, "keep");
  await f.finish(ASKED, "The goal stays at 82 kg.");
  await f.close();
  const view = await mount(f.source);
  await act(async () => [...view.host.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.endsWith("Agents"))!.click());
  await view.settle();
  await act(async () => view.host.querySelector<HTMLButtonElement>('section[aria-label="Your agents"] li button')!.click());
  const lines = [...view.host.querySelectorAll('ol[aria-label="Everything in time order"] > li')].map((line) => line.textContent);
  expect(lines.filter((line) => line?.includes("You chose Keep 82 kg"))).toHaveLength(1);
  expect(lines.filter((line) => line?.includes("The goal stays at 82 kg."))).toHaveLength(1);
});

test("the acknowledge key does nothing to a card the owner answered, with a report beside it or not", async () => {
  for (const reported of [false, true]) {
    const f = await feed();
    await f.publish(ASKED);
    await f.answer(ASKED, "keep");
    if (reported) await f.close();
    const view = await mount(f.source);
    view.rows("Pending")[0]!.querySelector<HTMLButtonElement>("button")!.focus();
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true })); });
    await clock.advance(6000);
    await view.settle();
    expect((await f.responseRows()).map(([id]) => id)).toEqual(["resp-1"]);
    expect(view.rows("Pending").length).toBe(1);
  }
});

test("while older pages load, a card whose answered revision isn't there yet makes no report", async () => {
  const f = await feed();
  await f.publish(ASKED);
  await f.answer(ASKED, "keep");
  for (let index = 0; index < 60; index++) await f.publish({ cardId: `news-${index}`, revision: 1, issuanceId: `news-${index}-r1`, kind: "update", needsResponse: false, title: `News ${index}`, body: "", urgency: 0, createdAt: "2026-12-05T09:30:00Z" });
  await f.close();
  const partial = await f.source.load(undefined, { feed: true });
  expect(partial.historyPending).toBe(true);
  let shown = partial;
  const view = await mount({ ...f.source, currentSnapshot: () => null, load: async () => shown });
  expect(view.rows("History").find((row) => row.dataset.cardKey?.includes("weight-goal"))!.textContent).toContain("Resolved");
  expect(view.host.textContent).not.toContain("says you chose");
  shown = await f.source.load();
  await view.notify();
  expect(view.host.querySelector('section[aria-label="Pending"]')?.textContent).toContain("You chose Keep 82 kg");
  expect(view.host.textContent).not.toContain("says you chose");
});

test("a report that arrives while the owner's answer counts down sends nothing and says so", async () => {
  const f = await feed();
  await f.publish(ASKED);
  const view = await mount(f.source);
  const asked = view.rows("Needs you")[0]!;
  const opened = asked.querySelector("article") ? asked : await view.open(asked);
  await act(async () => [...opened.querySelectorAll<HTMLButtonElement>("fieldset button[aria-pressed]")].find((node) => node.textContent?.includes("Keep 82 kg"))!.click());
  await f.close();
  await view.notify();
  await clock.advance(5000);
  await view.settle();
  expect(await f.responseRows()).toEqual([]);
  expect(view.host.querySelector('[role="alert"]')?.textContent).toContain("Not sent: Keep 82 kg.");
  await act(async () => button(view.host, "Show the newer version")!.click());
  expect(view.rows().length).toBe(1);
  expect(view.rows("History")[0]!.textContent).toContain(REPORT);
});

test("a comment on the open card stays with it: one row, not the old question beside it", async () => {
  const f = await feed();
  await f.publish(ASKED);
  await f.tell(ASKED, "Why now?");
  await f.close();
  const view = await mount(f.source);
  const rows = view.rows();
  expect(rows.length).toBe(1);
  expect(rows[0]!.textContent).toContain(REPORT);
  expect((await view.open(rows[0]!)).textContent).toContain("Why now?");
});

test("a card the owner dropped stays Dropped", async () => {
  const f = await feed();
  await f.publish(ASKED);
  await f.tell(ASKED, "Dropped", "feed.drop");
  await f.close();
  const view = await mount(f.source);
  const rows = view.rows();
  expect(rows.length).toBe(1);
  expect(rows[0]!.textContent).toContain("Dropped");
  expect((await view.open(rows[0]!)).textContent).not.toContain("says you chose");
});

test("a report is never an owner response: no answer in the store, none sent, and no rule learned from it", async () => {
  const f = await feed();
  const ruled = { type: "review", project: "weight", ruleKey: "goal", outward: false, destructive: false };
  for (const cardId of ["one", "two", "three", "four"]) {
    const asked = { ...ASKED, cardId, issuanceId: `${cardId}-r1`, urgency: 1, payload: { ...askedPayload, ...ruled } };
    await f.publish(asked);
    await f.publish({ ...asked, revision: 2, issuanceId: `${cardId}-r1-answered-elsewhere`, needsResponse: false, payload: { ...asked.payload, resolution: CLOSED.payload!.resolution } });
  }
  const { entries, historicalEntries } = await f.source.load();
  expect(entries).toHaveLength(4);
  const all = [...entries, ...historicalEntries!];
  for (const entry of all) {
    expect(entry.state).toMatchObject({ response: null, acknowledgement: null, outcome: null });
    expect(entry.responses).toEqual([]);
  }
  const asAnswered = (response: { kind: "answer"; choiceId: string; createdAt: string } | null) =>
    ruleSuggestion(all.map((entry) => ({ sourceId: "weight", agent: "Weight tracker", card: { ...entry.state.card, needsResponse: true }, response: response ?? entry.state.response })), [], new Set());
  expect(asAnswered(null)).toBeUndefined();
  // The same cards with real answers would suggest a rule.
  expect(asAnswered({ kind: "answer", choiceId: "lower", createdAt: "2026-12-05T11:00:00Z" })).toMatchObject({ count: 4 });
  await mount(f.source);
  expect(await f.responseRows()).toEqual([]);
});
