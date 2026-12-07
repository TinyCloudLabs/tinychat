import { afterEach, describe, expect, test } from "bun:test";
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { HomeFeedEntries } from "./HomeFeedEntries";
import { sameData, shareSnapshot } from "./snapshotSharing";
import type { FeedResponse, HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "./feedStoreTypes";

// Fix D (feed-perf-root-cause.md): a load that changes nothing must not re-render the Feed, and a load that changes a
// card must still show the change.
function card(cardId: string, title: string, revision = 1): HomeFeedEntry {
  return {
    source: { sourceId: "agent-one", agentDid: "did:key:sharing-test-agent", label: "Test agent",
      output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_testone" },
      responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_testone" } },
    state: { card: { cardId, revision, issuanceId: `i${revision}`, kind: "decision", needsResponse: true, title, body: "Body", urgency: 1, createdAt: "2026-10-28T12:00:00Z",
      choices: [{ id: "a", label: "Approve" }, { id: "b", label: "Hold" }], payload: { summary: `${title} summary`, nested: { list: [1, 2, { deep: true }] } } },
      response: null, acknowledgement: null, outcome: null },
    view: { sourceId: "agent-one", cardId, revision, issuanceId: `i${revision}` },
  };
}
const snapshot = (entries: HomeFeedEntry[], extra: Partial<HomeFeedSnapshot> = {}): HomeFeedSnapshot => ({ entries, settings: { defaultSelector: "both" }, ...extra });

describe("sameData", () => {
  test("compares JSON-like data deeply and anything else by identity", () => {
    expect(sameData({ a: [1, { b: "x" }] }, { a: [1, { b: "x" }] })).toBe(true);
    expect(sameData({ a: 1, gone: undefined }, { a: 1 })).toBe(true);
    expect(sameData({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(sameData({ a: 1 }, { a: 1, b: null })).toBe(false);
    expect(sameData([1], { 0: 1 })).toBe(false);
    expect(sameData(new Map([["a", 1]]), new Map([["a", 1]]))).toBe(false);
    expect(sameData(new Date(0), new Date(0))).toBe(false);
    const shared = new Map();
    expect(sameData({ m: shared }, { m: shared })).toBe(true);
    expect(sameData(Number.NaN, Number.NaN)).toBe(true);
  });
});

describe("sameData key counting", () => {
  test("undefined keys count as missing on either side, and only own keys count", () => {
    expect(sameData({ a: 1, b: undefined }, { a: 1, c: 2 })).toBe(false);
    expect(sameData({ a: 1, c: 2 }, { a: 1, b: undefined })).toBe(false);
    expect(sameData({ a: 1 }, { a: 1, b: undefined, c: undefined })).toBe(true);
    expect(sameData({ a: undefined }, {})).toBe(true);
    expect(sameData({}, { a: 0 })).toBe(false);
    const withNullProto = Object.assign(Object.create(null) as Record<string, unknown>, { a: [1] });
    expect(sameData(withNullProto, { a: [1] })).toBe(true);
    expect(sameData({ a: 1 }, [1])).toBe(false);
    expect(sameData("1", 1)).toBe(false);
  });
});

describe("shareSnapshot", () => {
  test("an unchanged load gives back the previous snapshot itself", () => {
    const previous = snapshot([card("c1", "One"), card("c2", "Two")], { historicalEntries: [card("c1", "One", 0)], sitrep: { answers: [], states: [] } as never });
    expect(shareSnapshot(previous, structuredClone(previous))).toBe(previous);
    expect(shareSnapshot(null, previous)).toBe(previous);
  });

  test("a changed card is new; every other card keeps its previous object", () => {
    const previous = snapshot([card("c1", "One"), card("c2", "Two"), card("c3", "Three")]);
    const next = structuredClone(previous);
    next.entries[1]!.state.card.title = "Two, revised";
    const shared = shareSnapshot(previous, next);
    expect(shared).not.toBe(previous);
    expect(shared.entries[0]).toBe(previous.entries[0]);
    expect(shared.entries[1]).toBe(next.entries[1]);
    expect(shared.entries[1]!.state.card.title).toBe("Two, revised");
    expect(shared.entries[2]).toBe(previous.entries[2]);
    expect(shared.settings).toBe(previous.settings);
  });

  test("reordered, added and removed cards are found by issuance", () => {
    const previous = snapshot([card("c1", "One"), card("c2", "Two")]);
    const next = snapshot([structuredClone(previous.entries[1]!), card("c3", "Three"), structuredClone(previous.entries[0]!)]);
    const shared = shareSnapshot(previous, next);
    expect(shared.entries.map((entry) => entry.state.card.cardId)).toEqual(["c2", "c3", "c1"]);
    expect(shared.entries[0]).toBe(previous.entries[1]);
    expect(shared.entries[2]).toBe(previous.entries[0]);
    expect(shareSnapshot(previous, snapshot([structuredClone(previous.entries[0]!)])).entries).toHaveLength(1);
  });

  test("a new response, a changed error or owner data, or a dropped optional field is a change", () => {
    const previous = snapshot([card("c1", "One")], { historicalEntries: [] });
    const answered = structuredClone(previous);
    answered.entries[0]!.state.response = { responseId: "r1", kind: "answer", choiceId: "a", sequence: 1 } as FeedResponse;
    expect(shareSnapshot(previous, answered)).not.toBe(previous);
    expect(shareSnapshot(previous, { ...structuredClone(previous), connectionError: "offline" })).not.toBe(previous);
    expect(shareSnapshot(previous, { ...structuredClone(previous), sitrep: { answers: [], states: [] } as never })).not.toBe(previous);
    const dropped = structuredClone(previous); delete dropped.historicalEntries;
    const shared = shareSnapshot(previous, dropped);
    expect(shared).not.toBe(previous);
    expect("historicalEntries" in shared).toBe(false);
  });
});

let restore: (() => void) | undefined;
const roots = new Set<Root>();
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  restore?.(); restore = undefined;
});

function liveSource(initial: HomeFeedSnapshot) {
  let current = initial;
  let notify = () => {};
  let loads = 0;
  const source: HomeFeedSource = {
    // As the real store does: every load hands back fresh objects.
    async load() { loads += 1; return structuredClone(current); },
    async saveResponse() { throw new Error("not used"); },
    async markSeen() {}, async snooze() {}, async setDefaultSelector() {},
    subscribe(listener) { notify = listener; return () => { notify = () => {}; }; },
  };
  return { source, set(next: HomeFeedSnapshot) { current = next; }, sync: () => act(async () => { notify(); await Promise.resolve(); }), loads: () => loads };
}

test("a sync that changes nothing does not re-render the Feed; a revised card and a new answer still show", async () => {
  restore ??= installDom();
  const live = liveSource(snapshot([card("c1", "Merge the docs fix?"), card("c2", "Rename the test?")]));
  let commits = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<Profiler id="feed" onRender={() => { commits += 1; }}><MemoryRouter><HomeFeedEntries source={live.source} /></MemoryRouter></Profiler>));
  await act(async () => {});
  await act(async () => {});
  expect(host.textContent).toContain("Merge the docs fix?");

  const before = commits;
  const loadsBefore = live.loads();
  await live.sync();
  await act(async () => {});
  expect(live.loads()).toBe(loadsBefore + 1);
  expect(commits).toBe(before);

  const revised = structuredClone(snapshot([card("c1", "Merge the docs fix today?", 2), card("c2", "Rename the test?")]));
  live.set(revised);
  await live.sync();
  await act(async () => {});
  expect(commits).toBeGreaterThan(before);
  expect(host.textContent).toContain("Merge the docs fix today?");

  const answered = structuredClone(revised);
  answered.entries[1]!.state.response = { responseId: "r1", cardId: "c2", revision: 1, issuanceId: "i1", kind: "answer", choiceId: "b", createdAt: "2026-10-28T12:05:00Z", sequence: 1 } as FeedResponse;
  live.set(answered);
  const beforeAnswer = commits;
  await live.sync();
  await act(async () => {});
  expect(commits).toBeGreaterThan(beforeAnswer);
});
