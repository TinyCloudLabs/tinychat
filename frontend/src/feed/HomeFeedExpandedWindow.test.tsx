import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { MotionGlobalConfig } from "motion/react";
import { installDom } from "@/test/dom";
import { buildSnapshot } from "@/perf/feedFixture";
import { HomeFeedEntries } from "./HomeFeedEntries";
import { EXPANDED_INITIAL_SIZE, EXPANDED_PAGE_SIZE } from "./historyWindow";
import type { FeedCardLink } from "./feedCardLink";
import type { HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";
import type { PrivateFeedLayout } from "./PrivateFeedPosts";

let restore: (() => void) | undefined;
const roots = new Set<Root>();
class QuietObserver {
  static live = new Set<QuietObserver>();
  readonly nodes = new Set<Element>();
  constructor(readonly report: (records: unknown[]) => void) { QuietObserver.live.add(this); }
  observe(node: Element) { this.nodes.add(node); }
  unobserve(node: Element) { this.nodes.delete(node); }
  disconnect() { QuietObserver.live.delete(this); }
  takeRecords() { return []; }
}
/** Reports where a section's end is: `top` px below the top of the Feed (negative: above it). */
async function endAt(host: HTMLElement, id: string, top: number, isIntersecting: boolean) {
  const target = host.querySelector(`[data-stream="${id}"] [data-expanded-more]`)!;
  const watching = [...QuietObserver.live].filter((observer) => observer.nodes.has(target));
  expect(watching.length).toBeGreaterThan(0);
  await act(async () => { for (const observer of watching) observer.report([{ target, isIntersecting, boundingClientRect: { top } }]); });
}
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  QuietObserver.live.clear();
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  MotionGlobalConfig.skipAnimations = false;
  restore?.(); restore = undefined;
});
async function mount(count = 60, linked?: FeedCardLink, mix: "plain" | "typed" = "plain", view = "expanded", privatePosts?: PrivateFeedLayout) {
  restore = installDom();
  window.localStorage.setItem("tinychat:feed-view-mode:v1", view);
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = QuietObserver;
  MotionGlobalConfig.skipAnimations = true;
  let snapshot = buildSnapshot(Math.round(count * .9), count - Math.round(count * .9), mix);
  const listeners = new Set<() => void>();
  const seen: HomeFeedEntry[] = [];
  const source: HomeFeedSource = {
    currentSnapshot: () => snapshot,
    load: async () => snapshot,
    async saveResponse(_entry, response) { return { ...response, sequence: 1 } as never; },
    async markSeen(entry) { seen.push(entry); },
    async snooze() {}, async setDefaultSelector() {},
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); roots.add(root);
  await act(async () => root.render(<MemoryRouter><HomeFeedEntries source={source} linked={linked} privatePosts={privatePosts} {...(view === "expanded" ? {} : { adaptive: { enabled: true } })} /></MemoryRouter>));
  await act(async () => {});
  return {
    host, source, seen,
    /** Leaves the Feed and comes back to it, as moving to another screen does. */
    async reopen() {
      await act(async () => root.render(<MemoryRouter />));
      await act(async () => root.render(<MemoryRouter><HomeFeedEntries source={source} linked={linked} privatePosts={privatePosts} /></MemoryRouter>));
      await act(async () => {});
    },
    async arrive(count = 1) {
      const arrivals = Array.from({ length: count }, (_, index) => {
        const entry = structuredClone(snapshot.entries[0]!);
        entry.state.card.cardId = entry.view.cardId = `arrival-${index}`;
        entry.state.card.issuanceId = entry.view.issuanceId = `arrival-issuance-${index}`;
        entry.state.card.createdAt = new Date().toISOString();
        entry.state.card.title = "New synthetic arrival";
        return entry;
      });
      snapshot = { ...snapshot, entries: [...arrivals, ...snapshot.entries] };
      await act(async () => { for (const listener of listeners) listener(); });
    },
  };
}
const section = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-stream="${id}"]`)!;
const rows = (host: HTMLElement, id: string) => [...section(host, id).querySelectorAll<HTMLElement>("li[data-card-key]")];
const more = (host: HTMLElement, id: string) => section(host, id).querySelector<HTMLButtonElement>("[data-expanded-more] button")!;

test("360 active cards retain full section and Feed map counts, mount a prefix, and can all be reached", async () => {
  const { host, seen } = await mount(360);
  expect(rows(host, "needs")).toHaveLength(EXPANDED_INITIAL_SIZE);
  expect(rows(host, "updates")).toHaveLength(EXPANDED_INITIAL_SIZE);
  expect(section(host, "needs").querySelector("h2")?.textContent).toContain("324");
  expect(section(host, "updates").querySelector("h2")?.textContent).toContain("36");
  expect(seen).toEqual([]); // Merely mounting an Expanded card is not a view.
  await act(async () => more(host, "needs").click());
  expect(rows(host, "needs")).toHaveLength(EXPANDED_INITIAL_SIZE + EXPANDED_PAGE_SIZE);
  for (const id of ["needs", "updates"]) {
    const all = section(host, id).querySelectorAll<HTMLButtonElement>("[data-expanded-more] button")[1]!;
    await act(async () => all.click());
  }
  const keys = [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].map((row) => row.dataset.cardKey);
  expect(keys).toHaveLength(360);
  expect(new Set(keys).size).toBe(360);
});

test("a live arrival above the page boundary keeps every mounted card mounted, though none was touched", async () => {
  const view = await mount();
  const before = rows(view.host, "needs");
  await view.arrive();
  const after = rows(view.host, "needs");
  const arrival = after.findIndex((row) => row.dataset.cardKey!.includes("arrival"));
  expect(arrival).toBeGreaterThanOrEqual(0);
  expect(arrival).toBeLessThan(after.length - 1);
  // Same elements, not only the same cards (compared by key: a failure would otherwise print the whole page).
  expect(before.filter((row) => !after.includes(row)).map((row) => row.dataset.cardKey)).toEqual([]);
  expect(after).toHaveLength(EXPANDED_INITIAL_SIZE + 1);
});

test("a live arrival keeps an unsent answer, its field and its focus at the page boundary", async () => {
  const view = await mount();
  const before = rows(view.host, "needs");
  const boundary = before.at(-1)!;
  const input = boundary.querySelector<HTMLButtonElement>('button[aria-label="Your own answer"]')
    ?? [...boundary.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Your own answer");
  expect(input).toBeDefined();
  await act(async () => input!.click());
  const textarea = boundary.querySelector<HTMLTextAreaElement>("textarea")!;
  expect(textarea).not.toBeNull();
  textarea.focus();
  // The field is controlled: type as the browser does, so the card's own state holds the draft.
  const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), "value")!.set!;
  await act(async () => {
    setValue.call(textarea, "Unsent at the old page boundary");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(textarea.value).toBe("Unsent at the old page boundary");
  await view.arrive();
  const after = rows(view.host, "needs");
  expect(section(view.host, "needs").querySelector("h2")?.textContent).toContain("55");
  expect(after.some((row) => row === boundary)).toBe(true);
  expect(document.activeElement).toBe(textarea);
  expect(textarea.value).toBe("Unsent at the old page boundary");
  // sessionOrder.ts puts it at next + 1: the card after the one being answered keeps its place, the arrival follows.
  await act(async () => more(view.host, "needs").click());
  const reached = rows(view.host, "needs");
  expect(reached[reached.indexOf(boundary) + 2]?.dataset.cardKey).toContain("arrival");
  expect(textarea.value).toBe("Unsent at the old page boundary");
  expect(new Set(reached.map((row) => row.dataset.cardKey)).size).toBe(reached.length);
});

test("the rest of the Feed landing after the first load does not mount a page for every card it brings", async () => {
  const view = await mount();
  await view.arrive(40);
  expect(section(view.host, "needs").querySelector("h2")?.textContent).toContain("94");
  expect(rows(view.host, "needs")).toHaveLength(EXPANDED_INITIAL_SIZE);
});

test("a card with an unsent answer stays mounted when many cards arrive above it and another card is in use", async () => {
  const view = await mount();
  const mounted = rows(view.host, "needs");
  const used = mounted[1], drafted = mounted.at(-1);
  const write = async (row: HTMLElement, words: string) => {
    const own = [...row.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Your own answer")!;
    await act(async () => { own.focus(); own.click(); });
    const field = row.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, words);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return field;
  };
  const field = await write(drafted!, "Written first, not sent");
  await write(used!, "Being written now");
  await view.arrive(40);
  expect(field.isConnected).toBe(true);
  expect(field.value).toBe("Written first, not sent");
});

test("a comment kept only by its typed card survives many arrivals while another card is in use", async () => {
  const view = await mount(60, undefined, "typed");
  const mounted = rows(view.host, "needs");
  const comment = async (row: HTMLElement, words: string) => {
    const open = [...row.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.startsWith("Leave a comment"))!;
    await act(async () => { open.focus(); open.click(); });
    const field = row.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      field.focus();
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, words);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return field;
  };
  const field = await comment(mounted.at(-1)!, "Half a comment");
  await comment(mounted[1]!, "Being written now");
  await view.arrive(40);
  expect(field.isConnected).toBe(true);
  expect(field.value).toBe("Half a comment");
});

test("a comment being written in an open card survives the switch from Compact to Expanded and back", async () => {
  const { host } = await mount(12, undefined, "typed", "compact");
  const row = rows(host, "needs")[2]!;
  const key = row.dataset.cardKey!;
  await act(async () => row.querySelector<HTMLButtonElement>("button[data-card-row]")!.click());
  const card = () => rows(host, "needs").find((item) => item.dataset.cardKey === key)!;
  const open = [...card().querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.startsWith("Leave a comment"))!;
  await act(async () => { open.focus(); open.click(); });
  const field = card().querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, "Half a comment");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  for (const view of ["Feed", "Compact"]) {
    const radio = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((item) => (item.getAttribute("aria-label") ?? item.textContent)?.includes(view))!;
    await act(async () => radio.click());
    expect(card().querySelector("textarea") === field).toBe(true);
    expect(field.value).toBe("Half a comment");
  }
});

test("a personal post older than the cards on the first page waits for its place further down", async () => {
  const at = (index: number) => Date.parse(buildSnapshot(0, 30, "plain").entries[index]!.state.card.createdAt);
  const post = (id: string, publishedAt: number) => ({ id, publishedAt, node: <p>{id}</p> });
  const { host } = await mount(300, undefined, "plain", "expanded", { controls: null, published: [post("early", Date.now()), post("late", at(0) - 365 * 86_400_000)] });
  const updates = () => [...section(host, "updates").querySelectorAll<HTMLElement>("li[data-card-key], li[data-personal-update]")].map((row) => row.dataset.lineageKey);
  expect(updates()[0]).toBe("personal:early");
  expect(updates()).not.toContain("personal:late");
  const all = section(host, "updates").querySelectorAll<HTMLButtonElement>("[data-expanded-more] button")[1]!;
  await act(async () => all.click());
  expect(updates().at(-1)).toBe("personal:late");
  expect(updates()).toHaveLength(32);
});

test("a direct link beyond the first page is mounted in its original section", async () => {
  const linked: FeedCardLink = { cardId: "plain-50", visit: "deep-link", dismiss() {} };
  const { host } = await mount(60, linked);
  const target = host.querySelector('li[data-card-key*="plain-50"]');
  expect(target).not.toBeNull();
  expect(target?.closest("[data-stream]")?.getAttribute("data-stream")).toBe("needs");
});

test("scrolling near a section's end mounts the next page", async () => {
  const { host } = await mount();
  await endAt(host, "needs", 1200, true);
  expect(rows(host, "needs")).toHaveLength(EXPANDED_INITIAL_SIZE + EXPANDED_PAGE_SIZE);
});

test("a scroll that passes a section's end before its next page is there still gets that page", async () => {
  const { host } = await mount();
  await endAt(host, "needs", 4000, false);
  await endAt(host, "needs", -300, false);
  expect(rows(host, "needs")).toHaveLength(EXPANDED_INITIAL_SIZE + EXPANDED_PAGE_SIZE);
});

test("near both ends only the section the reader comes to first grows", async () => {
  const { host } = await mount(360);
  const target = (id: string) => host.querySelector(`[data-stream="${id}"] [data-expanded-more]`)!;
  const records = ["needs", "updates"].map((id, index) => ({ target: target(id), isIntersecting: true, boundingClientRect: { top: 900 + index * 300 } }));
  await act(async () => { for (const observer of [...QuietObserver.live].filter((item) => item.nodes.has(target("needs")))) observer.report(records); });
  expect(rows(host, "needs")).toHaveLength(EXPANDED_INITIAL_SIZE + EXPANDED_PAGE_SIZE);
  expect(rows(host, "updates")).toHaveLength(EXPANDED_INITIAL_SIZE);
});

test("a scroll that also passes the next end before anyone reports it goes on through the section", async () => {
  const { host } = await mount();
  await endAt(host, "needs", 1200, true);
  await endAt(host, "needs", -300, false);
  expect(rows(host, "needs")).toHaveLength(EXPANDED_INITIAL_SIZE + 2 * EXPANDED_PAGE_SIZE);
});

test("coming back to the Feed finds as many cards as were there, so the reading position can be restored", async () => {
  const view = await mount();
  await endAt(view.host, "needs", 1200, true);
  await endAt(view.host, "needs", 1200, true);
  const before = rows(view.host, "needs").map((row) => row.dataset.cardKey);
  await view.reopen();
  expect(rows(view.host, "needs").map((row) => row.dataset.cardKey)).toEqual(before);
});

test("a reader who jumped to a later section never has the one above grow", async () => {
  const { host } = await mount();
  await endAt(host, "needs", -300, false);
  await endAt(host, "needs", -10, true);
  expect(rows(host, "needs")).toHaveLength(EXPANDED_INITIAL_SIZE);
});

test("native Find's shortcut makes every active card searchable", async () => {
  const { host } = await mount();
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true })));
  expect(host.querySelectorAll("li[data-card-key]")).toHaveLength(60);
});
