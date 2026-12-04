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
