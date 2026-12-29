import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import {
  appendFeedMessage, appendFeedResponse, feedResourceNames, initializeFeedDatabases, listFeedResponses, publishFeedCard, readFeedResponsePayload, recordFeedHandling,
  type FeedCard, type FeedDatabase, type FeedResponse, type FeedResponsePayload, type FeedSource, type NewFeedResponse,
} from "@tinycloud/sdk-services/feed";
import { prepareSitrepImport, type PrepareSitrepImportInput } from "@tinyboilerplate/core/feed/sitrep";
import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";
import { useLocalThreadStorage } from "../lib/threadStore";
import { resetLanesForTests } from "../lib/localFirst/requestLanes";
import { clearHeldAnswers, HELD_ANSWER_TTL_MS, heldAnswerKey, type HeldAnswer } from "./answerOutbox";
import { ANSWER_FAILED_COPY, ANSWER_HELD_COPY, HELD_ANSWER_COPY, NOT_SENT_COPY } from "./cardKit";
import { createHomeFeedSource, HOME_FEED_RESOURCE, SIGN_OUT_FLUSH_MS, settleHeldAnswersForSignOut } from "./feedStore";
import { FeedViewEntries } from "./FeedView";
import { archivePreparedOwnerBundle } from "./sitrepArchiveStore";
import { SITREP_NOW, syntheticRecord } from "./sitrep.fixtures";
import type { HomeFeedSnapshot, HomeFeedSource } from "./feedStoreTypes";
import { plainConversation } from "./CardConversation";
import { storedRevisionEntry } from "./replyOnlyRevision";

// Every interaction below runs through the real Home store (createHomeFeedSource) over SQLite,
// with only the browser SDK transport substituted, as in HomeReview.test.tsx.

const PREFIX = "xyz.tinycloud.rocinante/";
const OUTBOX = "tinychat.home.answer-outbox.v1:";
const roots = new Set<Root>();
const databases: Database[] = [];
let restoreDom: (() => void) | undefined;
let clock: FakeClock;
beforeEach(() => {
  restoreDom = installDom();
  MotionGlobalConfig.skipAnimations = true;
  // Opening a card scrolls it into view, which asks the browser's bare matchMedia about reduced motion.
  Object.assign(globalThis, { matchMedia: window.matchMedia.bind(window) });
  window.innerWidth = 800; // these tests open a card in its row (phone width)
  clock = installFakeClock();
  setSystemTime(new Date(SITREP_NOW));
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
  if (!result.ok) throw new Error(result.error?.message ?? "Isolated Home SQL operation failed");
  return result.data as T;
}

type Faults = {
  /** Response writes fail in transport: the page went away before the request reached the node. */
  refuseResponseWrites: boolean;
  /** Response writes wait for this before they run: a slow write still in flight. */
  writeGate?: Promise<void>;
  /** Every read never answers: a hung node. */
  hang: boolean;
  /** Every read fails. */
  failReads?: boolean;
  /** The read matching `match` after `skip` earlier matches signals `reached`, then waits for `gate`: a slow read mid-flush. */
  readPause?: { match: RegExp; skip: number; gate: Promise<void>; reached: PromiseWithResolvers<void>; used?: boolean };
};
function sqliteHandle(database: Database, faults: Faults, responseDatabase: boolean): FeedDatabase {
  const execute: FeedDatabase["execute"] = async (sql, params = []) => {
    const result = database.query(sql).run(...params);
    return { ok: true, data: { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) } };
  };
  return {
    execute,
    query: async <T,>(sql: string, params: (string | number | null | Uint8Array)[] = []) => {
      if (faults.hang) await new Promise<never>(() => {});
      if (faults.failReads) throw new Error("node unreachable");
      const pause = faults.readPause;
      if (pause && !pause.used && pause.match.test(sql) && pause.skip-- <= 0) { pause.used = true; pause.reached.resolve(); await pause.gate; }
      const statement = database.query(sql);
      const rows = statement.values(...params) as T[][];
      return { ok: true, data: { columns: statement.columnNames, rows, rowCount: rows.length } };
    },
    async batch(statements) {
      if (responseDatabase && faults.refuseResponseWrites) throw new Error("connection closed");
      if (responseDatabase) await faults.writeGate;
      database.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) {
          const result = await execute(statement.sql, statement.params);
          if (!result.ok) throw new Error(result.error.message);
          results.push(result.data);
        }
        database.exec("COMMIT");
        return { ok: true, data: { results } };
      } catch (error) { database.exec("ROLLBACK"); throw error; }
    },
  };
}

function observedSource(tcw: TinyCloudWeb) {
  const actual = createHomeFeedSource(tcw);
  const listeners = new Set<() => void>();
  let pending: Promise<unknown> | undefined;
  const track = <T,>(promise: Promise<T>) => { pending = promise; return promise; };
  const source: HomeFeedSource = {
    ...actual,
    load(focused) { return track(actual.load(focused)); },
    flushHeldAnswers() { return track(actual.flushHeldAnswers!()); },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  async function settle() {
    let current: typeof pending;
    do {
      current = pending;
      await act(async () => { await current; for (let index = 0; index < 50; index++) await Promise.resolve(); });
    } while (pending !== current);
  }
  return { source, settle, async notify() { await act(async () => { for (const listener of listeners) listener(); }); await settle(); } };
}

type Agent = { source: FeedSource; output: FeedDatabase; responses: FeedDatabase };
async function ownerFixture() {
  const faults: Faults = { refuseResponseWrites: false, hang: false };
  const handles = new Map<string, { sqlite: Database; handle: FeedDatabase }>();
  function storage(resource: string) {
    let stored = handles.get(resource);
    if (!stored) {
      const sqlite = new Database(":memory:"); databases.push(sqlite);
      const responseDatabase = resource.includes("/feed_responses_");
      stored = { sqlite, handle: sqliteHandle(sqlite, faults, responseDatabase) }; handles.set(resource, stored);
    }
    return stored;
  }
  const spaceId = `isolated-home-store-${crypto.randomUUID()}`;
  const client = { spaceId, hooks: {}, sql: { db: (resource: string) => storage(resource).handle } };
  const tcw = useLocalThreadStorage(client as unknown as TinyCloudWeb);
  /** A new Home launch on this owner's session: a new store over the same data. */
  const fresh = () => observedSource(tcw);
  const initial = fresh(); await initial.source.load();
  await initial.source.setDefaultSelector("both");
  const registry = storage(HOME_FEED_RESOURCE);
  return {
    spaceId, tcw, faults, registry, fresh,
    /** The signed-in account changes under the open page. */
    switchAccount() { client.spaceId = `${spaceId}-other`; },
    async agent(token: string): Promise<Agent> {
      const names = value(feedResourceNames("xyz.tinycloud.tinychat/feed", token));
      const output = storage(names.outputResource).handle;
      const responses = storage(names.responseResource).handle;
      value(await initializeFeedDatabases({ output, responses }));
      const source: FeedSource = { sourceId: token, agentDid: `did:key:synthetic-${token}`, label: "Test agent", output: { spaceId, database: names.outputResource }, responses: { spaceId, database: names.responseResource } };
      registry.sqlite.query("INSERT INTO feed_agents (agent_id,agent_did,label,output_resource,response_resource,authorization_json) VALUES (?,?,?,?,?,?)").run(source.sourceId, source.agentDid, source.label, source.output.database, source.responses.database, "{}");
      return { source, output, responses };
    },
  };
}

const T1 = "2026-10-29T10:00:00.000Z";
const T2 = "2026-10-29T10:20:00.000Z";
const T3 = "2026-10-29T10:40:00.000Z";
/** SITREP_NOW plus the 5 s undo window: an answer is made when its countdown commits. */
const COMMITTED = "2026-10-29T12:00:05.000Z";
function plainCard(changes: Partial<FeedCard> = {}): FeedCard {
  return { cardId: "plain-card", revision: 1, issuanceId: "plain-issuance-1", kind: "ask", needsResponse: true, title: "Book the Thursday flight?", body: "The 09:10 has two seats left.", urgency: 2, createdAt: T1,
    choices: [{ id: "go", label: "Go" }, { id: "hold", label: "Hold" }], ...changes };
}
/** The same plain card with the agent's replies so far, as a new revision. */
function withReplies(revision: number, replies: string[], createdAt: string): FeedCard {
  return plainCard({ revision, issuanceId: `plain-issuance-${revision}`, createdAt, payload: { render: "thread", replies: replies.map((text) => ({ text })) } });
}
function typedCard(record: Record<string, unknown>, cardId = "typed-card"): FeedCard {
  return { cardId, revision: 1, issuanceId: `${cardId}-issuance`, kind: String(record.kind), needsResponse: true, title: String(record.title), body: String(record.body), urgency: 2, createdAt: String(record.createdAt), payload: { sitrep: { version: 1, record } } };
}

/** Mounts Home and, unless `open` is false, taps every card open. */
async function mount(transport: ReturnType<typeof observedSource>, { open = true } = {}) {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); roots.add(root);
  await act(async () => root.render(<FeedViewEntries realEntries={[]} source={transport.source} />));
  await transport.settle();
  if (open) await openCards(host);
  return { host, async unmount() { await act(async () => root.unmount()); roots.delete(root); host.remove(); } };
}
/**
 * Opens every short card in place, as the owner taps a card before answering it (cards are compact by default).
 * Answered cards still waiting or done sit in the Pending card at the end (Sam, 11-13): it is opened first.
 */
async function expandHistory(host: HTMLElement) {
  const toggle = host.querySelector<HTMLButtonElement>('section[aria-label="History"] button[data-history-toggle][aria-expanded="false"]');
  if (toggle) await act(async () => toggle.click());
}
async function openCards(host: HTMLElement) {
  const pending = host.querySelector<HTMLButtonElement>('section[aria-label="Pending"] > button[aria-expanded="false"]');
  if (pending) await act(async () => pending.click());
  await expandHistory(host);
  for (const item of host.querySelectorAll<HTMLElement>("li[data-card-key]")) {
    if (item.querySelector("article")) continue;
    const toggle = item.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
    if (toggle) await act(async () => toggle.click());
  }
}
function button(scope: ParentNode, label: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent?.trim() === label);
  if (!found) throw new Error(`Expected visible action: ${label}`);
  return found;
}
/** A question's options (AnswerOptions): a fieldset whose legend is "Choose an option". */
function answers(scope: ParentNode): HTMLFieldSetElement | undefined {
  return [...scope.querySelectorAll<HTMLFieldSetElement>("fieldset")].find((node) => node.querySelector("legend")?.textContent === "Choose an option");
}
/** An option row's button (never the Undo laid over a waiting row). */
function option(scope: ParentNode, label: string): HTMLButtonElement {
  const found = [...answers(scope)?.querySelectorAll<HTMLButtonElement>("button[aria-pressed]") ?? []].find((candidate) => candidate.textContent?.includes(label));
  if (!found) throw new Error(`Expected option: ${label}`);
  return found;
}
/** An open card, by the title it shows. */
function card(scope: ParentNode, title: string): HTMLElement {
  const found = [...scope.querySelectorAll<HTMLElement>("article")].find((node) => [...node.children].some((child) => child.tagName === "H2" && child.textContent === title));
  if (!found) throw new Error(`Expected card: ${title}`);
  return found;
}
async function click(transport: ReturnType<typeof observedSource>, element: HTMLElement) {
  await act(async () => element.click()); await transport.settle();
}
async function enter(scope: ParentNode, label: string, text: string) {
  const input = scope.querySelector<HTMLTextAreaElement | HTMLInputElement>(`textarea[aria-label="${label}"], input[aria-label="${label}"]`);
  if (!input) throw new Error(`Expected field: ${label}`);
  await act(async () => {
    const prototype = input.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
/** Lets the 5 s undo window run out, then waits for the write and the reload it starts. */
async function countdown(transport: ReturnType<typeof observedSource>, ms = 5000) {
  await clock.advance(ms); await transport.settle();
}
async function closePage(transport: ReturnType<typeof observedSource>): Promise<string[]> {
  let held: string[] = [];
  await act(async () => {
    window.dispatchEvent(new Event("pagehide"));
    // Read before anything async runs: this is all a closing page is sure to keep.
    held = outboxKeys().map((key) => window.localStorage.getItem(key)!);
  });
  await transport.settle();
  return held;
}
function outboxKeys(): string[] {
  return Array.from({ length: window.localStorage.length }, (_, index) => window.localStorage.key(index)!).filter((key) => key.startsWith(OUTBOX));
}
async function stored(agent: Agent): Promise<FeedResponse[]> {
  return value(await listFeedResponses(agent.responses));
}
/** A stored row's header as the writer built it (without the store's sequence). */
function header(response: FeedResponse) {
  const { sequence: _sequence, payloadType: _type, payloadVersion: _version, dispatchBefore: _dispatch, ...built } = response;
  return built;
}
function rawRow(sourceKey: string, record: unknown) {
  const bytes = Buffer.from(JSON.stringify(record), "utf8");
  return { sourceKey, sourceArea: "kv" as const, encoding: "base64" as const, rawBase64: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") };
}
/** A typed card imported with its owner route: who its comments may reach. */
async function routedCard(owner: Awaited<ReturnType<typeof ownerFixture>>, agent: Agent, record: Record<string, unknown>, recipients: PrepareSitrepImportInput["recipients"]) {
  const sourceKey = `${PREFIX}board/${String(record.kind)}/${String(record.id)}.json`;
  const bundle = await prepareSitrepImport({
    source: { spaceId: "routed-origin", namespace: PREFIX, snapshotId: "routed-first", completePrefixSnapshot: false }, frozenAt: SITREP_NOW,
    rows: [rawRow(sourceKey, record)],
    publishers: [{ publisherId: "routed-publisher", agentId: agent.source.sourceId, agentDid: agent.source.agentDid, outputResource: agent.source.output.database, responseResource: agent.source.responses.database }],
    publisherBindings: [{ sourceKey, publisherId: "routed-publisher", identity: { cardId: "routed-card", revision: 1, issuanceId: "routed-issuance" } }],
    recipients,
  });
  await archivePreparedOwnerBundle(owner.registry.handle, bundle);
  const prepared = bundle.cards[0]?.canonicalCard; if (!prepared) throw new Error("Prepared routed card is missing");
  value(await publishFeedCard(agent.output, prepared));
  return prepared;
}

test("one tap writes one answer after the 5 s window, with the same header as before", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("one-tap");
  value(await publishFeedCard(agent.output, plainCard()));
  const transport = owner.fresh(); const view = await mount(transport);
  await act(async () => option(view.host, "Go").click());
  await countdown(transport, 4999);
  expect(await stored(agent)).toEqual([]);
  await countdown(transport, 1);
  const rows = await stored(agent);
  expect(rows).toHaveLength(1);
  expect(header(rows[0]!)).toEqual({ responseId: rows[0]!.responseId, cardId: "plain-card", revision: 1, issuanceId: "plain-issuance-1", kind: "answer", choiceId: "go", createdAt: COMMITTED });
  expect(value(await readFeedResponsePayload(agent.responses, rows[0]!))).toBeUndefined();
  await openCards(view.host);
  expect(view.host.textContent).toContain("You chose Go.");
});

test("a retried tap reuses its responseId, so an answer whose reply was lost is stored once", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("retry");
  value(await publishFeedCard(agent.output, plainCard()));
  const transport = owner.fresh();
  const save = transport.source.saveResponse;
  const attempts: string[] = [];
  transport.source.saveResponse = async (entry, response, payload, options) => {
    attempts.push(response.responseId);
    const saved = await save(entry, response, payload, options);
    // The write landed, but its reply never reached the page.
    if (attempts.length === 1) throw new Error("reply lost");
    return saved;
  };
  const view = await mount(transport);
  await act(async () => option(view.host, "Go").click());
  await countdown(transport);
  expect(view.host.querySelector('[role="alert"]')).not.toBeNull();
  await act(async () => option(view.host, "Go").click());
  await countdown(transport);
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toBe(attempts[0]!);
  expect((await stored(agent)).map((row) => row.responseId)).toEqual([attempts[0]!]);
});

test("a written answer is the response text on a plain card", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("written-plain");
  value(await publishFeedCard(agent.output, plainCard()));
  const transport = owner.fresh(); const view = await mount(transport);
  await act(async () => option(view.host, "Your own answer").click());
  await enter(view.host, "Your own answer", "Only if the aisle seat is free");
  await act(async () => button(view.host, "Send").click());
  await countdown(transport);
  const rows = await stored(agent);
  expect(rows).toHaveLength(1);
  expect(header(rows[0]!)).toEqual({ responseId: rows[0]!.responseId, cardId: "plain-card", revision: 1, issuanceId: "plain-issuance-1", kind: "answer", text: "Only if the aisle seat is free", createdAt: COMMITTED });
});

test("a written answer is sitrep.answer text on a typed card", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("written-typed");
  value(await publishFeedCard(agent.output, typedCard(syntheticRecord("ask"))));
  const transport = owner.fresh(); const view = await mount(transport);
  await act(async () => option(view.host, "Your own answer").click());
  await enter(view.host, "Your own answer", "Neither: wait for the review");
  await act(async () => button(view.host, "Send").click());
  await countdown(transport);
  const rows = await stored(agent);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: "answer", cardId: "typed-card" });
  expect(rows[0]!.choiceId).toBeUndefined();
  expect(value(await readFeedResponsePayload(agent.responses, rows[0]!))).toEqual({ type: "sitrep.answer", version: 1, data: { askId: "ask-synthetic", action: "answer", text: "Neither: wait for the review", at: COMMITTED } });
});

test("a comment on a plain card is a message to the publishing agent and doesn't answer it", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("comment-plain");
  value(await publishFeedCard(agent.output, plainCard()));
  const transport = owner.fresh(); const view = await mount(transport);
  await act(async () => button(view.host, "Leave a comment for Test agent").click());
  await enter(view.host, "Leave a comment for Test agent", "Window seat, please");
  await click(transport, button(view.host, "Send"));
  // A comment waits out the same 5 s undo as an answer before it is written.
  expect(await stored(agent)).toEqual([]);
  await countdown(transport);
  const rows = await stored(agent);
  expect(rows).toHaveLength(1);
  expect(header(rows[0]!)).toEqual({ responseId: rows[0]!.responseId, cardId: "plain-card", revision: 1, issuanceId: "plain-issuance-1", kind: "message", text: "Window seat, please", createdAt: COMMITTED });
  expect(option(view.host, "Go").disabled).toBe(false);
  expect(view.host.textContent).toContain("1 needs you.");
});

test("a comment on a typed card without an owner route is a sitrep thread message to its publisher", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("comment-typed");
  value(await publishFeedCard(agent.output, typedCard(syntheticRecord("ask"))));
  const transport = owner.fresh(); const view = await mount(transport);
  await act(async () => button(view.host, "Leave a comment for SyntheticOfficer").click());
  await enter(view.host, "Leave a comment for SyntheticOfficer", "Which one is cheaper?");
  await click(transport, button(view.host, "Send"));
  await countdown(transport);
  const rows = await stored(agent);
  expect(rows.map((row) => row.kind)).toEqual(["message"]);
  const payload = value(await readFeedResponsePayload(agent.responses, rows[0]!));
  expect(payload).toMatchObject({ type: "sitrep.thread", version: 1, data: { side: "sam", kind: "ask", id: "ask-synthetic", text: "Which one is cheaper?" } });
  expect((payload?.data as Record<string, unknown>).delivery).toBeUndefined();
});

async function openRewrittenCard(transport: Parameters<typeof mount>[0], issuance: string) {
  window.localStorage.setItem("tinychat:feed-view-mode:v1", "expanded");
  const { host } = await mount(transport, { open: false });
  const face = host.querySelector(`section:not([aria-label="History"]) li[data-card-key*='"${issuance}"'] article`);
  expect(face).not.toBeNull();
  return [...face!.querySelectorAll('section[aria-label="Comments"] li p')].map((line) => line.textContent);
}

test("a typed rewrite shows the prior comment and reply once, including a copy inside the next card", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("garden");
  const other = await owner.agent("other-garden");
  const record = syntheticRecord("ask");
  const first = typedCard({ ...record, title: "Where should the pot go?" });
  value(await publishFeedCard(agent.output, first));
  const transport = owner.fresh(); const original = await mount(transport);
  await click(transport, button(original.host, "Leave a comment for SyntheticOfficer"));
  await enter(original.host, "Leave a comment for SyntheticOfficer", "Is there shade?");
  await click(transport, button(original.host, "Send"));
  await countdown(transport);
  const [comment] = await stored(agent);
  expect(comment).toMatchObject({ kind: "message", revision: 1, issuanceId: first.issuanceId });
  const { messageId } = value(await readFeedResponsePayload(agent.responses, comment!))!.data as { messageId: string };
  await original.unmount();
  const replyId = `20261029T120006000Z-${"a".repeat(32)}`;
  const reply = { id: replyId, text: "The north wall has shade.", at: "2026-10-29T12:00:06.000Z", replyTo: messageId };
  value(await publishFeedCard(agent.output, { ...first, cardId: "garden-reply", issuanceId: "garden-reply-1", kind: "reply", needsResponse: false,
    payload: { sitrepThread: { version: 1, parent: { cardId: first.cardId, revision: 1, issuanceId: first.issuanceId },
      message: { ...reply, id: record.id, messageId: replyId, kind: "ask", side: "officer", from: "SyntheticOfficer" } } } }));
  value(await publishFeedCard(other.output, first));
  value(await appendFeedMessage(other.output, other.responses, { cardId: first.cardId, revision: 1, issuanceId: first.issuanceId,
    responseId: "other-garden-comment", kind: "message", text: "Use the south wall.", createdAt: T1 }));
  for (const [revision, title] of [[2, "Try the side path?"], [3, "Try the north wall?"]] as const) {
    value(await publishFeedCard(agent.output, { ...first, revision, issuanceId: `garden-${revision}`, title,
      payload: { sitrep: { version: 1, record: { ...record, title } }, replies: [reply] } }));
  }
  expect((await openRewrittenCard(owner.fresh(), "garden-3")).filter((line) => [reply.text, "Is there shade?", "Use the south wall."].includes(line!)))
    .toEqual(["Is there shade?", reply.text]);
});

test("inline replies on a typed rewrite read in time order around sent comments", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("typed-order");
  const record = syntheticRecord("ask");
  const first = typedCard(record);
  const title = "Try another spot?";
  const next = { ...first, revision: 2, issuanceId: "typed-order-2", title, createdAt: T3,
    payload: { sitrep: { version: 1, record: { ...record, title } }, replies: [
      { id: "equal", text: "A reply at the send time.", at: "2026-10-29T07:00:05-05:00" },
      { id: "undated", text: "A reply dated by the rewrite." },
      { id: "backdated", text: "A reply before the first comment.", at: "2026-10-29T19:00:00+09:00" },
      { id: "same-time", text: "Another reply dated by the rewrite.", at: T3 },
    ] } };
  value(await publishFeedCard(agent.output, first));
  const earlier = "Will it get enough light?";
  value(await appendFeedMessage(agent.output, agent.responses, { cardId: first.cardId, revision: 1, issuanceId: first.issuanceId,
    responseId: "first-comment", kind: "message", text: earlier, createdAt: T2 }));
  value(await publishFeedCard(agent.output, next));

  window.localStorage.setItem("tinychat:feed-view-mode:v1", "expanded");
  const transport = owner.fresh(); const { host } = await mount(transport, { open: false });
  const face = host.querySelector(`li[data-card-key*='"${next.issuanceId}"'] article`)!;
  const later = "I can move it this afternoon.";
  await click(transport, button(face, "Leave a comment for SyntheticOfficer"));
  await enter(face, "Leave a comment for SyntheticOfficer", later);
  await click(transport, button(face, "Send"));
  await countdown(transport);
  const [, saved] = await stored(agent);
  expect(saved).toMatchObject({ revision: 2, issuanceId: next.issuanceId, payloadType: "sitrep.thread", createdAt: COMMITTED });
  expect(value(await readFeedResponsePayload(agent.responses, saved!))).toMatchObject({ data: { text: later } });
  const showEarlier = [...face.querySelectorAll("button")].find((item) => /^Show \d+ earlier message/.test(item.textContent ?? ""));
  if (showEarlier) await click(transport, showEarlier);
  expect([...face.querySelectorAll('li[data-mine] > p:first-child, [data-reply-key]')].map((line) => line.textContent))
    .toEqual(["A reply before the first comment.", earlier, "A reply dated by the rewrite.", "Another reply dated by the rewrite.", later, "A reply at the send time."]);
});

for (const end of ["open", "answered", "dropped", "superseded", "resolved", "expired", "deadline"] as const) {
  test(`open conversation stops at ${end}, by publication even with backwards revision numbers`, async () => {
    const owner = await ownerFixture(); const agent = await owner.agent("garden");
    const first = plainCard({ revision: 7, issuanceId: "garden-7",
      ...(end === "deadline" ? { payload: { expiresAt: T2 } } : {}) });
    value(await publishFeedCard(agent.output, first));
    const text = "The clay pot is heavy.";
    value(await appendFeedMessage(agent.output, agent.responses, { cardId: first.cardId, revision: first.revision, issuanceId: first.issuanceId,
      responseId: "garden-comment", kind: "message", text, createdAt: T1 }));
    if (end === "answered") value(await appendFeedResponse(agent.output, agent.responses, { cardId: first.cardId, revision: first.revision,
      issuanceId: first.issuanceId, responseId: "garden-answer", kind: "answer", choiceId: "go", createdAt: T2 }));
    if (end === "dropped") {
      const { source } = owner.fresh();
      await source.sendOwnerAction!((await source.load()).entries[0]!, { type: "feed.drop" });
    }
    if (end === "superseded" || end === "resolved" || end === "expired") {
      value(await publishFeedCard(agent.output, plainCard({ revision: 9, issuanceId: "garden-9", needsResponse: false, createdAt: T2, payload: { resolution: { state: end } } })));
    }
    value(await publishFeedCard(agent.output, plainCard({ revision: end === "open" ? 3 : 10, issuanceId: "garden-new", title: "Move the other pot?", createdAt: T3 })));
    expect((await openRewrittenCard(owner.fresh(), "garden-new")).filter((line) => line === text)).toEqual(end === "open" ? [text] : []);
  });
}

test("a re-ask does not repeat an inline reply appended after the previous question was answered", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("garden");
  const first = plainCard();
  value(await publishFeedCard(agent.output, first));
  value(await appendFeedResponse(agent.output, agent.responses, { cardId: first.cardId, revision: first.revision,
    issuanceId: first.issuanceId, responseId: "garden-answer", kind: "answer", choiceId: "go", createdAt: T1 }));
  const old = { id: "old-reply", text: "The clay pot is heavy." };
  const fresh = { id: "new-reply", text: "Use the blue planter." };
  value(await publishFeedCard(agent.output, plainCard({ revision: 2, issuanceId: "garden-2", createdAt: T2, payload: { replies: [old] } })));
  value(await publishFeedCard(agent.output, plainCard({ revision: 3, issuanceId: "garden-3", title: "Where should the other pot go?",
    createdAt: T3, payload: { replies: [old, fresh] } })));
  expect((await openRewrittenCard(owner.fresh(), "garden-3")).filter((line) => [old.text, fresh.text].includes(line!))).toEqual([fresh.text]);
});

test("a typed re-ask shows only replies first published in its own conversation", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("typed-withdrawal");
  const record = syntheticRecord("ask");
  const first = typedCard(record);
  const text = "The clay pot is heavy.";
  const old = { id: "garden-old-reply", text: "Use the blue planter.", at: T1 };
  const legacy = { text: "Avoid the shelf.", at: T1 };
  const separate = { id: `20261029T100000000Z-${"d".repeat(32)}`, text: "Leave room on the porch.", at: T1 };
  value(await publishFeedCard(agent.output, { ...first, payload: { ...first.payload, replies: [old, legacy] } }));
  value(await publishFeedCard(agent.output, { ...first, cardId: "separate-reply", issuanceId: "separate-reply-1", kind: "reply", needsResponse: false,
    payload: { sitrepThread: { version: 1, parent: { cardId: first.cardId, revision: 1, issuanceId: first.issuanceId },
      message: { ...separate, id: record.id, messageId: separate.id, kind: "ask", side: "officer", from: "SyntheticOfficer" } } } }));
  value(await appendFeedMessage(agent.output, agent.responses, { cardId: first.cardId, revision: 1, issuanceId: first.issuanceId,
    responseId: "garden-comment", kind: "message", text, createdAt: T1 }));
  value(await publishFeedCard(agent.output, { ...first, revision: 2, issuanceId: "garden-2", needsResponse: false, createdAt: T2,
    payload: { sitrep: { version: 1, record: { ...record, status: "superseded" } } } }));
  const reask = { ...first, revision: 3, issuanceId: "garden-3", createdAt: T3, title: "Where should the other pot go?",
    payload: { sitrep: { version: 1, record: { ...record, title: "Where should the other pot go?" } }, replies: [old, legacy, separate] } };
  value(await publishFeedCard(agent.output, reask));
  const conversation = (issuance: string) => openRewrittenCard(owner.fresh(), issuance)
    .then((lines) => lines.filter((line) => [text, old.text, legacy.text, separate.text].includes(line!)));
  expect(await conversation("garden-3")).toEqual([]);
  const history = (await owner.fresh().source.load()).historicalEntries?.find((entry) => entry.state.card.issuanceId === first.issuanceId);
  expect(history?.owner?.threads).toContainEqual(expect.objectContaining({ messageId: separate.id, text: separate.text }));

  const fresh = { ...separate, id: "garden-new-reply" };
  for (const revision of [4, 5]) {
    const title = `Planter question ${revision}`;
    value(await publishFeedCard(agent.output, { ...reask, revision, issuanceId: `garden-${revision}`, title,
      payload: { sitrep: { version: 1, record: { ...record, title } }, replies: [old, legacy, separate, fresh] } }));
    expect(await conversation(`garden-${revision}`)).toEqual([fresh.text]);
  }
});

test("a comment on an owner-routed card goes only to its approved, connected recipients", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("comment-routed");
  await routedCard(owner, agent, { ...syntheticRecord("ask"), owner: "SyntheticOwner" }, [
    { recipientKey: "known-owner", legacyName: "SyntheticOwner", runtimeTarget: { agentId: "00000000-0000-4000-8000-000000000001", provider: "omp" } },
  ]);
  const transport = owner.fresh(); const view = await mount(transport);
  await act(async () => button(view.host, "Leave a comment for SyntheticOwner").click());
  await enter(view.host, "Leave a comment for SyntheticOwner", "Go ahead after lunch.");
  await click(transport, button(view.host, "Send"));
  await countdown(transport);
  const rows = await stored(agent);
  expect(rows.map((row) => row.kind)).toEqual(["message"]);
  expect(value(await readFeedResponsePayload(agent.responses, rows[0]!))).toMatchObject({ type: "sitrep.thread", data: { text: "Go ahead after lunch.",
    delivery: { version: 1, targets: [{ recipientKey: "known-owner", agentId: "00000000-0000-4000-8000-000000000001", provider: "omp" }] } } });
});

test("a comment for a recipient that isn't connected yet is held privately and sent to no one", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("comment-held");
  await routedCard(owner, agent, { ...syntheticRecord("ask"), owner: "MissingOfficer" }, [{ recipientKey: "missing-officer", legacyName: "MissingOfficer" }]);
  const transport = owner.fresh(); const view = await mount(transport);
  await act(async () => button(view.host, "Leave a comment for MissingOfficer").click());
  await enter(view.host, "Leave a comment for MissingOfficer", "Keep this until MissingOfficer connects.");
  await click(transport, button(view.host, "Send"));
  await countdown(transport);
  expect(await stored(agent)).toEqual([]);
  const reloaded = await owner.fresh().source.load();
  expect(reloaded.entries[0]?.owner?.heldNotes).toEqual([expect.objectContaining({ intendedRecipient: "MissingOfficer", text: "Keep this until MissingOfficer connects." })]);
});

test("a held answer to an unanswered card goes to the reply-only revision that followed it", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("close-reply");
  value(await publishFeedCard(agent.output, plainCard()));
  const first = owner.fresh(); const view = await mount(first);
  await act(async () => option(view.host, "Go").click());
  owner.faults.refuseResponseWrites = true;
  const [held] = await closePage(first);
  await view.unmount();
  owner.faults.refuseResponseWrites = false;
  value(await publishFeedCard(agent.output, withReplies(2, ["Two seats held."], T2)));

  const next = owner.fresh(); const relaunched = await mount(next);
  await next.settle();
  const entry = JSON.parse(held!) as { responseId: string };
  expect((await stored(agent)).map((row) => [row.responseId, row.revision, row.choiceId])).toEqual([[entry.responseId, 2, "go"]]);
  expect(outboxKeys()).toEqual([]);
  expect(relaunched.host.textContent).toContain(HELD_ANSWER_COPY.sent);
});

test("a plain card's agent replies are read across stored revisions, each timed by the revision that first carried it", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("replies");
  value(await publishFeedCard(agent.output, plainCard()));
  value(await publishFeedCard(agent.output, withReplies(2, ["Two seats held."], T2)));
  value(await publishFeedCard(agent.output, withReplies(3, ["Two seats held.", "Aisle is free too."], T3)));
  const transport = owner.fresh();
  // None of the earlier revisions has owner history, so none loads as an entry of its own.
  const snapshot: HomeFeedSnapshot = await transport.source.load();
  expect(snapshot.entries.map((entry) => entry.state.card.revision)).toEqual([3]);
  expect(snapshot.historicalEntries ?? []).toEqual([]);
  // Each reply is timed by the revision that first carried it (the chat draws them as one run under the first time).
  const entry = snapshot.entries[0]!;
  expect(plainConversation(entry, (entry.earlierRevisions ?? []).map((earlier) => storedRevisionEntry(entry.source, earlier))).map((line) => [line.at, line.text]))
    .toEqual([[T2, "Two seats held."], [T3, "Aisle is free too."]]);
  const view = await mount(transport);
  // Opened (mount taps the card), its conversation shows both replies in order, timed from the first.
  const thread = card(view.host, "Book the Thursday flight?").querySelector('section[aria-label="Comments"]')!;
  expect(thread.querySelector("time")?.getAttribute("datetime")).toBe(T2);
  expect([...thread.querySelectorAll("li p")].map((node) => node.textContent).filter((text) => text === "Two seats held." || text === "Aisle is free too.")).toEqual(["Two seats held.", "Aisle is free too."]);
});

test("a typed card carries no earlier typed revisions; a plain card below a typed one keeps its own", async () => {
  // The local copy's size: nothing on Home reads a typed card's typed, reply-less revisions (earlierRevisions.ts).
  const owner = await ownerFixture(); const agent = await owner.agent("typed-revisions");
  const record = syntheticRecord("progress");
  const first = { ...typedCard(record), needsResponse: false };
  value(await publishFeedCard(agent.output, first));
  value(await publishFeedCard(agent.output, { ...first, revision: 2, issuanceId: "typed-card-2", payload: { sitrep: { version: 1, record: { ...record, title: "Second" } } } }));
  value(await publishFeedCard(agent.output, { ...first, revision: 3, issuanceId: "typed-card-3", payload: { sitrep: { version: 1, record: { ...record, title: "Third" } } } }));
  value(await publishFeedCard(agent.output, plainCard()));
  value(await publishFeedCard(agent.output, withReplies(2, ["Two seats held."], T2)));
  const snapshot: HomeFeedSnapshot = await owner.fresh().source.load();
  const typed = snapshot.entries.find((entry) => entry.state.card.cardId === "typed-card")!;
  expect(typed.state.card.revision).toBe(3);
  expect(typed.earlierRevisions).toEqual([]);
  const plain = snapshot.entries.find((entry) => entry.state.card.cardId === "plain-card")!;
  expect(plain.earlierRevisions?.map((card) => card.revision)).toEqual([1]);
});

test("a countdown on an untouched revision 1 re-targets to a reply-only revision 2 the store returns alone", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("retarget");
  value(await publishFeedCard(agent.output, plainCard()));
  const transport = owner.fresh(); const view = await mount(transport);
  await act(async () => option(view.host, "Go").click());
  await clock.advance(2000);
  // The first reply turns the (absent-render) post into a thread: still the same request.
  value(await publishFeedCard(agent.output, withReplies(2, ["Two seats held."], T2)));
  await transport.notify();
  expect(view.host.textContent).not.toContain("A newer version of this card arrived.");
  await countdown(transport, 3000);
  const rows = await stored(agent);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ revision: 2, issuanceId: "plain-issuance-2", kind: "answer", choiceId: "go" });
});

test("an answer on revision 1 stays bound to it when a reply-only revision follows", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("carry");
  value(await publishFeedCard(agent.output, plainCard()));
  const transport = owner.fresh(); const view = await mount(transport);
  await act(async () => option(view.host, "Go").click());
  await countdown(transport);
  value(await publishFeedCard(agent.output, withReplies(2, ["Booked."], T2)));
  await transport.notify();
  await openCards(view.host);
  expect(view.host.textContent).toContain("You chose Go.");
  expect(view.host.textContent).toContain("Nothing needs you.");
  expect((await stored(agent)).map((row) => [row.revision, row.kind])).toEqual([[1, "answer"]]);
});

test("any other revision during the countdown refuses the commit: nothing is written", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("stale");
  value(await publishFeedCard(agent.output, plainCard()));
  const transport = owner.fresh(); const view = await mount(transport);
  await act(async () => option(view.host, "Go").click());
  await clock.advance(2000);
  value(await publishFeedCard(agent.output, plainCard({ revision: 2, issuanceId: "plain-issuance-2", body: "Only the 11:40 is left." })));
  await transport.notify();
  await countdown(transport, 3000);
  expect(await stored(agent)).toEqual([]);
  expect(view.host.textContent).toContain("This card changed. Answer the newer version.");
});

/** A tap as a pointer makes it: pointerdown, then click. */
async function tap(element: HTMLElement) {
  await act(async () => { element.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true })); element.click(); });
}

test("Needs you's first card, opened by a tap: any other revision during the countdown refuses the commit too, nothing is written", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("stale-full");
  value(await publishFeedCard(agent.output, plainCard()));
  // Nothing is open until the owner taps a card; the tap on Go then binds it.
  const transport = owner.fresh(); const view = await mount(transport, { open: false });
  expect(view.host.querySelector("article")).toBeNull();
  await openCards(view.host);
  await tap(option(card(view.host, "Book the Thursday flight?"), "Go"));
  await clock.advance(2000);
  value(await publishFeedCard(agent.output, plainCard({ revision: 2, issuanceId: "plain-issuance-2", body: "Only the 11:40 is left." })));
  await transport.notify();
  await countdown(transport, 3000);
  expect(await stored(agent)).toEqual([]);
  expect(outboxKeys()).toEqual([]);
  expect(view.host.textContent).toContain("This card changed. Answer the newer version.");
});

/** The bottom bar a card's Drop, Acknowledge or later time shows while it counts, by what it says. */
function undoBar(host: HTMLElement, text: string): HTMLElement | undefined {
  return [...host.querySelectorAll<HTMLElement>('p[role="status"]')].find((node) => node.querySelector("button")?.textContent === "Undo" && node.textContent?.startsWith(`${text} · `));
}

/** The one pill at the top of the list that a Drop, Acknowledge or later time shows while it counts, by what it says. */
function undoPill(host: HTMLElement, text: string): HTMLElement | undefined {
  return [...host.querySelectorAll<HTMLButtonElement>("[data-send-pills] button")].filter((node) => node.textContent === "Undo").map((node) => node.parentElement!).find((pill) => pill.textContent?.startsWith(`${text}·`));
}

test("Drop this card writes one feed.drop message once the bar's 5 s pass, held in the outbox until it lands, and the card is in History as Dropped", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("drop");
  value(await publishFeedCard(agent.output, plainCard()));
  const transport = owner.fresh(); const view = await mount(transport);
  const gate = Promise.withResolvers<void>();
  owner.faults.writeGate = gate.promise;
  await act(async () => button(card(view.host, "Book the Thursday flight?"), "Drop this card").click());
  // Gone at once, with the bar counting; nothing is written or held yet.
  expect(view.host.textContent).not.toContain("Book the Thursday flight?");
  expect(undoPill(view.host, "Dropped")?.textContent).toBe("Dropped·Undo·5");
  await countdown(transport, 4750);
  expect(outboxKeys()).toEqual([]);
  expect(await stored(agent)).toEqual([]);
  await countdown(transport, 250);
  expect(undoPill(view.host, "Dropped")).toBeUndefined();
  // The count ended: the drop is held while its write is in flight.
  expect(outboxKeys()).toHaveLength(1);
  expect(JSON.parse(window.localStorage.getItem(outboxKeys()[0]!)!)).toMatchObject({ sourceId: "drop", cardId: "plain-card", revision: 1, issuanceId: "plain-issuance-1", ownerAction: { type: "feed.drop" } });
  expect(await stored(agent)).toEqual([]);
  gate.resolve();
  await transport.settle();
  const rows = await stored(agent);
  expect(rows.map((row) => [row.kind, row.text, row.payloadType])).toEqual([["message", "Dropped", "feed.drop"]]);
  expect(header(rows[0]!)).toEqual({ responseId: rows[0]!.responseId, cardId: "plain-card", revision: 1, issuanceId: "plain-issuance-1", kind: "message", text: "Dropped", createdAt: COMMITTED });
  expect(value(await readFeedResponsePayload(agent.responses, rows[0]!))).toEqual({ type: "feed.drop", version: 1, data: {} });
  expect(outboxKeys()).toEqual([]);
  // Out of Needs you and Updates, a row under History (collapsed by default), marked Dropped.
  await transport.notify();
  await expandHistory(view.host);
  const done = view.host.querySelector<HTMLElement>('section[aria-label="History"]');
  expect(done?.textContent).toContain("Book the Thursday flight?");
  expect(done?.querySelector("article")).toBeNull();
  for (const section of ["Needs you", "Updates"]) expect(view.host.querySelector(`section[aria-label="${section}"]`)?.textContent ?? "").not.toContain("Book the Thursday flight?");
  const history = view.host.querySelector<HTMLElement>('section[aria-label="History"]');
  const item = [...history?.querySelectorAll<HTMLElement>("li[data-card-key]") ?? []].find((node) => node.textContent?.includes("Book the Thursday flight?"));
  expect(item?.textContent).toContain("Dropped");
});

test("Acknowledge on a plain update: the card stays away while its write is in flight after the bar's 5 s, then is acknowledged in History (it came back as an open row in production)", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("ack");
  value(await publishFeedCard(agent.output, plainCard({ kind: "update", needsResponse: false, title: "The 09:10 flight was rebooked", body: "Seat 14C, no change to the fare.", choices: [] })));
  const transport = owner.fresh(); const view = await mount(transport);
  const listed = () => ["Needs you", "Updates"].some((section) => (view.host.querySelector(`section[aria-label="${section}"]`)?.textContent ?? "").includes("The 09:10 flight was rebooked"));
  // The write is slow, as it is over a real node: the bar's count ends while it is still in flight.
  const gate = Promise.withResolvers<void>();
  owner.faults.writeGate = gate.promise;
  await act(async () => button(card(view.host, "The 09:10 flight was rebooked"), "Acknowledge").click());
  expect(view.host.textContent).not.toContain("The 09:10 flight was rebooked");
  expect(undoPill(view.host, "Acknowledged")?.textContent).toBe("Acknowledged·Undo·5");
  await countdown(transport, 5000);
  expect(undoPill(view.host, "Acknowledged")).toBeUndefined();
  expect(await stored(agent)).toEqual([]);
  // The bar is gone and nothing is saved yet: the card must not be back among the open ones.
  expect(listed()).toBe(false);
  await countdown(transport, 1500);
  expect(listed()).toBe(false);
  gate.resolve();
  await transport.settle();
  const rows = await stored(agent);
  expect(rows.map((row) => [row.kind, row.text, row.payloadType])).toEqual([["message", "Acknowledged", "feed.acknowledge"]]);
  // Saved: still away from the live list, and in History marked Acknowledged.
  await transport.notify();
  await countdown(transport, 2000);
  expect(listed()).toBe(false);
  await expandHistory(view.host);
  const history = view.host.querySelector<HTMLElement>('section[aria-label="History"]');
  const item = [...history?.querySelectorAll<HTMLElement>("li[data-card-key]") ?? []].find((node) => node.textContent?.includes("The 09:10 flight was rebooked"));
  expect(item?.textContent).toContain("Acknowledged");
});

test("Drop this card on a plain card stays away while its write is in flight after the bar's 5 s", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("drop-flight");
  value(await publishFeedCard(agent.output, plainCard()));
  const transport = owner.fresh(); const view = await mount(transport);
  const gate = Promise.withResolvers<void>();
  owner.faults.writeGate = gate.promise;
  await act(async () => button(card(view.host, "Book the Thursday flight?"), "Drop this card").click());
  await countdown(transport, 5000);
  await countdown(transport, 1500);
  expect(undoBar(view.host, "Dropped")).toBeUndefined();
  expect(view.host.textContent).not.toContain("Book the Thursday flight?");
  gate.resolve();
  await transport.settle();
  expect((await stored(agent)).map((row) => row.payloadType)).toEqual(["feed.drop"]);
  expect(view.host.textContent).not.toContain("That didn't reach the agent.");
});

test("Acknowledge whose write is refused brings the card back with the sentence that it didn't reach the agent", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("ack-refused");
  value(await publishFeedCard(agent.output, plainCard({ kind: "update", needsResponse: false, title: "The 09:10 flight was rebooked", body: "Seat 14C, no change to the fare.", choices: [] })));
  const transport = owner.fresh(); const view = await mount(transport);
  owner.faults.refuseResponseWrites = true;
  await act(async () => button(card(view.host, "The 09:10 flight was rebooked"), "Acknowledge").click());
  await countdown(transport, 5000);
  await transport.settle();
  expect(await stored(agent)).toEqual([]);
  expect(view.host.textContent).toContain("That didn't reach the agent.");
  expect(view.host.textContent).toContain("The 09:10 flight was rebooked");
  owner.faults.refuseResponseWrites = false;
});

test("Undo on the Drop bar writes nothing, holds nothing, and puts the card back", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("drop-undo");
  value(await publishFeedCard(agent.output, plainCard()));
  const transport = owner.fresh(); const view = await mount(transport);
  await act(async () => button(card(view.host, "Book the Thursday flight?"), "Drop this card").click());
  await countdown(transport, 2000);
  await click(transport, button(undoPill(view.host, "Dropped")!, "Undo"));
  expect(undoPill(view.host, "Dropped")).toBeUndefined();
  expect(option(card(view.host, "Book the Thursday flight?"), "Go").disabled).toBe(false);
  // Past the bar's time, and past a page close that sends whatever still counts: nothing.
  await countdown(transport, 10_000);
  expect(await closePage(transport)).toEqual([]);
  expect(await stored(agent)).toEqual([]);
  expect(outboxKeys()).toEqual([]);
  expect(view.host.textContent).toContain("1 needs you.");
});

test("closing the page mid-countdown sends at once and holds only the pending answer until the write is confirmed", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("close-send");
  value(await publishFeedCard(agent.output, plainCard()));
  const transport = owner.fresh(); const view = await mount(transport);
  await act(async () => option(view.host, "Go").click());
  await clock.advance(2000);
  const held = await closePage(transport);
  expect(held).toHaveLength(1);
  const entry = JSON.parse(held[0]!) as Record<string, unknown>;
  // The agent's name and the option's label are kept beside the answer: a "Not sent" notice needs them once no card is left.
  expect(entry).toEqual({ sourceId: "close-send", cardId: "plain-card", revision: 1, issuanceId: "plain-issuance-1", responseId: entry.responseId, choiceId: "go", agent: expect.any(String), choiceLabel: "Go", at: "2026-10-29T12:00:02.000Z" });
  expect(outboxKeys()).toEqual([]);
  const rows = await stored(agent);
  expect(rows.map((row) => [row.responseId, row.choiceId])).toEqual([[entry.responseId, "go"]]);
  expect(view.host.textContent).not.toContain(HELD_ANSWER_COPY.sent);
});

test("an answer the closing page couldn't write is sent at the next launch with the same responseId", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("close-flush");
  value(await publishFeedCard(agent.output, plainCard()));
  const first = owner.fresh(); const view = await mount(first);
  await act(async () => option(view.host, "Go").click());
  owner.faults.refuseResponseWrites = true;
  const [held] = await closePage(first);
  await view.unmount();
  expect(await stored(agent)).toEqual([]);
  const entry = JSON.parse(held!) as { responseId: string };
  expect(outboxKeys()).toEqual([heldAnswerKey(owner.spaceId, { sourceId: "close-flush", cardId: "plain-card", revision: 1, issuanceId: "plain-issuance-1" })]);

  owner.faults.refuseResponseWrites = false;
  const next = owner.fresh(); const relaunched = await mount(next);
  await next.settle();
  const rows = await stored(agent);
  expect(rows.map((row) => [row.responseId, row.revision, row.choiceId])).toEqual([[entry.responseId, 1, "go"]]);
  expect(outboxKeys()).toEqual([]);
  expect(card(relaunched.host, "Book the Thursday flight?").textContent).toContain(HELD_ANSWER_COPY.sent);
  expect(relaunched.host.textContent).toContain("You chose Go.");
});

test("a held answer whose card was replaced is not sent at the next launch: the answered card refuses it, as during the countdown", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("close-replaced");
  value(await publishFeedCard(agent.output, plainCard()));
  const first = owner.fresh(); const view = await mount(first);
  await act(async () => option(view.host, "Go").click());
  owner.faults.refuseResponseWrites = true;
  await closePage(first);
  await view.unmount();
  owner.faults.refuseResponseWrites = false;
  value(await publishFeedCard(agent.output, plainCard({ revision: 2, issuanceId: "plain-issuance-2", title: "Book the Friday flight?" })));

  const next = owner.fresh(); const relaunched = await mount(next);
  await next.settle();
  expect(await stored(agent)).toEqual([]);
  expect(outboxKeys()).toEqual([]);
  const answered = card(relaunched.host, "Book the Thursday flight?");
  expect(answered.textContent).toContain(`Not sent: Go. ${NOT_SENT_COPY.changed}`);
  expect(option(answered, "Go").disabled).toBe(true);
  await click(next, button(answered, "Show the newer version"));
  await openCards(relaunched.host);
  const newer = card(relaunched.host, "Book the Friday flight?");
  expect(newer.textContent).not.toContain("Not sent");
  expect(option(newer, "Go").disabled).toBe(false);
});

test("a held answer whose request the agent closed is not sent: the closed card says so and offers no way to answer", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("close-closed");
  const record = syntheticRecord("ask");
  const asked = typedCard(record);
  value(await publishFeedCard(agent.output, asked));
  const first = owner.fresh(); const view = await mount(first);
  await act(async () => option(view.host, "Quick option").click());
  owner.faults.refuseResponseWrites = true;
  await closePage(first);
  await view.unmount();
  owner.faults.refuseResponseWrites = false;
  // Changed: these two tests closed the ask by expiring it. An expired ask now takes a late answer, so the agent marks
  // it stale instead, which still closes it.
  value(await publishFeedCard(agent.output, { ...asked, revision: 2, issuanceId: "typed-card-closed", payload: { sitrep: { version: 1, record: { ...record, status: "stale" } } } }));

  const next = owner.fresh(); const relaunched = await mount(next);
  await next.settle();
  expect(await stored(agent)).toEqual([]);
  expect(outboxKeys()).toEqual([]);
  const closed = card(relaunched.host, String(record.title));
  const line = closed.querySelector('[role="alert"]')?.textContent;
  expect(line).toBe("Not sent: Quick option.");
  expect(closed.textContent).not.toContain("Expired");
  expect(answers(closed)).toBeUndefined();
  expect(closed.querySelector('textarea[aria-label="Your own answer"]')).toBeNull();
  expect([...closed.querySelectorAll("button")].some((node) => ["Fine, go ahead", "Your own answer", "Send"].includes(node.textContent?.trim() ?? ""))).toBe(false);
});

/** A page whose held-answer flush starts only after `before` opens, and hands its result over only after `after` opens (a slow node). */
function withSlowFlush(transport: ReturnType<typeof observedSource>, { before, after }: { before?: Promise<void>; after?: Promise<void> }) {
  return { ...transport, source: { ...transport.source, flushHeldAnswers: async () => { await before; const outcomes = await transport.source.flushHeldAnswers!(); await after; return outcomes; } } };
}

test("a held answer whose card the agent closed while the answered card was open on screen still says Not sent (production: it said nothing)", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("lost-retained");
  const record = syntheticRecord("ask");
  const asked = typedCard(record);
  value(await publishFeedCard(agent.output, asked));
  const first = owner.fresh(); const view = await mount(first);
  await act(async () => option(view.host, "Quick option").click());
  owner.faults.refuseResponseWrites = true;
  await closePage(first);
  await view.unmount();
  owner.faults.refuseResponseWrites = false;

  // The reopened page paints the card as the owner left it, and the owner has it open before the flush has read the
  // revision the agent has since closed: that card stays on screen as the answered one.
  const next = owner.fresh();
  const flushStarts = Promise.withResolvers<void>();
  const relaunched = await mount(withSlowFlush(next, { before: flushStarts.promise }));
  await act(async () => option(card(relaunched.host, String(record.title)), "Quick option").dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
  value(await publishFeedCard(agent.output, { ...asked, revision: 2, issuanceId: "typed-card-closed", payload: { sitrep: { version: 1, record: { ...record, status: "stale" } } } }));
  await next.notify();
  expect(relaunched.host.textContent).toContain("A newer version of this card arrived");
  flushStarts.resolve();
  await next.settle();
  expect(await stored(agent)).toEqual([]);
  expect(outboxKeys()).toEqual([]);
  expect([...relaunched.host.querySelectorAll('[role="alert"]')].some((node) => node.textContent?.startsWith("Not sent: Quick option."))).toBe(true);
});

const LONG_WORDS = "Only if the aisle seat is free, the flight is not after nine, and the fare stays under the budget we agreed last week";
for (const [name, words, line, full] of [
  ["says what the owner wrote, so they can say it again", "Only if the aisle seat is free", "Not sent: “Only if the aisle seat is free”.", undefined],
  ["drops its own full stop when the owner's words already end in one", "Is the aisle seat free?", "Not sent: “Is the aisle seat free?”", undefined],
  ["shows the first 80 characters of a long answer, the whole of it in the title", LONG_WORDS, `Not sent: “${LONG_WORDS.slice(0, 80).trimEnd()}…”.`, LONG_WORDS],
] as const) {
  test(`an answer in words that was not sent ${name}`, async () => {
    const owner = await ownerFixture(); const agent = await owner.agent("lost-words");
    value(await publishFeedCard(agent.output, plainCard()));
    const first = owner.fresh(); const view = await mount(first);
    await act(async () => option(view.host, "Your own answer").click());
    await enter(view.host, "Your own answer", words);
    await act(async () => button(view.host, "Send").click());
    await countdown(first, 1200);
    owner.faults.refuseResponseWrites = true;
    await closePage(first);
    await view.unmount();
    owner.faults.refuseResponseWrites = false;
    value(await publishFeedCard(agent.output, plainCard({ revision: 2, issuanceId: "plain-issuance-2", title: "Book the Friday flight?" })));
    const next = owner.fresh(); const relaunched = await mount(next);
    await next.settle();
    expect(await stored(agent)).toEqual([]);
    const article = card(relaunched.host, "Book the Thursday flight?");
    expect(article.textContent).toContain(`${line} ${NOT_SENT_COPY.changed}`);
    const quoted = [...article.querySelectorAll<HTMLElement>("b, button[aria-expanded]")].find((node) => node.textContent?.startsWith("“"));
    expect(quoted?.getAttribute("title") ?? undefined).toBe(full);
    expect(quoted?.getAttribute("aria-label") ?? undefined).toBe(full ? `“${full}”` : undefined);
    if (full) {
      // On a phone no title shows: tapping the clipped quote reads the whole answer, tapping again folds it back.
      expect(quoted?.tagName).toBe("BUTTON");
      expect(quoted?.getAttribute("aria-expanded")).toBe("false");
      await click(next, quoted!);
      expect(quoted?.textContent).toBe(`“${full}”`);
      expect(quoted?.getAttribute("aria-expanded")).toBe("true");
      expect(quoted?.getAttribute("aria-label")).toBe(`“${full}”`);
      await click(next, quoted!);
      expect(quoted?.textContent).toBe(`“${full.slice(0, 80).trimEnd()}…”`);
      expect(quoted?.getAttribute("aria-expanded")).toBe("false");
    } else expect(quoted?.tagName).toBe("B");
  });
}

test("a held answer whose outcome the page never got (it went away while the flush finished) is told at the next launch, until the owner has seen it", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("lost-gone");
  value(await publishFeedCard(agent.output, plainCard()));
  const first = owner.fresh(); const view = await mount(first);
  await act(async () => option(view.host, "Go").click());
  await countdown(first, 1200);
  owner.faults.refuseResponseWrites = true;
  await closePage(first);
  await view.unmount();
  owner.faults.refuseResponseWrites = false;
  value(await publishFeedCard(agent.output, plainCard({ revision: 2, issuanceId: "plain-issuance-2", title: "Book the Friday flight?" })));

  // A launch whose page goes away before the flush's result arrives: the held entry is already released.
  const gate = Promise.withResolvers<void>();
  const gone = owner.fresh(); const goneView = await mount(withSlowFlush(gone, { after: gate.promise }));
  await goneView.unmount();
  gate.resolve();
  await gone.settle();
  expect(outboxKeys()).toEqual([]);
  expect(await stored(agent)).toEqual([]);

  const next = owner.fresh(); const relaunched = await mount(next);
  await next.settle();
  expect(relaunched.host.textContent).toContain(`Not sent: Go. ${NOT_SENT_COPY.changed}`);
  // On screen for as long as an undo lasts: the owner has seen it, and the next launch does not repeat it.
  await countdown(next, 5000);
  await relaunched.unmount();
  const again = owner.fresh(); const reopened = await mount(again);
  await again.settle();
  expect(reopened.host.textContent).not.toContain("Not sent");
});

test("an answer whose agent is no longer connected is told in a notice of its own, with the owner's words, until they dismiss it (it was released silently)", async () => {
  const owner = await ownerFixture();
  // Another agent stays connected, so the feed has cards; the answer's own agent never registered.
  const other = await owner.agent("still-here");
  value(await publishFeedCard(other.output, plainCard()));
  hold(owner.spaceId, { sourceId: "gone-agent", cardId: "plain-card", revision: 1, issuanceId: "plain-issuance-1", responseId: "held-gone-agent", text: "Only if the aisle seat is free", at: SITREP_NOW });
  const first = await relaunch(owner);
  expect(outboxKeys()).toEqual([]);
  expect(first.view.host.textContent).toContain(`Not sent: “Only if the aisle seat is free”. ${NOT_SENT_COPY.disconnected}`);
  // Left unseen, it is there at the next launch too.
  await first.view.unmount();
  const second = await relaunch(owner);
  expect(second.view.host.textContent).toContain(`Not sent: “Only if the aisle seat is free”. ${NOT_SENT_COPY.disconnected}`);
  await click(second.next, button(second.view.host, "Dismiss"));
  expect(second.view.host.textContent).not.toContain("Not sent");
  await second.view.unmount();
  const third = await relaunch(owner);
  expect(third.view.host.textContent).not.toContain("Not sent");
});

for (const [name, answer, line] of [
  ["the option's label", { choiceId: "go", choiceLabel: "Go" }, "Not sent to Rocinante: Go. Rocinante isn't connected any more."],
  ["the owner's words, with no full stop of its own after a question", { text: "Is the aisle seat free?" }, "Not sent to Rocinante: “Is the aisle seat free?” Rocinante isn't connected any more."],
] as const) {
  test(`the notice for an answer whose agent is gone names the agent and says ${name}`, async () => {
    const owner = await ownerFixture();
    const other = await owner.agent("still-here-named");
    value(await publishFeedCard(other.output, plainCard()));
    hold(owner.spaceId, { sourceId: "gone-named", cardId: "plain-card", revision: 1, issuanceId: "plain-issuance-1", responseId: "held-gone-named", agent: "Rocinante", ...answer, at: SITREP_NOW });
    const { view } = await relaunch(owner);
    expect(view.host.textContent).toContain(line);
  });
}

test("a held answer records what the owner saw (the agent's name, the option's label), so a notice can say it when no card is left", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("records-label");
  value(await publishFeedCard(agent.output, plainCard()));
  const first = owner.fresh(); const view = await mount(first);
  await act(async () => option(view.host, "Go").click());
  owner.faults.refuseResponseWrites = true;
  const [held] = await closePage(first);
  await view.unmount();
  owner.faults.refuseResponseWrites = false;
  const entry = JSON.parse(held!) as { agent?: string; choiceLabel?: string };
  expect(entry.choiceLabel).toBe("Go");
  expect(typeof entry.agent === "string" && entry.agent.length > 0).toBe(true);
});

test("an answer the node could not be reached for stays held and says it is not sent yet, with the owner's words, then goes at the next launch (it said nothing)", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("flush-down");
  value(await publishFeedCard(agent.output, plainCard()));
  const first = owner.fresh(); const view = await mount(first);
  await act(async () => option(view.host, "Your own answer").click());
  await enter(view.host, "Your own answer", "Only if the aisle seat is free");
  await act(async () => button(view.host, "Send").click());
  await countdown(first, 1200);
  owner.faults.refuseResponseWrites = true;
  await closePage(first);
  await view.unmount();
  owner.faults.refuseResponseWrites = false;

  // The reopened page loads, then the node stops answering just as the flush reads.
  const next = owner.fresh();
  const flushStarts = Promise.withResolvers<void>();
  const relaunched = await mount(withSlowFlush(next, { before: flushStarts.promise }));
  owner.faults.failReads = true;
  flushStarts.resolve();
  // The reload the page starts after the flush fails as well while the node is down.
  await next.settle().catch(() => {});
  owner.faults.failReads = false;
  expect(outboxKeys()).toHaveLength(1);
  expect(await stored(agent)).toEqual([]);
  expect(relaunched.host.textContent).toContain("Your answer isn't sent yet.");
  expect(relaunched.host.textContent).toContain("“Only if the aisle seat is free”");
  await relaunched.unmount();

  // The next launch reaches the node: the same answer goes, once.
  const again = await relaunch(owner);
  expect((await stored(agent)).map((row) => row.text)).toEqual(["Only if the aisle seat is free"]);
  expect(outboxKeys()).toEqual([]);
  expect(again.view.host.textContent).toContain(HELD_ANSWER_COPY.sent);
});

for (const kind of ["Change answer", "Fine, go ahead"] as const) {
  test(`a flushed "${kind}" reproduces the original header and payload exactly, so its responseId is accepted again`, async () => {
    const owner = await ownerFixture(); const agent = await owner.agent(kind === "Change answer" ? "flush-followup" : "flush-default");
    const typed = kind === "Fine, go ahead";
    value(await publishFeedCard(agent.output, typed ? typedCard({ ...syntheticRecord("ask"), mode: "proceeding", default: "quick", recommend: "careful", decideBy: "2099-01-01T00:00:00.000Z" }) : plainCard()));
    const first = owner.fresh();
    const save = first.source.saveResponse;
    const built: { response: NewFeedResponse; payload?: FeedResponsePayload }[] = [];
    first.source.saveResponse = (entry, response, payload, options) => {
      if (options?.hold) built.push(structuredClone({ response, ...(payload ? { payload } : {}) }));
      return save(entry, response, payload, options);
    };
    const view = await mount(first);
    let earlier: string | undefined;
    if (typed) await act(async () => button(view.host, "Fine, go ahead").click());
    else {
      await act(async () => option(view.host, "Go").click());
      await countdown(first);
      earlier = (await stored(agent))[0]?.responseId;
      await openCards(view.host);
      await act(async () => button(view.host, "Change answer").click());
      await act(async () => option(view.host, "Hold").click());
    }
    owner.faults.refuseResponseWrites = true;
    const [held] = await closePage(first);
    await view.unmount();
    owner.faults.refuseResponseWrites = false;
    const entry = JSON.parse(held!) as Record<string, unknown>;
    if (typed) expect(entry).toMatchObject({ action: "accept-default", choiceId: "quick" });
    else expect(entry).toMatchObject({ choiceId: "hold", supersedesResponseId: earlier });

    const next = owner.fresh(); await mount(next); await next.settle();
    // The last answer the page built: the one it was closing on.
    const original = built.at(-1)!;
    const flushed = (await stored(agent)).find((row) => row.responseId === original.response.responseId);
    if (!flushed) throw new Error("The held answer was not flushed");
    expect(header(flushed)).toEqual(original.response);
    if (!typed) expect(flushed).toMatchObject({ kind: "followup", supersedesResponseId: earlier });
    expect(value(await readFeedResponsePayload(agent.responses, flushed))).toEqual(original.payload);
    // Same id, same content: the feed accepts it again instead of refusing a reused responseId.
    const again = await appendFeedResponse(agent.output, agent.responses, original.response, original.payload);
    expect(again.ok).toBe(true);
    expect((await stored(agent)).filter((row) => row.responseId === original.response.responseId)).toHaveLength(1);
  });
}

/** An answer the outbox holds, as a page that closed before its write landed left it. */
function hold(spaceId: string, entry: HeldAnswer) {
  window.localStorage.setItem(heldAnswerKey(spaceId, entry), JSON.stringify(entry));
}
function plainHeld(sourceId: string, changes: Partial<HeldAnswer> = {}): HeldAnswer {
  return { sourceId, cardId: "plain-card", revision: 1, issuanceId: "plain-issuance-1", responseId: `held-${sourceId}`, choiceId: "go", at: SITREP_NOW, ...changes };
}
/** An answer from another device or tab, written straight to the feed. */
async function answerElsewhere(agent: Agent, card: FeedCard, choiceId: string, responseId = crypto.randomUUID()) {
  return value(await appendFeedResponse(agent.output, agent.responses, { responseId, cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId, kind: "answer", choiceId, createdAt: SITREP_NOW }));
}
async function relaunch(owner: Awaited<ReturnType<typeof ownerFixture>>) {
  const next = owner.fresh(); const view = await mount(next);
  await next.settle();
  return { next, view };
}

test("a held answer never overwrites a newer answer from another device: only that answer is stored and shown", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("newer-elsewhere");
  value(await publishFeedCard(agent.output, plainCard()));
  const first = owner.fresh(); const view = await mount(first);
  await act(async () => option(view.host, "Go").click());
  owner.faults.refuseResponseWrites = true;
  await closePage(first);
  await view.unmount();
  owner.faults.refuseResponseWrites = false;
  await answerElsewhere(agent, plainCard(), "hold");

  const { view: relaunched } = await relaunch(owner);
  expect((await stored(agent)).map((row) => [row.revision, row.kind, row.choiceId])).toEqual([[1, "answer", "hold"]]);
  expect(outboxKeys()).toEqual([]);
  expect(relaunched.host.textContent).toContain("You chose Hold.");
  expect(relaunched.host.textContent).not.toContain("Not sent");
  expect(relaunched.host.textContent).not.toContain(HELD_ANSWER_COPY.sent);
});

test("a held answer is not moved to a reply-only revision of a card answered meanwhile", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("newer-then-reply");
  value(await publishFeedCard(agent.output, plainCard()));
  const first = owner.fresh(); const view = await mount(first);
  await act(async () => option(view.host, "Go").click());
  owner.faults.refuseResponseWrites = true;
  await closePage(first);
  await view.unmount();
  owner.faults.refuseResponseWrites = false;
  await answerElsewhere(agent, plainCard(), "hold");
  value(await publishFeedCard(agent.output, withReplies(2, ["Holding it."], T2)));

  const { view: relaunched } = await relaunch(owner);
  expect((await stored(agent)).map((row) => [row.revision, row.kind, row.choiceId])).toEqual([[1, "answer", "hold"]]);
  expect(outboxKeys()).toEqual([]);
  expect(relaunched.host.textContent).toContain("You chose Hold.");
});

test("a held answer the feed refuses outright is cleared and reported not sent", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("refused");
  value(await publishFeedCard(agent.output, plainCard()));
  // An option this issuance never had: the feed rejects the write as invalid, not as a transport failure.
  hold(owner.spaceId, plainHeld("refused", { choiceId: "withdrawn" }));
  const { view } = await relaunch(owner);
  expect(await stored(agent)).toEqual([]);
  expect(outboxKeys()).toEqual([]);
  expect(card(view.host, "Book the Thursday flight?").querySelector('[role="alert"]')?.textContent).toBe("Not sent: your answer.");
});

test("an answer whose page-close write did land is cleared at the next launch, never reported not sent", async () => {
  const owner = await ownerFixture();
  // Then a reply-only revision: the card stays the same request.
  const replied = await owner.agent("landed-reply");
  value(await publishFeedCard(replied.output, plainCard()));
  hold(owner.spaceId, plainHeld("landed-reply"));
  await answerElsewhere(replied, plainCard(), "go", "held-landed-reply");
  value(await publishFeedCard(replied.output, withReplies(2, ["Booked."], T2)));
  // Then a newer version that changed the request.
  const changed = await owner.agent("landed-changed");
  value(await publishFeedCard(changed.output, plainCard({ title: "Book the Thursday train?" })));
  hold(owner.spaceId, plainHeld("landed-changed"));
  await answerElsewhere(changed, plainCard(), "go", "held-landed-changed");
  value(await publishFeedCard(changed.output, plainCard({ revision: 2, issuanceId: "plain-issuance-2", title: "Book the Friday train?" })));

  window.localStorage.setItem("tinychat:feed-view-mode:v1", "expanded");
  const { view } = await relaunch(owner);
  expect(outboxKeys()).toEqual([]);
  expect((await stored(replied)).map((row) => row.responseId)).toEqual(["held-landed-reply"]);
  expect((await stored(changed)).map((row) => row.responseId)).toEqual(["held-landed-changed"]);
  expect(view.host.textContent).not.toContain("Not sent");
  expect(card(view.host, "Book the Thursday flight?").textContent).toContain("You chose Go.");
});

test("one space's held answers are neither sent nor deleted by another space's launch", async () => {
  const first = await ownerFixture(); const firstAgent = await first.agent("shared-token");
  const second = await ownerFixture(); const secondAgent = await second.agent("shared-token");
  for (const agent of [firstAgent, secondAgent]) value(await publishFeedCard(agent.output, plainCard()));
  hold(first.spaceId, plainHeld("shared-token"));
  const key = heldAnswerKey(first.spaceId, plainHeld("shared-token"));

  const other = await relaunch(second);
  expect(await stored(secondAgent)).toEqual([]);
  expect(outboxKeys()).toEqual([key]);
  await other.view.unmount();

  await relaunch(first);
  expect((await stored(firstAgent)).map((row) => row.responseId)).toEqual(["held-shared-token"]);
  expect(outboxKeys()).toEqual([]);
});

test("a held follow-up goes to the issuance it changes, not to a later reply-only revision", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("followup-own");
  value(await publishFeedCard(agent.output, plainCard()));
  const first = owner.fresh(); const view = await mount(first);
  await act(async () => option(view.host, "Go").click());
  await countdown(first);
  const earlier = (await stored(agent))[0]!.responseId;
  await openCards(view.host);
  await act(async () => button(view.host, "Change answer").click());
  await act(async () => option(view.host, "Hold").click());
  owner.faults.refuseResponseWrites = true;
  await closePage(first);
  await view.unmount();
  owner.faults.refuseResponseWrites = false;
  value(await publishFeedCard(agent.output, withReplies(2, ["Noted."], T2)));

  await relaunch(owner);
  expect((await stored(agent)).map((row) => [row.revision, row.kind, row.choiceId, row.supersedesResponseId])).toEqual([[1, "answer", "go", undefined], [1, "followup", "hold", earlier]]);
  expect(outboxKeys()).toEqual([]);
});

// Changed: this used an expired ask as its closed card. An expired ask now takes a late answer (next test), so a stale
// one stands in for a closed card.
test("a held answer for a typed card already closed at its own issuance writes nothing", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("typed-closed");
  const record = { ...syntheticRecord("ask"), status: "stale" };
  const closedCard = typedCard(record);
  value(await publishFeedCard(agent.output, closedCard));
  hold(owner.spaceId, { sourceId: "typed-closed", cardId: closedCard.cardId, revision: 1, issuanceId: closedCard.issuanceId, responseId: "held-typed-closed", choiceId: "quick", action: "answer", at: SITREP_NOW });
  const { view } = await relaunch(owner);
  expect(await stored(agent)).toEqual([]);
  expect(outboxKeys()).toEqual([]);
  expect(card(view.host, String(record.title)).querySelector('[role="alert"]')?.textContent).toBe("Not sent: Quick option.");
});

// Late answers (TC-4645): an expired card still takes an answer, written for real, and says its agent may not act on it.
/** What the owner sees: the text of `node` without content on its way out of a morph (inert while it fades). */
function shownText(node: Element): string {
  const copy = node.cloneNode(true) as Element;
  for (const leaving of copy.querySelectorAll("[inert]")) leaving.remove();
  return copy.textContent ?? "";
}
/** History's rows, as shown. */
function historyRows(host: HTMLElement): string[] {
  return [...host.querySelectorAll<HTMLElement>('section[aria-label="History"] li[data-card-key]')].map(shownText);
}
/** The open card titled `title`, opening its row first if it is folded. */
async function shownCard(host: HTMLElement, title: string): Promise<HTMLElement> {
  await clock.advance(1000); // let any morph finish, so its outgoing content is gone
  const live = () => [...host.querySelectorAll<HTMLElement>("article")].find((node) => !node.closest("[inert]") && [...node.querySelectorAll("h2")].some((heading) => heading.textContent === title));
  if (!live()) {
    const row = [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].find((item) => shownText(item).includes(title));
    const toggle = row && [...row.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]')].find((node) => !node.closest("[inert]"));
    if (toggle) await act(async () => toggle.click());
  }
  expect(live()).toBeDefined();
  return live()!;
}

test("a late answer to an expired plain card is written, the card stays in History, and its line goes once the agent acknowledges", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("late-plain");
  value(await publishFeedCard(agent.output, plainCard({ payload: { expiresAt: T2 } })));
  const transport = owner.fresh(); const view = await mount(transport);
  expect(historyRows(view.host)).toEqual([expect.stringContaining("Expired")]);
  let article = await shownCard(view.host, "Book the Thursday flight?");
  expect(article.textContent).toContain("You can still answer. Test agent may no longer be waiting for it.");
  expect(option(article, "Go").disabled).toBe(false);
  await act(async () => option(article, "Go").click());
  await countdown(transport);
  const rows = await stored(agent);
  expect(rows.map((row) => [row.kind, row.choiceId])).toEqual([["answer", "go"]]);
  // Still in History, with no new pill: it waits on its agent.
  expect(historyRows(view.host)).toEqual([expect.stringContaining("Waiting")]);
  expect(historyRows(view.host)[0]).not.toContain("Expired");
  expect(view.host.querySelector('section[aria-label="Needs you"] li[data-card-key]')).toBeNull();
  article = await shownCard(view.host, "Book the Thursday flight?");
  expect(article.textContent).toContain("You answered after it expired. Test agent may not act on it.");
  expect(article.textContent).not.toContain("You can still answer.");

  value(await recordFeedHandling(agent.output, { cardId: "plain-card", revision: 1, issuanceId: "plain-issuance-1", handlingId: "late-ack", responseId: rows[0]!.responseId, phase: "acknowledged", createdAt: COMMITTED }));
  await transport.notify();
  expect(historyRows(view.host)).toHaveLength(1);
  expect((await shownCard(view.host, "Book the Thursday flight?")).textContent).not.toContain("may not act on it.");
});

test("a late answer to an expired typed ask is written with its sitrep payload, and its line goes once the agent reports an outcome", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("late-typed");
  const record = { ...syntheticRecord("ask"), status: "expired", expiredAt: SITREP_NOW };
  const expired = typedCard(record);
  value(await publishFeedCard(agent.output, expired));
  const transport = owner.fresh(); const view = await mount(transport);
  let article = await shownCard(view.host, String(record.title));
  expect(article.textContent).toContain("You can still answer. Test agent may no longer be waiting for it.");
  await act(async () => option(article, "Quick option").click());
  await countdown(transport);
  const rows = await stored(agent);
  expect(rows.map((row) => [row.kind, row.payloadType])).toEqual([["answer", "sitrep.answer"]]);
  expect(value(await readFeedResponsePayload(agent.responses, rows[0]!))).toMatchObject({ type: "sitrep.answer", data: { askId: record.id, choice: "quick" } });
  expect(historyRows(view.host)).toEqual([expect.not.stringContaining("Expired")]);
  article = await shownCard(view.host, String(record.title));
  expect(article.textContent).toContain("You answered after it expired. Test agent may not act on it.");

  value(await recordFeedHandling(agent.output, { cardId: expired.cardId, revision: 1, issuanceId: expired.issuanceId, handlingId: "late-done", responseId: rows[0]!.responseId, phase: "succeeded", createdAt: COMMITTED }));
  await transport.notify();
  expect(historyRows(view.host)).toEqual([expect.stringContaining("Done")]);
  expect((await shownCard(view.host, String(record.title))).textContent).not.toContain("may not act on it.");
});

test("a held answer for a typed ask the board expired at its own issuance is sent late, and the card says its agent may not act on it", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("typed-expired");
  const record = { ...syntheticRecord("ask"), status: "expired", expiredAt: SITREP_NOW };
  const expiredCard = typedCard(record);
  value(await publishFeedCard(agent.output, expiredCard));
  hold(owner.spaceId, { sourceId: "typed-expired", cardId: expiredCard.cardId, revision: 1, issuanceId: expiredCard.issuanceId, responseId: "held-typed-expired", choiceId: "quick", action: "answer", at: SITREP_NOW });
  const { view } = await relaunch(owner);
  expect((await stored(agent)).map((row) => row.responseId)).toEqual(["held-typed-expired"]);
  expect(outboxKeys()).toEqual([]);
  await openCards(view.host);
  const sent = card(view.host, String(record.title));
  expect(sent.querySelector('[role="alert"]')).toBeNull();
  expect(sent.textContent).toContain("may not act on it.");
});

test("a held answer older than 7 days is deleted unsent, and the card can be answered again", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("expired-hold");
  value(await publishFeedCard(agent.output, plainCard()));
  hold(owner.spaceId, plainHeld("expired-hold", { at: new Date(Date.parse(SITREP_NOW) - HELD_ANSWER_TTL_MS - 1000).toISOString() }));
  const { view } = await relaunch(owner);
  expect(await stored(agent)).toEqual([]);
  expect(outboxKeys()).toEqual([]);
  const article = card(view.host, "Book the Thursday flight?");
  expect(article.textContent).not.toContain("Not sent");
  expect(option(article, "Go").disabled).toBe(false);
});

test("an answer is held while its write is in flight, and cleared once the write is confirmed", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("in-flight");
  value(await publishFeedCard(agent.output, plainCard()));
  const transport = owner.fresh(); const view = await mount(transport);
  const gate = Promise.withResolvers<void>();
  owner.faults.writeGate = gate.promise;
  await act(async () => option(view.host, "Go").click());
  await clock.advance(5000);
  expect(outboxKeys()).toHaveLength(1);
  expect(await stored(agent)).toEqual([]);
  gate.resolve();
  await transport.settle();
  expect((await stored(agent)).map((row) => row.choiceId)).toEqual(["go"]);
  expect(outboxKeys()).toEqual([]);
});

test("sign-out sends a held answer that is still valid, once, then clears it", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("sign-out-valid");
  value(await publishFeedCard(agent.output, plainCard()));
  hold(owner.spaceId, plainHeld("sign-out-valid"));
  await settleHeldAnswersForSignOut(owner.tcw);
  expect((await stored(agent)).map((row) => [row.responseId, row.choiceId])).toEqual([["held-sign-out-valid", "go"]]);
  expect(outboxKeys()).toEqual([]);
});

test("sign-out sends nothing for a stale held answer (answered since, or replaced) and clears it", async () => {
  const owner = await ownerFixture();
  const answered = await owner.agent("sign-out-answered");
  value(await publishFeedCard(answered.output, plainCard()));
  hold(owner.spaceId, plainHeld("sign-out-answered"));
  await answerElsewhere(answered, plainCard(), "hold");
  const replaced = await owner.agent("sign-out-replaced");
  value(await publishFeedCard(replaced.output, plainCard()));
  hold(owner.spaceId, plainHeld("sign-out-replaced"));
  value(await publishFeedCard(replaced.output, plainCard({ revision: 2, issuanceId: "plain-issuance-2", body: "Only the 11:40 is left." })));

  await settleHeldAnswersForSignOut(owner.tcw);
  expect((await stored(answered)).map((row) => row.choiceId)).toEqual(["hold"]);
  expect(await stored(replaced)).toEqual([]);
  expect(outboxKeys()).toEqual([]);
});

test(`sign-out with a hung node gives up after ${SIGN_OUT_FLUSH_MS / 1000} s and clears the held answers`, async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("sign-out-hung");
  value(await publishFeedCard(agent.output, plainCard()));
  hold(owner.spaceId, plainHeld("sign-out-hung"));
  owner.faults.hang = true;
  let settled = false;
  const signingOut = settleHeldAnswersForSignOut(owner.tcw).then(() => { settled = true; });
  await clock.advance(SIGN_OUT_FLUSH_MS - 1);
  expect(settled).toBe(false);
  await clock.advance(1);
  await act(async () => { await signingOut; });
  expect(settled).toBe(true);
  expect(outboxKeys()).toEqual([]);
  owner.faults.hang = false;
  expect(await stored(agent)).toEqual([]);
});

test("a held follow-up is not sent when a newer follow-up was made on another device, and its entry is cleared", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("followup-newer");
  value(await publishFeedCard(agent.output, plainCard()));
  const first = owner.fresh(); const view = await mount(first);
  await act(async () => option(view.host, "Go").click());
  await countdown(first);
  const earlier = (await stored(agent))[0]!.responseId;
  await openCards(view.host);
  await act(async () => button(view.host, "Change answer").click());
  await act(async () => option(view.host, "Hold").click());
  owner.faults.refuseResponseWrites = true;
  await closePage(first);
  await view.unmount();
  owner.faults.refuseResponseWrites = false;
  value(await appendFeedResponse(agent.output, agent.responses, { responseId: "other-device-followup", cardId: "plain-card", revision: 1, issuanceId: "plain-issuance-1", kind: "followup", choiceId: "go", supersedesResponseId: earlier, createdAt: SITREP_NOW }));

  const { view: relaunched } = await relaunch(owner);
  expect((await stored(agent)).map((row) => row.responseId)).toEqual([earlier, "other-device-followup"]);
  expect(outboxKeys()).toEqual([]);
  expect(relaunched.host.textContent).not.toContain("Not sent");
});

test("a live write the feed refuses clears its hold, and a failed transport keeps it", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("live-refused");
  value(await publishFeedCard(agent.output, plainCard()));
  const transport = owner.fresh();
  const entry = (await transport.source.load()).entries[0]!;
  const answer = (choiceId: string) => ({ responseId: `live-${choiceId}`, cardId: "plain-card", revision: 1, issuanceId: "plain-issuance-1", kind: "answer" as const, choiceId, createdAt: SITREP_NOW });
  await expect(transport.source.saveResponse(entry, answer("withdrawn"), undefined, { hold: true })).rejects.toThrow();
  expect(outboxKeys()).toEqual([]);
  owner.faults.refuseResponseWrites = true;
  await expect(transport.source.saveResponse(entry, answer("go"), undefined, { hold: true })).rejects.toThrow();
  expect(outboxKeys()).toHaveLength(1);
});

test("sign-out still clears the held answers when the flush throws", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("sign-out-throws");
  value(await publishFeedCard(agent.output, plainCard()));
  hold(owner.spaceId, plainHeld("sign-out-throws"));
  owner.faults.failReads = true;
  await settleHeldAnswersForSignOut(owner.tcw);
  expect(outboxKeys()).toEqual([]);
  owner.faults.failReads = false;
  expect(await stored(agent)).toEqual([]);
});

test("after the sign-out bound only the write already in flight lands; a held answer that hadn't started is not sent", async () => {
  const owner = await ownerFixture();
  const agents = [await owner.agent("slow-a"), await owner.agent("slow-b")];
  for (const agent of agents) value(await publishFeedCard(agent.output, plainCard()));
  hold(owner.spaceId, plainHeld("slow-a"));
  hold(owner.spaceId, plainHeld("slow-b"));
  const gate = Promise.withResolvers<void>();
  owner.faults.writeGate = gate.promise;
  const signingOut = settleHeldAnswersForSignOut(owner.tcw);
  // Let the flush reach its first write, held back by the slow node.
  await act(async () => { for (let index = 0; index < 400; index++) await Promise.resolve(); });
  await clock.advance(SIGN_OUT_FLUSH_MS);
  await act(async () => { await signingOut; });
  expect(outboxKeys()).toEqual([]);
  gate.resolve();
  await act(async () => { for (let index = 0; index < 400; index++) await Promise.resolve(); });
  const landed = [...(await stored(agents[0]!)), ...(await stored(agents[1]!))];
  expect(landed).toHaveLength(1);
});

for (const typed of [false, true]) {
  test(`after a failed send on a ${typed ? "typed" : "plain"} card the answer is held, the options are live, and a second tap sends again`, async () => {
    const owner = await ownerFixture(); const agent = await owner.agent(typed ? "live-typed" : "live-plain");
    value(await publishFeedCard(agent.output, typed ? typedCard(syntheticRecord("ask")) : plainCard()));
    const transport = owner.fresh(); const view = await mount(transport);
    const choice = typed ? "Quick option" : "Go";
    owner.faults.refuseResponseWrites = true;
    await act(async () => option(view.host, choice).click());
    await countdown(transport);
    // The failed send is shown, the answer is held for the next launch, and nothing was stored.
    expect(view.host.querySelector('[role="alert"]')).not.toBeNull();
    expect(outboxKeys()).toHaveLength(1);
    expect(await stored(agent)).toEqual([]);
    // Every option is enabled, the written answer ("Your own answer") among them.
    const options = [...answers(view.host)?.querySelectorAll<HTMLButtonElement>("button[aria-pressed]") ?? []];
    expect(options.length).toBeGreaterThan(2);
    expect(options.every((node) => !node.disabled)).toBe(true);
    expect(option(view.host, "Your own answer").disabled).toBe(false);
    // A second tap sends again and, once the node takes it, is stored and no longer held.
    owner.faults.refuseResponseWrites = false;
    await act(async () => option(view.host, choice).click());
    await countdown(transport);
    expect((await stored(agent)).map((row) => row.kind)).toEqual(["answer"]);
    expect(outboxKeys()).toEqual([]);
  });
}

test("after a failed written answer the box keeps its text and its Send is live as Retry", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("live-written");
  value(await publishFeedCard(agent.output, plainCard()));
  const transport = owner.fresh();
  // In this test DOM the send button's exit animation never completes, so its leaving words stay inside it, and a tap
  // that swaps them again cancels that animation: happy-dom rejects its `finished`, and motion doesn't observe it.
  const animate = window.Element.prototype.animate;
  const animations = spyOn(window.Element.prototype, "animate").mockImplementation(function (this: Element, ...args: Parameters<Element["animate"]>) {
    const animation = animate.apply(this, args);
    animation.finished.catch(() => {});
    return animation;
  });
  const view = await mount(transport);
  await act(async () => option(view.host, "Your own answer").click());
  await enter(view.host, "Your own answer", "Only if the aisle seat is free");
  owner.faults.refuseResponseWrites = true;
  await act(async () => button(view.host, "Send").click());
  await countdown(transport);
  expect(view.host.querySelector('[role="alert"]')).not.toBeNull();
  expect(view.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your own answer"]')?.value).toBe("Only if the aisle seat is free");
  const retry = [...view.host.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.endsWith("Couldn't send · Retry"))!;
  try {
    expect(retry.disabled).toBe(false);
    owner.faults.refuseResponseWrites = false;
    await click(transport, retry);
    expect((await stored(agent)).map((row) => row.text)).toEqual(["Only if the aisle seat is free"]);
  } finally { animations.mockRestore(); }
});

test("a sign-out bound that lands during a held answer's reads stops its write: only the re-check right before the write can", async () => {
  const owner = await ownerFixture(); const agent = await owner.agent("slow-read");
  value(await publishFeedCard(agent.output, plainCard()));
  hold(owner.spaceId, plainHeld("slow-read"));
  // The local-first launch loader reads card state in bulk, so the first matching response read is the flush's.
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  owner.faults.readPause = { match: /IN \('answer', 'followup'\)/, skip: 0, gate: gate.promise, reached };
  const signingOut = settleHeldAnswersForSignOut(owner.tcw);
  await act(async () => { await reached.promise; });
  await clock.advance(SIGN_OUT_FLUSH_MS);
  await act(async () => { await signingOut; });
  expect(outboxKeys()).toEqual([]);
  gate.resolve();
  await act(async () => { for (let index = 0; index < 400; index++) await Promise.resolve(); });
  expect(await stored(agent)).toEqual([]);
});

/** A card of either kind, its title, and the option to tap. */
const KINDS = [
  { kind: "plain", title: "Book the Thursday flight?", choice: "Go", publish: (agent: Agent) => publishFeedCard(agent.output, plainCard()) },
  { kind: "typed", title: String(syntheticRecord("ask").title), choice: "Quick option", publish: (agent: Agent) => publishFeedCard(agent.output, typedCard(syntheticRecord("ask"))) },
] as const;
function failedLine(view: { host: HTMLElement }, title: string) {
  return card(view.host, title).querySelector('[role="alert"]')?.textContent;
}

for (const { kind, title, choice, publish } of KINDS) {
  describe(`the failed-answer line on a ${kind} card says Home will send it only while it is held`, () => {
    test("a transport failure: the entry is held, and the held line shows", async () => {
      const owner = await ownerFixture(); const agent = await owner.agent(`line-held-${kind}`);
      value(await publish(agent));
      const transport = owner.fresh(); const view = await mount(transport);
      owner.faults.refuseResponseWrites = true;
      await act(async () => option(view.host, choice).click());
      await countdown(transport);
      expect(outboxKeys()).toHaveLength(1);
      expect(failedLine(view, title)).toBe(ANSWER_HELD_COPY);
    });

    test("a definitive refusal: not held, and the older line shows", async () => {
      const owner = await ownerFixture(); const agent = await owner.agent(`line-refused-${kind}`);
      value(await publish(agent));
      const transport = owner.fresh(); const view = await mount(transport);
      // The agent withdrew the card: the feed refuses the answer outright, not as a transport failure.
      await agent.output.execute("DELETE FROM feed_cards", []);
      await act(async () => option(view.host, choice).click());
      await countdown(transport);
      expect(outboxKeys()).toEqual([]);
      expect(failedLine(view, title)).toBe(ANSWER_FAILED_COPY);
    });

    test("a failure before the answer is held (the account changed): not held, and the older line shows", async () => {
      const owner = await ownerFixture(); const agent = await owner.agent(`line-prehold-${kind}`);
      value(await publish(agent));
      const transport = owner.fresh(); const view = await mount(transport);
      owner.switchAccount();
      await act(async () => option(view.host, choice).click());
      await countdown(transport);
      expect(outboxKeys()).toEqual([]);
      expect(failedLine(view, title)).toBe(ANSWER_FAILED_COPY);
    });

    test("the entry cleared while the card is on screen (expiry or sign-out): the older line replaces the held one", async () => {
      const owner = await ownerFixture(); const agent = await owner.agent(`line-cleared-${kind}`);
      value(await publish(agent));
      const transport = owner.fresh(); const view = await mount(transport);
      owner.faults.refuseResponseWrites = true;
      await act(async () => option(view.host, choice).click());
      await countdown(transport);
      expect(failedLine(view, title)).toBe(ANSWER_HELD_COPY);
      clearHeldAnswers(owner.spaceId);
      await transport.notify();
      expect(failedLine(view, title)).toBe(ANSWER_FAILED_COPY);
    });
  });
}

for (const action of ["an option tap", "Fine, go ahead"] as const) {
  test(`a typed ${action} whose reply was lost is stored once: the retry reuses its responseId`, async () => {
    const owner = await ownerFixture(); const agent = await owner.agent(action === "Fine, go ahead" ? "typed-retry-default" : "typed-retry-tap");
    const record = action === "Fine, go ahead"
      ? { ...syntheticRecord("ask"), mode: "proceeding", default: "quick", recommend: "careful", decideBy: "2099-01-01T00:00:00.000Z" }
      : syntheticRecord("ask");
    value(await publishFeedCard(agent.output, typedCard(record)));
    const transport = owner.fresh();
    const save = transport.source.saveResponse;
    const attempts: string[] = [];
    transport.source.saveResponse = async (entry, response, payload, options) => {
      attempts.push(response.responseId);
      const saved = await save(entry, response, payload, options);
      // The write landed, but its reply never reached the page.
      if (attempts.length === 1) throw new Error("reply lost");
      return saved;
    };
    const view = await mount(transport);
    const tap = () => act(async () => (action === "Fine, go ahead" ? button(view.host, "Fine, go ahead") : option(view.host, "Quick option")).click());
    await tap(); await countdown(transport);
    expect(view.host.querySelector('[role="alert"]')).not.toBeNull();
    await tap(); await countdown(transport);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toBe(attempts[0]!);
    const rows = await stored(agent);
    expect(rows.map((row) => row.responseId)).toEqual([attempts[0]!]);
    expect(rows[0]!.kind).toBe("answer");
  });
}

test("a setup choice opens the matching agent's card and queues one listed answer", async () => {
  const owner = await ownerFixture();
  const cardId = "01234567-89ab-cdef-0123-456789abcdef";
  const agent = await owner.agent("setup-0123456789abcdef0123456789abcdef");
  const other = await owner.agent("another-agent");
  const setup = plainCard({ cardId, issuanceId: cardId, kind: "decision", title: "What would you like to try?", choices: [
    { id: "notes", label: "Keep notes and lists" }, { id: "share", label: "Share something with a link" },
  ] });
  value(await publishFeedCard(agent.output, setup));
  value(await publishFeedCard(other.output, { ...setup, title: "Another agent's card" }));
  const transport = owner.fresh();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<FeedViewEntries realEntries={[]} source={transport.source}
    linked={{ cardId, setupChoice: true, visit: "handoff", dismiss() {} }} />));
  await transport.settle();

  const setupCard = card(host, setup.title);
  expect(setupCard.textContent).not.toContain("Your own answer");
  await act(async () => option(setupCard, "Keep notes and lists").click());
  await countdown(transport);
  expect(host.textContent).toContain("Queued. Your agent will see this next time it checks.");
  expect(host.textContent).not.toContain("Sent to Test agent");
  expect(host.textContent).not.toContain("Change answer");
  const rows = await stored(agent);
  expect(rows).toHaveLength(1);
  const response = rows[0]!;
  expect(response).toMatchObject({ cardId, revision: 1, issuanceId: cardId, choiceId: "notes", kind: "answer" });
  expect(value(await listFeedResponses(agent.responses, { afterSequence: response.sequence }))).toEqual([]);
  expect(await stored(other)).toEqual([]);
});

test("setup replies accept only the original issuance and share a response ID across stores", async () => {
  const owner = await ownerFixture();
  const cardId = "01234567-89ab-cdef-0123-456789abcdef";
  const agent = await owner.agent("setup-0123456789abcdef0123456789abcdef");
  const setup = plainCard({ cardId, issuanceId: cardId, kind: "decision" });
  value(await publishFeedCard(agent.output, setup));
  const first = owner.fresh().source;
  const second = owner.fresh().source;
  const [entry] = (await first.load()).entries;
  const [sameCard] = (await second.load()).entries;
  const answer = { cardId, revision: 1, issuanceId: cardId, responseId: "first-tab", kind: "answer" as const, choiceId: "go", createdAt: T2 };

  await expect(first.saveResponse(entry!, { ...answer, issuanceId: "unrelated" })).rejects.toThrow();
  await expect(first.saveResponse(entry!, { ...answer, choiceId: "unlisted" })).rejects.toThrow();
  await expect(first.saveResponse(entry!, { ...answer, choiceId: undefined, text: "An unlisted idea" })).rejects.toThrow();
  const competing = await Promise.allSettled([
    first.saveResponse(entry!, answer),
    second.saveResponse(sameCard!, { ...answer, responseId: "second-tab", choiceId: "hold" }),
  ]);
  expect(competing.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const rows = await stored(agent);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.responseId).toBe(`setup-${cardId}`);
  await expect(first.saveResponse(entry!, { ...answer, kind: "followup", supersedesResponseId: rows[0]!.responseId })).rejects.toThrow();
});

test("a setup reply cannot use another agent's response database", async () => {
  const owner = await ownerFixture();
  const cardId = "01234567-89ab-cdef-0123-456789abcdef";
  const other = await owner.agent("another-connection");
  const setup = plainCard({ cardId, issuanceId: cardId, kind: "decision" });
  value(await publishFeedCard(other.output, setup));
  owner.registry.sqlite.query("UPDATE feed_agents SET agent_id = ? WHERE agent_id = ?")
    .run("setup-0123456789abcdef0123456789abcdef", other.source.sourceId);
  const source = owner.fresh().source;
  const [entry] = (await source.load()).entries;
  await expect(source.saveResponse(entry!, { cardId, issuanceId: cardId, revision: 1, responseId: "from-feed",
    kind: "answer", choiceId: "go", createdAt: T2 })).rejects.toThrow();
  expect(await stored(other)).toEqual([]);
});
