import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { createDefaultFeedPolicy } from "./adaptive";
import { EXPANDED_INITIAL_SIZE, EXPANDED_PAGE_SIZE } from "./historyWindow";
import { HomeFeedEntries, type AdaptiveFeedConfig } from "./HomeFeedEntries";
import { FROZEN_SITREP_RECORDS, SITREP_CONTEXT } from "./sitrep.fixtures";
import type { FeedCardLink } from "./feedCardLink";
import type { HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";

class TrackingObserver {
  static all: TrackingObserver[] = [];
  targets = new Set<Element>();
  constructor(readonly callback: IntersectionObserverCallback, readonly options?: IntersectionObserverInit) {
    TrackingObserver.all.push(this);
  }
  observe(target: Element) { this.targets.add(target); }
  unobserve(target: Element) { this.targets.delete(target); }
  disconnect() { this.targets.clear(); }
  takeRecords() { return []; }
}

function buildD2Feed360(): HomeFeedEntry[] {
  const baseMs = Date.parse("2026-12-17T12:00:00Z");
  const out: HomeFeedEntry[] = [];
  const makeSource = (index: number) => ({
    sourceId: `agent-${index % 6}`,
    agentDid: `did:key:d2-agent-${index % 6}`,
    label: `Agent ${index % 6}`,
    output: { spaceId: "d2-space", database: `xyz.tinycloud.tinychat/feed_output_${index % 6}` },
    responses: { spaceId: "d2-space", database: `xyz.tinycloud.tinychat/feed_responses_${index % 6}` },
  });

  // 72 plain decision cards (Needs you)
  for (let i = 0; i < 72; i += 1) {
    const cardId = `decision-${String(i).padStart(3, "0")}`;
    out.push({
      source: makeSource(i),
      state: {
        card: {
          cardId, revision: 1, issuanceId: `iss-${cardId}`, kind: "ask", needsResponse: true,
          title: `Decision ${i}`, body: `Details for decision ${i} with **markdown** body.`, urgency: 2,
          createdAt: new Date(baseMs - i * 60_000).toISOString(),
          choices: [{ id: "go", label: "Approve" }, { id: "hold", label: "Hold" }],
        },
        response: null, acknowledgement: null, outcome: null,
      },
      view: { sourceId: `agent-${i % 6}`, cardId, revision: 1, issuanceId: `iss-${cardId}` },
    });
  }

  // 180 plain update cards (Updates)
  for (let i = 0; i < 180; i += 1) {
    const cardId = `update-${String(i).padStart(3, "0")}`;
    out.push({
      source: makeSource(i),
      state: {
        card: {
          cardId, revision: 1, issuanceId: `iss-${cardId}`, kind: "info", needsResponse: false,
          title: `Update ${i}`, body: `Summary body for update ${i}.`, urgency: 1,
          createdAt: new Date(baseMs - (72 + i) * 60_000).toISOString(),
          payload: { summary: `Update ${i} summary` },
        },
        response: null, acknowledgement: null, outcome: null,
      },
      view: { sourceId: `agent-${i % 6}`, cardId, revision: 1, issuanceId: `iss-${cardId}` },
    });
  }

  // 108 typed sitrep cards (mix of needsResponse true/false)
  for (let i = 0; i < 108; i += 1) {
    const template = FROZEN_SITREP_RECORDS[i % FROZEN_SITREP_RECORDS.length]!;
    const cardId = `sitrep-${String(i).padStart(3, "0")}`;
    const record: Record<string, unknown> = {
      ...structuredClone(template),
      id: template.kind === "claim" ? `T-${String(i + 100).padStart(3, "0")}` : `${String(template.kind)}-d2-${i}`,
      title: `Sitrep ${i}`,
      createdAt: new Date(baseMs - (252 + i) * 60_000).toISOString(),
      updatedAt: new Date(baseMs - (252 + i) * 60_000).toISOString(),
    };
    if ("context" in template) record.context = SITREP_CONTEXT;
    out.push({
      source: makeSource(i),
      state: {
        card: {
          cardId, revision: 1, issuanceId: `iss-${cardId}`, kind: String(template.kind),
          needsResponse: i % 3 === 0, title: `Sitrep ${i}`, body: "", urgency: 1,
          createdAt: new Date(baseMs - (252 + i) * 60_000).toISOString(),
          payload: { sitrep: { version: 1, record } },
        },
        response: null, acknowledgement: null, outcome: null,
      },
      view: { sourceId: `agent-${i % 6}`, cardId, revision: 1, issuanceId: `iss-${cardId}` },
    });
  }

  return out;
}

let restore: (() => void) | undefined;
const roots = new Set<Root>();
const originalFetch = globalThis.fetch;

beforeEach(() => { TrackingObserver.all = []; });
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  globalThis.fetch = originalFetch;
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  MotionGlobalConfig.skipAnimations = false;
  restore?.();
  restore = undefined;
});

function feedSource(entries: HomeFeedEntry[]): HomeFeedSource {
  const snapshot = { entries, settings: { defaultSelector: "both" as const } };
  return {
    currentSnapshot: () => snapshot,
    load: async () => snapshot,
    async saveResponse() { throw new Error("unused"); },
    async markSeen() {},
    async snooze() {},
    async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };
}

async function mountExpanded(entries: HomeFeedEntry[], linked?: FeedCardLink) {
  restore ??= installDom();
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = TrackingObserver;
  MotionGlobalConfig.skipAnimations = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  const adaptive: AdaptiveFeedConfig = { enabled: true, policy: createDefaultFeedPolicy(), defaultSort: "recent" };
  const start = performance.now();
  await act(async () => {
    root.render(<MemoryRouter><HomeFeedEntries source={feedSource(entries)} adaptive={adaptive} {...(linked ? { linked } : {})} /></MemoryRouter>);
  });
  const mountMs = performance.now() - start;
  await act(async () => {});
  return { host, mountMs };
}

test("360-card live Expanded feed windows initial DOM slice, bounds observed nodes, and loads more on scroll or tap", async () => {
  const entries = buildD2Feed360();
  expect(entries).toHaveLength(360);

  const { host, mountMs } = await mountExpanded(entries);
  const needsSection = host.querySelector<HTMLElement>('section[data-stream="needs"]')!;
  const updatesSection = host.querySelector<HTMLElement>('section[data-stream="updates"]')!;
  expect(needsSection).not.toBeNull();
  expect(updatesSection).not.toBeNull();

  // Only the initial slice of each live section is mounted (24 cards instead of 360).
  const needsCards = needsSection.querySelectorAll("li[data-card-key]");
  const updatesCards = updatesSection.querySelectorAll("li[data-card-key]");
  expect(needsCards).toHaveLength(EXPANDED_INITIAL_SIZE);
  expect(updatesCards).toHaveLength(EXPANDED_INITIAL_SIZE);
  expect(host.querySelectorAll("li[data-card-key]")).toHaveLength(EXPANDED_INITIAL_SIZE * 2);

  // Total DOM node count stays dramatically bounded compared to ~20k+ unwindowed.
  const totalDomNodes = host.querySelectorAll("*").length;
  expect(totalDomNodes).toBeLessThan(3500);
  expect(mountMs).toBeLessThan(2000);

  // Expanded cards render as plain <li> without Motion morph class overhead.
  expect(needsCards[0]?.className).not.toContain("data-[morphing]:overflow-clip");

  // IntersectionObserver for expanded-seen only observes the 24 mounted cards (not all 360).
  const observedCardTargets = TrackingObserver.all.flatMap((obs) =>
    [...obs.targets].filter((el) => el.matches("li[data-card-key]")),
  );
  expect(observedCardTargets).toHaveLength(EXPANDED_INITIAL_SIZE * 2);

  // Upper section sentinel ignores intersections peeking near the top of the viewport (anti-scroll-jump guard).
  const needsSentinel = needsSection.querySelector<HTMLElement>('[data-expanded-sentinel="needs"]')!;
  const sentinelObserver = TrackingObserver.all.find((obs) => obs.targets.has(needsSentinel))!;
  expect(sentinelObserver).toBeDefined();
  await act(async () => {
    sentinelObserver.callback(
      [{
        target: needsSentinel,
        isIntersecting: true,
        boundingClientRect: { top: 20, height: 40 },
        rootBounds: { top: 0, height: 800 },
      } as unknown as IntersectionObserverEntry],
      sentinelObserver as unknown as IntersectionObserver,
    );
  });
  expect(needsSection.querySelectorAll("li[data-card-key]")).toHaveLength(EXPANDED_INITIAL_SIZE);

  // Scrolling down into the upper section sentinel mounts the next page automatically.
  await act(async () => {
    sentinelObserver.callback(
      [{
        target: needsSentinel,
        isIntersecting: true,
        boundingClientRect: { top: 760, height: 40 },
        rootBounds: { top: 0, height: 800 },
      } as unknown as IntersectionObserverEntry],
      sentinelObserver as unknown as IntersectionObserver,
    );
  });
  expect(needsSection.querySelectorAll("li[data-card-key]")).toHaveLength(EXPANDED_INITIAL_SIZE + EXPANDED_PAGE_SIZE);

  // Newly mounted Expanded cards are immediately registered on the expanded-seen IntersectionObserver.
  const observedAfterExpand = TrackingObserver.all.flatMap((obs) =>
    [...obs.targets].filter((el) => el.matches("li[data-card-key]")),
  );
  expect(observedAfterExpand).toHaveLength(EXPANDED_INITIAL_SIZE * 2 + EXPANDED_PAGE_SIZE);

  // Manual "Show more" button on Updates has section-aware accessible label, roomier px-3 focus ring, and mounts the next page.
  const updatesMore = updatesSection.querySelector<HTMLButtonElement>('button[data-expanded-more="updates"]')!;
  expect(updatesMore).not.toBeNull();
  expect(updatesMore.getAttribute("aria-label")).toMatch(/^Show 16 more of \d+ cards in Updates$/);
  expect(updatesMore.className).toContain("px-3");
  await act(async () => updatesMore.click());
  expect(updatesSection.querySelectorAll("li[data-card-key]")).toHaveLength(EXPANDED_INITIAL_SIZE + EXPANDED_PAGE_SIZE);
});

test("section-aware Show more aria-label uses singular wording when 1 card remains hidden", async () => {
  const entries = buildD2Feed360().filter((e) => e.state.card.cardId.startsWith("decision-")).slice(0, EXPANDED_INITIAL_SIZE + 1);
  const { host } = await mountExpanded(entries);
  const more = host.querySelector<HTMLButtonElement>('button[data-expanded-more="needs"]')!;
  expect(more).not.toBeNull();
  expect(more.getAttribute("aria-label")).toBe("Show 1 more card in Needs you");
  expect(more.textContent?.trim()).toBe("Show 1 more");
});

test("programmatic FeedMap goToSection suppresses upper sentinel auto-expansion until scrollend", async () => {
  const entries = buildD2Feed360();
  const { host } = await mountExpanded(entries);
  const main = host.querySelector<HTMLElement>("main")!;
  const needsSection = host.querySelector<HTMLElement>('section[data-stream="needs"]')!;
  const needsSentinel = needsSection.querySelector<HTMLElement>('[data-expanded-sentinel="needs"]')!;
  const sentinelObserver = TrackingObserver.all.find((obs) => obs.targets.has(needsSentinel))!;
  expect(sentinelObserver).toBeDefined();

  // Tapping Updates in the FeedMap starts a programmatic scroll past Needs you.
  const updatesTab = host.querySelector<HTMLButtonElement>('button[data-feed-map-section="updates"]')!;
  expect(updatesTab).not.toBeNull();
  await act(async () => updatesTab.click());

  // While programmatic scroll is in flight, crossing Needs you's sentinel must NOT inject cards above Updates.
  await act(async () => {
    sentinelObserver.callback(
      [{
        target: needsSentinel,
        isIntersecting: true,
        boundingClientRect: { top: 760, height: 40 },
        rootBounds: { top: 0, height: 800 },
      } as unknown as IntersectionObserverEntry],
      sentinelObserver as unknown as IntersectionObserver,
    );
  });
  expect(needsSection.querySelectorAll("li[data-card-key]")).toHaveLength(EXPANDED_INITIAL_SIZE);

  // Once scrollend fires, user scrolling down into the sentinel resumes progressive expansion.
  await act(async () => { main.dispatchEvent(new Event("scrollend")); });
  await act(async () => {
    sentinelObserver.callback(
      [{
        target: needsSentinel,
        isIntersecting: true,
        boundingClientRect: { top: 760, height: 40 },
        rootBounds: { top: 0, height: 800 },
      } as unknown as IntersectionObserverEntry],
      sentinelObserver as unknown as IntersectionObserver,
    );
  });
  expect(needsSection.querySelectorAll("li[data-card-key]")).toHaveLength(EXPANDED_INITIAL_SIZE + EXPANDED_PAGE_SIZE);
});

test("returning from the Agents page re-attaches both progressive scroll and expandedSeen observers", async () => {
  const entries = buildD2Feed360();
  const { host } = await mountExpanded(entries);
  const agentsPill = host.querySelector<HTMLButtonElement>('button[aria-label^="Agents"]')!;
  expect(agentsPill).not.toBeNull();

  // Open Agents page: Feed sections unmount and observers disconnect cleanly.
  await act(async () => agentsPill.click());
  expect(host.querySelector('section[data-stream="needs"]')).toBeNull();

  // Return to Feed: sections re-mount and fresh observers must attach to the new DOM nodes.
  const countBeforeReturn = TrackingObserver.all.length;
  await act(async () => agentsPill.click());
  const needsSection = host.querySelector<HTMLElement>('section[data-stream="needs"]')!;
  expect(needsSection).not.toBeNull();
  const newObservers = TrackingObserver.all.slice(countBeforeReturn);

  // 1. expandedSeen observer re-attached to the newly mounted <li> nodes.
  const newCardTargets = newObservers.flatMap((obs) =>
    [...obs.targets].filter((el) => el.matches("li[data-card-key]") && host.contains(el)),
  );
  expect(newCardTargets).toHaveLength(EXPANDED_INITIAL_SIZE * 2);

  // 2. Sentinel observer re-attached to the newly mounted sentinel and expands on scroll.
  const needsSentinel = needsSection.querySelector<HTMLElement>('[data-expanded-sentinel="needs"]')!;
  const newSentinelObserver = newObservers.find((obs) => obs.targets.has(needsSentinel));
  expect(newSentinelObserver).toBeDefined();
  await act(async () => {
    newSentinelObserver!.callback(
      [{
        target: needsSentinel,
        isIntersecting: true,
        boundingClientRect: { top: 760, height: 40 },
        rootBounds: { top: 0, height: 800 },
      } as unknown as IntersectionObserverEntry],
      newSentinelObserver as unknown as IntersectionObserver,
    );
  });
  expect(needsSection.querySelectorAll("li[data-card-key]")).toHaveLength(EXPANDED_INITIAL_SIZE + EXPANDED_PAGE_SIZE);
});

test("re-sorting or toggling Decide resets expanded live section limits back to the initial slice", async () => {
  const entries = buildD2Feed360();
  const { host } = await mountExpanded(entries);
  const needsSection = host.querySelector<HTMLElement>('section[data-stream="needs"]')!;
  const needsMore = needsSection.querySelector<HTMLButtonElement>('button[data-expanded-more="needs"]')!;
  await act(async () => needsMore.click());
  expect(needsSection.querySelectorAll("li[data-card-key]")).toHaveLength(EXPANDED_INITIAL_SIZE + EXPANDED_PAGE_SIZE);

  // Toggling Decide resets liveLimits back to EXPANDED_INITIAL_SIZE.
  const decideBtn = host.querySelector<HTMLButtonElement>('button[aria-pressed]')!;
  await act(async () => decideBtn.click());
  expect(host.querySelector<HTMLElement>('section[data-stream="needs"]')!.querySelectorAll("li[data-card-key]")).toHaveLength(EXPANDED_INITIAL_SIZE);

  // Expand again, then change Sort order and verify liveLimits resets cleanly.
  await act(async () => decideBtn.click());
  const moreAgain = host.querySelector<HTMLButtonElement>('button[data-expanded-more="needs"]')!;
  await act(async () => moreAgain.click());
  expect(host.querySelector<HTMLElement>('section[data-stream="needs"]')!.querySelectorAll("li[data-card-key]")).toHaveLength(EXPANDED_INITIAL_SIZE + EXPANDED_PAGE_SIZE);

  const sortBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.getAttribute("aria-controls") === "home-feed-sort")!;
  expect(sortBtn).toBeDefined();
  await act(async () => sortBtn.click());
  const sortItem = [...host.querySelectorAll<HTMLButtonElement>('#home-feed-sort [role="menuitemradio"]')]
    .find((btn) => btn.getAttribute("aria-checked") === "false")!;
  expect(sortItem).toBeDefined();
  await act(async () => sortItem.click());
  expect(host.querySelector<HTMLElement>('section[data-stream="needs"]')!.querySelectorAll("li[data-card-key]")).toHaveLength(EXPANDED_INITIAL_SIZE);
});

test("deep-linking a live Expanded card past the initial slice pins and mounts it", async () => {
  const entries = buildD2Feed360();
  const { host } = await mountExpanded(entries, { cardId: "update-100", visit: "visit-100" } as FeedCardLink);
  const row = host.querySelector<HTMLElement>('li[data-card-key*="update-100"]');
  expect(row).not.toBeNull();
  expect(row?.textContent).toContain("Update 100");
});

test("switching between Expanded and Compact resets live window cleanly without errors", async () => {
  const entries = buildD2Feed360();
  const { host } = await mountExpanded(entries);
  expect(host.querySelectorAll("li[data-card-key]")).toHaveLength(EXPANDED_INITIAL_SIZE * 2);

  const compactRadio = [...host.querySelectorAll<HTMLButtonElement>('[data-feed-view-switcher] [role="radio"]')]
    .find((btn) => btn.textContent?.includes("Compact"))!;
  const expandedRadio = [...host.querySelectorAll<HTMLButtonElement>('[data-feed-view-switcher] [role="radio"]')]
    .find((btn) => btn.textContent?.includes("Feed"))!;
  expect(compactRadio).toBeDefined();
  expect(expandedRadio).toBeDefined();

  await act(async () => compactRadio.click());
  expect(host.querySelectorAll('button[data-expanded-more]')).toHaveLength(0);

  await act(async () => expandedRadio.click());
  expect(host.querySelectorAll("li[data-card-key]")).toHaveLength(EXPANDED_INITIAL_SIZE * 2);
});
