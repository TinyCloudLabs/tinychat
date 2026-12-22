// The owner's approved rules answering cards (ruleEnforcer.ts), through the real store over real SQLite. Only the SDK's
// transport is replaced, so what is asserted is what the card's agent reads from its response database.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import {
  appendFeedMessage, appendFeedResponse, feedResourceNames, initializeFeedDatabases, listFeedResponses, publishFeedCard, readFeedResponsePayload,
  type FeedCard, type FeedDatabase, type FeedResponse,
} from "@tinycloud/sdk-services/feed";
import { installDom } from "@/test/dom";
import { useLocalThreadStorage } from "../lib/threadStore";
import { heldAnswers, holdAnswer } from "./answerOutbox";
import { createHomeFeedSource, HOME_FEED_RESOURCE } from "./feedStore";
import { RULE_ANSWER_TYPE, RULE_MESSAGE_TYPE } from "./feedRuleNames";
import { RULE_FLOOR_TYPES, ruleConditionOf, type FeedRule } from "./feedRules";
import type { HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";
import { ruleAnswerId } from "./ruleEnforcer";
import { newRuleMessage, revokeRuleMessage, ruleSuggestion } from "./ruleSuggest";
import { ruleUses } from "./RuleUses";

const FLAG = "VITE_FEED_RULE_APPROVAL_ENABLED";
const env = import.meta.env as Record<string, unknown>;
const NOW = "2026-12-03T12:00:00.000Z";
const free = () => false;

const databases: Database[] = [];
let restoreDom: () => void;
beforeEach(() => { restoreDom = installDom(); setSystemTime(new Date(NOW)); env[FLAG] = "true"; });
afterEach(() => {
  delete env[FLAG];
  window.localStorage.clear();
  restoreDom();
  setSystemTime();
  for (const database of databases.splice(0)) database.close();
});

interface Faults {
  /** Runs once, after the enforcer decided and before its write reaches the database. */
  beforeWrite?: () => Promise<unknown>;
  /** "lost": the write never arrives. "unanswered": it arrives, and its reply does not. Used once. */
  write?: "lost" | "unanswered";
  /** Every read of an agent's responses fails. */
  reads?: "fail";
  statements: number;
}

function sqliteHandle(database: Database, faults: Faults, responseDatabase: boolean): FeedDatabase {
  const run = (sql: string, params: (string | number | null | Uint8Array)[] = []) => {
    const result = database.query(sql).run(...params);
    return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) };
  };
  return {
    query: async <T>(sql: string, params: (string | number | null | Uint8Array)[] = []) => {
      faults.statements++;
      if (responseDatabase && faults.reads === "fail") throw new Error("node unreachable");
      const statement = database.query(sql);
      const rows = statement.values(...params) as T[][];
      return { ok: true, data: { columns: statement.columnNames, rows, rowCount: rows.length } };
    },
    execute: async (sql, params) => { faults.statements++; return { ok: true, data: run(sql, params) }; },
    async batch(statements) {
      faults.statements++;
      const byRule = responseDatabase && statements.some((statement) => statement.params?.includes(RULE_ANSWER_TYPE));
      if (byRule) { const before = faults.beforeWrite; faults.beforeWrite = undefined; await before?.(); }
      const fault = byRule ? faults.write : undefined;
      if (fault) faults.write = undefined;
      if (fault === "lost") throw new Error("connection closed");
      database.exec("BEGIN");
      try {
        const results = statements.map((statement) => run(statement.sql, statement.params));
        database.exec("COMMIT");
        if (fault === "unanswered") throw Object.assign(new Error("connection closed"), { committed: true });
        return { ok: true, data: { results } };
      } catch (error) { if (!(error as { committed?: boolean }).committed) database.exec("ROLLBACK"); throw error; }
    },
  };
}

function value<T>(result: { ok: boolean; data?: T; error?: { message?: string } }): T {
  if (!result.ok) throw new Error(result.error?.message);
  return result.data as T;
}

const REVIEW = { type: "review", project: "tinychat", priority: 3, summary: "One small change", outward: false, destructive: false };
function reviewCard(cardId: string, payload: Record<string, unknown> = {}, over: Partial<FeedCard> = {}): FeedCard {
  return {
    cardId, revision: 1, issuanceId: `${cardId}-1`, kind: "decision", needsResponse: true, title: `Review ${cardId}?`, body: "Body", urgency: 1,
    createdAt: "2026-12-03T10:00:00Z", choices: [{ id: "ok", label: "Looks good" }, { id: "hold", label: "Hold" }], payload: { ...REVIEW, ...payload }, ...over,
  };
}

async function owner() {
  const faults: Faults = { statements: 0 };
  const handles = new Map<string, { sqlite: Database; handle: FeedDatabase }>();
  const storage = (resource: string) => {
    let stored = handles.get(resource);
    if (!stored) {
      const sqlite = new Database(":memory:");
      databases.push(sqlite);
      stored = { sqlite, handle: sqliteHandle(sqlite, faults, resource.includes("/feed_responses_")) };
      handles.set(resource, stored);
    }
    return stored;
  };
  const spaceId = "isolated-rule-enforcer";
  const tcw = useLocalThreadStorage({ spaceId, hooks: {}, sql: { db: (resource: string) => storage(resource).handle } } as unknown as TinyCloudWeb);
  const source = createHomeFeedSource(tcw);
  await source.load();
  async function agent(token: string, label = "Avery") {
    const names = value(feedResourceNames("xyz.tinycloud.tinychat/feed", token));
    const output = storage(names.outputResource).handle;
    const responses = storage(names.responseResource).handle;
    value(await initializeFeedDatabases({ output, responses }));
    storage(HOME_FEED_RESOURCE).sqlite.query("INSERT INTO feed_agents (agent_id,agent_did,label,output_resource,response_resource,authorization_json) VALUES (?,?,?,?,?,?)")
      .run(token, `did:key:synthetic-${token}`, label, names.outputResource, names.responseResource, "{}");
    return {
      output, responses, sqlite: storage(names.responseResource).sqlite,
      publish: async (card: FeedCard) => { value(await publishFeedCard(output, card)); },
      /** What this agent reads: every response, with its payload. */
      async read() {
        const rows = value(await listFeedResponses(responses));
        return Promise.all(rows.map(async (response) => ({ response, payload: value(await readFeedResponsePayload(responses, response)) })));
      },
      async answers() { return (await this.read()).filter(({ response }) => response.kind !== "message").map(({ response }) => response); },
    };
  }
  /** Another device or tab of the same owner. */
  return { source, faults, spaceId, connect: agent, device: () => createHomeFeedSource(tcw) };
}
type Agent = Awaited<ReturnType<Awaited<ReturnType<typeof owner>>["connect"]>>;

const entryOf = async (source: HomeFeedSource, cardId: string): Promise<HomeFeedEntry> => (await source.load()).entries.find((entry) => entry.state.card.cardId === cardId)!;
const ruleData = (over: Partial<FeedRule> = {}): FeedRule => ({
  id: "rule-a", condition: { type: "review", project: "tinychat" }, action: { choiceId: "ok", choiceLabel: "Looks good" },
  createdAt: "2026-12-01T00:00:00Z", approvedByResponseId: "approval-a", expiresAt: null, state: "active", ...over,
});
/** Puts a rule record in the agent's responses as stored bytes, whatever they say. */
async function record(agent: Agent, on: FeedCard, data: unknown, responseId = "approval-a", { type = RULE_MESSAGE_TYPE, version = 1 } = {}) {
  value(await appendFeedMessage(agent.output, agent.responses, {
    cardId: on.cardId, revision: on.revision, issuanceId: on.issuanceId, responseId, kind: "message", text: "Rule", createdAt: "2026-12-01T00:00:00Z",
  }, { type, version, data: data as never }));
}
const revocation = (over: Partial<FeedRule> = {}) => ruleData({ state: "revoked", revokedAt: "2026-12-03T11:59:00Z", ...over });

/** One agent with an answered card holding the rule, and a waiting card. */
async function ruled(waiting: FeedCard = reviewCard("waiting"), rule: unknown = ruleData()) {
  const home = await owner();
  const agent = await home.connect("agentone");
  const taught = reviewCard("taught");
  await agent.publish(taught);
  await agent.publish(waiting);
  await record(agent, taught, rule);
  return { ...home, agent, taught, waiting, entry: await entryOf(home.source, waiting.cardId) };
}
async function expectWaiting(feed: { source: HomeFeedSource; agent: Agent; entry: HomeFeedEntry }) {
  expect(await feed.source.answerByRule!(feed.entry, free)).toBeUndefined();
  expect(await feed.agent.answers()).toEqual([]);
  expect((await entryOf(feed.source, feed.entry.state.card.cardId)).state.response).toBeNull();
}

describe("an approved rule", () => {
  test("approved in the app, it answers the next card it covers, exactly as the agent reads a tap, marked as the rule's", async () => {
    const home = await owner();
    const agent = await home.connect("agentone");
    for (const [index, id] of ["a", "b", "c"].entries()) {
      await agent.publish(reviewCard(id));
      const entry = await entryOf(home.source, id);
      await home.source.saveResponse(entry, { cardId: id, revision: 1, issuanceId: `${id}-1`, responseId: `tap-${id}`, kind: "answer", choiceId: "ok", createdAt: `2026-12-03T11:0${index}:00Z` });
    }
    const loaded = await home.source.load();
    const plain = [...loaded.entries, ...loaded.historicalEntries];
    const suggestion = ruleSuggestion(plain.map((entry) => ({ sourceId: entry.source.sourceId, agent: entry.source.label, card: entry.state.card, response: entry.state.response })), [], new Set())!;
    const approval = newRuleMessage(suggestion, { untilRevoked: false, now: new Date() });
    await home.source.sendMessage!(plain.find((entry) => entry.state.card.cardId === suggestion.anchor.cardId)!, approval.message, approval.payload);

    await agent.publish(reviewCard("next"));
    const saved = await home.source.answerByRule!(await entryOf(home.source, "next"), free);
    expect(saved).toMatchObject({ cardId: "next", revision: 1, issuanceId: "next-1", kind: "answer", choiceId: "ok", createdAt: NOW });
    const given = (await agent.read()).filter(({ response }) => response.cardId === "next");
    expect(given).toHaveLength(1);
    expect(given[0]!.response).toMatchObject({ responseId: ruleAnswerId(reviewCard("next")), kind: "answer", choiceId: "ok" });
    const ruleId = (approval.payload.data as { id: string }).id;
    expect(given[0]!.payload).toEqual({ type: RULE_ANSWER_TYPE, version: 1, data: { ruleId, choiceId: "ok", choiceLabel: "Looks good" } });
    // The Feed shows it as answered, and can tell whose answer it is.
    const after = await entryOf(home.source, "next");
    expect(after.state.response).toMatchObject({ choiceId: "ok", payloadType: RULE_ANSWER_TYPE });
    expect(ruleUses([after])).toMatchObject([{ ruleId, choiceLabel: "Looks good" }]);
  });

  test("the usage update stays when the agent takes the answer up with a new version, and goes once the owner looked", async () => {
    const feed = await ruled();
    await feed.source.answerByRule!(feed.entry, free);
    await feed.agent.publish({ ...feed.waiting, revision: 2, issuanceId: "waiting-2", needsResponse: false, kind: "update", title: "Merged" });
    const loaded = async () => { const snapshot = await feed.source.load(); return [...snapshot.entries, ...snapshot.historicalEntries]; };
    const uses = ruleUses(await loaded());
    expect(uses.map((use) => use.ruleId)).toEqual(["rule-a"]);
    setSystemTime(new Date("2026-12-03T12:01:00Z"));
    await feed.source.markSeen(uses[0]!.entry);
    expect(ruleUses(await loaded())).toEqual([]);
  });

  test("its answers never count toward a new suggestion", () => {
    const answered = (payloadType?: string) => ["a", "b", "c"].map((id, index) => ({
      sourceId: "agentone", agent: "Avery", card: reviewCard(id),
      response: { kind: "answer" as const, choiceId: "ok", createdAt: `2026-12-03T11:0${index}:00Z`, ...(payloadType ? { payloadType } : {}) },
    }));
    expect(ruleSuggestion(answered(), [], new Set())).toBeDefined();
    expect(ruleSuggestion(answered(RULE_ANSWER_TYPE), [], new Set())).toBeUndefined();
    expect(ruleSuggestion([...answered().slice(0, 2), ...answered(RULE_ANSWER_TYPE).slice(2)], [], new Set())).toBeUndefined();
  });

  test("nothing but the enforcer can write a rule's answer", async () => {
    const feed = await ruled();
    const answer = { cardId: "waiting", revision: 1, issuanceId: "waiting-1", responseId: "made-up", kind: "answer" as const, choiceId: "ok", createdAt: NOW };
    await expect(feed.source.saveResponse(feed.entry, answer, { type: RULE_ANSWER_TYPE, version: 1, data: { ruleId: "rule-a" } })).rejects.toThrow("unknown rule message");
    await expect(feed.source.sendMessage!(feed.entry, { ...answer, kind: "message", choiceId: undefined, text: "x" } as never, { type: RULE_ANSWER_TYPE, version: 1, data: { ruleId: "rule-a" } })).rejects.toThrow();
    expect(await feed.agent.answers()).toEqual([]);
  });
});

describe("the safety floor: these cards wait for the owner even with a matching rule", () => {
  const cards: [string, FeedCard][] = [
    ...[...RULE_FLOOR_TYPES].map((type): [string, FeedCard] => [`${type} cards`, reviewCard("waiting", { type })]),
    ["a type rules don't cover", reviewCard("waiting", { type: "other" })],
    ["a card proposing a rule", reviewCard("waiting", { proposedRule: { id: "x" } })],
    ["a card carrying a rule", reviewCard("waiting", { rule: { id: "x" } })],
    ["not marked as inward", reviewCard("waiting", { outward: undefined })],
    ["not marked as harmless", reviewCard("waiting", { destructive: undefined })],
    ["a reason to decide", reviewCard("waiting", { decisionTrigger: "breaking-change" })],
    ["words about shipping", reviewCard("waiting", {}, { title: "Merge and deploy the billing change to production?" })],
    ["outward-facing", reviewCard("waiting", { outward: true })],
    ["outward-facing, as text", reviewCard("waiting", { outward: "yes" })],
    ["destructive", reviewCard("waiting", { destructive: true })],
    ["a draft", reviewCard("waiting", { draft: { kind: "post", markdown: "Hello" } })],
    ["a malformed draft", reviewCard("waiting", { draft: null })],
    ["P0", reviewCard("waiting", { priority: 0 })],
    ["P1", reviewCard("waiting", { priority: 1 })],
    ["no priority", reviewCard("waiting", { priority: undefined })],
    ["priority as text", reviewCard("waiting", { priority: "3" })],
    ["urgency 2", reviewCard("waiting", {}, { urgency: 2 })],
    ["urgency 3", reviewCard("waiting", {}, { urgency: 3 })],
    ["not a decision", reviewCard("waiting", {}, { kind: "ask" })],
    ["nothing to answer", reviewCard("waiting", {}, { needsResponse: false })],
    ["a choice whose text the owner edits", reviewCard("waiting", {}, { choices: [{ id: "ok", label: "Looks good", edit: { field: "text", value: "Hello" } } as never, { id: "hold", label: "Hold" }] })],
    ["a post answered on its page", reviewCard("waiting", { page: { version: 1 } })],
    ["already resolved by its agent", reviewCard("waiting", { resolution: { state: "resolved", at: "2026-12-03T10:00:00Z" } })],
  ];
  test.each(cards)("%s", async (_name, card) => {
    // The rule names this very card's type, project and choice: only the floor stands between them.
    const feed = await ruled(card, ruleData({ condition: ruleConditionOf(card)! }));
    await expectWaiting(feed);
  });

  test("the same card inside the floor is answered", async () => {
    const feed = await ruled();
    expect(await feed.source.answerByRule!(feed.entry, free)).toBeDefined();
    expect(await feed.agent.answers()).toHaveLength(1);
  });

  test("the floor is read from the card as published now, not from the page", async () => {
    const feed = await ruled();
    await feed.agent.publish({ ...feed.waiting, revision: 2, issuanceId: "waiting-2", payload: { ...REVIEW, priority: 0 } });
    expect(await feed.source.answerByRule!(feed.entry, free)).toBeUndefined();
    expect(await feed.source.answerByRule!(await entryOf(feed.source, "waiting"), free)).toBeUndefined();
    expect(await feed.agent.answers()).toEqual([]);
  });
});

describe("rules that do nothing", () => {
  test("revoked", async () => {
    const feed = await ruled();
    await record(feed.agent, feed.taught, revocation(), "revoke-a");
    await expectWaiting(feed);
  });
  test("revoked from the Rules list", async () => {
    const feed = await ruled();
    const [rule] = await feed.source.listRules!();
    const revoke = revokeRuleMessage(rule!.rule, rule!.response, new Date());
    await feed.source.sendMessage!(await entryOf(feed.source, "taught"), revoke.message, revoke.payload);
    await expectWaiting(feed);
  });
  test("expired", async () => {
    await expectWaiting(await ruled(undefined, ruleData({ expiresAt: "2026-12-03T11:59:59Z" })));
  });
  test("expires while the page is open", async () => {
    const feed = await ruled(undefined, ruleData({ expiresAt: "2026-12-03T12:00:30Z" }));
    setSystemTime(new Date("2026-12-03T12:00:31Z"));
    await expectWaiting(feed);
  });
  test("two rules for the same cards", async () => {
    const feed = await ruled();
    await record(feed.agent, feed.taught, ruleData({ id: "rule-b", approvedByResponseId: "approval-b", action: { choiceId: "hold", choiceLabel: "Hold" } }), "approval-b");
    await expectWaiting(feed);
  });
  test("two rules with the same answer for the same cards answer once, as the older one", async () => {
    for (const [first, second] of [["rule-a", "rule-b"], ["rule-b", "rule-a"]] as const) {
      const feed = await ruled(undefined, ruleData({ id: first, createdAt: "2026-12-01T00:00:00Z" }));
      await record(feed.agent, feed.taught, ruleData({ id: second, approvedByResponseId: "approval-b", createdAt: "2026-12-01T00:00:01Z" }), "approval-b");
      expect(await feed.source.answerByRule!(feed.entry, free)).toMatchObject({ choiceId: "ok" });
      expect((await feed.agent.read()).filter(({ payload }) => payload?.type === RULE_ANSWER_TYPE).map(({ payload }) => (payload!.data as { ruleId: string }).ruleId)).toEqual([first]);
    }
  });
  test("two records that disagree about one rule", async () => {
    const feed = await ruled();
    await record(feed.agent, feed.taught, ruleData({ approvedByResponseId: "approval-b", action: { choiceId: "hold", choiceLabel: "Hold" } }), "approval-b");
    await expectWaiting(feed);
  });
  test.each([
    ["a record that is not a rule", { id: "rule-b" }, {}],
    ["a revocation that can't be read", { ...revocation(), condition: null }, {}],
    ["a record of a later version", ruleData({ id: "rule-b", approvedByResponseId: "unreadable" }), { version: 2 }],
    ["an unknown kind of rule record", ruleData({ id: "rule-b" }), { type: "feed.rule-pause" }],
    ["a rule record named in other letter case", revocation(), { type: "Feed.Rule" }],
    ["a rule's answer named in other letter case", { ruleId: "rule-a" }, { type: "FEED.RULE-ANSWER" }],
    ["a rule another response approved", ruleData({ id: "rule-b", approvedByResponseId: "someone-else" }), {}],
  ])("unreadable: %s", async (_name, data, options) => {
    const feed = await ruled();
    await record(feed.agent, feed.taught, data, "unreadable", options);
    await expectWaiting(feed);
  });
  test("unreadable: the agent's responses can't be read", async () => {
    const feed = await ruled();
    feed.faults.reads = "fail";
    await expect(feed.source.answerByRule!(feed.entry, free)).rejects.toThrow();
    feed.faults.reads = undefined;
    expect(await feed.agent.answers()).toEqual([]);
  });
  test("the choice has another label now", async () => {
    await expectWaiting(await ruled(reviewCard("waiting", {}, { choices: [{ id: "ok", label: "Looks good to me" }, { id: "hold", label: "Hold" }] })));
  });
  test("the choice is no longer offered", async () => {
    await expectWaiting(await ruled(reviewCard("waiting", {}, { choices: [{ id: "yes", label: "Looks good" }, { id: "hold", label: "Hold" }] })));
  });
  test.each([["project", { project: "website" }], ["type", { type: "do" }], ["rule key", { ruleKey: "docs" }]])("another %s", async (_name, payload) => {
    await expectWaiting(await ruled(reviewCard("waiting", payload)));
  });
  test("another agent's rule", async () => {
    const feed = await ruled(reviewCard("theirs"));
    // The same kind of card from two of the owner's agents: only the agent the rule was approved for is answered.
    const other = await feed.connect("agenttwo", "Blake");
    await other.publish(reviewCard("waiting"));
    await expectWaiting({ source: feed.source, agent: other, entry: await entryOf(feed.source, "waiting") });
    expect(await feed.source.answerByRule!(feed.entry, free)).toBeDefined();
  });
});

describe("one answer per card", () => {
  test("a rule revoked between the check and the write does not answer", async () => {
    const feed = await ruled();
    let revoked = false;
    feed.faults.beforeWrite = async () => { revoked = true; await record(feed.agent, feed.taught, revocation(), "revoke-a"); };
    await expectWaiting(feed);
    expect(revoked).toBe(true);
  });

  test("an owner's answer that lands between the check and the write is the only one", async () => {
    const feed = await ruled();
    feed.faults.beforeWrite = async () => value(await appendFeedResponse(feed.agent.output, feed.agent.responses, { cardId: "waiting", revision: 1, issuanceId: "waiting-1", responseId: "tap", kind: "answer", choiceId: "hold", createdAt: NOW }));
    expect(await feed.source.answerByRule!(feed.entry, free)).toBeUndefined();
    expect((await feed.agent.answers()).map((answer) => answer.responseId)).toEqual(["tap"]);
  });

  test("an unrelated write in between only means deciding again", async () => {
    const feed = await ruled();
    feed.faults.beforeWrite = () => record(feed.agent, feed.taught, { chip: "x" }, "note", { type: "feed.reason" });
    expect(await feed.source.answerByRule!(feed.entry, free)).toMatchObject({ choiceId: "ok" });
    expect(await feed.agent.answers()).toHaveLength(1);
  });

  test("two devices and two calls on each, at once: one answer, and all agree on it", async () => {
    const feed = await ruled();
    const second = feed.device();
    const there = await entryOf(second, "waiting");
    const given = await Promise.all([feed.source.answerByRule!(feed.entry, free), second.answerByRule!(there, free), feed.source.answerByRule!(feed.entry, free), second.answerByRule!(there, free)]);
    const stored = await feed.agent.answers();
    expect(stored).toHaveLength(1);
    expect(given.filter(Boolean).map((answer) => (answer as FeedResponse).sequence)).toEqual([stored[0]!.sequence, stored[0]!.sequence]);
    expect((await feed.agent.read()).filter(({ payload }) => payload?.type === RULE_ANSWER_TYPE)).toHaveLength(1);
    // A device that was offline and comes back to its old page adds nothing.
    setSystemTime(new Date("2026-12-03T13:00:00Z"));
    const back = feed.device();
    await back.load();
    expect(await back.answerByRule!(there, free)).toMatchObject({ sequence: stored[0]!.sequence, createdAt: NOW });
    expect(await feed.agent.answers()).toHaveLength(1);
  });

  test("a write that fails leaves the card waiting; the next try answers it once", async () => {
    const feed = await ruled();
    feed.faults.write = "lost";
    await expect(feed.source.answerByRule!(feed.entry, free)).rejects.toThrow("Could not save the rule's answer");
    expect(await feed.agent.answers()).toEqual([]);
    expect((await entryOf(feed.source, "waiting")).state.response).toBeNull();
    expect(await feed.source.answerByRule!(feed.entry, free)).toBeDefined();
    expect(await feed.agent.answers()).toHaveLength(1);
  });

  test("a write that landed without a reply is not written again", async () => {
    const feed = await ruled();
    feed.faults.write = "unanswered";
    expect(await feed.source.answerByRule!(feed.entry, free)).toMatchObject({ choiceId: "ok" });
    expect(await feed.agent.answers()).toHaveLength(1);
  });

  test("a card asked again after an answer waits for the owner", async () => {
    const feed = await ruled();
    await feed.source.answerByRule!(feed.entry, free);
    await feed.agent.publish({ ...feed.waiting, revision: 2, issuanceId: "waiting-2", title: "Review it again?" });
    expect(await feed.source.answerByRule!(await entryOf(feed.source, "waiting"), free)).toBeUndefined();
    expect(await feed.agent.answers()).toHaveLength(1);
  });
});

describe("the owner comes first", () => {
  const tap = { cardId: "waiting", revision: 1, issuanceId: "waiting-1", responseId: "tap", kind: "answer" as const, choiceId: "hold", createdAt: NOW };
  const held = { sourceId: "agentone", cardId: "waiting", revision: 1, issuanceId: "waiting-1", responseId: "tap", choiceId: "hold", at: NOW };

  test("a card the owner is on is left alone, also when they turn to it during the check", async () => {
    const feed = await ruled();
    expect(await feed.source.answerByRule!(feed.entry, () => true)).toBeUndefined();
    let asked = 0;
    expect(await feed.source.answerByRule!(feed.entry, () => ++asked > 2)).toBeUndefined();
    expect(asked).toBe(3);
    expect(await feed.agent.answers()).toEqual([]);
  });

  test("an answer of the owner's still on its way is waited for", async () => {
    const feed = await ruled();
    holdAnswer(feed.spaceId, held);
    expect(heldAnswers(feed.spaceId)).toHaveLength(1);
    expect(await feed.source.answerByRule!(feed.entry, free)).toBeUndefined();
    window.localStorage.clear();
    const saving = feed.source.saveResponse(feed.entry, tap);
    const given = feed.source.answerByRule!(feed.entry, free);
    expect(await given).toBeUndefined();
    await saving;
    expect((await feed.agent.answers()).map((answer) => answer.responseId)).toEqual(["tap"]);
  });

  test("the owner's answer to a card a rule just answered goes as a change of that answer", async () => {
    const feed = await ruled();
    const second = feed.device();
    const stale = await entryOf(second, "waiting");
    await second.listRules!();
    await feed.source.answerByRule!(feed.entry, free);
    await second.saveResponse(stale, tap);
    const answers = await feed.agent.answers();
    expect(answers.map(({ responseId, kind, choiceId }) => [responseId, kind, choiceId])).toEqual([[ruleAnswerId(feed.waiting), "answer", "ok"], ["tap", "followup", "hold"]]);
    expect(answers[1]!.supersedesResponseId).toBe(answers[0]!.responseId);
    const after = await entryOf(feed.source, "waiting");
    expect(after.state.response).toMatchObject({ responseId: "tap", choiceId: "hold" });
    expect(after.state.response?.payloadType).not.toBe(RULE_ANSWER_TYPE);
  });

  test("the same on a device that has only read the Feed", async () => {
    const feed = await ruled();
    await feed.source.answerByRule!(feed.entry, free);
    // The page still shows the card as it was before the rule answered; the store has read the Feed since.
    const second = feed.device();
    await second.load();
    await second.saveResponse(feed.entry, tap);
    const answers = await feed.agent.answers();
    expect(answers.map(({ responseId, kind, supersedesResponseId }) => [responseId, kind, supersedesResponseId])).toEqual([[ruleAnswerId(feed.waiting), "answer", undefined], ["tap", "followup", ruleAnswerId(feed.waiting)]]);
  });

  test("the same when the rule answered after that device's last read", async () => {
    const feed = await ruled();
    const second = feed.device();
    const stale = await entryOf(second, "waiting");
    await feed.source.answerByRule!(feed.entry, free);
    await second.saveResponse(stale, tap);
    expect((await feed.agent.answers()).map(({ responseId, kind, supersedesResponseId }) => [responseId, kind, supersedesResponseId])).toEqual([[ruleAnswerId(feed.waiting), "answer", undefined], ["tap", "followup", ruleAnswerId(feed.waiting)]]);
  });

  test("an answer held from a closed page still goes, over the rule's", async () => {
    const feed = await ruled();
    await feed.source.answerByRule!(feed.entry, free);
    holdAnswer(feed.spaceId, held);
    const reopened = feed.device();
    await reopened.load();
    await reopened.flushHeldAnswers!();
    expect((await feed.agent.answers()).map(({ responseId, kind }) => [responseId, kind])).toEqual([[ruleAnswerId(feed.waiting), "answer"], ["tap", "followup"]]);
    expect(heldAnswers(feed.spaceId)).toEqual([]);
  });
});

test("with the flag off an approved rule answers nothing, and nothing is read for it", async () => {
  const feed = await ruled();
  for (const off of [undefined, "false", "1", "TRUE"]) {
    if (off === undefined) delete env[FLAG]; else env[FLAG] = off;
    const before = feed.faults.statements;
    expect(await feed.source.answerByRule!(feed.entry, free)).toBeUndefined();
    expect(feed.faults.statements).toBe(before);
  }
  expect(await feed.agent.answers()).toEqual([]);
});
