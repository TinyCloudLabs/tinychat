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
 * Card lifecycle (resolved, superseded, expired), "Request edits", and Approve several, through the Feed itself: a card
 * its agent resolved leaves Needs you with its reason; an editable choice opens the draft in a text box and sends the
 * edited words with the choice; Approve several offers only low-risk cards that opted in, asks to confirm, and sends one
 * ordinary answer per card, each with its own result.
 */
type Choice = { id: string; label: string; edit?: Record<string, unknown> };
function entry(cardId: string, title: string, payload: Record<string, unknown> = {}, choices: Choice[] = [{ id: "approve", label: "Approve" }, { id: "hold", label: "Hold" }], urgency = 1): HomeFeedEntry {
  return {
    source: {
      sourceId: "agent-one", agentDid: "did:key:lifecycle-test-agent", label: "Avery",
      output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_testone" },
      responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_testone" },
    },
    state: {
      card: { cardId, revision: 1, issuanceId: `issuance-${cardId}`, kind: "decision", needsResponse: true, title, body: "", urgency, createdAt: "2026-12-03T10:00:00Z", choices, payload: { summary: `${title} summary`, ...payload } },
      response: null, acknowledgement: null, outcome: null,
    },
    view: { sourceId: "agent-one", cardId, revision: 1, issuanceId: `issuance-${cardId}` },
  } as HomeFeedEntry;
}
const batch = { type: "review", priority: 3, batch: { eligible: true, choiceId: "approve" } };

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

const rowOf = (host: HTMLElement, cardId: string) => [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].find((row) => row.dataset.cardKey?.includes(cardId));
const needsSection = (host: HTMLElement) => host.querySelector<HTMLElement>('section[aria-label="Needs you"]');
const needing = (host: HTMLElement) => host.textContent?.match(/(\d+) needs? you\./)?.[1] ?? (host.textContent?.includes("Nothing needs you.") ? "0" : undefined);
const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === text || node.getAttribute("aria-label") === text);
async function openCard(host: HTMLElement, cardId: string) {
  await act(async () => rowOf(host, cardId)!.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
}
function option(row: HTMLElement, label: string) {
  const fieldset = [...row.querySelectorAll("fieldset")].find((node) => node.querySelector("legend")?.textContent === "Choose an option");
  return [...(fieldset?.querySelectorAll<HTMLButtonElement>("button[aria-pressed]") ?? [])].find((candidate) => candidate.textContent?.includes(label));
}
async function type(field: HTMLTextAreaElement, value: string) {
  await act(async () => {
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("a card its agent resolved leaves Needs you; a pending card stays; an expired resolution counts as expired", async () => {
  const feed = store([
    entry("open", "Review the release notes?"),
    entry("merged", "Merge js-sdk #1243?", { waitingOn: { kind: "github_pr", url: "https://github.com/TinyCloudLabs/js-sdk/pull/1243" }, resolution: { state: "resolved", reason: "Merged as js-sdk #1243", url: "https://github.com/TinyCloudLabs/js-sdk/pull/1243", at: "2026-12-03T11:00:00Z" } }),
    entry("late", "Pick a slot?", { resolution: { state: "expired", reason: "The meeting window passed" } }),
    entry("past", "Old question?", { expiresAt: "2026-12-03T11:00:00Z" }),
  ]);
  const host = await mount(feed.source);
  expect(needing(host)).toBe("1");
  const needs = needsSection(host)!;
  expect(needs.querySelector('[data-card-key*="open"]')).not.toBeNull();
  for (const id of ["merged", "late", "past"]) expect(needs.querySelector(`[data-card-key*="${id}"]`)).toBeNull();
});

test("a resolved card shows its reason and link as plain text, and its options are off", async () => {
  const feed = store([
    entry("merged", "Merge js-sdk #1243?", { resolution: { state: "resolved", reason: "<b>Merged</b> as js-sdk #1243", url: "https://github.com/TinyCloudLabs/js-sdk/pull/1243" } }),
  ]);
  const host = await mount(feed.source);
  const history = host.querySelector<HTMLElement>('section[aria-label="History"]');
  const historyToggle = history?.querySelector<HTMLButtonElement>('button[data-history-toggle][aria-expanded="false"]');
  expect(historyToggle).not.toBeNull();
  await act(async () => historyToggle!.click());
  expect(history?.querySelector('[data-card-key*="merged"]')).not.toBeNull();
  await openCard(host, "merged");
  const row = rowOf(host, "merged")!;
  expect(row.textContent).toContain("Resolved.");
  expect(row.textContent).toContain("<b>Merged</b> as js-sdk #1243");
  expect(row.querySelector("b b")).toBeNull();
  expect(row.querySelector<HTMLAnchorElement>('a[href="https://github.com/TinyCloudLabs/js-sdk/pull/1243"]')).not.toBeNull();
  // Like an expired card: the options stay readable and are all off.
  expect(option(row, "Approve")?.disabled).toBe(true);
  expect(option(row, "Hold")?.disabled).toBe(true);
});

test("a pending card shows what it waits on", async () => {
  const feed = store([entry("pr", "Merge it?", { waitingOn: { kind: "github_pr", url: "https://github.com/TinyCloudLabs/tinychat/pull/1190" } })]);
  const host = await mount(feed.source);
  await openCard(host, "pr");
  const link = rowOf(host, "pr")!.querySelector<HTMLAnchorElement>('a[href="https://github.com/TinyCloudLabs/tinychat/pull/1190"]');
  expect(link?.textContent).toBe("TinyCloudLabs/tinychat#1190");
});

const postChoices: Choice[] = [{ id: "post", label: "Post it" }, { id: "edits", label: "Request edits", edit: { prefill: "Shipped the sync engine.", maxLength: 40, placeholder: "Your version" } }];

test("Request edits opens the draft in a text box and sends the edited words with the choice", async () => {
  const feed = store([entry("router", "Post this to Router?", { type: "publish" }, postChoices)]);
  const host = await mount(feed.source);
  await openCard(host, "router");
  const row = rowOf(host, "router")!;
  expect(option(row, "Request edits")?.textContent).toContain("Edit before sending");
  await act(async () => option(row, "Request edits")!.click());
  const field = row.querySelector<HTMLTextAreaElement>("textarea")!;
  expect(field.value).toBe("Shipped the sync engine.");
  expect(field.getAttribute("aria-label")).toBe("Request edits: edit the draft");
  expect(feed.writes).toEqual([]);
  await type(field, "Shipped the sync engine today.");
  expect(row.textContent).toContain("10 characters left");
  await act(async () => button(row, "Send")!.click());
  await clock!.advance(6000);
  await act(async () => {});
  expect(feed.writes).toHaveLength(1);
  expect(feed.writes[0]).toMatchObject({ kind: "answer", choiceId: "edits", text: "Shipped the sync engine today." });
});

test("edited words over the limit can't be sent, and Cancel puts the option back", async () => {
  const feed = store([entry("router", "Post this to Router?", { type: "publish" }, postChoices)]);
  const host = await mount(feed.source);
  await openCard(host, "router");
  const row = rowOf(host, "router")!;
  await act(async () => option(row, "Request edits")!.click());
  await type(row.querySelector<HTMLTextAreaElement>("textarea")!, "x".repeat(45));
  expect(row.textContent).toContain("5 over the 40-character limit");
  expect(button(row, "Send")?.disabled).toBe(true);
  await act(async () => button(row, "Cancel")!.click());
  expect(row.querySelector("textarea")).toBeNull();
  expect(option(row, "Request edits")).toBeDefined();
  await clock!.advance(6000);
  expect(feed.writes).toEqual([]);
});

test("Approve several offers only opted-in low-risk cards, none preselected, and sends one answer per card after a confirm step", async () => {
  const feed = store([
    entry("one", "Approve docs typo fix?", batch),
    entry("two", "Approve test rename?", batch),
    entry("three", "Approve lint config?", batch),
    entry("spend", "Approve $40 spend?", { ...batch, type: "spend" }),
    entry("p1", "Approve hotfix?", { ...batch, priority: 1 }),
    entry("plain", "Approve copy change?", { type: "review", priority: 3 }),
  ]);
  const host = await mount(feed.source);
  const open = button(host, "Approve several: 3 low-risk cards can be approved together")!;
  expect(open).toBeDefined();
  await act(async () => open.click());
  const panel = [...host.querySelectorAll<HTMLElement>("section")].find((node) => node.querySelector('input[type="checkbox"]') && !node.querySelector("section"))!;
  const boxes = [...panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  const labels = boxes.map((box) => box.closest("label")!.textContent ?? "");
  for (const title of ["Approve docs typo fix?", "Approve test rename?", "Approve lint config?"]) expect(labels.some((label) => label.includes(title))).toBe(true);
  expect(boxes).toHaveLength(3);
  expect(panel.textContent).not.toContain("$40");
  expect(panel.textContent).not.toContain("hotfix");
  expect(boxes.every((box) => !box.checked)).toBe(true);
  expect(button(panel, "Review")?.disabled).toBe(true);
  const boxFor = (title: string) => boxes.find((box) => box.closest("label")!.textContent?.includes(title))!;
  await act(async () => { boxFor("Approve docs typo fix?").click(); });
  await act(async () => { boxFor("Approve lint config?").click(); });
  await act(async () => button(panel, "Review 2")!.click());
  expect(panel.textContent).toContain("Approve 2 cards?");
  expect(panel.textContent).toContain("Approve docs typo fix?");
  expect(panel.textContent).toContain("Approve lint config?");
  expect(panel.textContent).not.toContain("Approve test rename?");
  expect(document.activeElement?.textContent).toBe("Approve 2 cards?");
  expect(feed.writes).toEqual([]);
  await act(async () => button(panel, "Approve 2")!.click());
  await act(async () => {});
  expect(feed.writes.map((write) => [write.cardId, write.kind, write.choiceId]).sort()).toEqual([["one", "answer", "approve"], ["three", "answer", "approve"]]);
  expect(new Set(feed.writes.map((write) => write.responseId)).size).toBe(2);
  expect(panel.textContent).toContain("2 sent");
});

test("Approve several reports each card's own result", async () => {
  const feed = store([entry("one", "First low-risk card", batch), entry("two", "Second low-risk card", batch)]);
  feed.failing.add("two");
  const host = await mount(feed.source);
  await act(async () => button(host, "Approve several: 2 low-risk cards can be approved together")!.click());
  const panel = [...host.querySelectorAll<HTMLElement>("section")].find((node) => node.querySelector('input[type="checkbox"]') && !node.querySelector("section"))!;
  for (const box of panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) await act(async () => { box.click(); });
  await act(async () => button(panel, "Review 2")!.click());
  await act(async () => button(panel, "Approve 2")!.click());
  await act(async () => {});
  expect(panel.textContent).toContain("1 sent, 1 not sent");
  expect(panel.textContent).toContain("First low-risk card: Sent");
  expect(panel.textContent).toContain("Second low-risk card: Not sent.");
  feed.failing.delete("two");
  await act(async () => button(panel, "Try 1 again")!.click());
  await act(async () => {});
  expect(feed.writes.map((write) => write.cardId).sort()).toEqual(["one", "two"]);
});

test("with fewer than two eligible cards there is no Approve several", async () => {
  const feed = store([entry("one", "Only one", batch), entry("spend", "Spend?", { ...batch, type: "spend" })]);
  const host = await mount(feed.source);
  expect([...host.querySelectorAll("button")].some((node) => node.textContent === "Approve several")).toBe(false);
});

test("after Done or Cancel in Approve several, focus goes to Approve several or, when it is gone, the Needs you heading", async () => {
  const frame = () => act(async () => { await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))); });
  const feed = store([entry("one", "First low-risk card", batch), entry("two", "Second low-risk card", batch), entry("three", "Third low-risk card", batch)]);
  const host = await mount(feed.source);
  const panelOf = () => [...host.querySelectorAll<HTMLElement>("section")].find((node) => node.querySelector('input[type="checkbox"]') && !node.querySelector("section"))!;
  await act(async () => button(host, "Approve several: 3 low-risk cards can be approved together")!.click());
  await act(async () => button(panelOf(), "Cancel")!.click());
  await frame();
  expect(document.activeElement).toBe(button(host, "Approve several: 3 low-risk cards can be approved together")!);

  await act(async () => button(host, "Approve several: 3 low-risk cards can be approved together")!.click());
  const panel = panelOf();
  for (const box of [...panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].slice(0, 2)) await act(async () => { box.click(); });
  await act(async () => button(panel, "Review 2")!.click());
  await act(async () => button(panel, "Approve 2")!.click());
  await act(async () => {});
  expect(panel.textContent).toContain("2 sent");
  expect(panel.querySelector('[role="status"]')).toBeNull();
  await act(async () => button(panel, "Done")!.click());
  await frame();
  expect(button(host, "Approve several: 1 low-risk cards can be approved together")).toBeUndefined();
  const heading = needsSection(host)!.querySelector("h2")!;
  expect(document.activeElement).toBe(heading);
  expect(heading.tabIndex).toBe(-1);
});

test("a batch card whose write fails says the connection dropped", async () => {
  const feed = store([entry("one", "First low-risk card", batch), entry("two", "Second low-risk card", batch)]);
  feed.failing.add("two");
  const host = await mount(feed.source);
  await act(async () => button(host, "Approve several: 2 low-risk cards can be approved together")!.click());
  const panel = [...host.querySelectorAll<HTMLElement>("section")].find((node) => node.querySelector('input[type="checkbox"]') && !node.querySelector("section"))!;
  for (const box of panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) await act(async () => { box.click(); });
  await act(async () => button(panel, "Review 2")!.click());
  await act(async () => button(panel, "Approve 2")!.click());
  await act(async () => {});
  expect(panel.textContent).toContain("Second low-risk card: Not sent. The connection dropped. Try again.");
});

test("TC-4741 & TC-4691: plain update fallback TTL skips Matters until and excluded from Expired badge; Revision Strip highlights linked reply; typed repliesOf counts officer threads", async () => {
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router-dom");
  const { MotionGlobalConfig } = await import("motion/react");
  const { expect, setSystemTime } = await import("bun:test");
  const { installDom } = await import("@/test/dom");
  const { HomeFeedEntries } = await import("./HomeFeedEntries");
  const { emptySitrepOwnerData } = await import("@tinyboilerplate/core/feed/sitrep");
  const { syntheticRecord } = await import("./sitrep.fixtures");

  const NOW_ISO = "2026-12-10T12:00:00.000Z";
  setSystemTime(new Date(NOW_ISO));
  MotionGlobalConfig.skipAnimations = true;
  const restoreDom = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    const src = {
      sourceId: "ops-agent",
      agentDid: "did:key:ops-agent",
      label: "OpsAgent",
      output: { spaceId: "s", database: "xyz.tinycloud.tinychat/feed/feed_output_ops_agent" },
      responses: { spaceId: "s", database: "xyz.tinycloud.tinychat/feed/feed_responses_ops_agent" },
    };
    const liveUpdate = {
      source: src,
      state: {
        card: {
          cardId: "upd-live",
          revision: 1,
          issuanceId: "iss-upd-live",
          kind: "update",
          needsResponse: false,
          title: "Fresh plain update without expiresAt",
          body: "Just posted.",
          urgency: 1,
          createdAt: "2026-12-10T10:00:00.000Z",
        },
        response: null,
        acknowledgement: null,
        outcome: null,
      },
      view: { sourceId: "ops-agent", cardId: "upd-live", revision: 1, issuanceId: "iss-upd-live" },
    };
    const staleUpdate = {
      source: src,
      state: {
        card: {
          cardId: "upd-old",
          revision: 1,
          issuanceId: "iss-upd-old",
          kind: "update",
          needsResponse: false,
          title: "Older transient update (>48h)",
          body: "Aged out.",
          urgency: 1,
          createdAt: "2026-12-07T10:00:00.000Z",
        },
        response: null,
        acknowledgement: null,
        outcome: null,
      },
      view: { sourceId: "ops-agent", cardId: "upd-old", revision: 1, issuanceId: "iss-upd-old" },
    };
    const expiredDecision = {
      source: src,
      state: {
        card: {
          cardId: "dec-expired",
          revision: 1,
          issuanceId: "iss-dec-exp",
          kind: "decision",
          needsResponse: true,
          title: "Expired decision",
          body: "Pick one.",
          urgency: 2,
          createdAt: "2026-12-07T10:00:00.000Z",
          choices: [{ id: "yes", label: "Yes" }],
          payload: { expiresAt: "2026-12-08T10:00:00.000Z" },
        },
        response: null,
        acknowledgement: null,
        outcome: null,
      },
      view: { sourceId: "ops-agent", cardId: "dec-expired", revision: 1, issuanceId: "iss-dec-exp" },
    };
    const revisedDecisionR1 = {
      source: src,
      state: {
        card: {
          cardId: "dec-revised",
          revision: 1,
          issuanceId: "iss-dec-r1",
          kind: "decision",
          needsResponse: true,
          title: "Approve Friday deploy?",
          body: "Window starts 14:00.",
          urgency: 3,
          createdAt: "2026-12-10T09:00:00.000Z",
          choices: [{ id: "go", label: "Go" }],
        },
        response: null,
        acknowledgement: null,
        outcome: null,
      },
      responses: [
        { responseId: "c-owner-1", cardId: "dec-revised", revision: 1, issuanceId: "iss-dec-r1", kind: "message" as const, text: "Can we push to 15:00?", createdAt: "2026-12-10T09:10:00.000Z", sequence: 1 },
      ],
      view: { sourceId: "ops-agent", cardId: "dec-revised", revision: 1, issuanceId: "iss-dec-r1" },
    };
    const revisedDecisionR2 = {
      source: src,
      state: {
        card: {
          cardId: "dec-revised",
          revision: 2,
          issuanceId: "iss-dec-r2",
          kind: "decision",
          needsResponse: true,
          title: "Approve Friday deploy?",
          body: "Window moved to 15:00.",
          urgency: 3,
          createdAt: "2026-12-10T11:00:00.000Z",
          choices: [{ id: "go", label: "Go" }],
          payload: {
            replies: [{ id: "rep-dec-1", text: "Moved the deploy window to 15:00.", at: "2026-12-10T11:00:00.000Z", replyTo: "c-owner-1", revisedCard: true }],
          },
        },
        response: null,
        acknowledgement: null,
        outcome: null,
      },
      view: { sourceId: "ops-agent", cardId: "dec-revised", revision: 2, issuanceId: "iss-dec-r2" },
    };
    const typedRecord = {
      ...syntheticRecord("ask"),
      id: "ask-typed-1",
      from: "SyntheticOfficer",
      title: "Typed ask with officer reply",
      body: "Pick option.",
      createdAt: "2026-12-10T08:00:00.000Z",
      updatedAt: "2026-12-10T08:00:00.000Z",
      askedAt: "2026-12-10T08:00:00.000Z",
      options: [{ id: "a", label: "Option A" }],
      recommend: "a",
    };
    const typedAsk = {
      source: src,
      state: {
        card: {
          cardId: "typed-1",
          revision: 1,
          issuanceId: "iss-typed-1",
          kind: "ask",
          needsResponse: true,
          title: typedRecord.title,
          body: typedRecord.body,
          urgency: 3,
          createdAt: typedRecord.createdAt,
          payload: { sitrep: { version: 1, record: typedRecord } },
        },
        response: null,
        acknowledgement: null,
        outcome: null,
      },
      owner: {
        ...emptySitrepOwnerData(),
        threads: [
          { side: "officer" as const, kind: "ask" as const, id: "ask-typed-1", messageId: "m-off-1", from: "SyntheticOfficer", at: "2026-12-10T11:30:00.000Z", text: "Extra context for option A." },
        ],
      },
      view: { sourceId: "ops-agent", cardId: "typed-1", revision: 1, issuanceId: "iss-typed-1", seenAt: "2026-12-10T10:00:00.000Z" },
    };

    const snapshot = {
      entries: [liveUpdate, revisedDecisionR2, typedAsk],
      historicalEntries: [staleUpdate, expiredDecision, revisedDecisionR1],
      settings: { defaultSelector: "both" as const },
    };
    const feedSource = {
      currentSnapshot: () => snapshot,
      load: async () => snapshot,
      async saveResponse() { throw new Error("unused"); },
      async sendMessage() { throw new Error("unused"); },
      async markSeen() {},
      async snooze() {},
      async setDefaultSelector() {},
      subscribe() { return () => {}; },
    };

    await act(async () => root.render(React.createElement(MemoryRouter, null, React.createElement(HomeFeedEntries, { source: feedSource as never }))));
    await act(async () => {});

    // Open fresh live update and confirm no "Matters until" line for implicit fallback TTL
    const updRow = [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].find((el) => el.textContent?.includes("Fresh plain update without expiresAt"))!;
    const updBtn = updRow.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(async () => updBtn.click());
    expect(updRow.textContent).not.toContain("Matters until");

    // Open Filter sheet and confirm Expired badge counts ONLY expiredDecision (1), NOT staleUpdate
    const filterBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Filter"));
    expect(filterBtn).toBeDefined();
    await act(async () => filterBtn!.click());
    expect(host.textContent).toContain("Expired (1)");

    // Open revisedDecisionR2 if collapsed, verify Revision Strip, and click See reply to highlight [data-reply-key="agent:rep-dec-1"]
    const decRow = [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].find((el) => el.textContent?.includes("Approve Friday deploy?"))!;
    const decBtn = decRow.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
    if (decBtn) await act(async () => decBtn.click());
    const strip = decRow.querySelector<HTMLElement>("[data-revision-strip]");
    expect(strip?.textContent).toContain("Seen by OpsAgent · Updated after your comment");
    const seeReply = [...strip!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "See reply")!;
    await act(async () => seeReply.click());
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    const targetReply = decRow.querySelector<HTMLElement>('[data-reply-key="agent:rep-dec-1"]');
    expect(targetReply?.className).toContain("ring-2");

    // Typed ask carries officer reply indicator from repliesOf
    const typedRow = [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].find((el) => el.textContent?.includes("Typed ask with officer reply"))!;
    expect(typedRow.textContent).toContain("1 reply from SyntheticOfficer, 1 new");

    // Clicking "Expired (1)" matches expiredCount 1-to-1: shows only expiredDecision, excludes staleUpdate
    const expiredFilterBtn = [...host.querySelectorAll<HTMLButtonElement>("#home-feed-filters button")].find((b) => b.textContent === "Expired (1)");
    expect(expiredFilterBtn).toBeDefined();
    await act(async () => expiredFilterBtn!.click());
    const expiredCards = [...host.querySelectorAll<HTMLElement>("li[data-card-key]")];
    expect(expiredCards).toHaveLength(1);
    expect(expiredCards[0]!.textContent).toContain("Expired decision");
    expect(host.textContent).not.toContain("Older transient update (>48h)");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    restoreDom();
    MotionGlobalConfig.skipAnimations = false;
    setSystemTime();
  }
});

test("TC-4691: Revision Strip does not render when replyTo has no matching owner comment", async () => {
  const React = await import("react");
  const NOW_ISO = "2026-12-10T12:00:00.000Z";
  setSystemTime(new Date(NOW_ISO));
  MotionGlobalConfig.skipAnimations = true;
  const restoreDom = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    const src = {
      sourceId: "ops-agent",
      agentDid: "did:key:ops-agent",
      label: "OpsAgent",
      output: { spaceId: "s", database: "xyz.tinycloud.tinychat/feed/feed_output_ops_agent" },
      responses: { spaceId: "s", database: "xyz.tinycloud.tinychat/feed/feed_responses_ops_agent" },
    };
    const r1 = {
      source: src,
      state: {
        card: {
          cardId: "dec-orphan-reply",
          revision: 1,
          issuanceId: "iss-orphan-r1",
          kind: "decision",
          needsResponse: true,
          title: "Deploy window?",
          body: "Window at 14:00.",
          urgency: 2,
          createdAt: "2026-12-10T09:00:00.000Z",
          choices: [{ id: "go", label: "Go" }],
        },
        response: null,
        acknowledgement: null,
        outcome: null,
      },
      view: { sourceId: "ops-agent", cardId: "dec-orphan-reply", revision: 1, issuanceId: "iss-orphan-r1" },
    };
    const r2 = {
      source: src,
      state: {
        card: {
          cardId: "dec-orphan-reply",
          revision: 2,
          issuanceId: "iss-orphan-r2",
          kind: "decision",
          needsResponse: true,
          title: "Deploy window?",
          body: "Window at 15:00.",
          urgency: 2,
          createdAt: "2026-12-10T11:00:00.000Z",
          choices: [{ id: "go", label: "Go" }],
          payload: {
            replies: [{ id: "rep-orphan", text: "Updated details.", at: "2026-12-10T11:00:00.000Z", replyTo: "unknown-comment-id", revisedCard: true }],
          },
        },
        response: null,
        acknowledgement: null,
        outcome: null,
      },
      view: { sourceId: "ops-agent", cardId: "dec-orphan-reply", revision: 2, issuanceId: "iss-orphan-r2" },
    };
    const snapshot = {
      entries: [r2],
      historicalEntries: [r1],
      settings: { defaultSelector: "both" as const },
    };
    const feedSource = {
      currentSnapshot: () => snapshot,
      load: async () => snapshot,
      async saveResponse() { throw new Error("unused"); },
      async sendMessage() { throw new Error("unused"); },
      async markSeen() {},
      async snooze() {},
      async setDefaultSelector() {},
      subscribe() { return () => {}; },
    };

    await act(async () => root.render(React.createElement(MemoryRouter, null, React.createElement(HomeFeedEntries, { source: feedSource as never }))));
    await act(async () => {});

    const row = [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].find((el) => el.textContent?.includes("Deploy window?"))!;
    const toggle = row.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
    if (toggle) await act(async () => toggle.click());
    expect(row.querySelector("[data-revision-strip]")).toBeNull();
    expect(row.textContent).not.toContain("Updated after your comment");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    restoreDom();
    MotionGlobalConfig.skipAnimations = false;
    setSystemTime();
  }
});
