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
 * Morning (05:30–11:30): the header's "N updates today" counts what reached the Feed today, so this morning's curated
 * cards an agent published last night for 05:30 (`display.notBefore`) are today's updates, as the Updates tab shows.
 * Times are local and the policy runs in the local time zone, so the test reads the same in any zone.
 */
const local = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
const NIGHT = local(7, 9, 28);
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
  policy.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<MemoryRouter><HomeFeedEntries source={source} adaptive={{ enabled: true, policy, promptText: "daily rhythm", defaultSort: "adaptive" }} /></MemoryRouter>));
  await act(async () => {});
  return { host, messages };
}

const iso = (ms: number) => new Date(ms).toISOString();
const curated = (cardId: string, title: string, createdAt: number, notBefore?: number) => card(cardId, {
  kind: "update", title, createdAt: iso(createdAt),
  payload: { summary: title, display: { windows: ["morning"], topic: cardId, ...(notBefore !== undefined ? { notBefore: iso(notBefore) } : {}) } },
}, agent("sugiyama", "Sugiyama"));

test("this morning's cards published last night for 05:30 count as today's updates, matching the Updates tab", async () => {
  const morning = [
    curated("digest", "Overnight digest", local(6, 21, 40), local(7, 5, 30)),
    curated("gene-keys", "Gene Keys 6.4", local(6, 22, 15), local(7, 5, 30)),
    curated("sources", "Morning sources", local(7, 6, 10)),
  ];
  const later = curated("evening", "Evening review", local(7, 8), local(7, 18));
  const asks = [1, 2].map((n) => ({ ...ask(n), state: { ...ask(n).state, card: { ...ask(n).state.card, createdAt: iso(local(7, 8)) } } }));
  const { host } = await mount([...asks, ...morning, later]);
  expect(host.querySelector("header p")?.textContent).toContain("2 need you. 3 updates today.");
  // The evening card is still scheduled: neither shown nor counted.
  expect(host.textContent).not.toContain("Evening review");
  expect([...host.querySelectorAll('section[aria-label="Morning"] li[data-card-key]')]).toHaveLength(3);
});
