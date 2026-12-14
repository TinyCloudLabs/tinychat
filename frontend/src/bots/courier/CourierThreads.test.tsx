import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import { CourierThreads } from "./CourierThreads";
import type { CourierThreadsApi } from "./courierThreadsApi";

let root: Root | undefined;
let restore: (() => void) | undefined;
afterEach(() => { if (root) act(() => root!.unmount()); root = undefined; restore?.(); restore = undefined; });
const id = "a".repeat(64);
const thread = { id, peer: "cli", title: "cli (Courier)", messages: [{ role: "peer" as const, text: "What is on Home?", at: 1_800_000_000_000 }, { role: "bot" as const, text: "A release review needs your attention.", at: 1_800_000_000_001 }] };
async function render(api: CourierThreadsApi) {
  restore = installDom(); const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(<CourierThreads api={api} />));
  return host;
}
const button = (host: HTMLElement, text: string) => Array.from(host.querySelectorAll("button")).find(b => b.textContent === text)!;

test("owner opens an isolated peer conversation, sees reply and can delete it", async () => {
  let deleted = false;
  const api: CourierThreadsApi = { list: async () => deleted ? [] : [{ id, title: thread.title, peer: "cli", updatedAt: 1_800_000_000_001 }], read: async () => thread, remove: async value => { expect(value).toBe(id); deleted = true; }, unpair: async () => {} };
  const host = await render(api);
  await act(async () => button(host, "cli (Courier)").click());
  expect(host.textContent).toContain("What is on Home?"); expect(host.textContent).toContain("A release review needs your attention.");
  expect(host.querySelector("textarea,input")).toBeNull();
  await act(async () => button(host, "Delete conversation").click());
  expect(host.querySelector('[role="alertdialog"]')?.textContent).toContain("The agent stays paired.");
  await act(async () => button(host, "Delete").click());
  expect(deleted).toBe(true); expect(host.textContent).not.toContain("What is on Home?");
});

test("disabled Courier exposes no thread controls", async () => {
  const host = await render({ list: async () => null, read: async () => thread, remove: async () => {}, unpair: async () => {} });
  expect(host.textContent).toBe("");
});

test("opening a thread defaults to newest first and toggles sort order cleanly", async () => {
  const multi = {
    id,
    peer: "cli",
    title: "cli (Courier)",
    messages: [
      { role: "peer" as const, text: "First question", at: 1_800_000_000_000 },
      { role: "bot" as const, text: "First answer", at: 1_800_000_000_000 },
      { role: "peer" as const, text: "Latest question", at: 1_800_000_005_000 },
      { role: "bot" as const, text: "Latest answer", at: 1_800_000_006_000 },
    ],
  };
  const api: CourierThreadsApi = {
    list: async () => [{ id, title: multi.title, peer: "cli", updatedAt: 1_800_000_006_000 }],
    read: async () => multi,
    remove: async () => {},
    unpair: async () => {},
  };
  const host = await render(api);
  await act(async () => button(host, "cli (Courier)").click());

  const messageTexts = () => Array.from(host.querySelectorAll("ol li p")).map(node => node.textContent);
  const sortButton = () => host.querySelector<HTMLButtonElement>("[data-courier-sort-order]")!;

  expect(sortButton().dataset.courierSortOrder).toBe("newest");
  expect(sortButton().textContent).toContain("Newest first");
  expect(messageTexts()).toEqual(["Latest answer", "Latest question", "First answer", "First question"]);

  await act(async () => sortButton().click());
  expect(sortButton().dataset.courierSortOrder).toBe("oldest");
  expect(sortButton().textContent).toContain("Oldest first");
  expect(messageTexts()).toEqual(["First question", "First answer", "Latest question", "Latest answer"]);

  await act(async () => sortButton().click());
  expect(sortButton().dataset.courierSortOrder).toBe("newest");
  expect(messageTexts()).toEqual(["Latest answer", "Latest question", "First answer", "First question"]);
});

test("messages distinguish sent TrustBot replies from received peer messages", async () => {
  const api: CourierThreadsApi = {
    list: async () => [{ id, title: thread.title, peer: "cli", updatedAt: 1_800_000_000_001 }],
    read: async () => thread,
    remove: async () => {},
    unpair: async () => {},
  };
  const host = await render(api);
  await act(async () => button(host, "cli (Courier)").click());

  const items = Array.from(host.querySelectorAll<HTMLLIElement>("ol li"));
  expect(items).toHaveLength(2);

  // Newest first: TrustBot reply (sent) first, peer message (received) second.
  expect(items[0]?.dataset.messageDirection).toBe("sent");
  expect(items[0]?.textContent).toContain("Sent");
  expect(items[0]?.textContent).toContain("TrustBot");
  expect(items[0]?.textContent).toContain("A release review needs your attention.");

  expect(items[1]?.dataset.messageDirection).toBe("received");
  expect(items[1]?.textContent).toContain("Received");
  expect(items[1]?.textContent).toContain("cli");
  expect(items[1]?.textContent).toContain("What is on Home?");
});

test("skips polling while hidden, catches up on visibility return, and pauses list polling inside a thread", async () => {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  let nextId = 10_000;
  const pendingTimers = new Map<number, { delay: number; fn: () => void }>();
  globalThis.setTimeout = ((fn: (...args: any[]) => void, delay = 0, ...args: any[]) => {
    if (delay < 500) return realSet(fn, delay, ...args);
    const id = nextId++;
    pendingTimers.set(id, { delay, fn: () => fn(...args) });
    return id as unknown as ReturnType<typeof globalThis.setTimeout>;
  }) as typeof globalThis.setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof globalThis.setTimeout>) => {
    if (typeof id === "number" && pendingTimers.delete(id)) return;
    realClear(id);
  }) as typeof globalThis.clearTimeout;

  let listCalls = 0;
  let readCalls = 0;
  const api: CourierThreadsApi = {
    list: async () => { listCalls++; return [{ id, title: thread.title, peer: "cli", updatedAt: 1_800_000_000_001 }]; },
    read: async () => { readCalls++; return thread; },
    remove: async () => {},
    unpair: async () => {},
  };

  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  try {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => root!.render(<CourierThreads api={api} />));
    await act(async () => { await Promise.resolve(); });
    expect(listCalls).toBe(0);
    expect(pendingTimers.size).toBe(0);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listCalls).toBe(1);
    expect([...pendingTimers.values()].map(t => t.delay)).toEqual([15_000]);

    // Selecting a thread pauses list polling and only keeps the thread detail poll active.
    await act(async () => button(host, "cli (Courier)").click());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(readCalls).toBe(1);
    expect(listCalls).toBe(1);
    expect([...pendingTimers.values()].map(t => t.delay)).toEqual([15_000]);

    const timerEntry = [...pendingTimers.entries()][0]!;
    pendingTimers.delete(timerEntry[0]);
    await act(async () => {
      timerEntry[1].fn();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readCalls).toBe(2);
    expect(listCalls).toBe(1);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(pendingTimers.size).toBe(0);
  } finally {
    delete (document as unknown as Record<string, unknown>).visibilityState;
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
});
