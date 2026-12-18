import { ownerActionMessage } from "./ownerActions";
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
import { emptySitrepOwnerData } from "@tinyboilerplate/core/feed/sitrep";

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
  opts: { revision?: number; createdAt?: string; needsResponse?: boolean; owner?: HomeFeedEntry["owner"] } = {},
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
        needsResponse: opts.needsResponse ?? (record.kind === "ask" || record.kind === "approval"),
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
    ...(opts.owner ? { owner: opts.owner } : {}),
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
    async sendOwnerAction(entry, action) {
      const { cardId, revision, issuanceId } = entry.state.card;
      const { message, payload } = ownerActionMessage(action, { cardId, revision, issuanceId, responseId: crypto.randomUUID() }, new Date().toISOString());
      saved.push(message);
      return { ...message, payloadType: payload.type, payloadVersion: payload.version, sequence: saved.length };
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

function rowText(host: HTMLElement, cardId: string): string {
  const row = [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].find((node) => (JSON.parse(node.dataset.cardKey!) as [string, string])[1] === cardId);
  expect(row).toBeDefined();
  return row!.textContent ?? "";
}

function hasButton(scope: ParentNode, label: string): boolean {
  return [...scope.querySelectorAll("button")].some((node) => node.textContent?.trim() === label);
}

function sectionCardIds(host: HTMLElement, sectionLabel: string): string[] {
  const section = host.querySelector(`section[aria-label="${sectionLabel}"]`);
  if (!section) return [];
  return [...section.querySelectorAll<HTMLElement>("li[data-card-key]")].map(
    (node) => (JSON.parse(node.dataset.cardKey!) as [string, string])[1],
  );
}

async function expandHistory(host: HTMLElement) {
  const toggle = host.querySelector<HTMLButtonElement>('section[aria-label="History"] button[data-history-toggle][aria-expanded="false"]');
  if (toggle) await act(async () => toggle.click());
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

  test("expired cards leave Needs you for History, marked Expired, and the Expired filter keeps its count and mutual exclusion with Snoozed", async () => {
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

    // Expired cards are out of Needs you and Updates, and in History (collapsed by default) with an Expired status.
    expect(sectionCardIds(host, "Needs you")).toEqual(["live-1"]);
    expect(sectionCardIds(host, "Updates")).toEqual([]);
    await expandHistory(host);
    expect(sectionCardIds(host, "History")).toEqual(["snz-1", "exp-2", "exp-1"]);
    expect(rowText(host, "exp-1")).toContain("Expired");
    expect(rowText(host, "exp-2")).toContain("Expired");
    expect(rowText(host, "snz-1")).not.toContain("Expired");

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

    // Open expired card: says it is now expired and when, and can still be answered late, with a line saying the
    // agent may no longer be waiting. Ask me later stays hidden. (Changed: an expired card used to lock its options.)
    const expRow = host.querySelector<HTMLButtonElement>('li[data-card-key*="exp-1"] button[data-card-row]')!;
    await act(async () => expRow.click());
    expect(host.textContent).toContain("This card is now expired · ");
    expect(host.textContent).not.toContain("Matters until");
    expect(host.textContent).toContain("You can still answer. Avery may no longer be waiting for it.");
    expect(host.textContent).toContain("Your own answer");
    expect(hasButton(host, "Ask me later")).toBe(false);
    const approveBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) =>
      node.textContent?.includes("Approve"),
    );
    expect(approveBtn?.disabled).toBe(false);
    const detailsBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) =>
      node.textContent?.includes("Details"),
    );
    expect(detailsBtn?.disabled).toBe(false);
  });

  test("live clock expiry moves a folded card to History at once and keeps an open card in place until folded", async () => {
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

    // Folded card moved to History at once, marked Expired.
    expect(sectionCardIds(host, "Needs you")).toEqual(["exp-open"]);
    await expandHistory(host);
    expect(sectionCardIds(host, "History")).toEqual(["exp-folded"]);
    expect(rowText(host, "exp-folded")).toContain("Expired");
    // Open card stays mounted in place (not also in History), says it is now expired, and the late-answer line appears
    // live while its options stay usable. (Changed: the open card used to lock its actions at expiry.)
    expect(host.textContent).toContain("Open expiring card");
    expect(host.textContent).toContain("This card is now expired · ");
    expect(host.textContent).not.toContain("Matters until");
    expect(host.textContent).toContain("You can still answer. Avery may no longer be waiting for it.");
    const approveBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) =>
      node.textContent?.includes("Approve"),
    );
    expect(approveBtn?.disabled).toBe(false);
    expect(host.textContent).toContain("Your own answer");
    expect(hasButton(host, "Ask me later")).toBe(false);

    // Folding the open card moves it to History.
    const collapseBtn = host.querySelector<HTMLButtonElement>("button[data-card-fold]")!;
    await act(async () => collapseBtn.click());
    expect(sectionCardIds(host, "Needs you")).toEqual([]);
    expect(sectionCardIds(host, "History")).toEqual(["exp-open", "exp-folded"]);
    expect(host.querySelector("article")).toBeNull();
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

/** The open card (an article) whose title is `title`. */
function article(host: HTMLElement, title: string): HTMLElement {
  const found = [...host.querySelectorAll<HTMLElement>("article")].find((node) => [...node.querySelectorAll("h2")].some((heading) => heading.textContent === title));
  expect(found).toBeDefined();
  return found!;
}

async function openRow(host: HTMLElement, cardId: string) {
  const row = host.querySelector<HTMLButtonElement>(`li[data-card-key*="${cardId}"] button[data-card-row]`);
  expect(row).not.toBeNull();
  await act(async () => row!.click());
}

async function openDetails(scope: HTMLElement) {
  const toggle = [...scope.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find((node) => node.textContent?.trim().startsWith("Details"));
  expect(toggle).toBeDefined();
  await act(async () => toggle!.click());
}

/**
 * An open typed ask past its expiry: it says so once, in the past, and can still be answered late, with a line saying
 * the agent may no longer be waiting. Snooze, drop and go-ahead stay hidden. (Changed: an expired ask used to offer
 * nothing to act on; the spec now lets a late answer through.)
 */
function expectExpiredAsk(card: HTMLElement) {
  expect(card.textContent).toContain("This card is now expired · ");
  expect(card.textContent).not.toMatch(/Expires /);
  expect(card.textContent).toContain("You can still answer. Avery may no longer be waiting for it.");
  expect(card.textContent).toContain("Your own answer");
  expect(card.textContent).toContain("Leave a comment for");
  for (const label of ["Ask me later", "Drop this card", "Fine, go ahead"]) expect(hasButton(card, label)).toBe(false);
  expect(card.textContent).not.toContain("goes ahead with");
}

const owner = (answers: { action: "answer" | "drop"; at: string; choice?: string }[], id: string) => ({
  ...emptySitrepOwnerData(),
  answers: answers.map((answer, index) => ({ sourceKey: `answer-${index}`, card: { kind: "ask" as const, id }, value: { askId: id, text: "", ...answer } })),
});

describe("Typed cards past their expiry", () => {
  test("a typed ask past its explicit expiresAt is in History, marked Expired, its options still answerable, with snooze, drop and pin hidden", async () => {
    setSystemTime(new Date(NOW));
    const ask = { ...syntheticRecord("ask"), id: "ask-explicit", title: "Explicitly expired ask", expiresAt: "2026-11-10T11:00:00.000Z" };
    const live = { ...syntheticRecord("ask"), id: "ask-live", title: "Live typed ask", expiresAt: "2026-11-11T11:00:00.000Z" };
    const feed = makeFeed([typedEntry("card-explicit", ask), typedEntry("card-live", live)]);
    const host = await mountFeed(feed.source);
    expect(sectionCardIds(host, "Needs you")).toEqual(["card-live"]);
    await expandHistory(host);
    expect(sectionCardIds(host, "History")).toEqual(["card-explicit"]);
    expect(rowText(host, "card-explicit")).toContain("Expired");

    // The live ask, for contrast, offers snooze, drop and pin, which the expired one does not.
    if (!host.querySelector('li[data-card-key*="card-live"] article')) await openRow(host, "card-live");
    const liveCard = article(host, "Live typed ask");
    expect(hasButton(liveCard, "Ask me later")).toBe(true);
    expect(hasButton(liveCard, "Drop this card")).toBe(true);
    expect(liveCard.textContent).toContain("Your own answer");
    expect(liveCard.textContent).toContain("Expires ");

    await openRow(host, "card-explicit");
    const card = article(host, "Explicitly expired ask");
    expectExpiredAsk(card);
    const option = [...card.querySelectorAll<HTMLButtonElement>("fieldset button")].find((node) => node.textContent?.startsWith("Careful option"));
    expect(option?.disabled).toBe(false);
    await openDetails(card);
    expect(hasButton(card, "Pin to top")).toBe(false);
    expect(card.textContent).not.toContain("Your agents don't see this.");
    expect(card.textContent).not.toContain("You can still choose");

    // Folded again, it stays in History, and its row takes focus back.
    const fold = card.querySelector<HTMLButtonElement>("button[data-card-fold]")!;
    await act(async () => fold.click());
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))); });
    expect(sectionCardIds(host, "History")).toEqual(["card-explicit"]);
    expect(sectionCardIds(host, "Needs you")).toEqual(["card-live"]);
    expect(host.querySelector('li[data-card-key*="card-explicit"] article')).toBeNull();
  });

  test("a typed ask past its urgency-default expiry and a task past its expiresAt are in History, marked Expired", async () => {
    setSystemTime(new Date(NOW));
    // Urgency 4: a day after it was created.
    const ask = { ...syntheticRecord("ask"), id: "ask-default", title: "Urgent ask left a day", urgency: 4, createdAt: "2026-11-09T11:00:00.000Z", askedAt: "2026-11-09T11:00:00.000Z", updatedAt: "2026-11-09T11:00:00.000Z" };
    const task = { ...syntheticRecord("task"), id: "task-expired", title: "Expired typed task", expiresAt: "2026-11-10T11:30:00.000Z" };
    const feed = makeFeed([typedEntry("card-default", ask), typedEntry("card-task", task, { needsResponse: true })]);
    const host = await mountFeed(feed.source);
    expect(sectionCardIds(host, "Needs you")).toEqual([]);
    await expandHistory(host);
    expect(sectionCardIds(host, "History").sort()).toEqual(["card-default", "card-task"]);
    expect(rowText(host, "card-default")).toContain("Expired");
    expect(rowText(host, "card-task")).toContain("Expired");

    await openRow(host, "card-default");
    expectExpiredAsk(article(host, "Urgent ask left a day"));
    await openRow(host, "card-task");
    const taskCard = article(host, "Expired typed task");
    // An expired task can still be marked done late. (Changed: Mark done used to be hidden.)
    expect(taskCard.textContent).toContain("This card is now expired · ");
    expect(hasButton(taskCard, "Mark done")).toBe(true);
    expect(taskCard.textContent).toContain("You can still mark it done. Avery may no longer be waiting for it.");
    expect(taskCard.textContent).not.toContain("Goes to");
    for (const label of ["Ask me later", "Drop this card"]) expect(hasButton(taskCard, label)).toBe(false);
  });

  test("a live clock past a typed ask's expiry moves a folded card to History and keeps the open one in place until folded", async () => {
    restoreDom = installDom();
    fakeClock = installFakeClock();
    setSystemTime(new Date(NOW));
    const soon = new Date(Date.parse(NOW) + 2000).toISOString();
    const openAsk = { ...syntheticRecord("ask"), id: "ask-open", title: "Open typed ask", expiresAt: soon };
    const foldedAsk = { ...syntheticRecord("ask"), id: "ask-folded", title: "Folded typed ask", expiresAt: soon };
    const feed = makeFeed([
      typedEntry("card-open", openAsk, { createdAt: "2026-11-10T11:50:00.000Z" }),
      typedEntry("card-folded", foldedAsk, { createdAt: "2026-11-10T11:40:00.000Z" }),
    ]);
    const host = await mountFeed(feed.source);
    if (!host.querySelector('li[data-card-key*="card-open"] article')) await openRow(host, "card-open");
    const before = article(host, "Open typed ask");
    expect(hasButton(before, "Drop this card")).toBe(true);
    expect(before.textContent).toContain("Expires ");

    setSystemTime(new Date(Date.parse(NOW) + 2500));
    await fakeClock.advance(2500);

    expect(sectionCardIds(host, "Needs you")).toEqual(["card-open"]);
    await expandHistory(host);
    expect(sectionCardIds(host, "History")).toEqual(["card-folded"]);
    expect(rowText(host, "card-folded")).toContain("Expired");
    expectExpiredAsk(article(host, "Open typed ask"));

    const fold = article(host, "Open typed ask").querySelector<HTMLButtonElement>("button[data-card-fold]")!;
    await act(async () => fold.click());
    expect(sectionCardIds(host, "Needs you")).toEqual([]);
    expect(sectionCardIds(host, "History")).toEqual(["card-open", "card-folded"]);
    expect(rowText(host, "card-open")).toContain("Expired");
  });
});

describe("Cards that are over keep their word past their original expiry", () => {
  test("answered, closed and dropped typed asks, and answered and resolved plain cards, never read Expired", async () => {
    setSystemTime(new Date(NOW));
    const past = "2026-11-10T11:00:00.000Z";
    const answeredAsk = { ...syntheticRecord("ask"), id: "ask-answered", title: "Answered typed ask", expiresAt: past };
    const closedAsk = { ...syntheticRecord("ask"), id: "ask-closed", title: "Closed typed ask", status: "answered", expiresAt: past };
    const droppedAsk = { ...syntheticRecord("ask"), id: "ask-dropped", title: "Dropped typed ask", expiresAt: past };
    const answeredPlain = plainEntry("plain-answered", "Answered plain card", {
      expiresAt: past,
      response: { cardId: "plain-answered", revision: 1, issuanceId: "issuance-plain-answered-1", responseId: "r-1", sequence: 1, kind: "answer", createdAt: "2026-11-10T10:00:00.000Z" },
    });
    const resolvedPlain = plainEntry("plain-resolved", "Resolved plain card", { expiresAt: past });
    resolvedPlain.state.card.payload = { ...resolvedPlain.state.card.payload, resolution: { state: "resolved", reason: "Merged upstream" } };
    const feed = makeFeed([
      typedEntry("card-answered", answeredAsk, { owner: owner([{ action: "answer", choice: "careful", at: "2026-11-10T10:00:00.000Z" }], "ask-answered") }),
      typedEntry("card-closed", closedAsk),
      typedEntry("card-dropped", droppedAsk, { owner: owner([{ action: "drop", at: "2026-11-10T10:00:00.000Z" }], "ask-dropped") }),
      answeredPlain,
      resolvedPlain,
    ]);
    const host = await mountFeed(feed.source);
    expect(sectionCardIds(host, "Needs you")).toEqual([]);
    await expandHistory(host);
    expect(rowText(host, "card-closed")).toContain("Answered");
    expect(rowText(host, "card-dropped")).toContain("Dropped");
    expect(rowText(host, "plain-resolved")).toContain("Resolved");
    for (const id of ["card-closed", "card-dropped", "plain-resolved"]) expect(rowText(host, id)).not.toContain("Expired");

    // Nothing reads Expired, whether in History or waiting on the agent in Pending.
    const pending = host.querySelector<HTMLButtonElement>('section[aria-label="Pending"] > button[aria-expanded="false"]');
    if (pending) await act(async () => pending.click());
    expect(rowText(host, "card-answered")).not.toContain("Expired");
    expect(rowText(host, "plain-answered")).not.toContain("Expired");

    // Open, the closed ask has no future-tense expiry for a time already gone, and no expired banner.
    await openRow(host, "card-closed");
    const closed = article(host, "Closed typed ask");
    expect(closed.textContent).not.toContain("This card is now expired");
    expect(closed.textContent).not.toMatch(/Expires /);
    await openRow(host, "plain-answered");
    const plain = article(host, "Answered plain card");
    expect(plain.textContent).not.toContain("This card is now expired");
    expect(plain.textContent).not.toContain("Matters until");
  });
});

// Changed: these used to assert that an answer counting down at expiry is dropped. A late answer is now sent.
describe("An answer counting down at expiry still goes", () => {
  test("a plain answer counting down when its card expires is sent, even when the page is hidden before the clock moves", async () => {
    restoreDom = installDom();
    fakeClock = installFakeClock();
    setSystemTime(new Date(NOW));
    const soon = new Date(Date.parse(NOW) + 2000).toISOString();
    const feed = makeFeed([plainEntry("plain-soon", "Expiring plain card", { expiresAt: soon }), plainEntry("plain-later", "Later plain card", { expiresAt: "2026-11-11T12:00:00.000Z" })]);
    const host = await mountFeed(feed.source);
    for (const [cardId, title] of [["plain-soon", "Expiring plain card"], ["plain-later", "Later plain card"]] as const) {
      if (!host.querySelector(`li[data-card-key*="${cardId}"] article`)) await openRow(host, cardId);
      const approve = [...article(host, title).querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.includes("Approve"))!;
      await act(async () => approve.click());
    }
    // Past the expiry by the wall clock, before the Feed's own clock has moved: the page closes and every count ends.
    setSystemTime(new Date(Date.parse(NOW) + 2500));
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    expect(feed.saved).toEqual(expect.arrayContaining([expect.objectContaining({ cardId: "plain-soon", choiceId: "yes" }), expect.objectContaining({ cardId: "plain-later", choiceId: "yes" })]));
    expect(feed.saved).toHaveLength(2);
  });

  test("a typed answer counting down when its ask expires is sent, even when the page is hidden before the clock moves", async () => {
    restoreDom = installDom();
    fakeClock = installFakeClock();
    setSystemTime(new Date(NOW));
    const soon = new Date(Date.parse(NOW) + 2000).toISOString();
    const feed = makeFeed([typedEntry("card-soon", { ...syntheticRecord("ask"), id: "ask-soon", title: "Expiring typed ask", expiresAt: soon })]);
    const host = await mountFeed(feed.source);
    if (!host.querySelector('li[data-card-key*="card-soon"] article')) await openRow(host, "card-soon");
    const option = [...article(host, "Expiring typed ask").querySelectorAll<HTMLButtonElement>("fieldset button")].find((node) => node.textContent?.startsWith("Careful option"))!;
    await act(async () => option.click());
    setSystemTime(new Date(Date.parse(NOW) + 2500));
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    await fakeClock.advance(6000);
    expect(feed.saved).toEqual([expect.objectContaining({ cardId: "card-soon", text: "Selected careful" })]);
  });

  test("the a key acknowledges a live update but not an expired one", async () => {
    setSystemTime(new Date(NOW));
    const feed = makeFeed([
      plainEntry("update-live", "Live update", { kind: "update", expiresAt: "2026-11-11T12:00:00.000Z" }),
      plainEntry("update-expired", "Expired update", { kind: "update", expiresAt: "2026-11-10T11:00:00.000Z" }),
    ]);
    const host = await mountFeed(feed.source);
    await expandHistory(host);
    const pressA = async (cardId: string) => {
      host.querySelector<HTMLElement>(`li[data-card-key*="${cardId}"] button`)!.focus();
      await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true })); });
    };
    await pressA("update-expired");
    expect(host.textContent).not.toMatch(/Acknowledged|Acknowledging this card/);
    expect(rowText(host, "update-expired")).toContain("Expired");
    // The live update, for contrast, goes.
    await pressA("update-live");
    expect(host.textContent).toMatch(/Acknowledged|Acknowledging this card/);
  });
});
