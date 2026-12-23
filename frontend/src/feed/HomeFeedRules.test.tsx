import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";
import { HomeFeedEntries } from "./HomeFeedEntries";
import type { FeedResponse, HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";
import type { FeedResponsePayload } from "@tinycloud/sdk-services/feed";
import { parseRule, type FeedRule, type FeedRuleRecord } from "./feedRules";
import "./RulesPanel";

const FLAG = "VITE_FEED_RULE_APPROVAL_ENABLED";
beforeAll(() => { (import.meta.env as Record<string, unknown>)[FLAG] = "true"; });
afterAll(() => { delete (import.meta.env as Record<string, unknown>)[FLAG]; });
/**
 * Every tap teaches: optional reason chips after an answer, a rule suggested after three of the same answer (never for
 * cards under the safety floor), a rule that exists only once the owner approves it, and a Rules list with one-tap
 * revoke. Answering a card by an approved rule is the store's (ruleEnforcer.test.ts); this page's source has none.
 */
type Choice = { id: string; label: string; edit?: Record<string, unknown> };
function entry(cardId: string, title: string, payload: Record<string, unknown> = {}, choices: Choice[] = [{ id: "approve", label: "Approve" }, { id: "hold", label: "Hold" }], urgency = 1): HomeFeedEntry {
  return {
    source: {
      sourceId: "agent-one", agentDid: "did:key:lifecycle-test-agent", label: "Avery",
      output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_testone" },
      responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_testone" },
    },
    state: {
      card: { cardId, revision: 1, issuanceId: `issuance-${cardId}`, kind: "decision", needsResponse: true, title, body: "", urgency, createdAt: "2026-12-03T10:00:00Z", choices, payload: { summary: `${title} summary`, ...payload } },
      response: null, acknowledgement: null, outcome: null,
    },
    view: { sourceId: "agent-one", cardId, revision: 1, issuanceId: `issuance-${cardId}` },
  } as HomeFeedEntry;
}

const reviewPayload = { type: "review", project: "tinychat", priority: 3, outward: false, destructive: false };
const okChoices: Choice[] = [{ id: "ok", label: "Looks good" }, { id: "hold", label: "Hold" }];
function answeredEntry(cardId: string, payload: Record<string, unknown> = reviewPayload, choiceId = "ok", day = 1): HomeFeedEntry {
  const item = entry(cardId, `Review ${cardId}?`, payload, okChoices);
  item.state.response = { responseId: `answer-${cardId}`, cardId, revision: 1, issuanceId: `issuance-${cardId}`, kind: "answer", choiceId, createdAt: `2026-12-0${day}T09:00:00Z`, sequence: day } as FeedResponse;
  return item;
}

let restore: (() => void) | undefined;
let clock: FakeClock | undefined;
const roots = new Set<Root>();
const originalFetch = globalThis.fetch;
class QuietObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  globalThis.fetch = originalFetch;
  delete (globalThis as { matchMedia?: unknown }).matchMedia;
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  MotionGlobalConfig.skipAnimations = false;
  clock?.restore(); clock = undefined;
  restore?.(); restore = undefined;
  setSystemTime();
});

function store(entries: HomeFeedEntry[], rules: FeedRuleRecord[] = [], options: { rulesFail?: boolean } = {}) {
  const stored = structuredClone(entries);
  const writes: FeedResponse[] = [];
  const messages: { cardId: string; text: string; responseId: string; payload?: FeedResponsePayload }[] = [];
  const records = [...rules];
  let ruleReads = 0;
  const source: HomeFeedSource = {
    load: async () => structuredClone({ entries: stored, historicalEntries: [], settings: { defaultSelector: "needs-action" as const } }),
    async saveResponse(target, response) {
      const saved = { ...response, sequence: writes.length + 1 } as FeedResponse;
      writes.push(saved);
      stored.find((candidate) => candidate.state.card.cardId === target.state.card.cardId)!.state.response = saved;
      return saved;
    },
    async sendMessage(target, message, payload) {
      messages.push({ cardId: target.state.card.cardId, text: message.text, responseId: message.responseId, ...(payload ? { payload } : {}) });
      const saved = { ...message, sequence: 100 + messages.length, ...(payload ? { payloadType: payload.type, payloadVersion: payload.version } : {}) } as FeedResponse;
      const owner = stored.find((candidate) => candidate.state.card.cardId === target.state.card.cardId)!;
      owner.responses = [...(owner.responses ?? []), saved];
      // As the real store does: a rule message becomes a record its next read returns.
      const rule = payload?.type === "feed.rule" ? parseRule(payload.data, message) : undefined;
      if (rule) records.push({ sourceId: target.source.sourceId, agent: target.source.label, rule, response: { responseId: message.responseId, cardId: message.cardId, revision: message.revision, issuanceId: message.issuanceId, createdAt: message.createdAt } });
      return saved;
    },
    async listRules() {
      ruleReads++;
      if (options.rulesFail) throw new Error("offline");
      return structuredClone(records);
    },
    async markSeen() {}, async snooze() {}, async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };
  return { source, writes, messages, reads: () => ruleReads };
}

async function mount(source: HomeFeedSource): Promise<HTMLElement> {
  restore ??= installDom();
  clock ??= installFakeClock();
  setSystemTime(new Date("2026-12-03T12:00:00Z"));
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
  globalThis.matchMedia = window.matchMedia.bind(window);
  window.innerWidth = 800;
  (globalThis as { history?: History }).history ??= window.history;
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = QuietObserver;
  MotionGlobalConfig.skipAnimations = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<MemoryRouter><HomeFeedEntries source={source} /></MemoryRouter>));
  await act(async () => {});
  await act(async () => {});
  return host;
}

/** Pending starts minimized (PendingCard.tsx): an answered card waiting on its agent is listed once it is opened. */
async function openPending(host: HTMLElement) {
  const toggle = host.querySelector<HTMLButtonElement>('section[aria-label="Pending"] > button[aria-expanded="false"]');
  if (toggle) await act(async () => toggle.click());
}
const rowOf = (host: HTMLElement, cardId: string) => [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].find((row) => row.dataset.cardKey?.includes(cardId));
const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === text || node.getAttribute("aria-label") === text);
async function openCard(host: HTMLElement, cardId: string) {
  await act(async () => rowOf(host, cardId)!.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
}

const activeRule = (over: Partial<FeedRule> = {}): FeedRuleRecord => ({
  sourceId: "agent-one", agent: "Avery",
  rule: { id: "rule-a", condition: { type: "review", project: "tinychat" }, action: { choiceId: "ok", choiceLabel: "Looks good" }, createdAt: "2026-12-01T00:00:00Z", approvedByResponseId: "resp-a", expiresAt: null, state: "active", ...over },
  response: { responseId: "resp-a", cardId: "a", revision: 1, issuanceId: "issuance-a", createdAt: "2026-12-01T00:00:00Z" },
});
// The lazy Rules chunk is loaded up front (import "./RulesPanel"), so it resolves without real timers.
const settle = async () => { for (let index = 0; index < 8; index++) { await clock?.advance(1); await act(async () => {}); } };
const suggestionOf = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-rule-suggestion]");
const rulesPanel = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-feed-rules]");

afterEach(() => {
  try { window.localStorage.clear(); window.history.replaceState({}, "", "/"); } catch { /* the DOM is gone already */ }
});

test("three of the same answer suggest a rule; nothing is written until the owner approves the exact rule", async () => {
  const feed = store([answeredEntry("a", reviewPayload, "ok", 1), answeredEntry("b", reviewPayload, "ok", 2), answeredEntry("c", reviewPayload, "ok", 3), entry("open", "Something else?")]);
  const host = await mount(feed.source);
  await settle();
  const notice = suggestionOf(host)!;
  expect(notice).not.toBeNull();
  expect(notice.textContent).toContain("You answered “Looks good” on 3 review cards for tinychat from Avery. Make it a rule?");
  await act(async () => button(notice, "Review rule")!.click());
  await settle();
  const review = suggestionOf(host)!;
  expect(review.textContent).toContain("Approve this rule?");
  expect(review.textContent).toContain("Rules never spend, grant access, send, publish, ship, merge, deploy, delete or make other rules, and never touch drafts, top-priority or urgent cards. Those always wait for you.");
  expect(feed.messages).toHaveLength(0);
  await act(async () => button(review, "Approve rule")!.click());
  await settle();
  expect(feed.messages).toHaveLength(1);
  const [written] = feed.messages;
  expect(written!.cardId).toBe("c");
  expect(written!.payload?.type).toBe("feed.rule");
  const data = written!.payload!.data as unknown as FeedRule;
  expect(data).toMatchObject({ state: "active", condition: { type: "review", project: "tinychat" }, action: { choiceId: "ok", choiceLabel: "Looks good" }, approvedByResponseId: written!.responseId });
  expect(Date.parse(data.expiresAt!) - Date.parse(data.createdAt)).toBe(30 * 86_400_000);
  expect(host.textContent).toContain("Rule approved.");
  // No answer was written by approving a rule.
  expect(feed.writes).toHaveLength(0);
  await act(async () => button(host, "See rules")!.click());
  await settle();
  expect(rulesPanel(host)?.querySelector('[aria-label="Active rules"]')?.textContent).toContain("Answer “Looks good” on review cards for tinychat.");
});

test("no suggestion after two answers, for safety-floor cards, or when the rules can't be read", async () => {
  const two = store([answeredEntry("a"), answeredEntry("b", reviewPayload, "ok", 2), entry("open", "Something else?")]);
  let host = await mount(two.source);
  await settle();
  expect(suggestionOf(host)).toBeNull();
  for (const type of ["spend", "access", "send", "publish", "ship", "rule"]) {
    const floor = store(["a", "b", "c"].map((id, index) => answeredEntry(`${type}-${id}`, { ...reviewPayload, type }, "ok", index + 1)));
    host = await mount(floor.source);
    await settle();
    expect(suggestionOf(host)).toBeNull();
  }
  const outward = store(["a", "b", "c"].map((id, index) => answeredEntry(id, { ...reviewPayload, outward: true }, "ok", index + 1)));
  host = await mount(outward.source);
  await settle();
  expect(suggestionOf(host)).toBeNull();
  const unreadable = store(["a", "b", "c"].map((id, index) => answeredEntry(id, reviewPayload, "ok", index + 1)), [], { rulesFail: true });
  host = await mount(unreadable.source);
  await settle();
  expect(unreadable.reads()).toBeGreaterThan(0);
  expect(suggestionOf(host)).toBeNull();
});

test("Not now dismisses the suggestion on this device", async () => {
  const cards = () => ["a", "b", "c"].map((id, index) => answeredEntry(id, reviewPayload, "ok", index + 1));
  const feed = store(cards());
  const host = await mount(feed.source);
  await settle();
  await act(async () => button(suggestionOf(host)!, "Not now")!.click());
  await settle();
  expect(suggestionOf(host)).toBeNull();
  const again = await mount(store(cards()).source);
  await settle();
  expect(suggestionOf(again)).toBeNull();
  expect(feed.messages).toHaveLength(0);
});

test("the Rules list shows each rule and revokes it with one tap", async () => {
  const feed = store([answeredEntry("a"), entry("open", "Something else?")], [activeRule(), activeRule({ id: "rule-old", expiresAt: "2026-12-02T00:00:00Z", action: { choiceId: "hold", choiceLabel: "Hold" } })]);
  const host = await mount(feed.source);
  await settle();
  await act(async () => button(host, "Rules")!.click());
  await settle();
  const panel = rulesPanel(host)!;
  expect(panel.querySelector('[aria-label="Active rules"]')!.textContent).toContain("From Avery");
  expect(panel.querySelector('[aria-label="Ended rules"]')!.textContent).toContain("Expired");
  await act(async () => button(panel, "Revoke rule: Answer “Looks good” on review cards for tinychat.")!.click());
  await settle();
  expect(feed.messages).toHaveLength(1);
  expect(feed.messages[0]!.cardId).toBe("a");
  expect(feed.messages[0]!.payload).toMatchObject({ type: "feed.rule", version: 1, data: { id: "rule-a", state: "revoked" } });
  expect(rulesPanel(host)!.querySelector('[aria-label="Active rules"]')).toBeNull();
  expect(rulesPanel(host)!.querySelector('[aria-label="Ended rules"]')!.textContent).toContain("Revoked");
  // A revoked rule's answer is not suggested again.
  expect(suggestionOf(host)).toBeNull();
});

test("the revoke link (?rules=<id>) opens the Rules list on that rule", async () => {
  restore ??= installDom();
  window.history.replaceState({}, "", "/chat/feed?rules=rule-a");
  const host = await mount(store([answeredEntry("a"), entry("open", "Something else?")], [activeRule()]).source);
  await settle();
  const panel = rulesPanel(host);
  expect(panel).not.toBeNull();
  expect(panel!.querySelector('[data-rule-id="rule-a"]')!.className).toContain("border-foreground");
});

test("reason chips: optional, one tap sends the reason as a message, and only the card's own chips", async () => {
  const chipCard = answeredEntry("chipcard", { ...reviewPayload, reasonChips: ["Low risk", "Trust Avery"] });
  const feed = store([chipCard, entry("open", "Something else?")]);
  const host = await mount(feed.source);
  await settle();
  await act(async () => button(host, "History")?.click());
  await openPending(host);
  const row = rowOf(host, "chipcard");
  if (!row) throw new Error("answered card not listed");
  await openCard(host, "chipcard");
  await settle();
  const group = rowOf(host, "chipcard")!.querySelector<HTMLElement>('[aria-label="Why? (optional)"]')!;
  expect(group).not.toBeNull();
  expect([...group.querySelectorAll("button")].map((node) => node.textContent)).toEqual(["Low risk", "Trust Avery"]);
  await act(async () => button(group, "Low risk")!.click());
  await settle();
  expect(feed.messages).toEqual([expect.objectContaining({ cardId: "chipcard", text: "Why: Low risk", payload: { type: "feed.reason", version: 1, data: { chip: "Low risk", choiceId: "ok" } } })]);
  expect(rowOf(host, "chipcard")!.querySelector("[data-reason-chips]")!.textContent).toBe("Why: Low risk");
});

// Review fixes: focus never drops to the page, sentences in plain words, the suggestion after the cards and quiet,
// the header row wraps, the revoke link focuses its rule, and a card that claims a rule is checked against the rules.
const frames = async () => { for (let index = 0; index < 4; index++) { await clock?.advance(20); await act(async () => {}); } };
const threeAnswered = () => [answeredEntry("a", reviewPayload, "ok", 1), answeredEntry("b", reviewPayload, "ok", 2), answeredEntry("c", reviewPayload, "ok", 3), entry("open", "Something else?")];
const needsHeadingOf = (host: HTMLElement) => host.querySelector<HTMLElement>('section[data-stream="needs"] h2');

test("the suggested rule comes after the Needs you list, in quiet pills, never a filled button", async () => {
  const host = await mount(store(threeAnswered()).source);
  await settle();
  const notice = suggestionOf(host)!;
  const needs = host.querySelector<HTMLElement>('section[data-stream="needs"]')!;
  expect(needs.contains(notice)).toBe(true);
  const list = needs.querySelector("ul")!;
  expect(list.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  for (const node of notice.querySelectorAll("button")) expect(node.className).not.toContain("bg-foreground");
});

test("focus after the suggestion's buttons: Not now, review Cancel, Approve rule and Done", async () => {
  let host = await mount(store(threeAnswered()).source);
  await settle();
  await act(async () => button(suggestionOf(host)!, "Review rule")!.click());
  await settle();
  expect(document.activeElement?.textContent).toBe("Approve this rule?");
  await act(async () => button(suggestionOf(host)!, "Cancel")!.click());
  await settle();
  expect(document.activeElement).toBe(button(suggestionOf(host)!, "Review rule")!);
  await act(async () => button(suggestionOf(host)!, "Review rule")!.click());
  await settle();
  await act(async () => button(suggestionOf(host)!, "Approve rule")!.click());
  await settle();
  expect((document.activeElement as HTMLElement | null)?.textContent).toContain("Rule approved.");
  await act(async () => button(host, "Done")!.click());
  await frames();
  expect(document.activeElement).toBe(needsHeadingOf(host)!);

  window.localStorage.clear();
  host = await mount(store(threeAnswered()).source);
  await settle();
  await act(async () => button(suggestionOf(host)!, "Not now")!.click());
  await frames();
  expect(suggestionOf(host)).toBeNull();
  expect(document.activeElement).toBe(needsHeadingOf(host)!);
});

test("the review says the rule lasts as long as the agent still offers that choice", async () => {
  const host = await mount(store(threeAnswered()).source);
  await settle();
  await act(async () => button(suggestionOf(host)!, "Review rule")!.click());
  await settle();
  expect(suggestionOf(host)!.textContent).toContain("as long as Avery still offers “Looks good”.");
});

test("Revoke focuses the Rules heading and says the rule was revoked; Close returns focus to the Rules button", async () => {
  const host = await mount(store([answeredEntry("a"), entry("open", "Something else?")], [activeRule()]).source);
  await settle();
  await act(async () => button(host, "Rules")!.click());
  await settle();
  const panel = rulesPanel(host)!;
  await act(async () => button(panel, "Revoke rule: Answer “Looks good” on review cards for tinychat.")!.click());
  await settle();
  expect(document.activeElement?.id).toBe("feed-rules-title");
  expect(rulesPanel(host)!.querySelector('[role="status"]')!.textContent).toBe("Rule revoked: Answer “Looks good” on review cards for tinychat.");
  await act(async () => button(rulesPanel(host)!, "Close")!.click());
  await frames();
  expect(rulesPanel(host)).toBeNull();
  expect(document.activeElement).toBe(button(host, "Rules")!);
});

test("the revoke link (?rules=<id>) focuses that rule", async () => {
  restore ??= installDom();
  window.history.replaceState({}, "", "/chat/feed?rules=rule-a");
  const host = await mount(store([answeredEntry("a"), entry("open", "Something else?")], [activeRule()]).source);
  await settle();
  expect(document.activeElement).toBe(rulesPanel(host)!.querySelector('[data-rule-id="rule-a"]'));
});

test("a reason chip keeps focus: on the Why line once it is sent", async () => {
  const chipCard = answeredEntry("chipcard", { ...reviewPayload, reasonChips: ["Low risk", "Trust Avery"] });
  const host = await mount(store([chipCard, entry("open", "Something else?")]).source);
  await settle();
  await act(async () => button(host, "History")?.click());
  await openPending(host);
  await openCard(host, "chipcard");
  await settle();
  const group = rowOf(host, "chipcard")!.querySelector<HTMLElement>('[aria-label="Why? (optional)"]')!;
  await act(async () => button(group, "Low risk")!.click());
  await settle();
  expect(document.activeElement).toBe(rowOf(host, "chipcard")!.querySelector("[data-reason-chips]"));
});

test("rule sentences use the owner's words for card types and never a raw rule key", async () => {
  const task = { type: "do", project: "site", priority: 3, outward: false, destructive: false, ruleKey: "docs-wording" };
  const host = await mount(store(["a", "b", "c"].map((id, index) => answeredEntry(id, task, "ok", index + 1)).concat(entry("open", "Something else?"))).source);
  await settle();
  const text = suggestionOf(host)!.textContent ?? "";
  expect(text).toContain("on 3 task cards for site about “docs wording” from Avery.");
  expect(text).not.toContain("do cards");
  expect(text).not.toContain("(docs-wording)");
});

test("the header row wraps on a narrow screen so the Feed title keeps its width", async () => {
  const host = await mount(store([answeredEntry("a"), entry("open", "Something else?")], [activeRule()]).source);
  await settle();
  const title = host.querySelector("header h1")!;
  expect(title.parentElement!.className).toContain("flex-wrap");
  expect(title.className).toContain("min-w-fit");
  expect(title.className).not.toContain("min-w-0");
});

test("a card that says a rule answered it is marked when no active rule of that agent matches", async () => {
  // The update names the card the rule answered, as the publisher writes it.
  const answered = entry("answered", "Is the docs fix right?", { type: "review", project: "tinychat", priority: 3, outward: false, destructive: false }, [{ id: "ok", label: "Looks good" }, { id: "hold", label: "Hold" }]);
  const claim = (cardId: string, ruleId: string) => {
    const item = entry(cardId, `Answered by your rule: ${cardId}`, { type: "news", autoApproval: { ruleId, choiceId: "ok", cardId: "answered", revision: 1, issuanceId: "issuance-answered" } }, []);
    item.state.card = { ...item.state.card, kind: "update", needsResponse: false, createdAt: "2026-12-03T11:00:00Z" };
    return item;
  };
  const host = await mount(store([answered, claim("matched", "rule-a"), claim("unknown", "rule-zzz"), claim("revoked", "rule-r"), entry("open", "Something else?")],
    [activeRule(), activeRule({ id: "rule-r", state: "revoked", revokedAt: "2026-12-02T00:00:00Z" })]).source);
  await settle();
  const markOn = async (cardId: string) => {
    const historyToggle = host.querySelector<HTMLButtonElement>('section[aria-label="History"] button[data-history-toggle][aria-expanded="false"]');
    if (!rowOf(host, cardId) && historyToggle) await act(async () => historyToggle.click());
    await openCard(host, cardId);
    await settle();
    expect(rowOf(host, cardId)!.querySelector('button[aria-label="Show less"]')).not.toBeNull();
    const mark = rowOf(host, cardId)!.querySelector("[data-auto-approval-unmatched]");
    await act(async () => rowOf(host, cardId)!.querySelector<HTMLButtonElement>('button[aria-label="Show less"]')?.click());
    return mark;
  };
  expect(await markOn("matched")).toBeNull();
  for (const cardId of ["unknown", "revoked"]) expect((await markOn(cardId))?.textContent).toContain("Not matched to an active rule");
});

test("an update is marked when the card it names is missing, outside the rule, or relabelled; a resolution revision is checked itself", async () => {
  const reviewPayload = { type: "review", project: "tinychat", priority: 3, outward: false, destructive: false };
  const looksGood = [{ id: "ok", label: "Looks good" }, { id: "hold", label: "Hold" }];
  const originals = [
    entry("outside", "Is the openkey page right?", { ...reviewPayload, project: "openkey" }, looksGood),
    entry("relabelled", "Is the site page right?", reviewPayload, [{ id: "ok", label: "Looks fine" }, { id: "hold", label: "Hold" }]),
  ];
  const update = (cardId: string, names: string) => {
    const item = entry(cardId, `Answered by your rule: ${names}`, { type: "news", autoApproval: { ruleId: "rule-a", choiceId: "ok", cardId: names, revision: 1, issuanceId: `issuance-${names}` } }, []);
    item.state.card = { ...item.state.card, kind: "update", needsResponse: false, createdAt: "2026-12-03T11:00:00Z" };
    return item;
  };
  const resolution = (cardId: string, payload: Record<string, unknown>, choices = looksGood) => {
    const item = entry(cardId, `Resolved ${cardId}`, { ...payload, autoApproval: { ruleId: "rule-a", choiceId: "ok" }, resolution: { state: "resolved", reason: "Answered by your rule", at: "2026-12-03T11:00:00Z" } }, choices);
    item.state.card = { ...item.state.card, revision: 2, issuanceId: `${cardId}-r2`, createdAt: "2026-12-03T11:00:00Z" };
    item.view = { ...item.view, revision: 2, issuanceId: `${cardId}-r2` };
    return item;
  };
  const host = await mount(store([
    ...originals, update("names-missing", "gone"), update("names-outside", "outside"), update("names-relabelled", "relabelled"),
    resolution("resolved-inside", reviewPayload), resolution("resolved-spend", { ...reviewPayload, type: "spend" }),
    resolution("resolved-relabelled", reviewPayload, [{ id: "ok", label: "Looks fine" }]),
  ], [activeRule()]).source);
  await settle();
  const markOn = async (cardId: string) => {
    const historyToggle = host.querySelector<HTMLButtonElement>('section[aria-label="History"] button[data-history-toggle][aria-expanded="false"]');
    if (!rowOf(host, cardId) && historyToggle) await act(async () => historyToggle.click());
    await openCard(host, cardId);
    await settle();
    const mark = rowOf(host, cardId)!.querySelector("[data-auto-approval-unmatched]");
    await act(async () => rowOf(host, cardId)!.querySelector<HTMLButtonElement>('button[aria-label="Show less"]')?.click());
    return mark;
  };
  for (const cardId of ["names-missing", "names-outside", "names-relabelled", "resolved-spend", "resolved-relabelled"]) {
    expect({ cardId, text: (await markOn(cardId))?.textContent }).toEqual({ cardId, text: expect.stringContaining("Not matched to an active rule") });
  }
  expect(await markOn("resolved-inside")).toBeNull();
});
