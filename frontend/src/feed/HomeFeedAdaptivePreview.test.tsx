import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { createDefaultFeedPolicy, type FeedPolicyV1 } from "./adaptive";
import type { HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "./feedStoreTypes";

const actualSheet = { ...(await import("@/components/ui/responsive-sheet")) };
afterAll(() => { mock.module("@/components/ui/responsive-sheet", () => actualSheet); });
mock.module("@/components/ui/responsive-sheet", () => ({
  ...actualSheet,
  ResponsiveSheet: (props: { open: boolean; title: ReactNode; description?: ReactNode; children?: ReactNode; footer?: ReactNode }) =>
    props.open
      ? <div role="dialog"><h2>{props.title}</h2>{props.description && <p>{props.description}</p>}{props.children}<div>{props.footer}</div></div>
      : null,
  ResponsiveSheetBody: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));

const { HomeFeedEntries } = await import("./HomeFeedEntries");

let restore: (() => void) | undefined;
const roots = new Set<{ root: Root; host: HTMLElement }>();

afterEach(async () => {
  for (const { root, host } of roots) {
    await act(async () => root.unmount());
    host.remove();
  }
  roots.clear();
  restore?.();
  restore = undefined;
});

function makeEntry(cardId: string, title: string, windowId: "morning" | "evening", topic: string): HomeFeedEntry {
  return {
    source: {
      sourceId: "curator",
      agentDid: "did:key:test-curator",
      label: "Curator",
      output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_curator" },
      responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_curator" },
    },
    state: {
      card: {
        cardId,
        revision: 1,
        issuanceId: `iss-${cardId}`,
        kind: "update",
        needsResponse: false,
        title,
        body: `Body for ${title}`,
        urgency: 1,
        createdAt: "2026-12-06T07:30:00Z",
        payload: { display: { windows: [windowId], topic } },
      },
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: { sourceId: "curator", cardId, revision: 1, issuanceId: `iss-${cardId}` },
  };
}

function makeSource(entries: HomeFeedEntry[]): HomeFeedSource {
  const snap: HomeFeedSnapshot = { entries, settings: { defaultSelector: "both" } };
  return {
    currentSnapshot: () => snap,
    load: async () => snap,
    cached: async () => snap,
    async saveResponse() { throw new Error("unused"); },
    async markSeen() {},
    async snooze() {},
    async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };
}

function samplePolicy(): FeedPolicyV1 {
  const policy = createDefaultFeedPolicy("Daily Rhythm");
  policy.timezone = "UTC";
  policy.windowRules.morning = [
    { id: "morning-brief", label: "Morning brief", match: { topics: ["health"] }, boost: 50, hideOutsideWindow: true },
  ];
  policy.windowRules.evening = [
    { id: "evening-calm", label: "Wind down", match: { topics: ["meditation"] }, boost: 60, hideOutsideWindow: true },
  ];
  return policy;
}

const findButton = (scope: ParentNode, label: string) =>
  [...scope.querySelectorAll("button")].find((b) => b.textContent?.trim().includes(label));

test("HomeFeedEntries drops into scrollable Preview feed from Tune feed, switches views live, and exits back to automatic window", async () => {
  restore ??= installDom();
  const realNow = Date.now;
  // Lock wall-clock to Morning UTC (08:00).
  Date.now = () => Date.parse("2026-12-06T08:00:00Z");

  try {
    const entries = [
      makeEntry("sleep", "Sleep readiness brief", "morning", "health"),
      makeEntry("meditate", "Evening 10m breathwork", "evening", "meditation"),
    ];
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.add({ root, host });

    await act(async () => {
      root.render(
        <MemoryRouter>
          <HomeFeedEntries
            source={makeSource(entries)}
            adaptive={{
              enabled: true,
              policy: samplePolicy(),
              promptText: "Morning health, evening meditation",
              defaultSort: "adaptive",
            }}
          />
        </MemoryRouter>,
      );
    });
    await act(async () => {});

    // Live Morning view shows sleep card and hides evening meditation inside Later today.
    expect(host.textContent).toContain("Sleep readiness brief");
    expect(host.textContent).not.toContain("Evening 10m breathwork");
    expect(host.querySelector("[data-feed-preview-banner]")).toBeNull();
    expect(host.querySelector("[data-why-here]")?.textContent).toBe("Why it's here: Morning · Morning brief");

    // Open Tune feed, choose Evening, and tap Preview feed.
    const tuneBtn = findButton(host, "Tune feed")!;
    await act(async () => { tuneBtn.click(); });
    expect(host.querySelector("[role='dialog']")).toBeTruthy();

    const eveningChip = host.querySelector<HTMLButtonElement>("[data-preview-window-chip='evening']")!;
    await act(async () => { eveningChip.click(); });
    const previewBtn = host.querySelector<HTMLButtonElement>("[data-preview-feed-btn]")!;
    await act(async () => { previewBtn.click(); });

    // Sheet closed and Preview feed banner is active on the real scrollable Feed with Evening cards visible.
    expect(host.querySelector("[role='dialog']")).toBeNull();
    const banner = host.querySelector("[data-feed-preview-banner]")!;
    expect(banner).toBeTruthy();
    expect(banner.textContent).toContain("Preview feed");
    expect(banner.textContent).toContain("Evening");
    expect(host.textContent).toContain("Evening 10m breathwork");
    expect(host.textContent).not.toContain("Sleep readiness brief");
    // The line explains the owner's own Feed, not rules they are trying out.
    expect(host.querySelector("[data-why-here]")).toBeNull();

    // Flipping back to Morning directly from the Preview feed banner re-evaluates immediately.
    const bannerMorningChip = host.querySelector<HTMLButtonElement>("[data-banner-window-chip='morning']")!;
    await act(async () => { bannerMorningChip.click(); });
    expect(host.textContent).toContain("Sleep readiness brief");
    expect(host.textContent).not.toContain("Evening 10m breathwork");

    // Exiting preview removes the banner and restores live automatic feed.
    const exitBtn = host.querySelector<HTMLButtonElement>("[data-exit-preview-btn]")!;
    await act(async () => { exitBtn.click(); });
    expect(host.querySelector("[data-feed-preview-banner]")).toBeNull();
    expect(host.textContent).toContain("Sleep readiness brief");
  } finally {
    Date.now = realNow;
  }
});
