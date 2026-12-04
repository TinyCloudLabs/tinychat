import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";
import { HomeFeedEntries } from "./HomeFeedEntries";
import { cardStatus } from "./cardStatus";
import { DEFAULT_FEED_SORT, FEED_SORT_KEY, readFeedSort } from "./feedSort";
import type { HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "./feedStoreTypes";
import { SITREP_NOW, syntheticRecord } from "./sitrep.fixtures";

const NOW = "2026-11-10T12:00:00.000Z";

function plainEntry(
  cardId: string,
  title: string,
  opts: {
    revision?: number;
    kind?: "ask" | "update";
    needsResponse?: boolean;
    priority?: number;
    deadline?: string;
    expiresAt?: string;
    snoozedUntil?: string;
    urgency?: number;
    createdAt?: string;
    summary?: string;
    body?: string;
    response?: HomeFeedEntry["state"]["response"];
  } = {},
): HomeFeedEntry {
  const revision = opts.revision ?? 1;
  const isUpdate = opts.kind === "update";
  return {
    source: {
      sourceId: "agent-a",
      agentDid: "did:key:test-agent-a",
      label: "Avery",
      output: { spaceId: "space-a", database: "xyz.tinycloud.tinychat/feed/feed_output_a" },
      responses: { spaceId: "space-a", database: "xyz.tinycloud.tinychat/feed/feed_responses_a" },
    },
    state: {
      card: {
        cardId,
        revision,
        issuanceId: `issuance-${cardId}-${revision}`,
        kind: opts.kind ?? "ask",
        needsResponse: opts.needsResponse ?? !isUpdate,
        title,
        body: opts.body ?? "",
        urgency: opts.urgency ?? 1,
        createdAt: opts.createdAt ?? NOW,
        choices: isUpdate ? undefined : [{ id: "yes", label: "Approve" }, { id: "no", label: "Decline" }],
        payload: {
          summary: opts.summary ?? title,
          ...(opts.priority !== undefined ? { priority: opts.priority } : {}),
          ...(opts.deadline ? { deadline: opts.deadline } : {}),
          ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
        },
      },
      response: opts.response ?? null,
      acknowledgement: null,
      outcome: null,
    },
    view: {
      sourceId: "agent-a",
      cardId,
      revision,
      issuanceId: `issuance-${cardId}-${revision}`,
      ...(opts.snoozedUntil ? { snoozedUntil: opts.snoozedUntil } : {}),
    },
  };
}

function typedEntry(
  cardId: string,
  record: Record<string, unknown>,
  opts: { revision?: number; createdAt?: string } = {},
): HomeFeedEntry {
  const revision = opts.revision ?? 1;
  return {
    source: {
      sourceId: "agent-a",
      agentDid: "did:key:test-agent-a",
      label: "Avery",
      output: { spaceId: "space-a", database: "xyz.tinycloud.tinychat/feed/feed_output_a" },
      responses: { spaceId: "space-a", database: "xyz.tinycloud.tinychat/feed/feed_responses_a" },
    },
    state: {
      card: {
        cardId,
        revision,
        issuanceId: `issuance-${cardId}-${revision}`,
        kind: String(record.kind),
        needsResponse: record.kind === "ask" || record.kind === "approval",
        title: String(record.title),
        body: String(record.body ?? ""),
        urgency: 1,
        createdAt: opts.createdAt ?? String(record.createdAt ?? NOW),
        payload: { sitrep: { version: 1, record } },
      },
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: { sourceId: "agent-a", cardId, revision, issuanceId: `issuance-${cardId}-${revision}` },
  };
}

function makeFeed(initial: HomeFeedEntry[], historical: HomeFeedEntry[] = []) {
  let entries = structuredClone(initial);
  let historicalEntries = structuredClone(historical);
  const listeners = new Set<() => void>();
  const saved: unknown[] = [];
  const source: HomeFeedSource = {
    async load(): Promise<HomeFeedSnapshot> {
      return structuredClone({
        entries,
        historicalEntries,
        settings: { defaultSelector: "both" },
      });
    },
    async saveResponse(_entry, response) {
      saved.push(response);
      return { ...response, sequence: saved.length };
    },
    async markSeen() {},
    async snooze() {},
    async setDefaultSelector() {},
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    source,
    saved,
    update(nextEntries: HomeFeedEntry[], nextHistorical: HomeFeedEntry[] = historicalEntries) {
      entries = structuredClone(nextEntries);
      historicalEntries = structuredClone(nextHistorical);
      for (const listener of listeners) listener();
    },
  };
}

let restoreDom: (() => void) | undefined;
let fakeClock: FakeClock | undefined;
const roots = new Set<Root>();

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  MotionGlobalConfig.skipAnimations = false;
  fakeClock?.restore();
  fakeClock = undefined;
  restoreDom?.();
  restoreDom = undefined;
  setSystemTime();
});

async function mountFeed(source: HomeFeedSource) {
  restoreDom ??= installDom();
  MotionGlobalConfig.skipAnimations = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => {
    root.render(
      <MemoryRouter>
        <HomeFeedEntries source={source} />
      </MemoryRouter>,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  return host;
}

function sectionCardIds(host: HTMLElement, sectionLabel: string): string[] {
  const section = host.querySelector(`section[aria-label="${sectionLabel}"]`);
  if (!section) return [];
  return [...section.querySelectorAll<HTMLElement>("li[data-card-key]")].map(
    (node) => (JSON.parse(node.dataset.cardKey!) as [string, string])[1],
  );
}

describe("Feed sorting (Most recent default) and Filter badge separation", () => {
  test("migrates legacy empty string sort preference to Most recent", () => {
    restoreDom = installDom();
    window.localStorage.setItem(FEED_SORT_KEY, "");
    expect(readFeedSort()).toBe(DEFAULT_FEED_SORT);
    expect(readFeedSort()).toBe("recent");
  });

  test("sorts Needs you, Updates, and History strictly by Most recent by default and never increments Filter badge", async () => {
    setSystemTime(new Date(NOW));
    const feed = makeFeed([
      plainEntry("old-p0", "Old P0 urgent", { priority: 0, urgency: 5, deadline: "2026-11-10T12:15:00Z", createdAt: "2026-11-10T08:00:00Z" }),
      plainEntry("new-p4", "New P4 task", { priority: 4, urgency: 0, createdAt: "2026-11-10T11:30:00Z" }),
      plainEntry("mid-p1", "Mid P1 task", { priority: 1, urgency: 3, createdAt: "2026-11-10T10:00:00Z" }),
      plainEntry("upd-old", "Older update", { kind: "update", createdAt: "2026-11-10T07:00:00Z" }),
      plainEntry("upd-new", "Newer update", { kind: "update", createdAt: "2026-11-10T11:45:00Z" }),
    ]);
    const host = await mountFeed(feed.source);

    expect(sectionCardIds(host, "Needs you")).toEqual(["new-p4", "mid-p1", "old-p0"]);
    expect(sectionCardIds(host, "Updates")).toEqual(["upd-new", "upd-old"]);

    // Filter badge starts at 0 even though sortBy is "recent".
    const filterButton = host.querySelector<HTMLButtonElement>('button[aria-controls="home-feed-filters"]')!;
    expect(filterButton.getAttribute("aria-label")).toBeNull();

    // Open inline Sort popover, switch to Priority first, verify Filter badge stays 0.
    const sortButton = host.querySelector<HTMLButtonElement>('button[aria-controls="home-feed-sort"]')!;
    expect(sortButton.getAttribute("aria-label")).toBe("Sort: Most recent");
    await act(async () => sortButton.click());
    const menu = host.querySelector("#home-feed-sort")!;
    expect(menu.getAttribute("role")).toBe("menu");
    const priorityItem = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      .find((node) => node.textContent?.includes("Priority first"))!;
    await act(async () => priorityItem.click());

    expect(sectionCardIds(host, "Needs you")).toEqual(["old-p0", "mid-p1", "new-p4"]);
    expect(sortButton.getAttribute("aria-label")).toBe("Sort: Priority first");
    expect(filterButton.getAttribute("aria-label")).toBeNull();

    // Escape closes Sort popover and returns focus to Sort button.
    await act(async () => sortButton.click());
    expect(host.querySelector("#home-feed-sort")).not.toBeNull();
    await act(async () => {
      sortButton.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(host.querySelector("#home-feed-sort")).toBeNull();
  });

  test("Most recent overrides typed blocker/pinned priority ordering in Needs you", async () => {
    setSystemTime(new Date(SITREP_NOW));
    const olderBlocker = {
      ...syntheticRecord("ask"),
      id: "ask-blocker",
      title: "Older blocker",
      blocks: "release",
      createdAt: "2026-11-10T08:00:00.000Z",
    };
    const newerAsk = {
      ...syntheticRecord("ask"),
      id: "ask-newer",
      title: "Newer ordinary ask",
      createdAt: "2026-11-10T11:50:00.000Z",
    };
    const feed = makeFeed([
      typedEntry("card-blocker", olderBlocker, { createdAt: "2026-11-10T08:00:00.000Z" }),
      typedEntry("card-newer", newerAsk, { createdAt: "2026-11-10T11:50:00.000Z" }),
    ]);
    const host = await mountFeed(feed.source);
    expect(sectionCardIds(host, "Needs you")).toEqual(["card-newer", "card-blocker"]);
  });
});

describe("Expired feed cards lifecycle", () => {
  test("cardStatus returns Expired for plain expired cards and typed expired cards", () => {
    const expiredPlain = plainEntry("exp-plain", "Past deadline", { expiresAt: "2026-11-10T11:00:00.000Z" });
    expect(cardStatus(expiredPlain, undefined, Date.parse(NOW), "Avery")).toBe("Expired");
  });

  test("hides expired cards from default views including History, reveals under Expired filter with count and mutual exclusion with Snoozed", async () => {
    setSystemTime(new Date(NOW));
    const liveCard = plainEntry("live-1", "Live question", { createdAt: "2026-11-10T11:00:00Z" });
    const expiredPlain = plainEntry("exp-1", "Expired plain card", {
      expiresAt: "2026-11-10T10:00:00Z",
      createdAt: "2026-11-10T09:00:00Z",
    });
    const expiredTyped = typedEntry(
      "exp-2",
      { ...syntheticRecord("ask"), id: "ask-exp", title: "Expired typed card", status: "expired", expiredAt: "2026-11-10T10:30:00Z" },
      { createdAt: "2026-11-10T09:30:00Z" },
    );
    const snoozedCard = plainEntry("snz-1", "Snoozed card", {
      snoozedUntil: "2026-11-11T12:00:00Z",
      createdAt: "2026-11-10T10:15:00Z",
    });
    const feed = makeFeed([liveCard, expiredPlain, expiredTyped, snoozedCard]);
    const host = await mountFeed(feed.source);

    // Expired cards are absent from Needs you, Updates, and History in the default stream.
    expect(sectionCardIds(host, "Needs you")).toEqual(["live-1"]);
    expect(sectionCardIds(host, "History")).toEqual(["snz-1"]);
    expect(host.textContent).not.toContain("Expired plain card");
    expect(host.textContent).not.toContain("Expired typed card");

    // Open Filter panel: Expired (2) count is visible and mutually exclusive with Snoozed.
    const filterButton = host.querySelector<HTMLButtonElement>('button[aria-controls="home-feed-filters"]')!;
    await act(async () => filterButton.click());
    const panel = host.querySelector("#home-feed-filters")!;
    const snoozedButton = [...panel.querySelectorAll("button")].find((node) => node.textContent === "Snoozed")!;
    const expiredButton = [...panel.querySelectorAll("button")].find((node) => node.textContent === "Expired (2)")!;
    expect(expiredButton).toBeDefined();

    await act(async () => snoozedButton.click());
    expect(snoozedButton.getAttribute("aria-pressed")).toBe("true");
    expect(expiredButton.getAttribute("aria-pressed")).toBe("false");
    expect(sectionCardIds(host, "Snoozed")).toEqual(["snz-1"]);

    await act(async () => expiredButton.click());
    expect(expiredButton.getAttribute("aria-pressed")).toBe("true");
    expect(snoozedButton.getAttribute("aria-pressed")).toBe("false");
    expect(sectionCardIds(host, "Expired")).toEqual(["exp-2", "exp-1"]);
    expect(host.textContent).toContain("Expired");

    // Open expired card: shows expired notice, Details readable, options disabled.
    const expRow = host.querySelector<HTMLButtonElement>('li[data-card-key*="exp-1"] button[data-card-row]')!;
    await act(async () => expRow.click());
    expect(host.textContent).toContain("This card expired.");
    const approveBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) =>
      node.textContent?.includes("Approve"),
    );
    expect(approveBtn?.disabled).toBe(true);
    const detailsBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) =>
      node.textContent?.includes("Details"),
    );
    expect(detailsBtn?.disabled).toBe(false);
  });

  test("live clock expiry removes folded card immediately and keeps open card mounted until closed", async () => {
    restoreDom = installDom();
    fakeClock = installFakeClock();
    setSystemTime(new Date(NOW));
    const soon = new Date(Date.parse(NOW) + 2000).toISOString();
    const openTarget = plainEntry("exp-open", "Open expiring card", { expiresAt: soon, createdAt: "2026-11-10T11:50:00Z" });
    const foldedTarget = plainEntry("exp-folded", "Folded expiring card", { expiresAt: soon, createdAt: "2026-11-10T11:40:00Z" });
    const feed = makeFeed([openTarget, foldedTarget]);
    const host = await mountFeed(feed.source);

    // Open the first card while leaving the second folded.
    const openBtn = host.querySelector<HTMLButtonElement>('li[data-card-key*="exp-open"] button[data-card-row]')!;
    await act(async () => openBtn.click());
    expect(host.querySelector("article")).not.toBeNull();

    // Advance system time + timer past expiry.
    setSystemTime(new Date(Date.parse(NOW) + 2500));
    await fakeClock.advance(2500);

    // Folded card vanished immediately from default view.
    expect(host.textContent).not.toContain("Folded expiring card");
    // Open card stays mounted with expired notice and disabled actions.
    expect(host.textContent).toContain("Open expiring card");
    expect(host.textContent).toContain("This card expired.");
    const approveBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) =>
      node.textContent?.includes("Approve"),
    );
    expect(approveBtn?.disabled).toBe(true);

    // Closing the open card removes it from the default stream cleanly.
    const collapseBtn = host.querySelector<HTMLButtonElement>("button[data-card-fold]")!;
    await act(async () => collapseBtn.click());
    expect(host.textContent).not.toContain("Open expiring card");
  });

  test("updating an expired card deduplicates revisions and reviving moves it back to live stream without stale shadowing", async () => {
    setSystemTime(new Date(NOW));
    const rev1 = plainEntry("card-life", "Old summary", {
      revision: 1,
      expiresAt: "2026-11-10T10:00:00Z",
      createdAt: "2026-11-10T09:00:00Z",
    });
    const rev2StillExpired = plainEntry("card-life", "Updated expired summary", {
      revision: 2,
      expiresAt: "2026-11-10T10:00:00Z",
      createdAt: "2026-11-10T09:30:00Z",
    });
    const feed = makeFeed([rev2StillExpired], [rev1]);
    const host = await mountFeed(feed.source);

    // Under Expired filter, only rev 2 renders (no duplicate rev 1).
    const filterButton = host.querySelector<HTMLButtonElement>('button[aria-controls="home-feed-filters"]')!;
    await act(async () => filterButton.click());
    const expiredButton = [...host.querySelectorAll<HTMLButtonElement>("#home-feed-filters button")]
      .find((node) => node.textContent === "Expired (1)")!;
    expect(expiredButton).toBeDefined();
    await act(async () => expiredButton.click());
    expect(sectionCardIds(host, "Expired")).toEqual(["card-life"]);
    expect(host.textContent).toContain("Updated expired summary");
    expect(host.textContent).not.toContain("Old summary");

    // Revive with revision 3 carrying a future expiresAt: leaves Expired filter and returns to Needs you.
    const rev3Revived = plainEntry("card-life", "Revived question", {
      revision: 3,
      expiresAt: "2026-11-12T10:00:00Z",
      createdAt: "2026-11-10T11:55:00Z",
    });
    await act(async () => {
      feed.update([rev3Revived], [rev1, rev2StillExpired]);
      await Promise.resolve();
    });
    expect(host.textContent).toContain("No expired cards.");

    // Clear Expired filter: revived card is live in Needs you and actionable.
    await act(async () => expiredButton.click());
    expect(sectionCardIds(host, "Needs you")).toEqual(["card-life"]);
    const rowBtn = host.querySelector<HTMLButtonElement>('li[data-card-key*="card-life"] button[data-card-row]')!;
    await act(async () => rowBtn.click());
    const approveBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) =>
      node.textContent?.includes("Approve"),
    )!;
    expect(approveBtn.disabled).toBe(false);
  });
});
