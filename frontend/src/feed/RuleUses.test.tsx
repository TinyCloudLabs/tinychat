// The owner's approved rules at work in the Feed page (RuleUses.tsx): which cards it hands to the store, and the update
// for each answer with its revoke link. What the store may write is ruleEnforcer.test.ts.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";
import { HomeFeedEntries } from "./HomeFeedEntries";
import { RULE_ANSWER_TYPE } from "./feedRuleNames";
import type { FeedRuleRecord } from "./feedRules";
import type { FeedResponse, HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";
import "./RulesPanel";
import "./RuleUses";

const FLAG = "VITE_FEED_RULE_APPROVAL_ENABLED";
const env = import.meta.env as Record<string, unknown>;
const NOW = "2026-12-03T12:00:00.000Z";
class QuietObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }

let restore: () => void;
let clock: FakeClock;
const roots = new Set<Root>();
beforeEach(() => {
  restore = installDom();
  clock = installFakeClock();
  setSystemTime(new Date(NOW));
  Object.assign(globalThis, { matchMedia: window.matchMedia.bind(window), IntersectionObserver: QuietObserver });
  (globalThis as { history?: History }).history ??= window.history;
  window.innerWidth = 800;
  MotionGlobalConfig.skipAnimations = true;
  env[FLAG] = "true";
});
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  delete env[FLAG];
  window.localStorage.clear();
  Reflect.deleteProperty(globalThis, "matchMedia");
  Reflect.deleteProperty(globalThis, "IntersectionObserver");
  MotionGlobalConfig.skipAnimations = false;
  clock.restore();
  restore();
  setSystemTime();
});

const identity = (cardId: string) => ({ cardId, revision: 1, issuanceId: `issuance-${cardId}` });
function entry(cardId: string, payload: Record<string, unknown> = {}): HomeFeedEntry {
  return {
    source: { sourceId: "agent-one", agentDid: "did:key:rule-uses-test-agent", label: "Avery", output: { spaceId: "test-space", database: "output" }, responses: { spaceId: "test-space", database: "responses" } },
    state: {
      card: { ...identity(cardId), kind: "decision", needsResponse: true, title: `Review ${cardId}?`, body: "", urgency: 1, createdAt: "2026-12-03T10:00:00Z", choices: [{ id: "ok", label: "Looks good" }, { id: "hold", label: "Hold" }], payload: { type: "review", project: "tinychat", priority: 3, outward: false, destructive: false, summary: `Review ${cardId}?`, ...payload } },
      response: null, acknowledgement: null, outcome: null,
    },
    view: { sourceId: "agent-one", ...identity(cardId) },
  } as unknown as HomeFeedEntry;
}
const answer = (cardId: string): FeedResponse => ({ ...identity(cardId), responseId: `rule-answer-${cardId}`, kind: "answer", choiceId: "ok", createdAt: NOW, sequence: 5, payloadType: RULE_ANSWER_TYPE, payloadVersion: 1 });
/** The entry as the store reads it once a rule answered it. */
function byRule(item: HomeFeedEntry, response = answer(item.state.card.cardId)): HomeFeedEntry {
  return { ...item, state: { ...item.state, response }, responses: [response], responsePayloads: { [response.responseId]: { type: RULE_ANSWER_TYPE, version: 1, data: { ruleId: "rule-a", choiceId: "ok", choiceLabel: "Looks good" } } } };
}
const rule: FeedRuleRecord = {
  sourceId: "agent-one", agent: "Avery",
  rule: { id: "rule-a", condition: { type: "review", project: "tinychat" }, action: { choiceId: "ok", choiceLabel: "Looks good" }, createdAt: "2026-12-01T00:00:00Z", approvedByResponseId: "resp-a", expiresAt: null, state: "active" },
  response: { responseId: "resp-a", ...identity("a"), createdAt: "2026-12-01T00:00:00Z" },
};

function store(entries: HomeFeedEntry[], { fails = false, rules = [rule] } = {}) {
  let stored = entries;
  const listeners = new Set<() => void>();
  const asked: string[] = [];
  const seen: string[] = [];
  const taps: FeedResponse[] = [];
  let busy: (() => boolean) | undefined;
  const source: HomeFeedSource = {
    load: async () => structuredClone({ entries: stored, historicalEntries: [], settings: { defaultSelector: "needs-action" as const } }),
    async saveResponse(_target, response) { const saved = { ...response, sequence: 9 } as FeedResponse; taps.push(saved); return saved; },
    async sendMessage() { throw new Error("not in this test"); },
    listRules: async () => structuredClone(rules),
    async answerByRule(target, leaveAlone) {
      const { cardId } = target.state.card;
      asked.push(cardId);
      busy = leaveAlone;
      if (leaveAlone()) return undefined;
      if (fails) throw new Error("offline");
      stored = stored.map((item) => item.state.card.cardId === cardId ? byRule(item) : item);
      for (const listener of listeners) listener();
      return answer(cardId);
    },
    async markSeen(target) { seen.push(target.state.card.cardId); },
    async snooze() {}, async setDefaultSelector() {},
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  return { source, asked, seen, taps, busy: () => busy!(), works: () => { fails = false; } };
}

const settle = async (ms = 20) => { for (let index = 0; index < 20; index++) { await act(async () => { await clock.advance(ms / 20); }); await act(async () => {}); } };
async function mount(source: HomeFeedSource) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<MemoryRouter><HomeFeedEntries source={source} /></MemoryRouter>));
  await settle();
  return host;
}
const updates = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-rule-uses]");
const button = (root: ParentNode, name: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === name || node.getAttribute("aria-label") === name);
const rowOf = (host: HTMLElement, cardId: string) => [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].find((row) => row.dataset.cardKey?.includes(cardId))!;

test("a covered card is answered and leaves Needs you; the update names the answer and links to its rule", async () => {
  const feed = store([entry("covered"), entry("urgent", { priority: 1 }), entry("elsewhere", { project: "website" })]);
  const host = await mount(feed.source);
  await settle(1000);
  expect(feed.asked).toEqual(["covered"]);
  const update = updates(host)!;
  expect(update.textContent).toContain("Review covered?");
  expect(update.textContent).toContain("Your rule answered “Looks good” · Avery");
  const link = update.querySelector("a")!;
  expect(link.getAttribute("href")).toMatch(/\?rules=rule-a$/);
  await act(async () => link.click());
  await settle();
  expect(host.querySelector('[data-feed-rules] [data-rule-id="rule-a"]')).not.toBeNull();
  expect(button(host, "Revoke rule: Answer “Looks good” on review cards for tinychat.")).toBeDefined();
  // The card itself says whose answer it is, also in Pending.
  await act(async () => host.querySelector<HTMLButtonElement>('section[aria-label="Pending"] > button')!.click());
  await act(async () => rowOf(host, "covered").querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
  await settle();
  expect(host.textContent).toContain("Your rule answered Looks good.");
  expect(host.textContent).not.toContain("You chose Looks good");
});

test("Got it puts the update away; a use the owner has seen does not come back", async () => {
  const feed = store([byRule(entry("done")), entry("open", { project: "website" })]);
  const host = await mount(feed.source);
  await act(async () => button(host, "Got it: Review done?")!.click());
  await settle();
  expect(feed.seen).toContain("done");
  expect(updates(host)).toBeNull();
  // Focus moves on to the cards instead of going with the update.
  expect(host.contains(document.activeElement)).toBe(true);
  const seen = byRule(entry("done"));
  seen.view.seenAt = "2026-12-03T12:00:01.000Z";
  expect(updates(await mount(store([seen, entry("open", { project: "website" })]).source))).toBeNull();
});

test("every use has its own update, also when no card is left in the Feed's list", async () => {
  const host = await mount(store(["a", "b", "c", "d", "e"].map((id) => byRule(entry(id)))).source);
  expect(updates(host)!.querySelectorAll('a[href$="?rules=rule-a"]')).toHaveLength(3);
  await act(async () => button(host, "Show 2 more")!.click());
  expect(updates(host)!.querySelectorAll('a[href$="?rules=rule-a"]')).toHaveLength(5);
});

test("a card the owner has open is left alone until they close it", async () => {
  const feed = store([entry("covered")]);
  const rules = Promise.withResolvers<FeedRuleRecord[]>();
  feed.source.listRules = () => rules.promise;
  const host = await mount(feed.source);
  await act(async () => rowOf(host, "covered").querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
  rules.resolve([rule]);
  await settle(2000);
  expect(feed.asked).toEqual([]);
  await act(async () => button(host, "Show less")!.click());
  await settle(1000);
  expect(feed.asked).toEqual(["covered"]);
});

test("a card the owner opens during the check is offered again once they close it", async () => {
  const feed = store([entry("covered")]);
  const check = Promise.withResolvers<void>();
  const answerByRule = feed.source.answerByRule!;
  let asked = 0;
  feed.source.answerByRule = async (target, leaveAlone) => { asked++; if (asked === 1) await check.promise; return answerByRule(target, leaveAlone); };
  const host = await mount(feed.source);
  expect(asked).toBe(1);
  await act(async () => rowOf(host, "covered").querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
  check.resolve();
  await settle(1000);
  expect(updates(host)).toBeNull();
  await act(async () => button(host, "Show less")!.click());
  await settle(1000);
  expect(asked).toBe(2);
  expect(updates(host)?.textContent).toContain("Review covered?");
});

test("an answer of the owner's that is counting down is the only one", async () => {
  const feed = store([entry("covered")]);
  const rules = Promise.withResolvers<FeedRuleRecord[]>();
  feed.source.listRules = () => rules.promise;
  const host = await mount(feed.source);
  await act(async () => rowOf(host, "covered").querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
  await act(async () => [...rowOf(host, "covered").querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find((node) => node.textContent?.includes("Hold"))!.click());
  rules.resolve([rule]);
  await settle(2000);
  expect(feed.asked).toEqual([]);
  await settle(6000);
  expect(feed.taps.map((tap) => tap.choiceId)).toEqual(["hold"]);
  expect(feed.asked).toEqual([]);
});

test("a rule's answer that fails leaves the card in Needs you, and is tried again a minute later", async () => {
  const feed = store([entry("covered")], { fails: true });
  const host = await mount(feed.source);
  await settle(1000);
  expect(feed.asked).toEqual(["covered"]);
  expect(updates(host)).toBeNull();
  expect(rowOf(host, "covered")).toBeDefined();
  expect(host.textContent).toContain("1 needs you");
  await settle(50_000);
  expect(feed.asked).toHaveLength(1);
  feed.works();
  await settle(15_000);
  expect(feed.asked).toHaveLength(2);
  expect(updates(host)?.textContent).toContain("Review covered?");
});

test("leaving the Feed stops the rules, also one being checked", async () => {
  const feed = store([entry("covered")]);
  await mount(feed.source);
  expect(feed.busy()).toBe(false);
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  expect(feed.busy()).toBe(true);
});

test("with the flag off no card is handed to the store; updates and revoke links of earlier uses stay", async () => {
  delete env[FLAG];
  const feed = store([entry("covered"), byRule(entry("earlier"))]);
  const host = await mount(feed.source);
  await settle(1000);
  expect(feed.asked).toEqual([]);
  expect(updates(host)!.querySelector('a[href$="?rules=rule-a"]')).not.toBeNull();
});

test("only cards the store could answer are handed to it, again after each refresh", async () => {
  const other: FeedRuleRecord = { ...rule, rule: { ...rule.rule, id: "rule-b", approvedByResponseId: "resp-b", action: { choiceId: "hold", choiceLabel: "Hold" } }, response: { ...rule.response, responseId: "resp-b" } };
  const both = store([entry("covered")], { rules: [rule, other] });
  await mount(both.source);
  await settle(1000);
  expect(both.asked).toEqual([]);
  const paged = store([entry("paged", { page: { version: 1 } }), entry("covered")]);
  await mount(paged.source);
  await settle(1000);
  expect(paged.asked).toEqual(["covered"]);
});
