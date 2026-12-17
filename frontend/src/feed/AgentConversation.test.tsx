import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installDom } from "@/test/dom";
import { AgentConversation, AgentList, agentThreads, type AgentThread } from "./AgentConversation";
import type { HomeFeedEntry } from "./feedStoreTypes";
import { progressiveTime, shortTime } from "./ShortTime";

// Local midday so same-day and multi-day comparisons are deterministic across time zones.
const NOW = new Date(2026, 11, 11, 12, 0, 0, 0).getTime();
const agoIso = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

function dummyEntry(cardId: string, title: string, createdAt: string): HomeFeedEntry {
  return {
    source: {
      sourceId: "naomi",
      agentDid: "did:key:naomi",
      label: "Naomi",
      output: { spaceId: "feed", database: "xyz.tinycloud.tinychat/feed/feed_output_naomi" },
      responses: { spaceId: "feed", database: "xyz.tinycloud.tinychat/feed/feed_responses_naomi" },
    },
    state: {
      card: {
        cardId,
        revision: 1,
        issuanceId: `iss-${cardId}`,
        createdAt,
        title,
        body: "",
        kind: "ask",
        choices: [{ id: "ok", label: "OK" }],
      },
      status: "open",
    },
    view: { sourceId: "naomi", cardId, revision: 1, issuanceId: `iss-${cardId}` },
  };
}

let restoreDom: (() => void) | undefined;
let mounted: Root | undefined;

afterEach(() => {
  if (mounted) act(() => mounted!.unmount());
  mounted = undefined;
  restoreDom?.();
  restoreDom = undefined;
});

function mountUi(element: React.ReactNode) {
  restoreDom = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  mounted = createRoot(host);
  act(() => {
    mounted!.render(element);
  });
  return host;
}

describe("progressiveTime", () => {
  test("formats invalid, future, under-minute, minute, hour, >= 24h, and previous-year timestamps", () => {
    expect(progressiveTime("not-a-date", NOW)).toEqual({
      text: "not-a-date",
      actual: "not-a-date",
      full: "not-a-date",
      isRelative: false,
    });

    const futureFar = agoIso(-120_000);
    expect(progressiveTime(futureFar, NOW)).toMatchObject({
      text: shortTime(futureFar, NOW),
      actual: shortTime(futureFar, NOW),
      isRelative: false,
    });

    const futureNear = agoIso(-30_000);
    expect(progressiveTime(futureNear, NOW)).toMatchObject({ text: "Just now", isRelative: true });

    const fortyFiveSec = agoIso(45_000);
    expect(progressiveTime(fortyFiveSec, NOW)).toMatchObject({ text: "Just now", isRelative: true });

    const oneMin = agoIso(1 * MIN);
    expect(progressiveTime(oneMin, NOW)).toMatchObject({ text: "1 min ago", isRelative: true });

    const fourMins = agoIso(4 * MIN);
    expect(progressiveTime(fourMins, NOW)).toMatchObject({
      text: "4 mins ago",
      actual: shortTime(fourMins, NOW),
      isRelative: true,
    });

    const fiftyNineMins = agoIso(59 * MIN);
    expect(progressiveTime(fiftyNineMins, NOW)).toMatchObject({ text: "59 mins ago", isRelative: true });

    const oneHour = agoIso(1 * HOUR);
    expect(progressiveTime(oneHour, NOW)).toMatchObject({ text: "1 hour ago", isRelative: true });

    const twentyThreeHours = agoIso(23 * HOUR);
    expect(progressiveTime(twentyThreeHours, NOW)).toMatchObject({ text: "23 hours ago", isRelative: true });

    const twentyFourHours = agoIso(DAY);
    expect(progressiveTime(twentyFourHours, NOW)).toMatchObject({
      text: shortTime(twentyFourHours, NOW),
      actual: shortTime(twentyFourHours, NOW),
      isRelative: false,
    });

    const threeDays = agoIso(3 * DAY);
    expect(progressiveTime(threeDays, NOW)).toMatchObject({
      text: shortTime(threeDays, NOW),
      isRelative: false,
    });

    const lastYear = new Date(2025, 10, 5, 10, 15).toISOString();
    const prevYearResult = progressiveTime(lastYear, NOW);
    expect(prevYearResult.isRelative).toBe(false);
    expect(prevYearResult.text).toContain("2025");
  });
});

describe("Agents view timestamps", () => {
  test("AgentConversation places small progressive timestamps underneath messages and swaps to actual time on hover and focus", () => {
    const fourMinsAt = agoIso(4 * MIN);
    const threeHoursAt = agoIso(3 * HOUR);
    const twoDaysAt = agoIso(2 * DAY);
    const cardEntry = dummyEntry("c-1", "Deploy PR?", threeHoursAt);

    const thread: AgentThread = {
      key: "naomi",
      name: "Naomi",
      needsYou: 1,
      unread: 0,
      lines: [
        { at: twoDaysAt, side: "agent", text: "Older update from two days ago.", entry: cardEntry },
        { at: threeHoursAt, side: "card", text: "Deploy PR?", entry: cardEntry },
        { at: fourMinsAt, side: "you", text: "Ship it after CI passes.", note: "Sent to Naomi", entry: cardEntry },
      ],
    };

    const host = mountUi(<AgentConversation agent={thread} now={NOW} onBack={() => {}} onOpenCard={() => {}} />);
    const items = [...host.querySelectorAll<HTMLLIElement>("ol > li")];
    expect(items).toHaveLength(3);

    // 2-day-old agent message: actual time directly underneath, small muted text, non-relative.
    const oldParagraphs = [...items[0]!.querySelectorAll("p")];
    expect(oldParagraphs[0]!.textContent).toBe("Older update from two days ago.");
    expect(oldParagraphs[1]!.className).toContain("text-xs");
    expect(oldParagraphs[1]!.className).toContain("text-muted-foreground");
    const oldTime = oldParagraphs[1]!.querySelector("time")!;
    expect(oldTime.textContent).toBe(shortTime(twoDaysAt, NOW));
    expect(oldTime.dataset.progressiveTime).toBe("actual");
    expect(oldTime.getAttribute("tabindex")).toBeNull();

    // Hovering a >= 24h timestamp keeps the actual time.
    act(() => {
      oldTime.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true }));
    });
    expect(oldTime.textContent).toBe(shortTime(twoDaysAt, NOW));

    // Card line: timestamp line sits underneath the card title inside the button (not focusable inside button).
    const cardButton = items[1]!.querySelector("button")!;
    const cardSpans = [...cardButton.querySelectorAll(":scope > span")];
    expect(cardSpans[0]!.textContent).toBe("Deploy PR?");
    expect(cardSpans[1]!.className).toContain("text-xs");
    expect(cardSpans[1]!.textContent).toContain("3 hours ago");
    const cardTime = cardSpans[1]!.querySelector("time")!;
    expect(cardTime.textContent).toBe("3 hours ago");
    expect(cardTime.dataset.progressiveTime).toBe("relative");
    expect(cardTime.getAttribute("tabindex")).toBeNull();

    act(() => {
      cardTime.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true }));
    });
    expect(cardTime.textContent).toBe(shortTime(threeHoursAt, NOW));
    expect(cardTime.dataset.progressiveTime).toBe("actual");
    act(() => {
      cardTime.dispatchEvent(new window.MouseEvent("mouseout", { bubbles: true }));
    });
    expect(cardTime.textContent).toBe("3 hours ago");

    // 4-min-old user message: small text underneath message, shows "4 mins ago" -> swaps on hover and focus.
    const recentParagraphs = [...items[2]!.querySelectorAll("p")];
    expect(recentParagraphs[0]!.textContent).toBe("Ship it after CI passes.");
    expect(recentParagraphs[1]!.className).toContain("text-xs");
    expect(recentParagraphs[1]!.className).toContain("text-muted-foreground");
    expect(recentParagraphs[1]!.textContent).toBe("4 mins ago · Sent to Naomi");

    const recentTime = recentParagraphs[1]!.querySelector("time")!;
    expect(recentTime.getAttribute("tabindex")).toBe("0");
    expect(recentTime.getAttribute("title")).toBe(new Date(fourMinsAt).toLocaleString());
    expect(recentTime.dataset.progressiveTime).toBe("relative");

    act(() => {
      recentTime.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true }));
    });
    expect(recentTime.textContent).toBe(shortTime(fourMinsAt, NOW));
    expect(recentTime.dataset.progressiveTime).toBe("actual");

    act(() => {
      recentTime.dispatchEvent(new window.MouseEvent("mouseout", { bubbles: true }));
    });
    expect(recentTime.textContent).toBe("4 mins ago");
    expect(recentTime.dataset.progressiveTime).toBe("relative");

    act(() => {
      recentTime.dispatchEvent(new window.FocusEvent("focusin", { bubbles: true }));
    });
    expect(recentTime.textContent).toBe(shortTime(fourMinsAt, NOW));
    act(() => {
      recentTime.dispatchEvent(new window.FocusEvent("focusout", { bubbles: true }));
    });
    expect(recentTime.textContent).toBe("4 mins ago");
  });

  test("AgentList uses progressive time ('4 mins ago') and swaps to actual time on hover without nested focus", () => {
    const fourMinsAt = agoIso(4 * MIN);
    const cardEntry = dummyEntry("c-2", "Check status", fourMinsAt);
    const threads: AgentThread[] = [
      {
        key: "naomi",
        name: "Naomi",
        needsYou: 0,
        unread: 1,
        lines: [{ at: fourMinsAt, side: "agent", text: "PR checks passed.", entry: cardEntry }],
      },
    ];

    const host = mountUi(<AgentList agents={threads} now={NOW} onOpen={() => {}} onBack={() => {}} />);
    const timeEl = host.querySelector<HTMLElement>("ul time")!;
    expect(timeEl.textContent).toBe("4 mins ago");
    expect(timeEl.getAttribute("tabindex")).toBeNull();

    act(() => {
      timeEl.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true }));
    });
    expect(timeEl.textContent).toBe(shortTime(fourMinsAt, NOW));
    act(() => {
      timeEl.dispatchEvent(new window.MouseEvent("mouseout", { bubbles: true }));
    });
    expect(timeEl.textContent).toBe("4 mins ago");
  });
});

describe("agentThreads with revisionsOf", () => {
  test("includes earlier-revision owner comments and omits neutral update dividers", () => {
    const rev1: HomeFeedEntry = {
      ...dummyEntry("c-rev", "Deploy status?", agoIso(20 * MIN)),
      responses: [{ responseId: "msg-1", cardId: "c-rev", revision: 1, issuanceId: "iss-c-rev", kind: "message", text: "Wait for green CI", createdAt: agoIso(15 * MIN) }],
    };
    const rev2: HomeFeedEntry = {
      ...dummyEntry("c-rev", "Deploy status (updated)?", agoIso(10 * MIN)),
      state: {
        card: {
          cardId: "c-rev",
          revision: 2,
          issuanceId: "iss-c-rev-r2",
          createdAt: agoIso(10 * MIN),
          title: "Deploy status (updated)?",
          body: "CI passed now.",
          kind: "ask",
          needsResponse: true,
          choices: [{ id: "ok", label: "OK" }],
          payload: { replies: [{ id: "rep-1", text: "CI is green now.", at: agoIso(5 * MIN), replyTo: "msg-1", revisedCard: true }] },
        },
        response: null,
        acknowledgement: null,
        outcome: null,
        status: "open",
      },
      view: { sourceId: "naomi", cardId: "c-rev", revision: 2, issuanceId: "iss-c-rev-r2" },
    };
    const threads = agentThreads([rev2], {
      contextFor: () => undefined,
      author: (entry) => ({ name: entry.source.label }),
      key: (entry) => entry.source.sourceId,
      needsYou: () => true,
      unread: () => 0,
      revisionsOf: () => [rev1],
    });
    expect(threads).toHaveLength(1);
    const texts = threads[0]!.lines.map((line) => line.text);
    expect(texts).toContain("Wait for green CI");
    expect(texts).toContain("CI is green now.");
    expect(texts.some((t) => t.includes("updated the card"))).toBe(false);
  });
});
