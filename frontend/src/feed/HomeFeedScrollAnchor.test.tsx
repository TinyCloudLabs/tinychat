import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act, createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import { FEED_VIEW_MODE_KEY } from "./feedViewMode";
import type { HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "./feedStoreTypes";

// The DOM cannot run Radix's dialog (portals, presence, focus scope): a small stand-in keeps its contract here. It
// shows when open, its Close asks to close, and on closing it hands focus return to `onCloseAutoFocus`, which can
// prevent the default (focus back on the trigger, scrolling it into view).
const actualDialog = { ...(await import("@radix-ui/react-dialog")) };
afterAll(() => { mock.module("@radix-ui/react-dialog", () => actualDialog); });
const DialogState = createContext<{ open: boolean; onOpenChange?: (open: boolean) => void }>({ open: false });
mock.module("@radix-ui/react-dialog", () => ({
  ...actualDialog,
  Root: ({ open = false, onOpenChange, children }: { open?: boolean; onOpenChange?: (open: boolean) => void; children?: ReactNode }) =>
    <DialogState.Provider value={{ open, onOpenChange }}>{children}</DialogState.Provider>,
  Portal: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Overlay: () => null,
  Content: ({ children, onCloseAutoFocus }: { children?: ReactNode; onCloseAutoFocus?: (event: Event) => void }) => {
    const { open } = useContext(DialogState);
    const was = useRef(open);
    useEffect(() => {
      if (was.current && !open) onCloseAutoFocus?.(new Event("focusScope.autoFocusOnUnmount", { cancelable: true }));
      was.current = open;
    }, [open, onCloseAutoFocus]);
    return open ? <div role="dialog">{children}</div> : null;
  },
  Title: ({ className, children }: { className?: string; children?: ReactNode }) => <h2 className={className}>{children}</h2>,
  Close: ({ className, children, ...props }: { className?: string; children?: ReactNode; "aria-label"?: string }) => {
    const { onOpenChange } = useContext(DialogState);
    return <button type="button" aria-label={props["aria-label"]} className={className} onClick={() => onOpenChange?.(false)}>{children}</button>;
  },
}));
const { FeedViewEntries } = await import("./FeedView");

// A live update never moves what the owner reads: an open brief holds it, cards that arrive while the owner reads
// wait behind the "N new updates" pill, and an in-place change above the card read is paid back in scroll.

const createdAt = "2026-10-28T12:00:00Z";
function update(cardId: string, options: { brief?: boolean } = {}): HomeFeedEntry {
  return {
    source: {
      sourceId: "agent-one", agentDid: "did:key:isolated-test-agent", label: "Test agent",
      output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_testone" },
      responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_testone" },
    },
    state: {
      card: {
        cardId, revision: 1, issuanceId: "issuance-1", kind: "progress", needsResponse: false,
        title: `Update ${cardId}`, body: `Body of ${cardId}.`, urgency: 1, createdAt,
        ...(options.brief ? { payload: { brief: { title: `Brief ${cardId}`, markdown: "# Plan\n\nThe whole plan." } } } : {}),
      },
      response: null, acknowledgement: null, outcome: null,
    },
    view: { sourceId: "agent-one", cardId, revision: 1, issuanceId: "issuance-1" },
  };
}

function feed(entries: HomeFeedEntry[]) {
  const durable: HomeFeedSnapshot = { entries: structuredClone(entries), settings: { defaultSelector: "both" } };
  const listeners = new Set<() => void>();
  const source = {
    async load() { return structuredClone(durable); },
    async saveResponse() { throw new Error("not in these tests"); },
    async markSeen() {},
    async snooze() {},
    async setDefaultSelector() {},
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  } as unknown as HomeFeedSource;
  /** The agent replies the feed-skill way (TC-4691): revision+1 of the card, the reply appended to payload.replies. */
  function reply(cardId: string, text: string) {
    const index = durable.entries.findIndex((entry) => entry.state.card.cardId === cardId);
    const current = durable.entries[index]!;
    const revision = current.state.card.revision + 1;
    const replies = Array.isArray(current.state.card.payload?.replies) ? current.state.card.payload.replies : [];
    durable.historicalEntries = [...(durable.historicalEntries ?? []), current];
    durable.entries[index] = { ...structuredClone(current), responses: [],
      state: { card: { ...structuredClone(current.state.card), revision, issuanceId: `issuance-${revision}`, payload: { ...current.state.card.payload, render: "thread", replies: [...replies, { text }] } }, response: null, acknowledgement: null, outcome: null },
      view: { sourceId: current.source.sourceId, cardId, revision, issuanceId: `issuance-${revision}` } };
  }
  return { durable, source, reply, notify: () => { for (const listener of listeners) listener(); } };
}

let restore: (() => void) | undefined;
const roots = new Set<Root>();
const originalFetch = globalThis.fetch;
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  globalThis.fetch = originalFetch;
  delete (globalThis as { matchMedia?: unknown }).matchMedia;
  MotionGlobalConfig.skipAnimations = false;
  restore?.(); restore = undefined;
});

const HEADER_PX = 200;
const ROW_PX = 100;
const REPLY_PX = 50;
const VIEW_PX = 600;
const rows = () => [...document.querySelectorAll<HTMLElement>("li[data-lineage-key]")];
/** A row's height: a reply in the card makes it taller, as on screen. */
const heightOf = (row: HTMLElement) => ROW_PX + (row.textContent?.includes("Reply") ? REPLY_PX : 0);

/**
 * Mounts the feed in Expanded (every card open in place) with a simple layout: a header, then the rows stacked one
 * under another, in a 600px scroller. The DOM lays nothing out, so the boxes are drawn here.
 */
async function mount(source: HomeFeedSource) {
  restore ??= installDom();
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
  globalThis.matchMedia = window.matchMedia.bind(window);
  window.innerWidth = 800;
  window.localStorage.setItem(FEED_VIEW_MODE_KEY, "expanded");
  MotionGlobalConfig.skipAnimations = true;
  const proto = window.HTMLElement.prototype;
  Object.defineProperty(proto, "offsetParent", { configurable: true, get: () => null });
  Object.defineProperty(proto, "offsetTop", { configurable: true, get(this: HTMLElement) {
    if (!this.matches("li[data-lineage-key]")) return 0;
    let top = HEADER_PX;
    for (const row of rows()) { if (row === this) return top; top += heightOf(row); }
    return top;
  } });
  Object.defineProperty(proto, "offsetHeight", { configurable: true, get(this: HTMLElement) { return this.matches("li[data-lineage-key]") ? heightOf(this) : 0; } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<FeedViewEntries realEntries={[]} source={source} />));
  const main = host.querySelector<HTMLElement>("main")!;
  let scrollTop = 0;
  Object.defineProperty(main, "scrollTop", { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } });
  Object.defineProperty(main, "clientHeight", { configurable: true, get: () => VIEW_PX });
  // Viewport boxes, for the brief's focus return: the scroller fills the viewport, each row sits where it scrolled to.
  Object.defineProperty(proto, "getBoundingClientRect", { configurable: true, value(this: HTMLElement) {
    const row = this === main ? null : this.closest<HTMLElement>("li[data-lineage-key]");
    const top = this === main ? 0 : row ? row.offsetTop - scrollTop : -1000;
    const height = this === main ? VIEW_PX : 40;
    return { top, bottom: top + height, left: 0, right: 800, width: 800, height, x: 0, y: top, toJSON() {} } as DOMRect;
  } });
  return { host, main };
}

const row = (title: string) => rows().find((item) => item.textContent?.includes(title)) ?? null;
/** Where a card sits in the viewport. */
const viewTop = (main: HTMLElement, title: string) => row(title)!.offsetTop - main.scrollTop;
const dialog = () => document.querySelector('[role="dialog"]');
const pill = (host: ParentNode) => host.querySelector<HTMLButtonElement>("button[data-held-updates]");
async function scrollTo(main: HTMLElement, top: number) {
  main.scrollTop = top;
  await act(async () => { main.dispatchEvent(new Event("scroll")); });
}
/** Lets the sheet's lazy module load. */
async function settle(ticks = 20) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Bun.sleep(5); });
}
const cards = (count: number, brief?: string) => Array.from({ length: count }, (_, index) => update(`card-${index + 1}`, { brief: `card-${index + 1}` === brief }));

test("an open brief holds a live arrival; on close it comes in above, the brief's card staying still and focus returning without a scroll", async () => {
  const store = feed(cards(5, "card-2"));
  const { main } = await mount(store.source);
  expect(rows().length).toBe(5);
  const before = viewTop(main, "Update card-2");
  const trigger = row("Update card-2")!.querySelector<HTMLButtonElement>("button[data-brief-trigger]")!;
  await act(async () => trigger.click());
  await settle(); // the sheet is loaded on first use
  expect(dialog()).not.toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("true");

  store.durable.entries.unshift(update("arrived"));
  await act(async () => store.notify());
  // Nothing moves under the sheet: the arrival waits, the list and its scroll are as they were.
  expect(row("Update arrived")).toBeNull();
  expect(rows().length).toBe(5);
  expect(main.scrollTop).toBe(0);
  expect(dialog()).not.toBeNull();

  const focusCalls: (FocusOptions | undefined)[] = [];
  const focus = trigger.focus.bind(trigger);
  trigger.focus = (options?: FocusOptions) => { focusCalls.push(options); focus(options); };
  await act(async () => dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
  expect(dialog()).toBeNull();
  // The arrival came in above, and the card whose brief was read is where it was in the viewport.
  expect(row("Update arrived")).not.toBeNull();
  expect(main.scrollTop).toBe(ROW_PX);
  expect(viewTop(main, "Update card-2")).toBe(before);
  expect(row("Update card-2")!.querySelector("button[data-brief-trigger]") === trigger).toBe(true);
  expect(focusCalls).toContainEqual({ preventScroll: true });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

test("while the owner reads, a live arrival waits behind the pill and comes in when they are back at the top", async () => {
  const store = feed(cards(6));
  const { host, main } = await mount(store.source);
  await scrollTo(main, 350);
  const read = row("Update card-3")!;
  const before = viewTop(main, "Update card-3");

  store.durable.entries.unshift(update("arrived-1"));
  await act(async () => store.notify());
  expect(row("Update arrived-1")).toBeNull();
  expect(pill(host)!.textContent).toBe("1 new update");
  expect(main.scrollTop).toBe(350);
  expect(viewTop(main, "Update card-3")).toBe(before);
  expect(row("Update card-3") === read).toBe(true);

  store.durable.entries.unshift(update("arrived-2"));
  await act(async () => store.notify());
  expect(pill(host)!.textContent).toBe("2 new updates");
  expect(host.querySelector("[data-held-updates-status]")?.textContent).toContain("2 new updates above");
  expect(main.scrollTop).toBe(350);

  // Scrolling up but not yet at the top keeps them waiting; at the top, they come in.
  await scrollTo(main, 100);
  expect(row("Update arrived-1")).toBeNull();
  await scrollTo(main, 20);
  expect(row("Update arrived-1")).not.toBeNull();
  expect(row("Update arrived-2")).not.toBeNull();
  expect(pill(host)).toBeNull();
  expect(rows().length).toBe(8);
});

test("the pill brings the waiting cards in and goes to the top", async () => {
  const store = feed(cards(6));
  const { host, main } = await mount(store.source);
  await scrollTo(main, 350);
  store.durable.entries.unshift(update("arrived"));
  await act(async () => store.notify());
  await act(async () => pill(host)!.click());
  expect(row("Update arrived")).not.toBeNull();
  expect(pill(host)).toBeNull();
  expect(main.scrollTop).toBe(0);
});

test("at the top with nothing open, a live arrival comes straight in", async () => {
  const store = feed(cards(3));
  const { host, main } = await mount(store.source);
  store.durable.entries.unshift(update("arrived"));
  await act(async () => store.notify());
  expect(row("Update arrived")).not.toBeNull();
  expect(pill(host)).toBeNull();
  expect(main.scrollTop).toBe(0);
});

test("an agent's reply (a reply-only revision, TC-4691) above the card read swaps in place and the card read stays still", async () => {
  const store = feed(cards(6));
  const { host, main } = await mount(store.source);
  await scrollTo(main, 350);
  const read = row("Update card-3")!;
  const replied = row("Update card-1")!;
  const before = viewTop(main, "Update card-3");

  store.reply("card-1", "Reply from the agent");
  await act(async () => store.notify());
  // Not a new card: it shows at once, in the same row, with no pill.
  expect(pill(host)).toBeNull();
  expect(row("Update card-1") === replied).toBe(true);
  expect(replied.textContent).toContain("Reply from the agent");
  // The row above grew; the scroll took it up so the card read did not move.
  expect(main.scrollTop).toBe(350 + REPLY_PX);
  expect(viewTop(main, "Update card-3")).toBe(before);
  expect(row("Update card-3") === read).toBe(true);
  expect(rows().length).toBe(6);
});
