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
 * The Decide view: only decisions, in one fixed order (overdue, due within 24 hours, priority, longest waiting), above
 * Updates, with "N decisions" and a "How this is sorted" note. Expired and resolved cards are left out.
 */
type Choice = { id: string; label: string; edit?: Record<string, unknown> };
function entry(cardId: string, title: string, payload: Record<string, unknown> = {}, choices: Choice[] = [{ id: "approve", label: "Approve" }, { id: "hold", label: "Hold" }], urgency = 1, createdAt = "2026-12-03T10:00:00Z", needs = true): HomeFeedEntry {
  return {
    source: {
      sourceId: "agent-one", agentDid: "did:key:lifecycle-test-agent", label: "Avery",
      output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_testone" },
      responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_testone" },
    },
    state: {
      card: { cardId, revision: 1, issuanceId: `issuance-${cardId}`, kind: needs ? "decision" : "update", needsResponse: needs, title, body: "", urgency, createdAt, ...(needs ? { choices } : {}), payload: { summary: `${title} summary`, ...payload } },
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
  window.localStorage.removeItem("tinychat:feed-decide:v1");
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

const needsSection = (host: HTMLElement) => host.querySelector<HTMLElement>('section[data-stream="needs"]');
const titlesIn = (section: HTMLElement | null) => [...(section?.querySelectorAll<HTMLElement>("li[data-card-key]") ?? [])].map((row) => JSON.parse(row.dataset.cardKey!)[1] as string);
const decideButton = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('button[aria-pressed][aria-label^="Decide view"]')!;

function feed() {
  return store([
    entry("p0-new", "P0, posted today", { priority: 0 }, undefined, 1, "2026-12-03T11:00:00Z"),
    entry("p3-old", "P3, waiting longest", { priority: 3 }, undefined, 1, "2026-11-28T09:00:00Z"),
    entry("p3-new", "P3, newer", { priority: 3 }, undefined, 1, "2026-12-02T09:00:00Z"),
    entry("due-soon", "Due in 3 hours", { priority: 4, deadline: "2026-12-03T15:00:00Z" }),
    entry("overdue", "Overdue since yesterday", { priority: 5, deadline: "2026-12-02T12:00:00Z" }),
    entry("expired", "Expired question", { priority: 0, expiresAt: "2026-12-03T11:00:00Z" }),
    entry("resolved", "Resolved by its agent", { priority: 0, resolution: { state: "resolved", reason: "Merged" } }),
    entry("news", "Release notes are out", {}, [], 0, "2026-12-03T09:00:00Z", false),
  ]);
}

test("Decide lists only decisions, overdue and due-soon first, then priority, then longest waiting", async () => {
  const host = await mount(feed().source);
  expect(decideButton(host).getAttribute("aria-pressed")).toBe("false");
  await act(async () => decideButton(host).click());
  expect(decideButton(host).getAttribute("aria-pressed")).toBe("true");
  const needs = needsSection(host)!;
  expect(needs.getAttribute("aria-label")).toBe("Decide");
  expect(titlesIn(needs)).toEqual(["overdue", "due-soon", "p0-new", "p3-old", "p3-new"]);
  expect(needs.querySelector("h2")?.textContent).toBe("Decide5 decisions");
  // Updates stay, below; Pending and History step aside.
  expect(titlesIn(host.querySelector('section[data-stream="updates"]'))).toEqual(["news"]);
  expect(host.querySelector('section[data-stream="history"]')).toBeNull();
});

test("the order is explained in plain words", async () => {
  const host = await mount(feed().source);
  await act(async () => decideButton(host).click());
  const note = needsSection(host)!.querySelector("details")!;
  expect(note.querySelector("summary")?.textContent).toBe("How this is sorted");
  expect(note.textContent).toContain("Overdue first, then anything due within 24 hours");
  expect(note.textContent).toContain("Then by priority, P0 first.");
  expect(note.textContent).toContain("Then the card that has waited longest.");
  expect(note.textContent).toContain("Expired and resolved cards are left out.");
});

test("Decide stays on for this device and turns off with the same button", async () => {
  const host = await mount(feed().source);
  await act(async () => decideButton(host).click());
  expect(window.localStorage.getItem("tinychat:feed-decide:v1")).toBe("1");
  await act(async () => decideButton(host).click());
  expect(window.localStorage.getItem("tinychat:feed-decide:v1")).toBeNull();
  expect(needsSection(host)!.getAttribute("aria-label")).toBe("Needs you");
});

test("with nothing to decide the section says so and Updates remain", async () => {
  const host = await mount(store([entry("news", "Release notes are out", {}, [], 0, "2026-12-03T09:00:00Z", false)]).source);
  await act(async () => decideButton(host).click());
  expect(host.textContent).toContain("Release notes are out");
});

test("the Decide button keeps one name and says on or off with aria-pressed; the count left is announced politely", async () => {
  const host = await mount(feed().source);
  const name = decideButton(host).getAttribute("aria-label");
  expect(name).toBe("Decide view: only decisions, next one first");
  await act(async () => decideButton(host).click());
  expect(decideButton(host).getAttribute("aria-label")).toBe(name);
  expect(decideButton(host).getAttribute("aria-pressed")).toBe("true");
  const needs = needsSection(host)!;
  const live = needs.querySelector('[role="status"][aria-live="polite"]');
  expect(live?.textContent).toBe("5 decisions left");
  expect(needs.textContent).toContain("Pending and History are hidden while Decide is on.");
});

test("with Approve several beside it, the Decide heading wraps clear of the button instead of running under it", async () => {
  const batch = { type: "review", priority: 3, batch: { eligible: true, choiceId: "approve" } };
  const host = await mount(store([entry("one", "First", batch), entry("two", "Second", batch)]).source);
  await act(async () => decideButton(host).click());
  const heading = needsSection(host)!.querySelector("h2")!;
  expect(heading.className).toContain("flex-wrap");
  expect(heading.className).toContain("!pr-[10.5rem]");
});
