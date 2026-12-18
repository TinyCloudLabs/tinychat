import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import { CompactCard, MemoCompactCard, sameCompactRow, StatusMark } from "./CompactCard";

type Props = Parameters<typeof CompactCard>[0];
const onOpen = () => {};
const props = (over: Partial<Props> = {}): Props => ({ agentKey: "roci", author: "Roci", text: "Approve the router draft?", now: 1, status: "Needs you", onOpen,
  replies: { count: 1, unread: 0, from: "Roci" }, suggestion: { label: "Approve", count: 2 }, courier: { via: "Roci" }, ...over });

test("a row is the same when everything it shows is: fresh but equal small objects do not count as a change", () => {
  expect(sameCompactRow(props(), props())).toBe(true);
  expect(sameCompactRow(props(), props({ text: "Approve the second draft?" }))).toBe(false);
  expect(sameCompactRow(props(), props({ replies: { count: 2, unread: 1, from: "Roci" } }))).toBe(false);
  expect(sameCompactRow(props(), props({ suggestion: undefined }))).toBe(false);
  expect(sameCompactRow(props(), props({ now: 2 }))).toBe(false);
  expect(sameCompactRow(props({ priority: 1 }), props())).toBe(false);
  // A new handler is a change too: callers keep one per card (HomeFeedEntries rowOpener).
  expect(sameCompactRow(props(), props({ onOpen: () => {} }))).toBe(false);
  expect(sameCompactRow(props(), props({ arrival: "new" }))).toBe(false);
  expect(sameCompactRow(props({ arrival: "new" }), props({ arrival: "updated" }))).toBe(false);
});

let restore: (() => void) | undefined;
let root: Root | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined; restore?.(); restore = undefined;
});

test("the memoized row draws exactly what CompactCard draws, and follows a change", async () => {
  restore = installDom();
  const plain = document.createElement("div"); const memo = document.createElement("div");
  document.body.append(plain, memo);
  const plainRoot = createRoot(plain); root = createRoot(memo);
  await act(async () => { plainRoot.render(<CompactCard {...props()} />); root!.render(<MemoCompactCard {...props()} />); });
  expect(memo.innerHTML).toBe(plain.innerHTML);
  await act(async () => root!.render(<MemoCompactCard {...props({ text: "Changed" })} />));
  expect(memo.textContent).toContain("Changed");
  await act(async () => plainRoot.unmount());
});

test("a connected agent named like a private bot keeps its own mark and visible origin in every layout", async () => {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  for (const style of [{}, { editorial: true }, { layout: "tile" as const }]) {
    await act(async () => root!.render(<MemoCompactCard {...props({ ...style, author: "TrustBot", connectedAgent: true, courier: undefined })} />));
    expect(host.querySelector("[data-agent-mark]")?.textContent).toBe("T");
    expect(host.querySelector("[data-feed-connection]")?.textContent).toBe("Connected agent");
    expect(host.querySelector("[data-private-cloud-character]")).toBeNull();
  }
});

test("card status is plain text with a decorative mark and no separate control", async () => {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  for (const status of ["Needs you", "Expired"]) {
    await act(async () => root!.render(<StatusMark status={status} />));
    const label = host.firstElementChild!;
    expect(label.textContent).toBe(status);
    expect(label.className).not.toMatch(/rounded|border|bg-/);
    expect(label.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(host.querySelector("button, a, [role=button], [tabindex]")).toBeNull();
  }
});

test("a connected card's suggested response opens the row for review", async () => {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  let opened = 0;
  await act(async () => root!.render(<CompactCard {...props({
    editorial: true, connectedAgent: true, courier: undefined, onOpen: () => { opened++; },
  })} />));
  const row = host.querySelector("button")!;
  expect(host.querySelectorAll("button")).toHaveLength(1);
  expect(row.getAttribute("aria-label")).toContain("Needs you");
  expect(row.getAttribute("aria-expanded")).toBe("false");
  const suggestion = row.querySelector<HTMLElement>("[data-suggested-preview]")!;
  expect(suggestion.className).not.toMatch(/rounded|border|bg-/);
  await act(async () => suggestion.click());
  expect(opened).toBe(1);
});

test("CompactCard renders New and Updated arrival badges across row, editorial, and tile layouts", async () => {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  for (const layoutProps of [{}, { editorial: true }, { layout: "tile" as const }]) {
    await act(async () => root!.render(<CompactCard {...props({ ...layoutProps, arrival: "new" })} />));
    expect(host.querySelector('[data-arrival-badge="new"]')?.textContent).toBe("New");
    await act(async () => root!.render(<CompactCard {...props({ ...layoutProps, arrival: "updated" })} />));
    expect(host.querySelector('[data-arrival-badge="updated"]')?.textContent).toBe("Updated");
  }
});
