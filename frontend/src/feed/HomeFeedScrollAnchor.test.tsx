import { afterAll, afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { act, createContext, useContext, type ComponentProps, type ReactNode } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { NAV_LABEL_HOME } from "@/lib/homeStrings";
import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";
import type { HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "./feedStoreTypes";

// Radix portals do not attach in happy-dom once another file has loaded Radix without a DOM, and Radix's cached
// useLayoutEffect keeps Presence mounted when closing. Wrapping Root+Portal with DialogOpen unmounts Portal on
// open === false so FocusScope runs its real unmount focus-return path; the dialog itself is real. bun's mock.module
// is process-wide: the stand-in keeps every other export, and the real module is put back after.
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

/**
 * TC-4739: a live update never moves the card the owner is reading. While a brief is open, an inline card is open or
 * focused, or while the owner reads down the list, new cards wait behind a "new updates" pill; any other change keeps
 * the card being read in place.
 */
const NOW = "2026-10-28T12:30:00Z";
beforeEach(() => { setSystemTime(new Date(NOW)); });

function entry(
  cardId: string,
  title: string,
  over: { minute?: number; brief?: boolean; done?: boolean; page?: boolean } = {},
): HomeFeedEntry {
  const minute = String(over.minute ?? 0).padStart(2, "0");
  const issuanceId = `issuance-${cardId}-1`;
  const payload = {
    ...(over.brief ? { brief: { title: `${title} brief`, markdown: "## Background\n\nFull details." } } : {}),
    ...(over.page ? { page: { image: "/icon-192.png", imageAlt: `${title} cover`, questions: [] } } : {}),
  };
  return {
    source: {
      sourceId: "agent-one", agentDid: "did:key:isolated-test-agent", label: "Avery",
      output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_testone" },
      responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_testone" },
    },
    state: {
      card: {
        cardId, revision: 1, issuanceId, kind: over.done ? "info" : "ask", needsResponse: !over.done, title, body: "", urgency: 1,
        createdAt: `2026-10-28T12:${minute}:00Z`,
        choices: [{ id: "proceed", label: "Proceed" }, { id: "hold", label: "Hold" }],
        ...(Object.keys(payload).length ? { payload } : {}),
      },
      response: over.done ? { responseId: `response-${cardId}`, cardId, revision: 1, issuanceId, kind: "answer", choiceId: "proceed", createdAt: NOW, sequence: 1 } as HomeFeedEntry["state"]["response"] : null,
      acknowledgement: null, outcome: null,
    },
    view: { sourceId: "agent-one", cardId, revision: 1, issuanceId },
  };
}

let restore: (() => void) | undefined;
let clock: FakeClock | undefined;
let unlayout: (() => void) | undefined;
let savedMatchMedia: PropertyDescriptor | undefined;
let savedObserver: PropertyDescriptor | undefined;
let savedHistory: PropertyDescriptor | undefined;
let globalsSaved = false;
const roots = new Set<Root>();
const originalFetch = globalThis.fetch;
class QuietObserver {
  observe() {} unobserve() {} disconnect() {} takeRecords() { return []; }
}
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  unlayout?.(); unlayout = undefined;
  globalThis.fetch = originalFetch;
  if (globalsSaved) {
    if (savedMatchMedia) Object.defineProperty(globalThis, "matchMedia", savedMatchMedia);
    else delete (globalThis as { matchMedia?: unknown }).matchMedia;
    if (savedObserver) Object.defineProperty(globalThis, "IntersectionObserver", savedObserver);
    else delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
    if (savedHistory) Object.defineProperty(globalThis, "history", savedHistory);
    else delete (globalThis as { history?: unknown }).history;
    globalsSaved = false;
    savedMatchMedia = undefined;
    savedObserver = undefined;
    savedHistory = undefined;
  }
  MotionGlobalConfig.skipAnimations = false;
  clock?.restore(); clock = undefined;
  document.body.innerHTML = "";
  restore?.(); restore = undefined;
  setSystemTime();
});

/** An in-memory feed whose agent can add a card, backfill history, fail loads, or reply to a card via `subscribe`. */
function store(entries: HomeFeedEntry[], over: { history?: HomeFeedEntry[]; warm?: boolean; historyPending?: boolean } = {}) {
  const stored = structuredClone(entries);
  const history: HomeFeedEntry[] = structuredClone(over.history ?? []);
  let historyPending = over.historyPending ?? false;
  let failLoads = false;
  const listeners = new Set<() => void>();
  let loads = 0;
  const buildSnapshot = (): HomeFeedSnapshot => structuredClone({
    entries: stored,
    historicalEntries: history,
    ...(historyPending ? { historyPending: true } : {}),
    settings: { defaultSelector: "needs-action" as const },
  });
  const source: HomeFeedSource = {
    load: async () => {
      loads += 1;
      if (failLoads) throw new Error("Feed temporarily offline");
      return buildSnapshot();
    },
    ...(over.warm ? { currentSnapshot: () => buildSnapshot() } : {}),
    async saveResponse(_target, response) { return { ...response, sequence: 1 }; },
    async markSeen() {}, async snooze() {}, async setDefaultSelector() {},
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const tell = async () => {
    await act(async () => { for (const listener of listeners) listener(); });
    await act(async () => {});
  };
  return {
    source,
    get loads() { return loads; },
    setFailLoads(next: boolean) { failLoads = next; },
    async notify() { await tell(); },
    async add(card: HomeFeedEntry) { stored.unshift(structuredClone(card)); await tell(); },
    async backfillHistory(cards: HomeFeedEntry[]) {
      history.push(...structuredClone(cards));
      historyPending = false;
      await tell();
    },
    /** The feed-skill reply: revision+1 with the reply appended and `render: "thread"`, nothing else changed. */
    async reply(cardId: string, text: string) {
      const index = stored.findIndex((candidate) => candidate.state.card.cardId === cardId);
      const current = stored[index]!;
      const revision = current.state.card.revision + 1;
      history.push(current);
      stored[index] = { ...structuredClone(current), responses: [],
        state: { card: { ...structuredClone(current.state.card), revision, issuanceId: `issuance-${cardId}-${revision}`, payload: { ...current.state.card.payload, render: "thread", replies: [{ text }] } }, response: null, acknowledgement: null, outcome: null },
        view: { sourceId: current.source.sourceId, cardId, revision, issuanceId: `issuance-${cardId}-${revision}` } };
      await tell();
    },
  };
}

/**
 * happy-dom lays nothing out. Each card is 200px tall (400px from its second revision, once a reply has grown it),
 * stacked from 100px down in document order; the scroller shows 800px.
 */
function fakeLayout(host: HTMLElement) {
  const proto = window.HTMLElement.prototype;
  const names = ["offsetTop", "offsetHeight", "offsetParent", "clientHeight"] as const;
  const saved = names.map((name) => [name, Object.getOwnPropertyDescriptor(proto, name)] as const);
  const card = (node: HTMLElement) => node.dataset.lineageKey !== undefined;
  const heightOf = (node: HTMLElement) => !card(node) || node.hidden ? 0 : node.dataset.cardKey?.includes(",1,") === false ? 400 : 200;
  Object.defineProperty(proto, "offsetParent", { configurable: true, get: () => null });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => 800 });
  Object.defineProperty(proto, "offsetHeight", { configurable: true, get(this: HTMLElement) { return heightOf(this); } });
  Object.defineProperty(proto, "offsetTop", { configurable: true, get(this: HTMLElement) {
    if (!card(this)) return 0;
    let top = 100;
    for (const node of host.querySelectorAll<HTMLElement>("[data-lineage-key]")) {
      if (node === this) return top;
      top += heightOf(node);
    }
    return 0;
  } });
  return () => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(proto, name, descriptor);
      else delete (proto as unknown as Record<string, unknown>)[name];
    }
  };
}

function viewportRect(top: number, bottom: number): DOMRect {
  return {
    top,
    bottom,
    left: 20,
    right: 160,
    width: 140,
    height: bottom - top,
    x: 20,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

async function mount(source: HomeFeedSource, over: { desktop?: boolean } = {}) {
  restore ??= installDom();
  if (!globalsSaved) {
    savedMatchMedia = Object.getOwnPropertyDescriptor(globalThis, "matchMedia");
    savedObserver = Object.getOwnPropertyDescriptor(globalThis, "IntersectionObserver");
    savedHistory = Object.getOwnPropertyDescriptor(globalThis, "history");
    globalsSaved = true;
  }
  // Imported only once the DOM and the dialog stand-in are in, so a first load picks both up.
  const { HomeFeedEntries } = await import("./HomeFeedEntries");
  clock ??= installFakeClock();
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
  if (over.desktop) {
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
    window.innerWidth = 800; // cards open in their rows (phone width)
  }
  window.innerHeight = 800;
  (globalThis as { history?: History }).history = window.history;
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = QuietObserver;
  MotionGlobalConfig.skipAnimations = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<MemoryRouter><HomeFeedEntries source={source} /></MemoryRouter>));
  await act(async () => {});
  await act(async () => {});
  unlayout?.();
  unlayout = fakeLayout(host);
  const main = host.querySelector("main")!;
  let top = main.scrollTop || 0;
  Object.defineProperty(main, "scrollTop", { configurable: true, get: () => top, set: (value: number) => { top = Math.max(0, value); } });
  const scrollTo = async (value: number) => {
    main.scrollTop = value;
    await act(async () => { main.dispatchEvent(new Event("scroll")); });
  };
  const unmount = async () => {
    await act(async () => root.unmount());
    roots.delete(root);
  };
  return { host, main, scrollTo, unmount };
}

const cardNode = (host: HTMLElement, cardId: string) => [...host.querySelectorAll<HTMLElement>("[data-lineage-key]")].find((node) => node.dataset.cardKey?.includes(`"${cardId}"`));
const pill = (host: HTMLElement) => [...host.querySelectorAll("button")].find((button) => /new updates?$/.test(button.textContent ?? ""));
/** Where a card sits in the scroller's view. */
const onScreen = (main: HTMLElement, node: HTMLElement) => node.offsetTop - main.scrollTop;

test("a card arriving while the brief is open waits; on close it shows, returns focus without scrolling when in view, and keeps the card being read in place", async () => {
  const feed = store([entry("alpha", "Alpha", { minute: 3, brief: true }), entry("beta", "Beta", { minute: 2 }), entry("gamma", "Gamma", { minute: 1 })]);
  const { host, main, scrollTo } = await mount(feed.source);
  // The owner opens Alpha in its row and reads down to its brief.
  await act(async () => cardNode(host, "alpha")!.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
  await act(async () => { await clock!.advance(50); });
  await scrollTo(300);
  const trigger = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Read the brief"));
  expect(trigger).toBeDefined();
  trigger!.getBoundingClientRect = () => viewportRect(120, 160);
  trigger!.focus();
  const focusSpy = spyOn(trigger!, "focus");
  const { LazyBriefSheet } = await import("./BriefButton");
  await act(async () => { await LazyBriefSheet.preload(); });
  await act(async () => trigger!.click());
  await act(async () => { await clock!.advance(50); });
  const dialog = () => [...document.querySelectorAll("[role=dialog]")].find((node) => node.textContent?.includes("Alpha brief"));
  expect(dialog()).toBeDefined();
  expect(trigger!.getAttribute("aria-expanded")).toBe("true");
  const beta = cardNode(host, "beta")!;
  const before = onScreen(main, beta);

  await feed.add(entry("delta", "Delta", { minute: 9 }));
  // The sheet stays open over the same card, and the list under it does not move.
  expect(dialog()).toBeDefined();
  expect(cardNode(host, "delta")).toBeUndefined();
  expect(pill(host)?.textContent).toBe("1 new update");
  expect(main.scrollTop).toBe(300);

  const close = dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
  await act(async () => close.click());
  await act(async () => { await clock!.advance(50); });
  await act(async () => {});
  // Closed (Radix may keep it a moment for its exit fade).
  expect(dialog()?.getAttribute("data-state") ?? "closed").toBe("closed");
  expect(trigger!.getAttribute("aria-expanded")).toBe("false");
  expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
  expect(document.activeElement).toBe(trigger!);
  expect(cardNode(host, "delta")).toBeDefined();
  expect(pill(host)).toBeUndefined();
  // The new card landed above; the reader's card is where it was on screen.
  expect(cardNode(host, "delta")!.offsetTop).toBeLessThan(cardNode(host, "beta")!.offsetTop);
  expect(cardNode(host, "beta")).toBe(beta);
  expect(onScreen(main, beta)).toBe(before);
  expect(main.scrollTop).toBe(500);
});

test("closing a brief whose trigger scrolled off screen prevents focus from jumping back to it", async () => {
  const feed = store([entry("alpha", "Alpha", { minute: 3, brief: true }), entry("beta", "Beta", { minute: 2 })]);
  const { host, main, scrollTo } = await mount(feed.source);
  await act(async () => cardNode(host, "alpha")!.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
  await act(async () => { await clock!.advance(50); });
  await scrollTo(300);
  const trigger = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Read the brief"))!;
  const { LazyBriefSheet } = await import("./BriefButton");
  await act(async () => { await LazyBriefSheet.preload(); });
  trigger.focus();
  await act(async () => trigger.click());
  await act(async () => { await clock!.advance(50); });

  trigger.getBoundingClientRect = () => viewportRect(-200, -160);
  const focusSpy = spyOn(trigger, "focus");
  const dialog = [...document.querySelectorAll("[role=dialog]")].find((node) => node.textContent?.includes("Alpha brief"))!;
  const close = dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
  await act(async () => close.click());
  await act(async () => { await clock!.advance(50); });
  await act(async () => {});

  expect(focusSpy).not.toHaveBeenCalled();
  expect(document.activeElement).not.toBe(trigger);
  expect(main.scrollTop).toBe(300);
});

test("reading down the list holds new cards behind a pill; back at the top they show, and the pill shows them too", async () => {
  const feed = store([entry("alpha", "Alpha", { minute: 3 }), entry("beta", "Beta", { minute: 2 }), entry("gamma", "Gamma", { minute: 1 })]);
  const { host, main, scrollTo } = await mount(feed.source);
  await scrollTo(300);
  const beta = cardNode(host, "beta")!;
  const before = onScreen(main, beta);

  await feed.add(entry("delta", "Delta", { minute: 8 }));
  await feed.add(entry("epsilon", "Epsilon", { minute: 9 }));
  expect(cardNode(host, "delta")).toBeUndefined();
  expect(cardNode(host, "epsilon")).toBeUndefined();
  expect(pill(host)?.textContent).toBe("2 new updates");
  expect(onScreen(main, beta)).toBe(before);
  expect(main.scrollTop).toBe(300);

  // Scrolling back to the top shows them.
  await scrollTo(10);
  await act(async () => {});
  expect(cardNode(host, "delta")).toBeDefined();
  expect(cardNode(host, "epsilon")).toBeDefined();
  expect(pill(host)).toBeUndefined();

  // Reading again: the next card waits, and a tap on the pill goes up to it.
  await scrollTo(400);
  await feed.add(entry("zeta", "Zeta", { minute: 10 }));
  expect(cardNode(host, "zeta")).toBeUndefined();
  expect(pill(host)?.textContent).toBe("1 new update");
  await act(async () => pill(host)!.click());
  await act(async () => {});
  expect(main.scrollTop).toBe(0);
  expect(cardNode(host, "zeta")).toBeDefined();
  expect(pill(host)).toBeUndefined();
});

test("a reply-only revision swaps in place: the same item stays mounted and the card below it keeps its place on screen", async () => {
  const feed = store([entry("alpha", "Alpha", { minute: 3 }), entry("beta", "Beta", { minute: 2 }), entry("gamma", "Gamma", { minute: 1 })]);
  const { host, main, scrollTo } = await mount(feed.source);
  await scrollTo(520);
  const beta = cardNode(host, "beta")!;
  const gamma = cardNode(host, "gamma")!;
  const lineage = beta.dataset.lineageKey;
  const before = onScreen(main, gamma);
  const loads = feed.loads;

  // Beta's reply makes it taller; the owner reads Gamma below it, which has to stay put.
  await feed.reply("beta", "Friday works.");
  expect(feed.loads).toBeGreaterThan(loads);
  const swapped = cardNode(host, "beta")!;
  expect(swapped).toBe(beta);
  expect(swapped.dataset.lineageKey).toBe(lineage);
  expect(swapped.dataset.cardKey).toContain("issuance-beta-2");
  expect(swapped.offsetHeight).toBe(400);
  expect(cardNode(host, "gamma")).toBe(gamma);
  expect(onScreen(main, gamma)).toBe(before);
  expect(pill(host)).toBeUndefined();
});

test("new updates pill has accessible layout, touch target, focus ring, z-index, icon, hides over AgentView, and moves keyboard focus cleanly to the feed top", async () => {
  const feed = store([entry("alpha", "Alpha", { minute: 3 }), entry("beta", "Beta", { minute: 2 })]);
  const { host, main, scrollTo } = await mount(feed.source);
  await scrollTo(300);
  await feed.add(entry("delta", "Delta", { minute: 9 }));

  const pillButton = pill(host)!;
  expect(pillButton).toBeDefined();
  const wrapper = pillButton.parentElement!;
  expect(wrapper.className).toContain("items-start");
  expect(wrapper.className).toContain("z-[8]");
  expect(wrapper.className).not.toContain("z-20");
  expect(pillButton.className).toContain("min-h-11");
  expect(pillButton.className).toContain("fine:min-h-10");
  expect(pillButton.className).toContain("focus-visible:ring-2");
  expect(pillButton.className).toContain("focus-visible:ring-offset-2");
  expect(pillButton.className).toContain("focus-visible:ring-offset-background");
  expect(pillButton.querySelector('svg[aria-hidden="true"]')).not.toBeNull();

  // Opening AgentView hides the pill; returning to the scrolled Feed reveals it again.
  const agentsButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.getAttribute("aria-label")?.startsWith("Agents"));
  expect(agentsButton).toBeDefined();
  await act(async () => agentsButton!.click());
  await act(async () => {});
  expect(pill(host)).toBeUndefined();
  await act(async () => agentsButton!.click());
  await act(async () => {});
  expect(pill(host)?.textContent).toBe("1 new update");

  // Activating the pill via keyboard moves focus to the top of the feed instead of dropping to document.body.
  const activePill = pill(host)!;
  activePill.focus();
  expect(document.activeElement).toBe(activePill);
  await act(async () => activePill.click());
  await act(async () => {});
  expect(main.scrollTop).toBe(0);
  expect(pill(host)).toBeUndefined();
  expect(cardNode(host, "delta")).toBeDefined();
  expect(document.activeElement).not.toBe(document.body);
  expect(main.contains(document.activeElement)).toBe(true);
  expect((document.activeElement as HTMLElement).closest("[data-lineage-key]")).toBeNull();
});

test("overlay views hide the pill while open and hold incoming cards at the top until closed", async () => {
  // Desktop lifted card overlay at scrollTop === 0.
  const desktopFeed = store([entry("alpha", "Alpha", { minute: 3 }), entry("beta", "Beta", { minute: 2 })]);
  const desktopMount = await mount(desktopFeed.source, { desktop: true });
  await act(async () => cardNode(desktopMount.host, "alpha")!.querySelector<HTMLButtonElement>("button[data-card-row]")!.click());
  await act(async () => { await clock!.advance(50); });
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();

  await desktopFeed.add(entry("delta", "Delta", { minute: 9 }));
  expect(cardNode(desktopMount.host, "delta")).toBeUndefined();
  expect(pill(desktopMount.host)).toBeUndefined();

  const closeDesktop = document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]')!;
  await act(async () => closeDesktop.click());
  await act(async () => { await clock!.advance(50); });
  expect(cardNode(desktopMount.host, "delta")).toBeDefined();
  await desktopMount.unmount();

  // PostPage overlay while scrolled down.
  const origAddListener = globalThis.addEventListener;
  const origRemoveListener = globalThis.removeEventListener;
  globalThis.addEventListener = window.addEventListener.bind(window);
  globalThis.removeEventListener = window.removeEventListener.bind(window);
  try {
    const postFeed = store([entry("post", "Post", { minute: 3, page: true }), entry("beta", "Beta", { minute: 2 })]);
    await import("./motionFeatures");
    const postMount = await mount(postFeed.source);
    await import("./PostPage");
    await postMount.scrollTo(300);
    await act(async () => cardNode(postMount.host, "post")!.querySelector<HTMLButtonElement>("button")!.click());
    await act(async () => { await clock!.advance(50); });
    await postFeed.add(entry("epsilon", "Epsilon", { minute: 9 }));
    expect(cardNode(postMount.host, "epsilon")).toBeUndefined();
    expect(pill(postMount.host)).toBeUndefined();

    const closePost = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent?.includes(NAV_LABEL_HOME));
    expect(closePost).toBeDefined();
    await act(async () => closePost!.click());
    await act(async () => { await clock!.advance(300); });
    await act(async () => {});
    expect(Boolean(document.querySelector('[role="dialog"]'))).toBe(false);
    expect(pill(postMount.host)?.textContent).toBe("1 new update");
  } finally {
    globalThis.addEventListener = origAddListener;
    globalThis.removeEventListener = origRemoveListener;
  }
});

test("inline reading or card focus at the top of the feed holds live prepends, keeps the card anchored on edits above, and auto-releases when done", async () => {
  const feed = store([entry("alpha", "Alpha", { minute: 3 }), entry("beta", "Beta", { minute: 2 }), entry("gamma", "Gamma", { minute: 1 })]);
  const { host, main, scrollTo } = await mount(feed.source);
  expect(main.scrollTop).toBe(0);

  // Expanding a card at scrollTop === 0 holds incoming prepends; folding the last open card releases them.
  await act(async () => cardNode(host, "alpha")!.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
  await act(async () => { await clock!.advance(50); });
  await feed.add(entry("delta", "Delta", { minute: 9 }));
  expect(cardNode(host, "delta")).toBeUndefined();
  expect(pill(host)?.textContent).toBe("1 new update");

  const showLess = cardNode(host, "alpha")!.querySelector<HTMLButtonElement>("button[data-card-fold]")!;
  await act(async () => showLess.click());
  await act(async () => {});
  expect(cardNode(host, "delta")).toBeDefined();
  expect(pill(host)).toBeUndefined();

  // Focusing inside a card at scrollTop === 0 protects from live prepends and keeps that card anchored if an earlier card grows.
  const betaControl = cardNode(host, "beta")!.querySelector<HTMLButtonElement>("button")!;
  await act(async () => { betaControl.focus(); });
  expect(document.activeElement).toBe(betaControl);
  const betaBefore = onScreen(main, cardNode(host, "beta")!);
  await feed.reply("alpha", "Longer update above.");
  expect(onScreen(main, cardNode(host, "beta")!)).toBe(betaBefore);

  // Scrolling back to the top while focus stays inside Beta still protects from incoming prepends.
  await scrollTo(0);
  expect(document.activeElement).toBe(betaControl);
  await feed.add(entry("epsilon", "Epsilon", { minute: 10 }));
  expect(cardNode(host, "epsilon")).toBeUndefined();
  expect(pill(host)?.textContent).toBe("1 new update");

  // Leaving card focus while at the top auto-releases held updates.
  const outside = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => !button.closest("[data-lineage-key]"))!;
  await act(async () => {
    outside.focus();
    betaControl.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: outside }));
  });
  await act(async () => {});
  expect(cardNode(host, "epsilon")).toBeDefined();
  expect(pill(host)).toBeUndefined();
});

test("historical backfill passes through at the bottom without incrementing the new updates pill", async () => {
  const feed = store(
    [entry("alpha", "Alpha", { minute: 3 }), entry("beta", "Beta", { minute: 2 })],
    { warm: true, historyPending: true },
  );
  const { host, scrollTo } = await mount(feed.source);
  await scrollTo(300);

  await feed.backfillHistory([entry("older", "Older history", { minute: 0, done: true })]);
  expect(pill(host)).toBeUndefined();
  expect(cardNode(host, "older")).toBeDefined();

  // Subsequent live entries still hold and count normally.
  await feed.add(entry("delta", "Delta", { minute: 9 }));
  expect(cardNode(host, "delta")).toBeUndefined();
  expect(pill(host)?.textContent).toBe("1 new update");
});

test("tapping the pill shows buffered updates immediately even when refreshing fails offline", async () => {
  const feed = store([entry("alpha", "Alpha", { minute: 3 }), entry("beta", "Beta", { minute: 2 })]);
  const { host, main, scrollTo } = await mount(feed.source);
  await scrollTo(300);

  await feed.add(entry("delta", "Delta", { minute: 9 }));
  expect(cardNode(host, "delta")).toBeUndefined();
  expect(pill(host)?.textContent).toBe("1 new update");

  // Even if background refreshes reject while offline, the pill count stays intact and tapping applies the buffered snapshot.
  feed.setFailLoads(true);
  await feed.notify();
  expect(pill(host)?.textContent).toBe("1 new update");

  await act(async () => pill(host)!.click());
  await act(async () => {});
  expect(main.scrollTop).toBe(0);
  expect(cardNode(host, "delta")).toBeDefined();
  expect(pill(host)).toBeUndefined();
});

test("restored scroll position resumes reading hold immediately and consecutive background updates extend the quiet layout window", async () => {
  const feed = store([entry("alpha", "Alpha", { minute: 3 }), entry("beta", "Beta", { minute: 2 }), entry("gamma", "Gamma", { minute: 1 })]);
  const firstMount = await mount(feed.source);
  await firstMount.scrollTo(300);
  await firstMount.unmount();

  // Remounting the same source restores scrollTop === 300 and holds live arrivals without needing a new scroll event.
  const secondMount = await mount(feed.source);
  expect(secondMount.main.scrollTop).toBe(300);
  await feed.add(entry("delta", "Delta", { minute: 9 }));
  expect(cardNode(secondMount.host, "delta")).toBeUndefined();
  expect(pill(secondMount.host)?.textContent).toBe("1 new update");

  // Two background updates 80ms apart clear the earlier 120ms timer and extend the quiet window past 120ms from the first.
  const origSet = window.setTimeout;
  const origClear = window.clearTimeout;
  const quietTimers: { id: number; cleared: boolean; fired: boolean }[] = [];
  window.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay === 120 && typeof fn === "function") {
      const record = { id: 0, cleared: false, fired: false };
      const id = origSet(() => { record.fired = true; fn(...args); }, delay);
      record.id = id;
      quietTimers.push(record);
      return id;
    }
    return origSet(fn, delay, ...args);
  }) as typeof window.setTimeout;
  window.clearTimeout = ((id?: number) => {
    const match = quietTimers.find((timer) => timer.id === id);
    if (match) match.cleared = true;
    return origClear(id);
  }) as typeof window.clearTimeout;

  try {
    await feed.reply("alpha", "Update 1");
    expect(quietTimers.length).toBe(1);
    await clock!.advance(80);
    await feed.reply("beta", "Update 2");
    expect(quietTimers.length).toBe(2);
    expect(quietTimers[0]!.cleared).toBe(true);

    // 150ms after Update 1 (70ms after Update 2): still inside the extended quiet window.
    await clock!.advance(70);
    expect(quietTimers[0]!.fired).toBe(false);
    expect(quietTimers[1]!.fired).toBe(false);

    // Once 120ms elapses from Update 2, the reset timer completes.
    await clock!.advance(60);
    expect(quietTimers[1]!.fired).toBe(true);
  } finally {
    window.setTimeout = origSet;
    window.clearTimeout = origClear;
  }
});
