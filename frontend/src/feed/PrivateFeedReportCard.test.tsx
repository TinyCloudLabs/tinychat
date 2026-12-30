import { afterEach, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { FeedPostCommand, FeedPostsView } from "@tinyboilerplate/core";
import { TCAP_CARD_UNDO_SECONDS } from "@tinyboilerplate/core/tcap";
import { MAIN_BOT } from "@/bots/BotAvatar";
import { botsNavStore, type BotsNavState } from "@/bots/botsNav";
import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";
import type { FeedPostsRequest } from "./feedPostsApi";
import { PrivateFeedPosts } from "./PrivateFeedPosts";

const NOW = Date.parse("2026-12-30T14:00:00.000Z");
const owner = "did:pkh:eip155:1:0xabc";
const roster: BotsNavState = {
  ownerDid: owner,
  selected: "main",
  chats: null,
  chatShown: false,
  newBot: { enabled: false, counter: null, reason: null, open: () => {} },
  bots: [{ key: "main", name: "TrustBot", face: MAIN_BOT, environment: "private" }],
};

const reportPost: FeedPostsView["posts"][number] = {
  id: "1".repeat(32),
  bot: "main",
  topic: "meeting",
  title: "Q1 capacity report",
  body: "Weekly capacity check completed.",
  createdAt: NOW - 60_000,
  state: "published",
  intent: "post",
  publishedAt: NOW - 30_000,
  report: {
    why: "Monthly compute review was due this morning.",
    found: "Peak usage stayed below 62% across all active zones.",
    meaning: "Current cluster sizing covers next month's launch.",
    nextStep: "Keep existing capacity and recheck after launch week.",
  },
};

const pendingReportPost: FeedPostsView["posts"][number] = {
  ...reportPost,
  id: "2".repeat(32),
  title: "Pending vendor check",
  state: "pending",
  publishedAt: null,
};

let root: Root | undefined;
let host: HTMLDivElement;
let restore: (() => void) | undefined;
let clock: FakeClock | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  botsNavStore.set(null);
  clock?.restore();
  clock = undefined;
  restore?.();
  restore = undefined;
  setSystemTime();
});

async function renderReport(request: FeedPostsRequest) {
  setSystemTime(NOW);
  restore = installDom();
  clock = installFakeClock();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  botsNavStore.set(roster);
  await act(async () => root!.render(<PrivateFeedPosts owner={owner} request={request} />));
}

const button = (label: string, scope: ParentNode = host) => {
  const match = [...scope.querySelectorAll("button")].find((node) => (node.getAttribute("aria-label") ?? node.textContent) === label);
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
};

test("renders 4-part Report Card (Why, Found, Meaning, Suggested next step) as inert plain text inside PrivateCard", async () => {
  const hostileReport = {
    ...reportPost,
    report: {
      why: "Checked <img src=x onerror=alert(1)> logs.",
      found: "No links: https://example.test",
      meaning: "Everything stayed plain text.",
      nextStep: "Dismiss when read.",
    },
  };
  await renderReport(async () => ({ posts: [hostileReport], rules: [] }));

  const report = host.querySelector("[data-private-report]")!;
  expect(report).not.toBeNull();
  expect(report.querySelector("img, a, script")).toBeNull();
  const labels = [...report.querySelectorAll("dt")].map((node) => node.textContent);
  expect(labels).toEqual(["Why", "Found", "Meaning", "Suggested next step"]);
  expect(report.querySelector('[data-report-part="why"] dd')!.textContent).toBe(hostileReport.report.why);
  expect(report.querySelector('[data-report-part="found"] dd')!.textContent).toBe(hostileReport.report.found);
  expect(report.querySelector('[data-report-part="meaning"] dd')!.textContent).toBe(hostileReport.report.meaning);
  expect(report.querySelector('[data-report-part="nextStep"] dd')!.textContent).toBe(hostileReport.report.nextStep);
});

test("4-part Report Card Dismiss uses 6-second Undo: cancels cleanly on Undo and commits after 6 seconds", async () => {
  const changes: FeedPostCommand[] = [];
  let posts = [reportPost];
  await renderReport(async (_owner, _signal, change) => {
    if (change) {
      changes.push(change);
      posts = posts.filter((item) => item.id !== change.id);
    }
    return { posts, rules: [] };
  });

  // 1-tap Dismiss hides card immediately and shows 6s Undo pill without calling PUT yet.
  await act(async () => button("Dismiss").click());
  expect(host.querySelector("article")).toBeNull();
  expect(changes).toEqual([]);
  const pills = host.querySelector("[data-send-pills]")!;
  expect(pills).not.toBeNull();
  expect(pills.textContent).toContain("About to remove post");
  expect(pills.textContent).toContain(String(TCAP_CARD_UNDO_SECONDS));
  expect(host.querySelector('div.sr-only[role="status"]')!.textContent).toContain(
    `Undo is available for up to ${TCAP_CARD_UNDO_SECONDS} seconds`,
  );

  // Advance 4s then click Undo -> card comes right back, zero PUT calls!
  await clock!.advance(4_000);
  expect(changes).toEqual([]);
  await act(async () => button("Undo", pills).click());
  expect(changes).toEqual([]);
  expect(host.querySelector("article")).not.toBeNull();
  expect(host.querySelector("[data-private-report]")).not.toBeNull();

  // Dismiss again and let 6 seconds elapse -> commits { action: "remove", id }.
  await act(async () => button("Dismiss").click());
  await clock!.advance(5_000);
  expect(changes).toEqual([]);
  await clock!.advance(1_250);
  expect(changes).toEqual([{ action: "remove", id: reportPost.id }]);
  expect(host.querySelector("article")).toBeNull();
});

test("pending Report Card Dismiss uses 6-second Undo and flushes immediately on pagehide", async () => {
  const changes: FeedPostCommand[] = [];
  let posts = [pendingReportPost];
  await renderReport(async (_owner, _signal, change) => {
    if (change) {
      changes.push(change);
      posts = posts.filter((item) => item.id !== change.id);
    }
    return { posts, rules: [] };
  });

  await act(async () => button("Review 1 post").click());
  expect(host.querySelector("[data-private-report]")).not.toBeNull();
  await act(async () => button("Dismiss").click());
  expect(changes).toEqual([]);
  expect(host.querySelector("[data-send-pills]")!.textContent).toContain("About to dismiss");
  expect(host.querySelector('div.sr-only[role="status"]')!.textContent).toContain(
    `Undo is available for up to ${TCAP_CARD_UNDO_SECONDS} seconds`,
  );

  // pagehide flushes the pending dismiss immediately before the 6s countdown finishes.
  await act(async () => { window.dispatchEvent(new Event("pagehide")); });
  expect(changes).toEqual([{ action: "dismiss", id: pendingReportPost.id }]);
});

test("unmounting during the 6-second Undo window flushes the remove PUT without aborting its AbortSignal (F1)", async () => {
  const writes: Array<{ change: FeedPostCommand; signal: AbortSignal; abortedAtStart: boolean }> = [];
  const finishWrite = Promise.withResolvers<FeedPostsView>();
  await renderReport(async (_owner, signal, change) => {
    if (change) {
      writes.push({ change, signal, abortedAtStart: signal.aborted });
      return finishWrite.promise;
    }
    return { posts: [reportPost], rules: [] };
  });

  await act(async () => button("Dismiss").click());
  expect(writes).toHaveLength(0);

  // Unmount inside the 6s Undo window -> flushes PUT and keeps signal unaborted.
  await act(async () => {
    root!.unmount();
    root = undefined;
  });
  expect(writes).toHaveLength(1);
  expect(writes[0]!.change).toEqual({ action: "remove", id: reportPost.id });
  expect(writes[0]!.abortedAtStart).toBe(false);
  expect(writes[0]!.signal.aborted).toBe(false);

  // Resolving the detached PUT after unmount completes cleanly without aborting or throwing.
  finishWrite.resolve({ posts: [], rules: [] });
  await Promise.resolve();
  expect(writes[0]!.signal.aborted).toBe(false);
});

test("dismissing 2 Report Cards within 6s and flushing on pagehide executes both remove PUTs sequentially (F2)", async () => {
  const cardA = reportPost;
  const cardB: FeedPostsView["posts"][number] = {
    ...reportPost,
    id: "3".repeat(32),
    title: "Q2 vendor report",
    publishedAt: NOW - 10_000,
  };
  let posts = [cardB, cardA];
  const writes: FeedPostCommand[] = [];
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let inFlight = 0;
  let maxConcurrent = 0;

  await renderReport(async (_owner, signal, change) => {
    if (change) {
      expect(signal.aborted).toBe(false);
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      const index = writes.length;
      writes.push(change);
      await gates[index]!.promise;
      posts = posts.filter((item) => item.id !== change.id);
      inFlight--;
    }
    return { posts: [...posts], rules: [] };
  });

  expect(host.querySelectorAll("article")).toHaveLength(2);

  // Dismiss both cards within the 6s Undo window before any timer expires.
  await act(async () => button("Dismiss").click());
  expect(host.querySelectorAll("article")).toHaveLength(1);
  await act(async () => button("Dismiss").click());
  expect(host.querySelectorAll("article")).toHaveLength(0);
  expect(writes).toEqual([]);

  // Flush both simultaneously on pagehide -> FIFO serialization executes first, then second.
  await act(async () => { window.dispatchEvent(new Event("pagehide")); });
  expect(writes).toEqual([{ action: "remove", id: cardB.id }]);
  expect(maxConcurrent).toBe(1);

  // Finish first write -> second write starts automatically and completes.
  await act(async () => {
    gates[0]!.resolve();
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
  expect(writes).toEqual([
    { action: "remove", id: cardB.id },
    { action: "remove", id: cardA.id },
  ]);
  expect(maxConcurrent).toBe(1);

  await act(async () => {
    gates[1]!.resolve();
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
  expect(posts).toEqual([]);
  expect(host.querySelectorAll("article")).toHaveLength(0);
});
