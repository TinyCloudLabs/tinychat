import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";
import { HomeFeedEntries } from "./HomeFeedEntries";
import { compareNeedsKeys, DEFAULT_FEED_SORT, FEED_SORT_KEY, readFeedSort, saveFeedSort } from "./feedSort";
import { digitShortcut, hasDisallowedModifier, isEditableTarget } from "./feedKeyboard";
import type { FeedOwnerAction, FeedResponse, HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";

function makeEntry(
  cardId: string,
  title: string,
  opts: {
    post?: string;
    kind?: "ask" | "update";
    needs?: boolean;
    priority?: number;
    deadline?: string;
    urgency?: number;
    createdAt?: string;
    recommend?: string;
    choices?: { id: string; label: string }[];
  } = {},
): HomeFeedEntry {
  const isUpdate = opts.kind === "update";
  const choices = isUpdate
    ? undefined
    : (opts.choices ?? [{ id: "proceed", label: "Proceed" }, { id: "hold", label: "Hold" }]);
  return {
    source: {
      sourceId: "agent-one",
      agentDid: "did:key:isolated-test-agent",
      label: "Avery",
      output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_testone" },
      responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_testone" },
    },
    state: {
      card: {
        cardId,
        revision: 1,
        issuanceId: `issuance-${cardId}-1`,
        kind: opts.kind ?? "ask",
        needsResponse: opts.needs ?? !isUpdate,
        title,
        body: "",
        urgency: opts.urgency ?? 1,
        createdAt: opts.createdAt ?? "2026-10-28T12:00:00Z",
        choices,
        payload: {
          summary: opts.post ?? title,
          ...(opts.priority !== undefined ? { priority: opts.priority } : {}),
          ...(opts.deadline ? { deadline: opts.deadline } : {}),
          ...(opts.recommend ? { recommend: opts.recommend } : {}),
        },
      },
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: { sourceId: "agent-one", cardId, revision: 1, issuanceId: `issuance-${cardId}-1` },
  };
}

let restore: (() => void) | undefined;
let clock: FakeClock | undefined;
const roots = new Set<Root>();
const originalFetch = globalThis.fetch;

class QuietObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
}

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  globalThis.fetch = originalFetch;
  delete (globalThis as { matchMedia?: unknown }).matchMedia;
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  MotionGlobalConfig.skipAnimations = false;
  clock?.restore();
  clock = undefined;
  restore?.();
  restore = undefined;
  setSystemTime();
});

function createStore(entries: HomeFeedEntry[]) {
  const stored = structuredClone(entries);
  const writes: FeedResponse[] = [];
  const actions: { cardId: string; action: FeedOwnerAction }[] = [];
  const source: HomeFeedSource = {
    load: async () => structuredClone({
      entries: stored,
      historicalEntries: [],
      settings: { defaultSelector: "needs-action" as const },
    }),
    async saveResponse(target, response) {
      const saved = { ...response, sequence: writes.length + 1 } as FeedResponse;
      writes.push(saved);
      stored.find((candidate) => candidate.state.card.cardId === target.state.card.cardId)!.state.response = saved;
      return saved;
    },
    async sendOwnerAction(target, action) {
      actions.push({ cardId: target.state.card.cardId, action });
      const saved: FeedResponse = {
        sourceId: target.source.sourceId,
        cardId: target.state.card.cardId,
        revision: target.state.card.revision,
        issuanceId: target.state.card.issuanceId,
        responseId: `act-${actions.length}`,
        sequence: writes.length + actions.length,
        kind: "owner-action",
        ownerAction: action,
        createdAt: new Date().toISOString(),
      };
      const row = stored.find((candidate) => candidate.state.card.cardId === target.state.card.cardId)!;
      row.responses = [...(row.responses ?? []), saved];
      return saved;
    },
    async markSeen() {},
    async snooze() {},
    async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };
  return { source, writes, actions };
}

async function mountFeed(source: HomeFeedSource, width = 1280): Promise<HTMLElement> {
  restore ??= installDom();
  clock ??= installFakeClock();
  window.innerWidth = width;
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
  globalThis.matchMedia = window.matchMedia.bind(window);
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

const rowsOf = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].filter((row) => !row.hidden);
const dialogs = () => [...document.querySelectorAll<HTMLElement>("[role=dialog]")].filter((node) => !node.closest("[inert]"));
const keydown = (target: EventTarget, key: string, init: KeyboardEventInit = {}) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));

describe("feedSort helpers", () => {
  test("sorts Needs you by priority ASC, soonest deadline, urgency DESC, then createdAt ASC", () => {
    const items = [
      { id: "unset-late", priority: undefined, deadline: "2026-10-29T12:00:00Z", urgency: 5, createdAt: "2026-10-28T08:00:00Z", tieBreak: "a" },
      { id: "p1-later", priority: 1, deadline: "2026-10-30T12:00:00Z", urgency: 3, createdAt: "2026-10-28T09:00:00Z", tieBreak: "b" },
      { id: "p1-soon", priority: 1, deadline: "2026-10-28T13:00:00Z", urgency: 1, createdAt: "2026-10-28T10:00:00Z", tieBreak: "c" },
      { id: "p0-high-urg", priority: 0, deadline: "2026-10-29T12:00:00Z", urgency: 4, createdAt: "2026-10-28T11:00:00Z", tieBreak: "d" },
      { id: "p0-low-urg", priority: 0, deadline: "2026-10-29T12:00:00Z", urgency: 1, createdAt: "2026-10-28T07:00:00Z", tieBreak: "e" },
    ];
    const sorted = [...items].sort(compareNeedsKeys).map((item) => item.id);
    expect(sorted).toEqual(["p0-high-urg", "p0-low-urg", "p1-soon", "p1-later", "unset-late"]);
  });

  test("persists sortBy in localStorage and falls back safely on invalid values", () => {
    restore = installDom();
    expect(readFeedSort()).toBe(DEFAULT_FEED_SORT);
    saveFeedSort("due");
    expect(window.localStorage.getItem(FEED_SORT_KEY)).toBe("due");
    expect(readFeedSort()).toBe("due");
    window.localStorage.setItem(FEED_SORT_KEY, "invalid-sort");
    expect(readFeedSort()).toBe(DEFAULT_FEED_SORT);
  });
});

describe("feedKeyboard helpers", () => {
  test("parses 1-4 and Shift+1..4 via event.code and shifted symbols", () => {
    expect(digitShortcut({ key: "1", code: "Digit1", shiftKey: false })).toEqual({ index: 0, immediate: false });
    expect(digitShortcut({ key: "!", code: "Digit1", shiftKey: true })).toEqual({ index: 0, immediate: true });
    expect(digitShortcut({ key: "$", code: "", shiftKey: true })).toEqual({ index: 3, immediate: true });
    expect(digitShortcut({ key: "5", code: "Digit5", shiftKey: false })).toBeNull();
    expect(hasDisallowedModifier({ ctrlKey: true, metaKey: false, altKey: false })).toBe(true);
    expect(hasDisallowedModifier({ ctrlKey: false, metaKey: false, altKey: false })).toBe(false);
  });

  test("detects editable targets", () => {
    restore = installDom();
    const input = document.createElement("input");
    const div = document.createElement("div");
    expect(isEditableTarget(input)).toBe(true);
    expect(isEditableTarget(div)).toBe(false);
  });
});

describe("Feed fast decision queue", () => {
  test("a broken edit is explained without an action or a shortcut and other choices keep their numbers", async () => {
    const entry = makeEntry("draft", "Ready to post?", {
      choices: [{ id: "edit", label: "Request edits" }, { id: "hold", label: "Hold" }],
      recommend: "edit",
    });
    entry.state.card.payload = { ...entry.state.card.payload, edit: { choiceId: "edit", maxLength: 0 } };
    const feed = createStore([entry]);
    const host = await mountFeed(feed.source);
    const row = rowsOf(host)[0]!;
    expect(row.querySelector("[data-suggested-preview]")).toBeNull();
    await act(async () => row.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    await clock!.advance(50);

    const options = dialogs()[0]!.querySelector("fieldset")!;
    expect(options.textContent).toContain("Request edits · Editing unavailable");
    expect([...options.querySelectorAll("button")].some(button => button.textContent?.includes("Request edits"))).toBe(false);
    expect(options.querySelector('[aria-keyshortcuts="1"]')).toBeNull();
    expect(options.querySelector('[aria-keyshortcuts="2"]')?.textContent).toBe("Hold");
    const invalid = new KeyboardEvent("keydown", { key: "!", code: "Digit1", shiftKey: true, cancelable: true });
    await act(async () => { window.dispatchEvent(invalid); });
    expect(invalid.defaultPrevented).toBe(false);
    expect(feed.writes).toEqual([]);
    await act(async () => { keydown(window, "@", { code: "Digit2", shiftKey: true }); });
    await clock!.advance(50);
    expect(feed.writes).toHaveLength(1);
    expect(feed.writes[0]?.choiceId).toBe("hold");
  });

  test("auto-advances to the next Needs you card on DesktopCard with a non-blocking Send now / Undo pill", async () => {
    const feed = createStore([
      makeEntry("alpha", "Ship alpha?", { priority: 0, recommend: "proceed" }),
      makeEntry("bravo", "Ship bravo?", { priority: 1, recommend: "hold" }),
    ]);
    const host = await mountFeed(feed.source);

    // Open first card on desktop
    await act(async () => rowsOf(host)[0]!.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    await clock!.advance(50);
    expect(dialogs()).toHaveLength(1);
    expect(dialogs()[0]!.getAttribute("aria-label")).toBe("Ship alpha?");

    // "Next decision" toggle defaults ON when >1 Needs you card remains
    const toggle = dialogs()[0]!.querySelector<HTMLButtonElement>('button[role="switch"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.textContent).toContain("Next decision");

    // Pick Proceed on alpha -> immediately advances to bravo while alpha counts down in SendPills
    const proceed = [...dialogs()[0]!.querySelectorAll<HTMLButtonElement>("fieldset button[aria-pressed]")].find((b) => b.textContent?.includes("Proceed"))!;
    await act(async () => proceed.click());
    await clock!.advance(50);

    expect(dialogs()).toHaveLength(1);
    expect(dialogs()[0]!.getAttribute("aria-label")).toBe("Ship bravo?");
    expect(feed.writes).toHaveLength(0);

    const sendNow = document.querySelector<HTMLButtonElement>("[data-send-pills] [data-send-now]")!;
    expect(sendNow).not.toBeNull();
    expect(sendNow.textContent).toBe("Send now");

    // Clicking Send now flushes alpha immediately without waiting 5s
    await act(async () => sendNow.click());
    expect(feed.writes).toHaveLength(1);
    expect(feed.writes[0]).toMatchObject({ cardId: "alpha", choiceId: "proceed" });
  });

  test("supports desktop keyboard triage (j/k, Enter, 1-4, Shift+1..4, u, a) and ignores text inputs", async () => {
    setSystemTime(new Date("2026-10-28T13:00:00Z"));
    const feed = createStore([
      makeEntry("alpha", "First decision?", { priority: 0 }),
      makeEntry("bravo", "Second decision?", { priority: 1 }),
      makeEntry("upd", "Deploy finished", { kind: "update", needs: false }),
    ]);
    const host = await mountFeed(feed.source);

    // j navigates to first row, then second row, k navigates back to first
    await act(async () => { keydown(window, "j"); });
    expect(rowsOf(host)[0]!.hasAttribute("data-kb-focused")).toBe(true);
    await act(async () => { keydown(window, "j"); });
    expect(rowsOf(host)[1]!.hasAttribute("data-kb-focused")).toBe(true);
    await act(async () => { keydown(window, "k"); });
    expect(rowsOf(host)[0]!.hasAttribute("data-kb-focused")).toBe(true);

    // Enter opens focused card
    await act(async () => { keydown(document.activeElement!, "Enter"); });
    await clock!.advance(50);
    expect(dialogs()).toHaveLength(1);
    expect(dialogs()[0]!.getAttribute("aria-label")).toBe("First decision?");

    // Typing inside an input does NOT trigger shortcuts
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    await act(async () => { keydown(input, "1", { code: "Digit1" }); });
    expect(document.querySelectorAll("[data-send-pills] button")).toHaveLength(0);
    input.remove();

    // Pressing '1' picks option 1 (Proceed) and advances to bravo; pressing 'u' undoes it
    await act(async () => { keydown(window, "1", { code: "Digit1" }); });
    await clock!.advance(50);
    expect(dialogs()[0]!.getAttribute("aria-label")).toBe("Second decision?");
    expect(feed.writes).toHaveLength(0);

    await act(async () => { keydown(window, "u"); });
    await clock!.advance(50);
    expect(dialogs()[0]!.getAttribute("aria-label")).toBe("First decision?");
    expect(feed.writes).toHaveLength(0);

    // Shift+2 flushes option 2 (Hold) immediately
    await act(async () => { keydown(window, "@", { code: "Digit2", shiftKey: true }); });
    await clock!.advance(50);
    expect(feed.writes).toHaveLength(1);
    expect(feed.writes[0]).toMatchObject({ cardId: "alpha", choiceId: "hold" });

    // Close dialog and press 'a' on the update card to acknowledge it
    await act(async () => { keydown(document.activeElement!, "Escape"); });
    await clock!.advance(100);
    const updatesTab = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Updates"));
    if (updatesTab) await act(async () => updatesTab.click());
    await act(async () => { keydown(window, "j"); });
    await act(async () => { keydown(window, "a"); });
    await clock!.advance(5100);
    expect(feed.actions.some((item) => item.cardId === "upd" && item.action.type === "feed.acknowledge")).toBe(true);
  });

  test("renders muted Suggested preview subline on folded unanswered Needs you rows with no inline choice buttons", async () => {
    const feed = createStore([
      makeEntry("alpha", "Deploy now?", {
        post: "Deploy the release?",
        recommend: "proceed",
        choices: [
          { id: "proceed", label: "Deploy now" },
          { id: "hold", label: "Wait" },
          { id: "cancel", label: "Cancel" },
        ],
      }),
      makeEntry("upd", "Build completed", { kind: "update", needs: false }),
    ]);
    const host = await mountFeed(feed.source);
    const row = rowsOf(host)[0]!;
    const preview = row.querySelector("[data-suggested-preview]");
    expect(preview?.textContent).toBe("Suggested: Deploy now · 3 options");
    // No inline 1-tap choice chips on CompactCard rows
    expect(row.querySelectorAll("fieldset")).toHaveLength(0);
    expect(row.querySelectorAll("button[aria-pressed]")).toHaveLength(0);
  });

  test("orders Needs you by Most recent by default, Priority first when selected, and persists sortBy in localStorage", async () => {
    const feed = createStore([
      makeEntry("p2-card", "P2 task", { priority: 2, deadline: "2026-10-28T13:00:00Z", createdAt: "2026-10-28T12:03:00Z" }),
      makeEntry("p0-later", "P0 later", { priority: 0, deadline: "2026-10-30T12:00:00Z", createdAt: "2026-10-28T12:02:00Z" }),
      makeEntry("p0-soon", "P0 soon", { priority: 0, deadline: "2026-10-28T12:30:00Z", createdAt: "2026-10-28T12:01:00Z" }),
    ]);
    const host = await mountFeed(feed.source);
    const defaultIds = rowsOf(host).map((row) => (JSON.parse(row.dataset.cardKey!) as [string, string])[1]);
    expect(defaultIds).toEqual(["p2-card", "p0-later", "p0-soon"]);

    const sortTrigger = host.querySelector<HTMLButtonElement>('button[aria-controls="home-feed-sort"]')!;
    await act(async () => sortTrigger.click());
    const priorityItem = [...host.querySelectorAll<HTMLButtonElement>('#home-feed-sort [role="menuitemradio"]')]
      .find((node) => node.textContent?.includes("Priority first"))!;
    await act(async () => priorityItem.click());

    const priorityIds = rowsOf(host).map((row) => (JSON.parse(row.dataset.cardKey!) as [string, string])[1]);
    expect(priorityIds).toEqual(["p0-soon", "p0-later", "p2-card"]);
    expect(window.localStorage.getItem(FEED_SORT_KEY)).toBe("priority");
  });
});
