import { afterEach, expect, setSystemTime, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { MotionGlobalConfig } from "motion/react";
import type { FeedPostsView } from "@tinyboilerplate/core";
import { installDom } from "@/test/dom";
import { resetLanesForTests } from "@/lib/localFirst/requestLanes";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";
import { FeedViewEntries } from "./FeedView";
import { PrivateFeedPosts, type PrivateFeedLayout } from "./PrivateFeedPosts";
import { PersonalRequests } from "./PersonalRequests";
import { mixedUpdates, STREAM_ROWS } from "./PersonalUpdates";
import { FEED_VIEW_MODE_KEY } from "./feedViewMode";
import type { HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";
import type { FeedSortBy } from "./feedSort";

const now = new Date(2026, 11, 17, 12).getTime();
const owner = "did:pkh:eip155:1:0xabc";
const privateText = "Owner-only meeting text";
const article: FeedPostsView["posts"][number] = {
  bot: "main", id: "c".repeat(32), state: "published", intent: "post", topic: "meeting",
  title: "Pilot recap", body: privateText, publishedAt: now - 1000, createdAt: now - 86_400_000,
};
const slot = (id: string, publishedAt = now - 1000) => ({
  id, publishedAt, node: <article><p>{id}</p><button>Dismiss</button></article>,
});
const layout: PrivateFeedLayout = { controls: <button>Review posts</button>, published: [slot("Personal update")] };

function entry(cardId: string, age: number, decision = false): HomeFeedEntry {
  const identity = { cardId, revision: 1, issuanceId: "issuance-" + cardId };
  return {
    source: {
      sourceId: "origin", label: "Connected agent", agentDid: "did:key:example",
      output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_example" },
      responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_example" },
    },
    state: {
      card: {
        ...identity, kind: decision ? "ask" : "update", needsResponse: decision, title: cardId, urgency: 1,
        createdAt: new Date(now - age).toISOString(), body: "Connected content",
        choices: decision ? [{ id: "yes", label: "Proceed" }, { id: "no", label: "Decline" }] : undefined,
      },
      response: null, acknowledgement: null, outcome: null,
    },
    view: { sourceId: "origin", ...identity },
  };
}

function store(entries: HomeFeedEntry[]) {
  const calls: unknown[] = [];
  const source: HomeFeedSource = {
    async load() { return { entries, settings: { defaultSelector: "both" } }; },
    async saveResponse(item, answer) { calls.push([item, answer]); return { ...answer, sequence: 1 }; },
    async sendOwnerAction(item, action) { calls.push([item, action]); throw new Error("unexpected owner action"); },
    async sendMessage(item, message) { calls.push([item, message]); throw new Error("unexpected message"); },
    async markSeen() {}, async snooze() {}, async setDefaultSelector() {}, subscribe() { return () => {}; },
  };
  return { source, calls };
}

let root: Root;
let host: HTMLDivElement;
let restore: () => void;
let clock: FakeClock;
const fetchBefore = globalThis.fetch;
function start(mode = "expanded") {
  setSystemTime(now);
  restore = installDom({});
  clock = installFakeClock();
  window.localStorage.setItem(FEED_VIEW_MODE_KEY, mode);
  globalThis.matchMedia = window.matchMedia.bind(window);
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
  MotionGlobalConfig.skipAnimations = true;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
}
afterEach(async () => {
  if (!root) return;
  await act(async () => root.unmount());
  resetLanesForTests();
  MotionGlobalConfig.skipAnimations = false;
  delete (globalThis as { matchMedia?: unknown }).matchMedia;
  globalThis.fetch = fetchBefore;
  clock.restore();
  restore();
  setSystemTime();
});

async function render(element: ReactNode) {
  await act(async () => root.render(<MemoryRouter>{element}</MemoryRouter>));
}
function feed(source: HomeFeedSource, privatePosts: PrivateFeedLayout = layout, ask?: ReactNode, defaultSort: FeedSortBy = "recent") {
  return <FeedViewEntries source={source} realEntries={[]} privatePosts={privatePosts} ask={ask} adaptive={{ enabled: false, defaultSort }} />;
}
const section = (name: string) => host.querySelector<HTMLElement>('[data-stream="' + name + '"]')!;
const map = (name: string) => host.querySelector<HTMLButtonElement>('[data-feed-map-section="' + name + '"]')!;
const rows = () => [...section("updates").querySelectorAll<HTMLElement>(STREAM_ROWS)];
const press = (key: string, init?: KeyboardEventInit) => act(async () => {
  window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
});

test("one Updates stream uses publication time and keeps held drafts and connected actions separate", async () => {
  start();
  const { source, calls } = store([entry("Older", 2000), entry("Newest", 0), entry("Decision", 500, true)]);
  const commands: unknown[] = [];
  const held: typeof article = { ...article, id: "d".repeat(32), title: "Held item", state: "pending", publishedAt: null };
  await render(<PrivateFeedPosts owner={owner} request={async (_owner, _signal, command) => {
    if (command) commands.push(command);
    return { posts: command ? [held] : [held, article], rules: [] };
  }}>{posts => feed(source, posts)}</PrivateFeedPosts>);
  expect(rows()).toHaveLength(3);
  expect(rows()[0]!.textContent).toContain("Newest");
  expect(rows()[1]!.textContent).toContain(privateText);
  expect(rows()[2]!.textContent).toContain("Older");
  expect(section("needs").textContent).toContain("Decision");
  expect(section("needs").textContent).not.toContain(privateText);
  expect(map("updates").textContent).toContain("3");
  expect(map("needs").textContent).toContain("1");
  expect(host.textContent).toContain("3 updates today");
  expect(host.textContent).toContain("Review 1 post");
  expect(host.textContent).not.toContain("Held item");
  expect(host.querySelector('[aria-label="Acknowledge 2 connected updates"]')).not.toBeNull();
  const post = rows()[1]!;
  expect(post.hasAttribute("data-card-key")).toBeFalse();
  expect(post.querySelector("[data-card-key],a")).toBeNull();
  const choose = (label: string) => [...post.querySelectorAll("button")].find(button => button.textContent === label)!;
  await act(async () => choose("Dismiss").click());
  await act(async () => choose("Remove post").click());
  expect(commands).toEqual([{ action: "remove", id: article.id }]);
  expect(rows()).toHaveLength(2);
  expect(host.textContent).not.toContain(privateText);
  expect(calls).toEqual([]);
});

test("personal requests and posts render without connected data, including a receipt after the last answer", async () => {
  start();
  const { source } = store([]);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  source.load = async () => { await wait; throw new Error("Unavailable"); };
  const request = (count: number) => <PersonalRequests count={count}><button>{count ? "Allow once" : "Answered"}</button></PersonalRequests>;
  await render(feed(source, layout, request(1)));
  expect(map("needs").textContent).toContain("1");
  expect(section("needs").textContent).toContain("Allow once");
  expect(section("updates").textContent).toContain("Personal update");
  expect(host.querySelector('[aria-label="Loading your feed"]')).toBeNull();
  await act(async () => release());
  await render(feed(source, layout, request(0)));
  expect(section("needs").textContent).toContain("Answered");
  expect(map("needs").textContent).not.toContain("1");
  expect(map("updates").disabled).toBeFalse();
  expect(host.textContent).not.toContain("Acknowledge");
});

test("loading, private-only and lost access do not expose stale cards or compete with empty setup", async () => {
  start();
  const { source } = store([]);
  await render(feed(source, { controls: null, published: [], loading: true }));
  expect(host.querySelector('[aria-label="Loading your feed"]')).not.toBeNull();
  expect(host.querySelector("#home-empty-title")).toBeNull();
  await render(feed(source));
  expect(section("updates").textContent).toContain("Personal update");
  expect(host.querySelector("#home-empty-title")).toBeNull();
  expect(host.querySelector('[aria-label="Loading your feed"]')).toBeNull();
  await render(feed(source, { controls: null, published: [] }));
  expect(host.querySelector("[data-personal-update]")).toBeNull();
  expect(host.querySelector("#home-empty-title")).not.toBeNull();
});

test("J and K traverse visible posts but private focus or plain text cannot act on a connected card", async () => {
  start();
  const { source, calls } = store([entry("Question", 500, true), entry("Older", 2000)]);
  await render(feed(source));
  await press("j");
  await press("j");
  const personal = rows()[0]!;
  expect(document.activeElement).toBe(personal);
  await press("j");
  expect(rows()[1]!.contains(document.activeElement)).toBeTrue();
  await press("k");
  expect(document.activeElement).toBe(personal);
  for (const target of [personal.querySelector("button")!, host.querySelector<HTMLElement>("[data-personal-feed] button")!, personal.querySelector("p")!]) {
    await act(async () => { target.focus(); target.click(); });
    await press("!", { code: "Digit1", shiftKey: true });
    await press("1", { code: "Digit1" });
    await press("a"); await press("u"); await press("Enter");
    await clock.advance(6000);
    expect(calls).toEqual([]);
    expect(section("needs").textContent).toContain("Question");
  }
});

test("a private insertion keeps the connected row mounted and at its reading offset", async () => {
  start();
  const { source } = store([entry("Newer", 0), entry("Older", 2000)]);
  await render(feed(source, { controls: null, published: [] }));
  const main = host.querySelector("main")!;
  const before = rows()[1]!;
  main.scrollTop = 300;
  Object.defineProperty(main, "clientHeight", { value: 500, configurable: true });
  Object.defineProperties(before, {
    offsetHeight: { value: 210, configurable: true },
    offsetTop: { get: () => host.querySelector("[data-personal-update]") ? 520 : 370, configurable: true },
  });
  await render(feed(source));
  expect(rows()[2]).toBe(before);
  expect(main.scrollTop).toBe(450);
  await render(feed(source, { controls: null, published: [] }));
  expect(rows()[1]).toBe(before);
  expect(main.scrollTop).toBe(300);
});

test("a live revision keeps a private recap in place and new connected cards wait while it has focus", async () => {
  start();
  const first = entry("Before recap", 0);
  const { source } = store([first]);
  let entries = [first];
  const listeners = new Set<() => void>();
  source.load = async () => ({ entries, settings: { defaultSelector: "both" } });
  source.subscribe = listener => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const publish = () => act(async () => { for (const listener of listeners) listener(); });
  await render(feed(source));
  const main = host.querySelector("main")!;
  const recap = host.querySelector<HTMLElement>("[data-personal-update]")!;
  const button = recap.querySelector("button")!;
  Object.defineProperty(main, "clientHeight", { value: 500, configurable: true });
  Object.defineProperties(recap, {
    offsetHeight: { value: 210, configurable: true },
    offsetTop: { get: () => host.textContent.includes("Longer reply") ? 520 : 370, configurable: true },
  });
  main.scrollTop = 300;
  await act(async () => button.focus());
  entries = [{ ...first, state: { ...first.state, card: { ...first.state.card, body: "Longer reply" } } }];
  await publish();
  expect(host.textContent).toContain("Longer reply");
  expect(main.scrollTop).toBe(450);
  expect(document.activeElement).toBe(button);
  entries = [entry("New arrival", 0), ...entries];
  await publish();
  expect(host.textContent).not.toContain("1 new update");
  expect(host.textContent).toContain("New arrival");
  expect(host.querySelector('[data-arrival-badge="new"]')?.textContent).toBe("New");
  expect(document.activeElement).toBe(button);
  expect(main.scrollTop).toBe(450);
});

test("adaptive placement preserves curated order and puts a fresh recap before older items", async () => {
  start();
  const { source } = store([entry("Older", 2000)]);
  await render(feed(source, layout, undefined, "adaptive"));
  expect(rows()[0]!.textContent).toContain("Personal update");
  const ranked = [now - 100, now - 3000, now - 1200];
  const slots = [slot("Old note", now - 5000), slot("New recap", now)];
  expect(mixedUpdates(ranked, slots, true, time => time).map(row => typeof row === "number" ? row : row.slot.id))
    .toEqual(["New recap", ...ranked, "Old note"]);
  expect(mixedUpdates(ranked, slots, false, time => time).slice(0, 3)).toEqual(ranked);
});

for (const mode of ["compact", "cards"]) {
  test(mode + " keeps the owner's recap folded and focuses its disclosure before any actions", async () => {
    start(mode);
    const { source, calls } = store([entry("Older", 2000)]);
    await render(<PrivateFeedPosts owner={owner} request={async () => ({ posts: [article], rules: [] })}>
      {posts => feed(source, posts)}
    </PrivateFeedPosts>);
    expect(rows()[0]!.textContent).toContain("Pilot recap");
    expect(rows()[0]!.textContent).not.toContain(privateText);
    const opener = rows()[0]!.querySelector<HTMLButtonElement>("[data-personal-open]")!;
    await press("j");
    expect(document.activeElement).toBe(opener);
    await act(async () => opener.click());
    expect(rows()[0]!.textContent).toContain(privateText);
    await act(async () => opener.click());
    expect(rows()[0]!.textContent).not.toContain(privateText);
    expect(calls).toEqual([]);
  });
}

test("a connected filter hides personal posts without trapping a personal-only account", async () => {
  start();
  const { source } = store([]);
  await render(feed(source));
  const openFilter = () => host.querySelector<HTMLButtonElement>('[aria-controls="home-feed-filters"]')!;
  const byText = (text: string) => [...host.querySelectorAll("button")].find(node => node.textContent === text)!;
  await act(async () => openFilter().click());
  await act(async () => byText("Snoozed").click());
  expect(host.querySelector("[data-personal-update]")).toBeNull();
  expect(host.textContent).toContain("No snoozed cards.");
  expect(openFilter()).not.toBeNull();
  await act(async () => byText("Clear filter").click());
  expect(section("updates").textContent).toContain("Personal update");
});

test("ratings address only the connected card in mixed Updates, independently of owner actions", async () => {
  start();
  const { source, calls } = store([entry("Status", 2000)]);
  source.sendCardRating = async (target, rating, options) => {
    calls.push([target, rating, options]);
    return { ...target.view, responseId: options?.responseId ?? "rating", kind: "message", text: "Rating: up",
      payloadType: "feed.rating", payloadVersion: 1, createdAt: new Date(now).toISOString(), sequence: 1 };
  };
  await render(feed(source, { published: [slot(privateText)], controls: null }));
  const [personal, connected] = rows();
  expect(personal!.textContent).toContain(privateText);
  expect(personal!.querySelector('[aria-label="Rate this card"]')).toBeNull();
  expect(connected!.textContent).toContain("Moves to History and tells Connected agent you saw it.");
  await act(async () => connected!.querySelector<HTMLButtonElement>('[aria-label="Mark good card"]')!.click());
  expect(calls).toEqual([[expect.objectContaining({ view: expect.objectContaining({ cardId: "Status" }) }),
    expect.objectContaining({ vote: "up" }), expect.anything()]]);
  expect(JSON.stringify(calls)).not.toContain(privateText);
  delete source.sendOwnerAction;
  await render(feed(source));
  expect(rows()[1]!.textContent).not.toContain("Acknowledge");
  expect(rows()[1]!.querySelector('[aria-label="Rate this card"]')).not.toBeNull();
});

test("bulk acknowledgement only writes the connected subset and never includes a private slot", async () => {
  start();
  const { source } = store([entry("Status", 2000)]);
  const actions: string[] = [];
  source.sendOwnerAction = async (target, action) => {
    actions.push(target.state.card.cardId);
    return { ...target.view, responseId: "action", kind: "owner-action", ownerAction: action,
      createdAt: new Date(now).toISOString(), sequence: 1 };
  };
  await render(feed(source));
  const acknowledge = section("updates").querySelector<HTMLButtonElement>('[aria-label="Acknowledge 1 connected update"]')!;
  expect(acknowledge.textContent).toBe("Acknowledge 1 connected update");
  await act(async () => acknowledge.click());
  expect(section("updates").textContent).toContain("Personal update");
  expect(map("updates").textContent).toContain("1");
  await clock.advance(6000);
  expect(actions).toEqual(["Status"]);
  expect(section("updates").textContent).toContain("Personal update");
});
