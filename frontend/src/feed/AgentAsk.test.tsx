// Asking an agent to do something from its page (TC-3130), through the real Feed: the Agents pill, the agent's page,
// its ask box. Only the store boundary is substituted (askAgent); ownerAsk.store.test.ts covers the records it writes.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import type { FeedHandling, FeedSource } from "@tinycloud/sdk-services/feed";
import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";
import { HIDDEN_FEATURES_KEY, resetHiddenFeaturesForTest } from "@/lib/hiddenFeatures";
import { FeedViewEntries } from "./FeedView";
import type { HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "./feedStoreTypes";
import { OWNER_ASK_KIND, ownerAskEntry, ownerAskRecords, type OwnerAsk } from "./ownerAsk";

const createdAt = "2026-10-28T12:00:00Z";
const agentOne: FeedSource = {
  sourceId: "agent-one", agentDid: "did:key:isolated-test-agent", label: "Test agent",
  output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed/feed_output_testone" },
  responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed/feed_responses_testone" },
};
const quiet: FeedSource = {
  sourceId: "agent-two", agentDid: "did:key:isolated-quiet-agent", label: "Quiet agent",
  output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed/feed_output_testtwo" },
  responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed/feed_responses_testtwo" },
};
const keyOf = (source: FeedSource) => JSON.stringify([source.sourceId, source.label]);

function decision(cardId = "decision-one"): HomeFeedEntry {
  return {
    source: agentOne,
    state: {
      card: { cardId, revision: 1, issuanceId: "issuance-1", kind: "ask", needsResponse: true, title: `Question ${cardId}`, body: "Choose.", urgency: 1, createdAt,
        choices: [{ id: "proceed", label: "Proceed" }, { id: "hold", label: "Hold" }] },
      response: null, acknowledgement: null, outcome: null,
    },
    view: { sourceId: agentOne.sourceId, cardId, revision: 1, issuanceId: "issuance-1" },
  };
}

/** An ask already written, as a load reads it back, with the agent's handling of its message if any. */
function askOf(source: FeedSource, text: string, at: string, handling: { acknowledged?: string; outcome?: { phase: "succeeded" | "failed"; at: string; message?: string } } = {}): HomeFeedEntry {
  const ask: OwnerAsk = { to: keyOf(source), text, askId: `ask-${at}`, createdAt: at };
  const { message } = ownerAskRecords(ask);
  const entry = ownerAskEntry(source, ask, { ...message, sequence: 1 });
  const record = (phase: FeedHandling["phase"], when: string, detail?: Record<string, unknown>): FeedHandling => ({ handlingId: `${phase}-${at}`, responseId: ask.askId, cardId: message.cardId, revision: 1, issuanceId: ask.askId, phase, createdAt: when, ...(detail ? { detail } : {}) });
  entry.responseHandling = { [ask.askId]: {
    acknowledgement: handling.acknowledged ? record("acknowledged", handling.acknowledged) : null,
    outcome: handling.outcome ? record(handling.outcome.phase, handling.outcome.at, handling.outcome.message ? { message: handling.outcome.message } : undefined) : null,
  } };
  return entry;
}

/** The store boundary: `askAgent` records each ask and answers when `gate` lets it (or fails while `fail` is set). */
function feed(snapshot: Partial<HomeFeedSnapshot>) {
  const durable: HomeFeedSnapshot = { entries: [], settings: { defaultSelector: "both" }, ...snapshot };
  const asks: { source: FeedSource; ask: OwnerAsk }[] = [];
  const control = { fail: false, gate: Promise.resolve() };
  const source: HomeFeedSource = {
    async load() { return structuredClone(durable); },
    async saveResponse() { throw new Error("not used"); },
    async askAgent(target, ask) {
      asks.push({ source: target, ask });
      await control.gate;
      if (control.fail) throw new Error("The node could not be reached");
      const { message } = ownerAskRecords(ask);
      const entry = ownerAskEntry(target, ask, { ...message, sequence: asks.length });
      durable.ownerAsks = [...(durable.ownerAsks ?? []).filter((other) => other.state.card.cardId !== entry.state.card.cardId), entry];
      return entry;
    },
    async markSeen() {},
    async snooze() {},
    async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };
  return { source, asks, control, durable };
}

let restore: (() => void) | undefined;
let clock: FakeClock | undefined;
const roots = new Set<Root>();
const originalFetch = globalThis.fetch;
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  globalThis.fetch = originalFetch;
  delete (globalThis as { matchMedia?: unknown }).matchMedia;
  MotionGlobalConfig.skipAnimations = false;
  clock?.restore(); clock = undefined;
  globalThis.localStorage?.removeItem(HIDDEN_FEATURES_KEY); resetHiddenFeaturesForTest();
  restore?.(); restore = undefined;
});
async function mount(source: HomeFeedSource) {
  restore ??= installDom({});
  clock ??= installFakeClock();
  localStorage.setItem(HIDDEN_FEATURES_KEY, "1");
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
  globalThis.matchMedia = window.matchMedia.bind(window);
  window.innerWidth = 800;
  MotionGlobalConfig.skipAnimations = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<FeedViewEntries realEntries={[]} source={source} />));
  await act(async () => {});
  return host;
}
async function openAgents(host: HTMLElement) {
  await act(async () => host.querySelector<HTMLButtonElement>('header button[aria-label^="Agents"]')!.click());
  return host.querySelector<HTMLElement>('section[aria-label="Your agents"]')!;
}
async function openAgent(host: HTMLElement, name: string) {
  const list = await openAgents(host);
  await act(async () => [...list.querySelectorAll("button")].find((node) => node.textContent?.includes(name))!.click());
  const page = host.querySelector<HTMLElement>(`section[aria-label="Conversation with ${name}"]`);
  expect(page).not.toBeNull();
  return page!;
}
const box = (page: HTMLElement) => page.querySelector<HTMLTextAreaElement>("textarea")!;
const sendButton = (page: HTMLElement) => page.querySelector<HTMLButtonElement>("form button")!;
async function type(node: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(node, value);
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function press(node: HTMLElement, key: string, init: KeyboardEventInit = {}) {
  // Keys go to the focused field, as they do on a keyboard.
  node.focus();
  await act(async () => { node.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })); });
}
/** The page's lines, each as its words and the note under them. */
const lines = (page: HTMLElement) => [...page.querySelectorAll('ol[aria-label="Everything in time order"] > li')].map((node) => node.textContent ?? "");

test("Enter sends one ask to that agent, by its key, with the words; it shows on the page as Sent to the agent", async () => {
  const store = feed({ entries: [decision()], agents: [agentOne] });
  const host = await mount(store.source);
  const page = await openAgent(host, "Test agent");
  expect(box(page).getAttribute("aria-label")).toBe("Ask Test agent to do something");
  expect(page.textContent).not.toContain("open one of its cards");
  await type(box(page), "  Book the venue for Friday\nand send me the quote  ");
  // Shift+Enter is a new line, not a send.
  await press(box(page), "Enter", { shiftKey: true });
  expect(store.asks).toHaveLength(0);
  await press(box(page), "Enter");
  expect(store.asks).toHaveLength(1);
  const { source, ask } = store.asks[0]!;
  expect(source.sourceId).toBe("agent-one");
  expect(ask.to).toBe(keyOf(agentOne));
  expect(ask.text).toBe("Book the venue for Friday\nand send me the quote");
  const { card, message } = ownerAskRecords(ask);
  expect(card).toMatchObject({ kind: OWNER_ASK_KIND, needsResponse: false, revision: 1, urgency: 0, title: ask.text, body: ask.text, payload: { v: 1, to: keyOf(agentOne), askId: ask.askId } });
  expect(message).toMatchObject({ kind: "message", responseId: ask.askId, cardId: card.cardId, text: ask.text });
  const shown = host.querySelector<HTMLElement>('section[aria-label="Conversation with Test agent"]')!;
  expect(box(shown).value).toBe("");
  expect(lines(shown).at(-1)).toContain("Book the venue for Friday");
  expect(lines(shown).at(-1)).toContain("Sent to Test agent");
});

test("an ask the agent acknowledged reads as received, and the message of its outcome shows as the agent's line", async () => {
  const store = feed({ entries: [decision()], agents: [agentOne], ownerAsks: [
    askOf(agentOne, "Rename the report", "2026-10-28T13:00:00Z", { acknowledged: "2026-10-28T13:00:20Z" }),
    askOf(agentOne, "Archive last week's notes", "2026-10-28T14:00:00Z", { acknowledged: "2026-10-28T14:00:20Z", outcome: { phase: "succeeded", at: "2026-10-28T14:05:00Z", message: "Archived 12 notes." } }),
  ] });
  const page = await openAgent(await mount(store.source), "Test agent");
  const shown = lines(page);
  expect(shown.find((line) => line.includes("Rename the report"))).toContain("Test agent received it");
  expect(shown.find((line) => line.includes("Archive last week's notes"))).toContain("Test agent received it");
  expect(shown.at(-1)).toContain("Archived 12 notes.");
  expect(page.querySelector('ol[aria-label="Everything in time order"] > li:last-child')!.className).toContain("mr-8");
});

test("an ask is never a card: not in the list, the counts, the filters or the agent's needs", async () => {
  const store = feed({ entries: [decision()], agents: [agentOne], ownerAsks: [askOf(agentOne, "Order more paper", "2026-10-28T13:00:00Z")] });
  const host = await mount(store.source);
  expect(host.textContent).toContain("Question decision-one");
  expect(host.textContent).not.toContain("Order more paper");
  expect([...host.querySelectorAll('nav[aria-label="Feed sections"] button')].map((node) => node.textContent)).toContain("Needs you1");
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-controls="home-feed-filters"]')!.click());
  const types = [...host.querySelectorAll<HTMLOptionElement>('#home-feed-filters select[aria-label="Filter by type"] option')].map((node) => node.value);
  expect(types).not.toContain(OWNER_ASK_KIND);
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-controls="home-feed-filters"]')!.click());
  const list = await openAgents(host);
  expect(list.textContent).toContain("Needs you: 1 card");
  expect(list.textContent).toContain("You: Order more paper");
});

test("a double tap on Send sends once", async () => {
  const store = feed({ entries: [decision()], agents: [agentOne] });
  const landing = Promise.withResolvers<void>();
  store.control.gate = landing.promise;
  const page = await openAgent(await mount(store.source), "Test agent");
  await type(box(page), "Call the plumber");
  await act(async () => { sendButton(page).click(); sendButton(page).click(); });
  await press(box(page), "Enter");
  expect(store.asks).toHaveLength(1);
  await act(async () => landing.resolve());
  expect(store.asks).toHaveLength(1);
});

test("a failed send keeps the words and says so; sending again repeats the same ask", async () => {
  const store = feed({ entries: [decision()], agents: [agentOne] });
  store.control.fail = true;
  const page = await openAgent(await mount(store.source), "Test agent");
  await type(box(page), "Renew the domain");
  await act(async () => sendButton(page).click());
  expect(box(page).value).toBe("Renew the domain");
  expect(page.textContent).toContain("Couldn't send");
  expect(lines(page).some((line) => line.includes("Renew the domain"))).toBe(false);
  store.control.fail = false;
  await act(async () => sendButton(page).click());
  expect(store.asks).toHaveLength(2);
  expect(store.asks[1]!.ask).toEqual(store.asks[0]!.ask);
  expect(box(page).value).toBe("");
  expect(lines(page).at(-1)).toContain("Sent to Test agent");
});

test("empty or blank words are not sendable", async () => {
  const store = feed({ entries: [decision()], agents: [agentOne] });
  const page = await openAgent(await mount(store.source), "Test agent");
  expect(sendButton(page).disabled).toBe(true);
  await type(box(page), "   \n  ");
  expect(sendButton(page).disabled).toBe(true);
  await press(box(page), "Enter");
  await act(async () => sendButton(page).click());
  expect(store.asks).toHaveLength(0);
});

test("a connected agent with no cards has a page to ask it from, and its ask shows there", async () => {
  const store = feed({ entries: [decision()], agents: [agentOne, quiet] });
  const host = await mount(store.source);
  const page = await openAgent(host, "Quiet agent");
  expect(page.querySelector('ol[aria-label="Everything in time order"]')).toBeNull();
  await type(box(page), "Say hello");
  await act(async () => sendButton(page).click());
  expect(store.asks.map(({ source, ask }) => [source.sourceId, ask.to])).toEqual([["agent-two", keyOf(quiet)]]);
  const shown = host.querySelector<HTMLElement>('section[aria-label="Conversation with Quiet agent"]')!;
  expect(lines(shown)).toHaveLength(1);
  expect(lines(shown)[0]).toContain("Sent to Quiet agent");
});

test("an ask to an agent with no cards makes its page even where the feed names no connections", async () => {
  const store = feed({ entries: [decision()], ownerAsks: [askOf(quiet, "Water the plants", "2026-10-28T13:00:00Z")] });
  const page = await openAgent(await mount(store.source), "Quiet agent");
  expect(lines(page)[0]).toContain("Water the plants");
  expect(box(page)).not.toBeNull();
});

test("a reader that does not know asks shows one harmlessly, as a plain update", async () => {
  // As a client from before asks would load it: the ask's card among the cards.
  const ask = askOf(agentOne, "Order more paper", "2026-10-28T13:00:00Z");
  const store = feed({ entries: [decision(), ask] });
  const host = await mount(store.source);
  expect(host.textContent).toContain("Order more paper");
  expect([...host.querySelectorAll('nav[aria-label="Feed sections"] button')].map((node) => node.textContent)).toContain("Needs you1");
});
