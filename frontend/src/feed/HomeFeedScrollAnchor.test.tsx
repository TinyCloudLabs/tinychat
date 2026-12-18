import { afterAll, afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import { act, createContext, useContext, type ComponentProps, type ReactNode } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";
import type { FeedResponse, HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "./feedStoreTypes";

const actualDialog = { ...(await import("@radix-ui/react-dialog")) };
const DialogOpen = createContext(true);
afterAll(() => {
  mock.module("@radix-ui/react-dialog", () => actualDialog);
});
mock.module("@radix-ui/react-dialog", () => ({
  ...actualDialog,
  Root: ({ open, children, ...props }: ComponentProps<typeof actualDialog.Root>) => (
    <DialogOpen.Provider value={open !== false}>
      <actualDialog.Root open={open} {...props}>{children}</actualDialog.Root>
    </DialogOpen.Provider>
  ),
  Portal: ({ forceMount, children }: { forceMount?: boolean; children?: ReactNode }) => (
    useContext(DialogOpen) || forceMount ? <>{children}</> : null
  ),
}));

const NOW = "2026-10-28T12:00:00Z";
const originalFetch = globalThis.fetch;

beforeEach(() => {
  setSystemTime(new Date(NOW));
});

interface CardOpts {
  revision?: number;
  title?: string;
  body?: string;
  summary?: string;
  needsResponse?: boolean;
  minuteOffset?: number;
  priority?: number;
  expiresAt?: string;
  replies?: string[];
  brief?: { title: string; markdown: string };
  page?: boolean;
  answered?: boolean;
}

function entry(cardId: string, opts: CardOpts = {}): HomeFeedEntry {
  const revision = opts.revision ?? 1;
  const issuanceId = `issuance-${cardId}-${revision}`;
  const needsResponse = opts.needsResponse ?? true;
  const createdAt = new Date(Date.parse(NOW) + (opts.minuteOffset ?? 0) * 60_000).toISOString();
  const payload: Record<string, unknown> = {
    ...(opts.summary ? { summary: opts.summary } : {}),
    ...(opts.priority !== undefined ? { priority: opts.priority } : {}),
    ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
    ...(opts.replies?.length ? { render: "thread", replies: opts.replies.map((text) => ({ text })) } : {}),
    ...(opts.brief ? { brief: opts.brief } : {}),
    ...(opts.page
      ? {
          page: {
            image: "https://example.org/p.png",
            imageAlt: "Preview",
            questions: [{ id: "q1", question: "Approve release?", options: [{ label: "Ship" }, { label: "Wait" }] }],
          },
        }
      : {}),
  };
  const response: FeedResponse | null = opts.answered
    ? ({
        responseId: `resp-${cardId}`,
        cardId,
        revision,
        issuanceId,
        kind: "answer",
        choiceId: "proceed",
        createdAt: "2026-10-28T12:01:00Z",
        sequence: 1,
      } as FeedResponse)
    : null;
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
        revision,
        issuanceId,
        kind: needsResponse ? "ask" : "info",
        needsResponse,
        title: opts.title ?? `Card ${cardId}`,
        body: opts.body ?? "",
        urgency: 1,
        createdAt,
        ...(needsResponse ? { choices: [{ id: "proceed", label: "Proceed" }, { id: "hold", label: "Hold" }] } : {}),
        ...(Object.keys(payload).length ? { payload } : {}),
      },
      response,
      acknowledgement: null,
      outcome: null,
    },
    view: {
      sourceId: "agent-one",
      cardId,
      revision,
      issuanceId,
    },
  };
}

function store(initialEntries: HomeFeedEntry[], initialHistorical: HomeFeedEntry[] = []) {
  let entries = structuredClone(initialEntries);
  let historicalEntries = structuredClone(initialHistorical);
  const listeners = new Set<() => void>();
  const source: HomeFeedSource = {
    load: async (): Promise<HomeFeedSnapshot> => structuredClone({
      entries,
      historicalEntries,
      settings: { defaultSelector: "both" },
    }),
    async saveResponse(_target, response) {
      return { ...response, sequence: 1 } as FeedResponse;
    },
    async markSeen() {},
    async snooze() {},
    async setDefaultSelector() {},
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return {
    source,
    get entries() { return entries; },
    set entries(next: HomeFeedEntry[]) { entries = structuredClone(next); },
    get historicalEntries() { return historicalEntries; },
    set historicalEntries(next: HomeFeedEntry[]) { historicalEntries = structuredClone(next); },
    /** Simulates an agent reply-only revision, keeping earlier revision in historicalEntries like real feedStore. */
    reply(cardId: string, replyText: string) {
      const idx = entries.findIndex((item) => item.state.card.cardId === cardId);
      if (idx >= 0) {
        const cur = structuredClone(entries[idx]!);
        historicalEntries.push(structuredClone(cur));
        const rev = cur.state.card.revision + 1;
        const prevReplies = Array.isArray(cur.state.card.payload?.replies)
          ? (cur.state.card.payload!.replies as { text: string }[])
          : [];
        const nextEntry: HomeFeedEntry = {
          ...cur,
          state: {
            ...cur.state,
            card: {
              ...cur.state.card,
              revision: rev,
              issuanceId: `issuance-${cardId}-${rev}`,
              payload: { ...(cur.state.card.payload ?? {}), render: "thread", replies: [...prevReplies, { text: replyText }] },
            },
          },
          view: { ...cur.view, revision: rev, issuanceId: `issuance-${cardId}-${rev}` },
        };
        entries[idx] = nextEntry;
        return;
      }
      const hIdx = historicalEntries.findIndex((item) => item.state.card.cardId === cardId);
      if (hIdx >= 0) {
        const cur = structuredClone(historicalEntries[hIdx]!);
        const rev = cur.state.card.revision + 1;
        const prevReplies = Array.isArray(cur.state.card.payload?.replies)
          ? (cur.state.card.payload!.replies as { text: string }[])
          : [];
        historicalEntries.push({
          ...cur,
          state: {
            ...cur.state,
            card: {
              ...cur.state.card,
              revision: rev,
              issuanceId: `issuance-${cardId}-${rev}`,
              payload: { ...(cur.state.card.payload ?? {}), render: "thread", replies: [...prevReplies, { text: replyText }] },
            },
          },
          view: { ...cur.view, revision: rev, issuanceId: `issuance-${cardId}-${rev}` },
        });
      }
    },
    async notify() {
      await act(async () => {
        for (const listener of listeners) listener();
      });
      await act(async () => {});
    },
  };
}

let restore: (() => void) | undefined;
let clock: FakeClock | undefined;
const roots = new Set<Root>();

class QuietObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
}

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  document.body.replaceChildren();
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

async function mount(source: HomeFeedSource, opts: { desktop?: boolean } = {}) {
  restore ??= installDom();
  const { HomeFeedEntries } = await import("./HomeFeedEntries");
  clock ??= installFakeClock();
  setSystemTime(new Date(NOW));
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
  if (opts.desktop) {
    globalThis.matchMedia = ((query: string) => ({
      matches: query === "(min-width: 1024px) and (pointer: fine)",
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    window.innerWidth = 1280;
  } else {
    globalThis.matchMedia = window.matchMedia.bind(window);
    window.innerWidth = 800; // compact inline list unless desktop
  }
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

/** Attaches deterministic 200px-per-row (or 360px when open) geometry driven by DOM sibling order. */
function installGeometry(host: HTMLElement, clientHeight = 380) {
  const main = host.querySelector("main")!;
  Object.defineProperty(main, "clientHeight", { value: clientHeight, configurable: true });
  const heightOf = (node: HTMLElement) => (node.querySelector("article") ? 360 : 200);
  const topOf = (node: HTMLElement) => {
    const all = [...host.querySelectorAll<HTMLElement>("li[data-session-slot]")];
    const index = all.indexOf(node);
    if (index < 0) return 0;
    let top = 100;
    for (let i = 0; i < index; i++) top += heightOf(all[i]!);
    return top;
  };
  const syncNodes = () => {
    for (const node of host.querySelectorAll<HTMLElement>("li[data-session-slot]")) {
      Object.defineProperty(node, "offsetHeight", { get: () => heightOf(node), configurable: true });
      Object.defineProperty(node, "offsetTop", { get: () => topOf(node), configurable: true });
    }
  };
  syncNodes();
  const observer = new MutationObserver(syncNodes);
  observer.observe(main, { childList: true, subtree: true });
  return {
    main,
    syncNodes,
    viewportTop(node: HTMLElement) {
      syncNodes();
      return node.offsetTop - main.scrollTop;
    },
    cleanup() { observer.disconnect(); },
  };
}

function slotRows(host: HTMLElement, section?: "needs" | "updates"): HTMLElement[] {
  const selector = section
    ? `[data-stream="${section}"] li[data-session-slot]`
    : '[data-stream="needs"] li[data-session-slot], [data-stream="updates"] li[data-session-slot]';
  return [...host.querySelectorAll<HTMLElement>(selector)];
}

function cardIdOf(row: HTMLElement): string {
  const parsed = JSON.parse(row.dataset.cardKey!) as [string, string];
  return parsed[1];
}

function revisionOf(row: HTMLElement): number {
  const parsed = JSON.parse(row.dataset.cardKey!) as [string, string, number];
  return parsed[2];
}

function badgeOf(row: HTMLElement): string | null {
  return row.querySelector("[data-arrival-badge]")?.getAttribute("data-arrival-badge") ?? null;
}

function findRow(host: HTMLElement, cardId: string): HTMLElement {
  const found = slotRows(host).find((row) => cardIdOf(row) === cardId);
  if (!found) throw new Error(`Missing row for ${cardId}`);
  return found;
}

async function openRow(host: HTMLElement, cardId: string) {
  const toggle = findRow(host, cardId).querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!;
  await act(async () => toggle.click());
}

async function flushLazy() {
  for (let i = 0; i < 6; i++) {
    await clock?.advance(10);
    await act(async () => { await Promise.resolve(); });
  }
}

test("brief open + live arrival inserts at next + 1 with New badge, zero pixel shift, and keeps brief open", async () => {
  const feed = store([
    entry("first", { minuteOffset: 30, summary: "First summary", brief: { title: "Design brief", markdown: "Detailed brief markdown" } }),
    entry("second", { minuteOffset: 20, summary: "Second summary" }),
    entry("third", { minuteOffset: 10, summary: "Third summary" }),
  ]);
  const host = await mount(feed.source);
  const geo = installGeometry(host);

  await openRow(host, "first");
  const readBrief = [...findRow(host, "first").querySelectorAll("button")].find((b) => b.textContent?.includes("Read the brief"))!;
  expect(readBrief).toBeDefined();
  await act(async () => readBrief.click());
  await flushLazy();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Detailed brief markdown");

  const topBefore = geo.viewportTop(findRow(host, "first"));
  feed.entries = [
    entry("urgent", { minuteOffset: 50, summary: "Brand new urgent ask" }),
    ...feed.entries,
  ];
  await feed.notify();

  expect(slotRows(host, "needs").map(cardIdOf)).toEqual(["first", "second", "urgent", "third"]);
  expect(badgeOf(findRow(host, "urgent"))).toBe("new");
  expect(geo.viewportTop(findRow(host, "first"))).toBe(topBefore);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Detailed brief markdown");
  geo.cleanup();
});

test("OpenKey tab-switch return keeps engaged card at 0px shift while freezing above update/expiry and inserting new at next + 1", async () => {
  const futureExpiry = new Date(Date.parse(NOW) + 30_000).toISOString();
  const feed = store([
    entry("a", { minuteOffset: 40, summary: "Card A" }),
    entry("b", { minuteOffset: 30, expiresAt: futureExpiry, summary: "Card B" }),
    entry("c", { minuteOffset: 20, summary: "Card C (OpenKey paste target)" }),
    entry("d", { minuteOffset: 10, summary: "Card D" }),
  ]);
  const host = await mount(feed.source);
  const geo = installGeometry(host, 420);

  // Reader scrolls to C (at resting offset 108px so opening triggers no smooth scroll) and engages inside it.
  geo.main.scrollTop = 392;
  await openRow(host, "c");
  geo.syncNodes();
  const cNode = findRow(host, "c");
  const addNoteBtn = [...cNode.querySelectorAll("button")].find((b) => b.textContent?.includes("Your own answer"))!;
  await act(async () => addNoteBtn.click());
  const draftBox = cNode.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your own answer"]')!;
  await act(async () => {
    draftBox.focus();
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(draftBox, "approval-code-ready");
    draftBox.dispatchEvent(new Event("input", { bubbles: true }));
    draftBox.blur();
  });

  // Settle any pending frame/scroll microtasks before sampling viewport baseline.
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  });
  const cViewportBefore = geo.viewportTop(findRow(host, "c"));

  // Time advances past B's expiry, brand-new P0 arrives, and A above C gets a substantive edit while away.
  setSystemTime(new Date(Date.parse(NOW) + 60_000));
  await clock!.advance(60_000);

  feed.historicalEntries.push(structuredClone(feed.entries[0]!));
  feed.entries = [
    entry("p0", { minuteOffset: 90, summary: "P0 arrival" }),
    entry("a", { minuteOffset: 40, revision: 2, body: "Revised scope above reader", summary: "Card A v2" }),
    feed.entries[1]!,
    feed.entries[2]!,
    feed.entries[3]!,
  ];
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await feed.notify();

  // C stays pinned in its exact position with 0px shift and draft preserved.
  expect(geo.viewportTop(findRow(host, "c"))).toBe(cViewportBefore);
  expect(findRow(host, "c").querySelector<HTMLTextAreaElement>('textarea[aria-label="Your own answer"]')?.value).toBe("approval-code-ready");

  // Order: frozen A rev1, frozen expired B, engaged C, next D, then [P0:New, A rev2:Updated].
  const rows = slotRows(host, "needs");
  expect(rows.map(cardIdOf)).toEqual(["a", "b", "c", "d", "p0", "a"]);
  expect(revisionOf(rows[0]!)).toBe(1);
  expect(rows[0]!.dataset.sessionFrozen).toBe("true");
  expect(rows[1]!.dataset.sessionFrozen).toBe("true");
  expect(badgeOf(rows[4]!)).toBe("new");
  expect(badgeOf(rows[5]!)).toBe("updated");
  expect(revisionOf(rows[5]!)).toBe(2);
  expect(rows[0]!.dataset.sessionSlot).not.toBe(rows[5]!.dataset.sessionSlot);
  geo.cleanup();
});

test("scrolled down: above reply freezes + spawns Updated at next + 1, next updates in place, and far-below moves to next + 1", async () => {
  const feed = store([
    entry("a", { minuteOffset: 50, summary: "Alpha" }),
    entry("b", { minuteOffset: 40, summary: "Bravo" }),
    entry("c", { minuteOffset: 30, summary: "Charlie" }),
    entry("d", { minuteOffset: 20, summary: "Delta" }),
    entry("e", { minuteOffset: 10, summary: "Echo" }),
  ]);
  const host = await mount(feed.source);
  const geo = installGeometry(host, 400);

  // Scrolled past A (bottom 300 <= 320), so B (300..500) is the top visible reading card.
  geo.main.scrollTop = 320;
  const bravoBefore = geo.viewportTop(findRow(host, "b"));

  // 1) A (strictly above B) gets an agent reply: A rev1 freezes above B (0px shift on B), A rev2 spawns after C (`next + 1`).
  feed.reply("a", "Agent replied on A");
  await feed.notify();

  let needs = slotRows(host, "needs");
  expect(needs.map(cardIdOf)).toEqual(["a", "b", "c", "a", "d", "e"]);
  expect(revisionOf(needs[0]!)).toBe(1);
  expect(needs[0]!.dataset.sessionFrozen).toBe("true");
  expect(revisionOf(needs[3]!)).toBe(2);
  expect(badgeOf(needs[3]!)).toBe("updated");
  expect(geo.viewportTop(findRow(host, "b"))).toBe(bravoBefore);

  // 2) C (the immediate `next` card right after B) gets an agent reply -> updates in place with Updated badge (no duplicate).
  feed.reply("c", "Reply on next");
  await feed.notify();

  needs = slotRows(host, "needs");
  expect(needs.map(cardIdOf)).toEqual(["a", "b", "c", "a", "d", "e"]);
  expect(revisionOf(needs[2]!)).toBe(2);
  expect(badgeOf(needs[2]!)).toBe("updated");

  // 3) E (strictly below `next`) gets an agent reply -> moves up to `next + 1` (immediately after C) with Updated badge.
  feed.reply("e", "Reply on Echo");
  await feed.notify();

  needs = slotRows(host, "needs");
  expect(needs.map(cardIdOf)).toEqual(["a", "b", "c", "e", "a", "d"]);
  expect(revisionOf(needs[3]!)).toBe(2);
  expect(badgeOf(needs[3]!)).toBe("updated");
  geo.cleanup();
});

test("collapsed Pending and History updates surface at next + 1 with Updated badge and deduplicate when drawers expand; expanded Pending swaps in place", async () => {
  const pend = entry("p1", { minuteOffset: 5, answered: true, summary: "Pending item" });
  const hist = entry("h1", { minuteOffset: 1, needsResponse: false, answered: true, summary: "History item" });
  const feed = store([
    entry("a", { minuteOffset: 40, summary: "Alpha" }),
    entry("b", { minuteOffset: 30, summary: "Bravo" }),
    pend,
  ], [hist]);
  const host = await mount(feed.source);

  // Reply on collapsed Pending and collapsed History cards surfaces both at next + 1 with Updated badge.
  feed.reply("p1", "Agent update on pending");
  feed.reply("h1", "Agent update on history");
  await feed.notify();

  const surfacedIds = slotRows(host, "needs").map(cardIdOf);
  expect(surfacedIds).toEqual(["a", "b", "p1", "h1"]);
  expect(badgeOf(slotRows(host, "needs")[2]!)).toBe("updated");
  expect(badgeOf(slotRows(host, "needs")[3]!)).toBe("updated");

  // Expanding Pending clears surfaced duplicate p1 from Needs you; h1 remains until History opens.
  const pendingToggle = host.querySelector<HTMLButtonElement>('section[aria-label="Pending"] > button[aria-expanded="false"]')!;
  await act(async () => pendingToggle.click());
  expect(slotRows(host, "needs").map(cardIdOf)).toEqual(["a", "b", "h1"]);

  // Further agent reply while Pending is expanded swaps in place inside Pending (no new spawn above).
  feed.reply("p1", "Second reply while open");
  await feed.notify();
  expect(slotRows(host, "needs").map(cardIdOf)).toEqual(["a", "b", "h1"]);

  const historyToggle = host.querySelector<HTMLButtonElement>('section[aria-label="History"] button[data-history-toggle][aria-expanded="false"]')!;
  await act(async () => historyToggle.click());
  expect(slotRows(host, "needs").map(cardIdOf)).toEqual(["a", "b"]);
});

test("toolbar Refresh re-sorts canonically and clears badges and frozen slots; backfill stays silent inside collapsed History", async () => {
  const feed = store([
    entry("a", { minuteOffset: 30, summary: "Alpha" }),
    entry("b", { minuteOffset: 20, summary: "Bravo" }),
    entry("c", { minuteOffset: 10, summary: "Charlie" }),
  ]);
  const host = await mount(feed.source);
  const geo = installGeometry(host, 400);

  // Mid-session arrival + historical backfill while reading A (index 0); A reply swaps in place at anchor.
  feed.reply("a", "Updated A");
  feed.entries.unshift(entry("newest", { minuteOffset: 90, summary: "Newest arrival" }));
  feed.historicalEntries.push(
    entry("backfill-1", { minuteOffset: -60, needsResponse: false, answered: true, summary: "Backfill 1" }),
    entry("backfill-2", { minuteOffset: -90, needsResponse: false, answered: true, summary: "Backfill 2" }),
  );
  await feed.notify();

  expect(slotRows(host, "needs").map(cardIdOf)).toEqual(["a", "b", "newest", "c"]);
  expect(host.querySelector('section[aria-label="History"] button[data-history-toggle]')?.getAttribute("aria-expanded")).toBe("false");
  expect(host.querySelector('section[aria-label="History"] h2')?.textContent).toContain("2");
  expect(host.querySelectorAll('section[aria-label="History"] li[data-card-key]')).toHaveLength(0);

  // Now scroll down to B so A is strictly above; A edit freezes A rev2 above B and spawns A rev3 (`Updated`).
  geo.main.scrollTop = 320;
  feed.historicalEntries.push(structuredClone(feed.entries[1]!));
  feed.entries[1] = entry("a", { minuteOffset: 30, revision: 3, body: "Substantive update on A", summary: "Alpha" });
  await feed.notify();
  expect(slotRows(host, "needs").some((r) => r.dataset.sessionFrozen === "true")).toBe(true);
  expect(host.querySelectorAll("[data-arrival-badge]").length).toBeGreaterThan(0);

  const refreshBtn = host.querySelector<HTMLButtonElement>("button[data-feed-refresh]")!;
  await act(async () => refreshBtn.click());

  expect(slotRows(host, "needs").map(cardIdOf)).toEqual(["newest", "a", "b", "c"]);
  expect(slotRows(host, "needs").some((r) => r.dataset.sessionFrozen === "true")).toBe(false);
  expect(host.querySelectorAll("[data-arrival-badge]")).toHaveLength(0);
  geo.cleanup();
});

test("desktop overlay stays undisturbed on live arrivals, PostPage stays open, and FeedMap History click expands History", async () => {
  const scrollCalls: ScrollToOptions[] = [];
  const feed = store([
    entry("first", { minuteOffset: 40, summary: "First" }),
    entry("second", { minuteOffset: 30, summary: "Second" }),
    entry("post-1", { minuteOffset: 20, summary: "Post card", page: true, needsResponse: false }),
  ], [
    entry("done-1", { minuteOffset: -10, needsResponse: false, answered: true, summary: "Old done item" }),
  ]);
  const host = await mount(feed.source, { desktop: true });
  const main = host.querySelector("main")!;
  main.scrollTo = ((opts?: ScrollToOptions | number) => {
    if (opts && typeof opts === "object") scrollCalls.push(opts);
  }) as typeof main.scrollTo;

  // Open DesktopCard overlay on `first`, push new arrival: overlay stays open cleanly.
  await openRow(host, "first");
  await flushLazy();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Card first");

  feed.entries = [
    entry("late-arrival", { minuteOffset: 80, summary: "Arrived while overlay open" }),
    ...feed.entries,
  ];
  await feed.notify();

  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Card first");
  expect(badgeOf(findRow(host, "late-arrival"))).toBe("new");

  // Close DesktopCard, open PostPage, push another arrival: PostPage stays open.
  await act(async () => {
    document.querySelector<HTMLButtonElement>("[data-desktop-close]")?.click();
  });
  await flushLazy();
  const postBtn = findRow(host, "post-1").querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
  await act(async () => postBtn.click());
  await flushLazy();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Approve release?");

  feed.entries = [
    entry("another-arrival", { minuteOffset: 85, summary: "Arrived during PostPage" }),
    ...feed.entries,
  ];
  await feed.notify();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Approve release?");

  // Close PostPage via its back button ("Feed"), then click History in FeedMap -> History expands and scrolls into view.
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[role="dialog"] button')?.click();
  });
  await flushLazy();
  const historyToggleBefore = host.querySelector<HTMLButtonElement>('section[aria-label="History"] button[data-history-toggle]')!;
  expect(historyToggleBefore.getAttribute("aria-expanded")).toBe("false");

  const mapHistoryBtn = [...host.querySelectorAll<HTMLButtonElement>('nav[aria-label="Feed sections"] button')].find((b) => b.textContent?.includes("History"))!;
  await act(async () => mapHistoryBtn.click());
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  });
  expect(host.querySelector('section[aria-label="History"] button[data-history-toggle]')?.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelectorAll('section[aria-label="History"] li[data-card-key]')).toHaveLength(1);
});

test("quick window focus (<10s) does not capture a stale scroll anchor that snaps back when toggling History", async () => {
  const feed = store([
    entry("a", { minuteOffset: 40, summary: "Alpha" }),
    entry("b", { minuteOffset: 30, summary: "Bravo" }),
    entry("c", { minuteOffset: 20, summary: "Charlie" }),
  ], [
    entry("done-1", { minuteOffset: -10, needsResponse: false, answered: true, summary: "Done 1" }),
  ]);
  const host = await mount(feed.source);
  const geo = installGeometry(host, 380);

  // Focus event fires within <10s of initial render: syncClock skips clock update without stranding a stale anchorRef.
  setSystemTime(new Date(Date.parse(NOW) + 2000));
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });

  // Reader scrolls down to the History toggle and expands History: scrollTop must stay put (no snap back to card a).
  geo.main.scrollTop = 450;
  const historyToggle = host.querySelector<HTMLButtonElement>('section[aria-label="History"] button[data-history-toggle]')!;
  await act(async () => historyToggle.click());

  expect(historyToggle.getAttribute("aria-expanded")).toBe("true");
  expect(geo.main.scrollTop).toBe(450);
  geo.cleanup();
});
