import { afterEach, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { compileFeedPromptLocal, STARTER_FEED_PROMPTS } from "./adaptive";
import { HomeFeedEntries } from "./HomeFeedEntries";
import type { HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";

/**
 * Quiet Night (23:30–05:30): work decisions wait in Later today, so the header does not say they need the owner now,
 * and the curated wind-down card shows its timer in its row (one tap to start; logging is always the owner's tap).
 */
const NIGHT = Date.parse("2026-12-07T01:00:00Z");
const agent = (id: string, label: string) => ({
  sourceId: id, agentDid: `did:key:${id}`, label,
  output: { spaceId: "test-space", database: `xyz.tinycloud.tinychat/feed_output_${id}` },
  responses: { spaceId: "test-space", database: `xyz.tinycloud.tinychat/feed_responses_${id}` },
});
function card(cardId: string, over: Partial<HomeFeedEntry["state"]["card"]>, source = agent("roci-approvals", "Roci")): HomeFeedEntry {
  const issuanceId = `issuance-${cardId}`;
  return {
    source,
    state: {
      card: { cardId, revision: 1, issuanceId, kind: "decision", needsResponse: false, title: cardId, body: "", urgency: 2, createdAt: "2026-12-06T22:00:00Z", ...over },
      response: null, acknowledgement: null, outcome: null,
    },
    view: { sourceId: source.sourceId, cardId, revision: 1, issuanceId },
  };
}
const ask = (n: number) => card(`approve-${n}`, { needsResponse: true, urgency: 3, title: `Approve draft ${n}`, choices: [{ id: "yes", label: "Approve" }, { id: "no", label: "Decline" }], payload: { priority: 1 } });
const timer = card("winddown", {
  kind: "update", title: "Evening meditation",
  payload: {
    summary: "A 10-minute meditation timer to close the day.",
    display: { windows: ["evening", "night"], topic: "meditation", slot: "meditation" },
    blocks: [{ type: "timer", id: "winddown", label: "Wind down", durationSec: 600, style: "meditation" }],
  },
}, agent("sugiyama", "Sugiyama"));

let restore: (() => void) | undefined;
const roots = new Set<Root>();
class QuietObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  MotionGlobalConfig.skipAnimations = false;
  restore?.(); restore = undefined;
  setSystemTime();
});

async function mount(entries: HomeFeedEntry[], at = NIGHT) {
  restore ??= installDom();
  setSystemTime(new Date(at));
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = QuietObserver;
  MotionGlobalConfig.skipAnimations = true;
  const messages: unknown[] = [];
  const snapshot = { entries, settings: { defaultSelector: "both" as const } };
  const source: HomeFeedSource = {
    currentSnapshot: () => snapshot,
    load: async () => snapshot,
    async saveResponse() { throw new Error("unused"); },
    async sendMessage(_entry, message) { messages.push(message); return { ...message, sequence: messages.length } as never; },
    async markSeen() {}, async snooze() {}, async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };
  const policy = compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt);
  policy.timezone = "UTC";
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<MemoryRouter><HomeFeedEntries source={source} adaptive={{ enabled: true, policy, promptText: "daily rhythm", defaultSort: "adaptive" }} /></MemoryRouter>));
  await act(async () => {});
  return { host, messages };
}

test("in a Quiet window, decisions held in Later today are not counted as needing the owner now", async () => {
  const { host } = await mount([ask(1), ask(2), ask(3), timer]);
  const summary = host.querySelector("header p")!.textContent!;
  expect(summary).toContain("Nothing needs you now.");
  expect(summary).not.toContain("need you.");
  expect(host.querySelector("[data-held-needs]")?.textContent).toContain("3 decisions held for later.");
  expect(host.querySelector("[data-quiet-window-strip]")?.textContent).toContain("3 items held until Morning");
  expect(host.querySelector('section[aria-label="Needs you"]')).toBeNull();
});

test("the curated night timer is usable from its row, and nothing is logged until the owner taps Log session", async () => {
  const { host, messages } = await mount([ask(1), timer]);
  const night = host.querySelector<HTMLElement>('section[aria-label="Night"]')!;
  const row = night.querySelector<HTMLElement>('li[data-card-key*="winddown"]')!;
  expect(row.querySelector("[data-inline-blocks]")).not.toBeNull();
  const start = [...row.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === "Start Wind down");
  expect(start).toBeTruthy();
  await act(async () => start!.click());
  expect(messages).toHaveLength(0);
  expect(row.textContent).not.toContain("Session logged");
});

test("outside a Quiet window the same decisions count as needing the owner", async () => {
  const { host } = await mount([ask(1), ask(2)], Date.parse("2026-12-07T10:00:00Z"));
  expect(host.querySelector("header p")!.textContent).toContain("2 need you.");
  expect(host.querySelector("[data-held-needs]")).toBeNull();
});
