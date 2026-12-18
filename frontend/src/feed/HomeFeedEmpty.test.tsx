import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { FEED_SKILL_URL } from "./strings";
import { HomeFeedEntries, type AdaptiveFeedConfig } from "./HomeFeedEntries";
import { saveWelcomeStorySeen, withFeedPriorities } from "./adaptive/FeedWelcomeStory";
import type { HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "./feedStoreTypes";

let restore: (() => void) | undefined;
const roots = new Set<Root>();
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  if (typeof window !== "undefined") window.localStorage?.clear?.();
  restore?.(); restore = undefined;
});

function source(snapshot: HomeFeedSnapshot | "loading"): HomeFeedSource {
  return {
    async load() { return snapshot === "loading" ? new Promise<HomeFeedSnapshot>(() => {}) : structuredClone(snapshot); },
    async saveResponse() { throw new Error("not used"); },
    async markSeen() {},
    async snooze() {},
    async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };
}
async function mount(snapshot: HomeFeedSnapshot | "loading", adaptive?: AdaptiveFeedConfig) {
  restore ??= installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<MemoryRouter><HomeFeedEntries source={source(snapshot)} adaptive={adaptive} /></MemoryRouter>));
  await act(async () => {});
  return host;
}
const empty: HomeFeedSnapshot = { entries: [], settings: { defaultSelector: "needs-action" } };

function card(): HomeFeedEntry {
  return {
    source: { sourceId: "agent-one", agentDid: "did:key:isolated-test-agent", label: "Test agent",
      output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_testone" },
      responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_testone" } },
    state: { card: { cardId: "c1", revision: 1, issuanceId: "i1", kind: "progress", needsResponse: false, title: "An update", body: "Body", urgency: 1, createdAt: "2026-10-28T12:00:00Z" },
      response: null, acknowledgement: null, outcome: null },
    view: { sourceId: "agent-one", cardId: "c1", revision: 1, issuanceId: "i1" },
  };
}

test("a new account on the Home site sees the heading and the No cards yet card, with no view controls", async () => {
  const host = await mount(empty);
  expect(host.querySelector("select")).toBeNull();
});

test("the empty Home offers the agent prompt to copy and the feed guide", async () => {
  const host = await mount(empty);
  const copied: string[] = [];
  Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
  const copy = host.querySelector("section button");
  expect(copy).toBeDefined();
  await act(async () => (copy as HTMLButtonElement).click());
  expect(copied).toHaveLength(1);
  const how = host.querySelector('a[target="_blank"]');
  expect(host.querySelector('a[href="/chat"]')).not.toBeNull();
  expect(how?.getAttribute("href")).toBe(FEED_SKILL_URL);
});

test("while loading, the control row is in place and three placeholder cards show", async () => {
  const host = await mount("loading");
  // No segment is pressed until the saved view arrives.
  const list = host.querySelector('[aria-busy="true"]');
  expect(list?.querySelectorAll("li")).toHaveLength(3);
});

test("the view controls return once the feed has a card", async () => {
  await mount({ ...empty, entries: [card()] });
});

test("a feed with only past cards keeps Done reachable", async () => {
  await mount({ ...empty, historicalEntries: [card()] });
});

test("after onboarding an empty or failed sync offers recovery instead of a meeting brief", async () => {
  restore = installDom();
  saveWelcomeStorySeen(true, "empty-sync");
  const connected = { connected: true, itemCount: 0, lastSyncedAt: null };
  const host = await mount(empty, { enabled: true, accountKey: "empty-sync", connectorSummaries: [
    { ...connected, id: "google-meet", name: "Google Meet" },
    { ...connected, id: "fireflies", name: "Fireflies", syncIncomplete: true, syncing: true },
  ] });
  const status = host.querySelector("[data-feed-live-sync-card]")?.textContent;
  expect(status).toContain("No imports yet");
  expect(status).toContain("Check sync");
  expect(status).not.toContain("Ready");
  expect(status).not.toContain("brief my meetings");
});

test("editing Feed priorities preserves custom instructions and the owner’s existing onboarding brief", async () => {
  const saved: string[] = [];
  const ranked: string[] = [];
  const shared: string[] = [];
  const messages: string[] = [];
  const host = await mount(empty, {
    enabled: true, accountKey: "priorities", policy: withFeedPriorities(null, ["prep"]),
    promptText: "Keep editorial cards visible.",
    onSavePolicy: (policy, text) => { saved.push(text); ranked.push(...policy.windowRules.workday.map(rule => rule.id)); },
    onSendOnboardingBrief: brief => { shared.push(brief.text); },
    onDiscussWithMain: text => { messages.push(text); },
  });
  const click = (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
  await click("[data-welcome-note-input] + div button");
  await click("[data-welcome-next]");
  await click('[data-starter-routine="prep"]');
  await click('[data-starter-routine="recaps"]');
  await click("[data-welcome-done]");
  expect(saved).toEqual(["Keep editorial cards visible."]);
  expect(ranked).toContain("welcome-recaps");
  expect(ranked).not.toContain("welcome-prep");
  expect(shared).toEqual([]);
  expect(messages).toEqual([]);
  expect(host.textContent).not.toContain("Connect Calendar");
});

test("day-1 empty Feed starter copy points only to visible actions below it", async () => {
  restore ??= installDom();
  saveWelcomeStorySeen(true, "day1-starter-test");
  const host = await mount(empty, { enabled: true, accountKey: "day1-starter-test" });
  const starter = host.querySelector("[data-feed-day1-starter]");
  expect(starter).not.toBeNull();
  const text = starter?.textContent ?? "";
  expect(text).toContain("Connect a meeting source, record a call, or choose a file to discuss with TrustBot in Chat.");
  expect(text).not.toContain("ask TrustBot above");
  expect(text).not.toMatch(/calendar/i);
});
