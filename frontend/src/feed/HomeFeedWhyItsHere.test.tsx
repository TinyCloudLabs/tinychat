import { afterEach, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { sampleEntries, sampleLearnedOrder } from "@/harness/screens/learnedFeed";
import { installDom } from "@/test/dom";
import { createDefaultFeedPolicy } from "./adaptive";
import { saveDecideView, saveFeedViewMode, type FeedViewMode } from "./feedViewMode";
import { HomeFeedEntries, type AdaptiveFeedConfig } from "./HomeFeedEntries";
import type { HomeFeedSource } from "./feedStoreTypes";

const MORNING = new Date(2026, 9, 6, 9, 41).getTime();
let restore: (() => void) | undefined;
let root: Root | undefined;
class QuietObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  MotionGlobalConfig.skipAnimations = false;
  restore?.(); restore = undefined;
  setSystemTime();
});

async function mount({ learned = false, sort = "adaptive", view = "compact", decide = false, curated = false, urgent = false }: { learned?: boolean; sort?: AdaptiveFeedConfig["defaultSort"]; view?: FeedViewMode; decide?: boolean; curated?: boolean; urgent?: boolean } = {}) {
  restore = installDom();
  setSystemTime(new Date(MORNING));
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = QuietObserver;
  MotionGlobalConfig.skipAnimations = true;
  saveFeedViewMode(view);
  saveDecideView(decide);
  const entries = sampleEntries(MORNING);
  const payloadOf = (cardId: string) => entries.find(({ state }) => state.card.cardId === cardId)!.state.card.payload!;
  if (curated) Object.assign(payloadOf("weather"), { display: { windows: ["morning"] } });
  if (urgent) Object.assign(payloadOf("invites"), { priority: 0 });
  const snapshot = { entries, settings: { defaultSelector: "both" as const } };
  const source: HomeFeedSource = {
    currentSnapshot: () => snapshot,
    load: async () => snapshot,
    async saveResponse() { throw new Error("unused"); },
    async markSeen() {}, async snooze() {}, async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };
  const policy = { ...createDefaultFeedPolicy("Sample"), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<MemoryRouter><HomeFeedEntries source={source}
    adaptive={{ enabled: true, policy, promptText: "What needs me first.", defaultSort: sort, learned: learned ? sampleLearnedOrder(MORNING, entries) : null }} /></MemoryRouter>));
  await act(async () => {});
  return host;
}
const cards = (host: HTMLElement) => [...host.querySelectorAll("li[data-card-key]")].map((row) => JSON.parse(row.getAttribute("data-card-key")!) as string[]).map((key) => key.find((part) => /^(reading|weather|ferry|bikes|train|menu|venue|invites)$/.test(part)));
const lines = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].map((row) => [...row.querySelectorAll("[data-why-here]")].map((line) => line.textContent));

test("the rules add a line only where it says something new", async () => {
  const host = await mount();
  expect(cards(host)).toEqual(["invites", "train", "venue", "reading", "weather", "ferry", "bikes", "menu"]);
  expect(lines(host).flat()).toEqual([]);
  await act(async () => root!.unmount());
  restore?.();
  const urgent = await mount({ curated: true, urgent: true });
  expect(cards(urgent).slice(0, 2)).toEqual(["invites", "train"]);
  expect(lines(urgent).slice(0, 2)).toEqual([["Why it's here: Urgent · P0"], []]);
});

test("the learned order moves the cards the owner acts on up, under what is pinned", async () => {
  const host = await mount({ learned: true });
  expect(cards(host)).toEqual(["venue", "invites", "train", "menu", "ferry", "bikes", "reading", "weather"]);
  const own = new Map(cards(host).map((card, index) => [card, lines(host)[index]]));
  // The row's end already says "Overdue".
  expect(own.get("venue")).toEqual([]);
  expect(host.querySelector("li[data-card-key]")!.textContent).toContain("Overdue");
  expect(own.get("invites")).toEqual(["Why it's here: Urgent · P1"]);
  expect(own.get("train")).toEqual(["Why it's here: You asked to see travel first"]);
  expect(own.get("menu")).toEqual(["Why it's here: Cedar replied to you"]);
  expect(own.get("ferry")![0]).toStartWith("Why it's here: You often answer Harbor");
  expect([own.get("reading"), own.get("weather")]).toEqual([[], []]);
});

test("learning never moves a section: a window's updates stay above Needs you until the rules call something urgent", async () => {
  const sections = (host: HTMLElement) => cards(host).map((card) => (["invites", "train", "venue"].includes(card!) ? "needs" : "updates"));
  for (const urgent of [false, true]) {
    const rules = sections(await mount({ curated: true, urgent }));
    expect(rules[0]).toBe(urgent ? "needs" : "updates");
    await act(async () => root!.unmount());
    restore?.();
    expect(sections(await mount({ curated: true, urgent, learned: true }))).toEqual(rules);
    await act(async () => root!.unmount());
    restore?.();
  }
  root = restore = undefined;
});

test("an open card says each thing once, as plain text", async () => {
  const host = await mount({ learned: true, view: "expanded" });
  expect(lines(host).every((own) => own.length <= 1)).toBe(true);
  expect(host.querySelector("[data-why-here] a, [data-why-here] button, a [data-why-here]")).toBeNull();
  const invites = [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].find((row) => row.textContent!.includes("Approve the invite text"))!;
  expect(invites.textContent).toContain("Urgent · P1");
  expect(invites.textContent).not.toContain("Priority P1");
  // A priority the line does not mention stays in the card.
  expect(host.textContent).toContain("Priority P2");
});

test("Recent has no such line and no learned order", async () => {
  const host = await mount({ learned: true, sort: "recent" });
  expect(host.querySelectorAll("li[data-card-key]").length).toBe(8);
  expect(host.querySelector("[data-why-here]")).toBeNull();
});

test("Decide is the same with and without a learned order", async () => {
  const plain = await mount({ decide: true });
  const text = plain.textContent;
  expect(text).toContain("Sign the venue form");
  expect(plain.querySelector('button[aria-label^="Decide view"]')!.getAttribute("aria-pressed")).toBe("true");
  expect(plain.querySelector("[data-why-here]")).toBeNull();
  await act(async () => root!.unmount());
  restore?.();
  const learned = await mount({ decide: true, learned: true });
  expect(learned.textContent).toBe(text);
});
