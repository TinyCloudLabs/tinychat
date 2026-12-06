// TC-2766 Phase 1: held Feed answers flush on "ready" AND on `online` (Soren C6), and the post page's newest
// revision is found in one pass over the feed (Fix E), not by comparing every card with every other.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { HomeFeedEntries, newestByLineage } from "./HomeFeedEntries";
import type { HeldAnswerOutcome, HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "./feedStoreTypes";

let restore: (() => void) | undefined;
const roots = new Set<Root>();
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  restore?.(); restore = undefined;
});

function card(cardId: string, revision = 1, lineage = cardId): HomeFeedEntry & { lineage: string } {
  return {
    lineage,
    source: { sourceId: "agent-one", agentDid: "did:key:isolated-test-agent", label: "Test agent",
      output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_testone" },
      responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_testone" } },
    state: { card: { cardId, revision, issuanceId: "i1", kind: "progress", needsResponse: true, title: `Card ${cardId}`, body: "Body", urgency: 1, createdAt: "2026-10-28T12:00:00Z" },
      response: null, acknowledgement: null, outcome: null },
    view: { sourceId: "agent-one", cardId, revision, issuanceId: "i1" },
  };
}
const snapshot = (entries: HomeFeedEntry[]): HomeFeedSnapshot => ({ entries, settings: { defaultSelector: "both" } });

async function mount(source: HomeFeedSource) {
  restore ??= installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<MemoryRouter><HomeFeedEntries source={source} /></MemoryRouter>));
  await act(async () => {});
  return { host, root };
}

function source(flush: () => Promise<HeldAnswerOutcome[]>, load: () => Promise<HomeFeedSnapshot> = async () => snapshot([card("c1")])): HomeFeedSource {
  return {
    load,
    cached: async () => null,
    async saveResponse() { throw new Error("not used"); },
    async markSeen() {},
    async snooze() {},
    async setDefaultSelector() {},
    subscribe() { return () => {}; },
    flushHeldAnswers: flush,
  };
}

const goOnline = async () => { await act(async () => { window.dispatchEvent(new Event("online")); }); await act(async () => {}); };

test("held answers flush once the feed is ready, and again when the device comes back online", async () => {
  let flushes = 0;
  await mount(source(async () => { flushes += 1; return []; }));
  expect(flushes).toBe(1);
  await goOnline();
  expect(flushes).toBe(2);
});

test("an answer held while offline is sent on the online event, with its outcome shown", async () => {
  let flushes = 0;
  const { host } = await mount(source(async () => {
    flushes += 1;
    // Offline: the first flush fails and the answer stays held.
    if (flushes === 1) throw new Error("offline");
    return [{ sourceId: "agent-one", cardId: "lost", outcome: "disconnected", text: "Ship it" }];
  }));
  expect(host.textContent).not.toContain("Ship it");
  await goOnline();
  expect(flushes).toBe(2);
  expect(host.textContent).toContain("Ship it");
});

test("an online event during a flush never starts a second flush beside it", async () => {
  let flushes = 0;
  let running = 0;
  let overlapped = false;
  let release!: () => void;
  await mount(source(() => {
    flushes += 1;
    running += 1;
    if (running > 1) overlapped = true;
    return new Promise<HeldAnswerOutcome[]>((resolve) => { release = () => { running -= 1; resolve([]); }; });
  }));
  expect(flushes).toBe(1);
  await goOnline();
  await goOnline();
  // Still the first flush: the online events wait for it.
  expect(flushes).toBe(1);
  await act(async () => { release(); });
  await act(async () => {});
  // One more flush after it covers every online event that arrived meanwhile.
  expect(flushes).toBe(2);
  await act(async () => { release(); });
  expect(overlapped).toBe(false);
});

test("before any load has registered the agents, coming online does not flush", async () => {
  let flushes = 0;
  await mount(source(async () => { flushes += 1; return []; }, () => new Promise<HomeFeedSnapshot>(() => {})));
  await goOnline();
  expect(flushes).toBe(0);
});

test("after unmount, an online event flushes nothing", async () => {
  let flushes = 0;
  const { root } = await mount(source(async () => { flushes += 1; return []; }));
  await act(async () => root.unmount());
  roots.clear();
  await goOnline();
  expect(flushes).toBe(1);
});

test("newestByLineage keeps each lineage's newest revision, first of equals, in one pass", () => {
  const a1 = card("a", 1);
  const a3 = card("a", 3);
  const a2 = card("a", 2);
  const b1 = card("b", 1);
  const b1Again = card("b", 1);
  const reply = card("c", 4, "a");
  const entries = [a1, a3, b1, a2, b1Again, reply];
  let calls = 0;
  const lineage = (entry: HomeFeedEntry) => { calls += 1; return (entry as HomeFeedEntry & { lineage: string }).lineage; };
  const newest = newestByLineage(entries, lineage);
  expect(newest.get("a")).toBe(reply);
  expect(newest.get("b")).toBe(b1);
  expect(newest.size).toBe(2);
  // Linear: one lineage read per card, not one per pair of cards.
  expect(calls).toBe(entries.length);
});

test("newestByLineage stays linear on a large feed", () => {
  const entries = Array.from({ length: 2_000 }, (_, index) => card(`card-${index % 500}`, Math.floor(index / 500) + 1));
  let calls = 0;
  const newest = newestByLineage(entries, (entry) => { calls += 1; return entry.state.card.cardId; });
  expect(calls).toBe(2_000);
  expect(newest.size).toBe(500);
  expect(newest.get("card-7")?.state.card.revision).toBe(4);
});
