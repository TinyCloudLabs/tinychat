import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import { LaterTodayDrawer, type LaterTodayItem } from "./adaptive/LaterTodayDrawer";
import type { HomeFeedEntry } from "./feedStoreTypes";
import { PendingCard, type PendingItem } from "./PendingCard";
import { lastInteractionOf } from "./pendingItems";

const entry = (state: Partial<HomeFeedEntry["state"]> = {}, seenAt?: string): HomeFeedEntry => ({
  source: { sourceId: "a" }, view: { sourceId: "a", cardId: "c", revision: 1, issuanceId: "i", ...(seenAt ? { seenAt } : {}) },
  state: { card: { cardId: "c", revision: 1, issuanceId: "i", createdAt: "2026-12-07T08:00:00.000Z" }, response: null, acknowledgement: null, outcome: null, ...state },
}) as unknown as HomeFeedEntry;

test("a Pending row's stamp is the latest interaction, from the revision that carries the answer", () => {
  expect(lastInteractionOf(entry())).toEqual({ verb: "Posted", at: "2026-12-07T08:00:00.000Z" });
  expect(lastInteractionOf(entry({}, "2026-12-07T08:05:00.000Z"))).toEqual({ verb: "Read", at: "2026-12-07T08:05:00.000Z" });
  const answered = entry({ response: { createdAt: "2026-12-07T08:10:00.000Z" }, outcome: { createdAt: "2026-12-07T08:20:00.000Z", phase: "failed" } } as never);
  expect(lastInteractionOf(entry({}, "2026-12-07T08:05:00.000Z"), answered)).toEqual({ verb: "Failed", at: "2026-12-07T08:20:00.000Z" });
  // Equal times: the later step wins; an invalid time never does.
  const tie = entry({ response: { createdAt: "2026-12-07T08:10:00.000Z" }, acknowledgement: { createdAt: "2026-12-07T08:10:00.000Z" } } as never);
  expect(lastInteractionOf(tie).verb).toBe("Acknowledged");
  expect(lastInteractionOf(entry({ response: { createdAt: "not a time" } } as never)).verb).toBe("Posted");
});

let restore: (() => void) | undefined;
let root: Root | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined; restore?.(); restore = undefined;
});
async function render(node: React.ReactNode) {
  restore = installDom();
  const host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(node));
  return host;
}
const pendingRow = (key: string, open?: boolean): PendingItem => ({ key, agentKey: "a", author: "Agent", title: `Card ${key}`, status: "Waiting on Agent", at: "2026-12-07T08:00:00.000Z", onOpen: () => {}, ...(open ? { open: <p>open {key}</p> } : {}) });

test("minimized Pending builds none of its rows, still shows how many, and builds them when opened", async () => {
  let builds = 0;
  const host = await render(<PendingCard now={Date.parse("2026-12-07T09:00:00Z")} items={{ count: 68, anyOpen: false, build: () => { builds += 1; return [pendingRow("one"), pendingRow("two")]; } }} />);
  expect(builds).toBe(0);
  expect(host.querySelector("section > button")?.textContent).toContain("68");
  expect(host.querySelectorAll("li[data-card-key]")).toHaveLength(0);
  await act(async () => host.querySelector<HTMLButtonElement>("section > button")!.click());
  expect(builds).toBeGreaterThan(0);
  expect(host.querySelectorAll("li[data-card-key]")).toHaveLength(2);
});

test("a card opened from Pending opens the drawer with it; a plain list still works as before", async () => {
  const host = await render(<PendingCard items={{ count: 1, anyOpen: true, build: () => [pendingRow("one", true)] }} />);
  expect(host.querySelector("section > button")?.getAttribute("aria-expanded")).toBe("true");
  expect(host.textContent).toContain("open one");
  await act(async () => root!.render(<PendingCard items={[pendingRow("two", true)]} />));
  expect(host.textContent).toContain("open two");
});

test("a closed Later today drawer builds no rows but keeps its count", async () => {
  let builds = 0;
  const row = (key: string): LaterTodayItem => ({ key, title: `Held ${key}`, author: "Roci", reason: "Night · held", onOpen: () => {} });
  const host = await render(<LaterTodayDrawer items={{ count: 72, build: () => { builds += 1; return [row("a"), row("b")]; } }} />);
  expect(builds).toBe(0);
  expect(host.querySelector("[aria-label='(72)']")).not.toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>("section > button")!.click());
  expect(builds).toBeGreaterThan(0);
  expect(host.textContent).toContain("Held b");
  await act(async () => root!.render(<LaterTodayDrawer items={{ count: 0, build: () => { builds += 100; return []; } }} />));
  expect(host.querySelector("section")).toBeNull();
});
