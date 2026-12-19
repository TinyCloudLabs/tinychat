import { afterEach, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";
import { HomeFeedEntries } from "./HomeFeedEntries";
import type { FeedResponse, HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";

/**
 * Draft first: the draft a card asks about leads the card, rendered by the Feed's own Markdown reader (no HTML), with
 * Approve / Edit / Skip right under it and the card's summary after them. Edit opens the draft in the inline editor and
 * the edited words go back with the choice.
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

function store(entries: HomeFeedEntry[]) {
  const stored = structuredClone(entries);
  const writes: FeedResponse[] = [];
  const failing = new Set<string>();
  const source: HomeFeedSource = {
    load: async () => structuredClone({ entries: stored, historicalEntries: [], settings: { defaultSelector: "needs-action" as const } }),
    async saveResponse(target, response) {
      if (failing.has(target.state.card.cardId)) throw new Error("offline");
      const saved = { ...response, sequence: writes.length + 1 } as FeedResponse;
      writes.push(saved);
      stored.find((candidate) => candidate.state.card.cardId === target.state.card.cardId)!.state.response = saved;
      return saved;
    },
    async markSeen() {}, async snooze() {}, async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };
  return { source, writes, failing };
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

const rowOf = (host: HTMLElement, cardId: string) => [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].find((row) => row.dataset.cardKey?.includes(cardId));
const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === text || node.getAttribute("aria-label") === text);
async function openCard(host: HTMLElement, cardId: string) {
  await act(async () => rowOf(host, cardId)!.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
}
function option(row: HTMLElement, label: string) {
  const fieldset = [...row.querySelectorAll("fieldset")].find((node) => node.querySelector("legend")?.textContent === "Choose an option");
  return [...(fieldset?.querySelectorAll<HTMLButtonElement>("button[aria-pressed]") ?? [])].find((candidate) => candidate.textContent?.includes(label));
}
async function type(field: HTMLTextAreaElement, value: string) {
  await act(async () => {
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const choices: Choice[] = [{ id: "approve", label: "Approve" }, { id: "edit", label: "Edit", edit: {} }, { id: "skip", label: "Skip" }];
const draft = { kind: "post", title: "Router update", markdown: "Shipped **sync** today. <script>alert(1)</script> [docs](https://docs.tinycloud.xyz) [bad](javascript:alert(1))", maxLength: 200 };

async function openDraftCard() {
  const feed = store([entry("router", "Post this to Router?", { type: "publish", draft }, choices)]);
  const host = await mount(feed.source);
  await openCard(host, "router");
  // The draft's reader loads on demand.
  for (let index = 0; index < 5 && !rowOf(host, "router")!.querySelector("[data-card-draft]"); index++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return { feed, host, row: rowOf(host, "router")! };
}

test("the point and summary lead a draft card, the draft sits in the middle, and options sit at the bottom", async () => {
  const { row } = await openDraftCard();
  const title = [...row.querySelectorAll("h2")].find((node) => node.textContent === "Post this to Router?")!;
  const summary = row.querySelector<HTMLElement>("[data-card-post]")!;
  const block = row.querySelector<HTMLElement>("[data-card-draft]")!;
  expect(block).not.toBeNull();
  expect(block.getAttribute("aria-label")).toBe("Draft post: Router update");
  const options = [...row.querySelectorAll("fieldset")].find((node) => node.querySelector("legend")?.textContent === "Choose an option")!;
  const follows = (a: Node, b: Node) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  expect(follows(title, summary)).toBe(true);
  expect(follows(summary, block)).toBe(true);
  expect(follows(block, options)).toBe(true);
  expect([...options.querySelectorAll("button[aria-pressed]")].map((node) => node.textContent?.split("Edit before")[0]).slice(0, 3)).toEqual(["Approve", "Edit", "Skip"]);
});

test("the draft's Markdown is rendered safely: no HTML, and only safe links", async () => {
  const { row } = await openDraftCard();
  const block = row.querySelector<HTMLElement>("[data-card-draft]")!;
  expect(block.querySelector("strong")?.textContent).toBe("sync");
  expect(block.querySelector("script")).toBeNull();
  expect(block.textContent).toContain("<script>alert(1)</script>");
  expect(block.querySelector('a[href^="https://docs.tinycloud.xyz"]')).not.toBeNull();
  expect(block.querySelector('a[href^="javascript:"]')).toBeNull();
});

test("Edit opens the draft in the editor, keeps to the draft's limit, and sends the edited words", async () => {
  const { feed, row } = await openDraftCard();
  await act(async () => option(row, "Edit")!.click());
  const field = row.querySelector<HTMLTextAreaElement>("textarea")!;
  expect(field.value).toBe(draft.markdown);
  await type(field, "x".repeat(201));
  expect(button(row, "Send")?.disabled).toBe(true);
  await type(field, "Shipped sync today.");
  await act(async () => button(row, "Send")!.click());
  await clock!.advance(6000);
  await act(async () => {});
  expect(feed.writes).toHaveLength(1);
  expect(feed.writes[0]).toMatchObject({ choiceId: "edit", text: "Shipped sync today." });
});

test("a card without a draft is unchanged", async () => {
  const feed = store([entry("plain", "Plain question?", { type: "review" })]);
  const host = await mount(feed.source);
  await openCard(host, "plain");
  expect(rowOf(host, "plain")!.querySelector("[data-card-draft]")).toBeNull();
});
