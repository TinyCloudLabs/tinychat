import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { HomeFeedEntries } from "./HomeFeedEntries";
import { HISTORY_PAGE_SIZE, historyWindow } from "./historyWindow";
import type { FeedCardLink } from "./feedCardLink";
import type { FeedResponse, HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";

describe("historyWindow", () => {
  const rows = Array.from({ length: 60 }, (_, index) => index);
  test("mounts the first page and counts the rest", () => {
    const window = historyWindow(rows, HISTORY_PAGE_SIZE);
    expect(window.shown).toEqual(rows.slice(0, HISTORY_PAGE_SIZE));
    expect(window.hidden).toBe(60 - HISTORY_PAGE_SIZE);
  });
  test("a pinned row past the page is mounted with every row above it", () => {
    const window = historyWindow(rows, HISTORY_PAGE_SIZE, (row) => row === 41);
    expect(window.shown).toHaveLength(42);
    expect(window.hidden).toBe(18);
  });
  test("a short list is returned as is", () => {
    const short = rows.slice(0, 3);
    expect(historyWindow(short, HISTORY_PAGE_SIZE).shown).toBe(short);
    expect(historyWindow(short, HISTORY_PAGE_SIZE).hidden).toBe(0);
  });
});

function done(index: number): HomeFeedEntry {
  const cardId = `done-${String(index).padStart(3, "0")}`;
  const issuanceId = `issuance-${cardId}`;
  return {
    source: {
      sourceId: "agent-one", agentDid: "did:key:isolated-test-agent", label: "Avery",
      output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_testone" },
      responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_testone" },
    },
    state: {
      card: { cardId, revision: 1, issuanceId, kind: "info", needsResponse: false, title: `Done ${index}`, body: "", urgency: 1,
        createdAt: new Date(Date.parse("2026-10-28T12:00:00Z") - index * 60_000).toISOString(), payload: { summary: `Done ${index} post` } },
      response: { responseId: `response-${cardId}`, cardId, revision: 1, issuanceId, kind: "answer", choiceId: "proceed", createdAt: "2026-10-28T12:30:00Z", sequence: 1 } as FeedResponse,
      acknowledgement: null, outcome: null,
    },
    view: { sourceId: "agent-one", cardId, revision: 1, issuanceId },
  };
}

let restore: (() => void) | undefined;
const roots = new Set<Root>();
class QuietObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  MotionGlobalConfig.skipAnimations = false;
  restore?.(); restore = undefined;
});

function source(entries: HomeFeedEntry[]): HomeFeedSource {
  // Cards that are done live in the node's history, as on a long-lived account.
  const snapshot = { entries: [], historicalEntries: entries, settings: { defaultSelector: "both" as const } };
  return {
    load: async () => structuredClone(snapshot),
    async saveResponse() { throw new Error("unused"); },
    async markSeen() {}, async snooze() {}, async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };
}

async function mount(feed: HomeFeedSource, linked?: FeedCardLink): Promise<HTMLElement> {
  restore ??= installDom();
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = QuietObserver;
  MotionGlobalConfig.skipAnimations = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<MemoryRouter><HomeFeedEntries source={feed} {...(linked ? { linked } : {})} /></MemoryRouter>));
  await act(async () => {});
  await act(async () => {});
  return host;
}

const history = (host: HTMLElement) => host.querySelector<HTMLElement>('section[aria-label="History"]')!;
const historyToggle = (host: HTMLElement) => history(host).querySelector<HTMLButtonElement>("button[data-history-toggle]");
const historyRows = (host: HTMLElement) => history(host).querySelectorAll("li[data-card-key]");
const more = (host: HTMLElement) => history(host).querySelector<HTMLButtonElement>("button[data-history-more]");

test("History starts collapsed by default with its total count and End of feed cue, expands on click, and Show more mounts older pages", async () => {
  const host = await mount(source(Array.from({ length: 60 }, (_, index) => done(index))));
  expect(host.querySelector('[data-feed-end]')?.textContent).toContain("End of feed");
  expect(history(host).querySelector("h2")?.textContent).toContain("60");
  expect(historyToggle(host)?.getAttribute("aria-expanded")).toBe("false");
  expect(historyRows(host)).toHaveLength(0);
  await act(async () => historyToggle(host)!.click());
  expect(historyToggle(host)?.getAttribute("aria-expanded")).toBe("true");
  expect(historyRows(host)).toHaveLength(HISTORY_PAGE_SIZE);
  expect(host.textContent).toContain("Done 0 post");
  expect(host.textContent).not.toContain("Done 59 post");
  expect(more(host)?.textContent).toBe(`Show ${HISTORY_PAGE_SIZE} more`);
  await act(async () => more(host)!.click());
  expect(historyRows(host)).toHaveLength(HISTORY_PAGE_SIZE * 2);
  await act(async () => more(host)!.click());
  expect(historyRows(host)).toHaveLength(60);
  expect(more(host)).toBeNull();
  expect(host.textContent).toContain("Done 59 post");
});

test("a linked History card past the first page auto-expands History, is mounted, and is opened", async () => {
  const host = await mount(source(Array.from({ length: 60 }, (_, index) => done(index))), { cardId: "done-050", visit: "visit-1" } as FeedCardLink);
  expect(historyToggle(host)?.getAttribute("aria-expanded")).toBe("true");
  const row = history(host).querySelector<HTMLElement>('li[data-card-key*="done-050"]');
  expect(row).not.toBeNull();
  expect(historyRows(host).length).toBeGreaterThanOrEqual(51);
});
