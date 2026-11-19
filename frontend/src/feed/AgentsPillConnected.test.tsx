// The Agents pill lists every connected agent (TC-3130): agents with cards first as before, then connected agents with
// no cards by name, so an owner whose agent has not posted can open its page and ask it. Still a hidden feature.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { FeedSource } from "@tinycloud/sdk-services/feed";
import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";
import { HIDDEN_FEATURES_KEY, resetHiddenFeaturesForTest } from "@/lib/hiddenFeatures";
import { FeedViewEntries } from "./FeedView";
import type { HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "./feedStoreTypes";

function connection(sourceId: string, label: string): FeedSource {
  return {
    sourceId, agentDid: `did:key:isolated-${sourceId}`, label,
    output: { spaceId: "test-space", database: `xyz.tinycloud.tinychat/feed/feed_output_${sourceId}` },
    responses: { spaceId: "test-space", database: `xyz.tinycloud.tinychat/feed/feed_responses_${sourceId}` },
  };
}
function update(source: FeedSource, cardId: string, createdAt: string): HomeFeedEntry {
  return {
    source,
    state: { card: { cardId, revision: 1, issuanceId: "issuance-1", kind: "progress", needsResponse: false, title: `Update ${cardId}`, body: "Body", urgency: 1, createdAt },
      response: null, acknowledgement: null, outcome: null },
    view: { sourceId: source.sourceId, cardId, revision: 1, issuanceId: "issuance-1", seenAt: createdAt },
  };
}

function feed(snapshot: Partial<HomeFeedSnapshot>): HomeFeedSource {
  const durable: HomeFeedSnapshot = { entries: [], settings: { defaultSelector: "both" }, ...snapshot };
  return {
    async load() { return structuredClone(durable); },
    async saveResponse() { throw new Error("not used"); },
    async askAgent() { throw new Error("not used"); },
    async markSeen() {},
    async snooze() {},
    async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };
}

let restore: (() => void) | undefined;
let clock: FakeClock | undefined;
const roots = new Set<Root>();
const originalFetch = globalThis.fetch;
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  globalThis.fetch = originalFetch;
  delete (globalThis as { matchMedia?: unknown }).matchMedia;
  MotionGlobalConfig.skipAnimations = false;
  clock?.restore(); clock = undefined;
  globalThis.localStorage?.removeItem(HIDDEN_FEATURES_KEY); resetHiddenFeaturesForTest();
  restore?.(); restore = undefined;
});
async function mount(source: HomeFeedSource, { hidden }: { hidden: boolean }) {
  restore ??= installDom({});
  clock ??= installFakeClock();
  if (hidden) localStorage.setItem(HIDDEN_FEATURES_KEY, "1");
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
  globalThis.matchMedia = window.matchMedia.bind(window);
  window.innerWidth = 800;
  MotionGlobalConfig.skipAnimations = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<MemoryRouter><FeedViewEntries realEntries={[]} source={source} /></MemoryRouter>));
  await act(async () => {});
  return host;
}
const pill = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('header button[aria-label^="Agents"]');
const agentNames = (list: HTMLElement) => [...list.querySelectorAll("button")].map((node) => node.textContent ?? "").filter((text) => text !== "Feed");

test("with no cards anywhere, a connected agent puts the Agents pill up, and it opens that agent's page with the ask box", async () => {
  const quiet = connection("quiet", "Quiet agent");
  const host = await mount(feed({ agents: [quiet] }), { hidden: true });
  expect(pill(host)).not.toBeNull();
  expect(pill(host)!.textContent).toBe("QAgents");
  await act(async () => pill(host)!.click());
  const list = host.querySelector<HTMLElement>('section[aria-label="Your agents"]')!;
  await act(async () => [...list.querySelectorAll("button")].find((node) => node.textContent?.includes("Quiet agent"))!.click());
  const page = host.querySelector<HTMLElement>('section[aria-label="Conversation with Quiet agent"]');
  expect(page).not.toBeNull();
  expect(page!.querySelector("textarea")?.getAttribute("aria-label")).toBe("Ask Quiet agent to do something");
});

test("with Show hidden features off, the connected agent puts up no pill", async () => {
  const host = await mount(feed({ agents: [connection("quiet", "Quiet agent")] }), { hidden: false });
  expect(pill(host)).toBeNull();
});

test("agents with cards keep their order, newest card first; connected agents with no cards follow, by name", async () => {
  const kilo = connection("kilo", "Kilo");
  const echo = connection("echo", "Echo");
  const host = await mount(feed({
    entries: [update(echo, "older", "2026-10-28T10:00:00Z"), update(kilo, "newer", "2026-10-28T12:00:00Z")],
    agents: [connection("zulu", "Zulu"), echo, connection("delta", "Delta"), kilo],
  }), { hidden: true });
  // The pill draws the first three marks.
  expect(pill(host)!.textContent).toBe("KEDAgents");
  await act(async () => pill(host)!.click());
  const list = host.querySelector<HTMLElement>('section[aria-label="Your agents"]')!;
  // Each row: the agent's mark (its letter), then its name.
  expect(agentNames(list).map((text) => text.slice(1).match(/^[A-Z][a-z]+/)?.[0])).toEqual(["Kilo", "Echo", "Delta", "Zulu"]);
});
