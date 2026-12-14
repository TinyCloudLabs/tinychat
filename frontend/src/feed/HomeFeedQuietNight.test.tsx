import { afterEach, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { compileFeedPromptLocal, savePausedQuietWindow, STARTER_FEED_PROMPTS, type FeedPolicyV1 } from "./adaptive";
import { HomeFeedEntries } from "./HomeFeedEntries";
import type { HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";

/**
 * Quiet Night (23:30–05:30): work decisions wait in Later today, so the header does not say they need the owner now,
 * and the curated wind-down card shows its timer in its row (one tap to start; logging is always the owner's tap).
 */
const NIGHT = Date.parse("2026-12-07T01:00:00Z");
const agent = (id: string, label: string) => ({
  sourceId: id, agentDid: `did:key:${id}`, label,
  output: { spaceId: "test-space", database: `xyz.tinycloud.tinychat/feed_output_${id}` },
  responses: { spaceId: "test-space", database: `xyz.tinycloud.tinychat/feed_responses_${id}` },
});
function card(cardId: string, over: Partial<HomeFeedEntry["state"]["card"]>, source = agent("roci-approvals", "Roci")): HomeFeedEntry {
  const issuanceId = `issuance-${cardId}`;
  return {
    source,
    state: {
      card: { cardId, revision: 1, issuanceId, kind: "decision", needsResponse: false, title: cardId, body: "", urgency: 2, createdAt: "2026-12-06T22:00:00Z", ...over },
      response: null, acknowledgement: null, outcome: null,
    },
    view: { sourceId: source.sourceId, cardId, revision: 1, issuanceId },
  };
}
const ask = (n: number) => card(`approve-${n}`, { needsResponse: true, urgency: 3, title: `Approve draft ${n}`, choices: [{ id: "yes", label: "Approve" }, { id: "no", label: "Decline" }], payload: { priority: 1 } });
const timer = card("winddown", {
  kind: "update", title: "Evening meditation",
  payload: {
    summary: "A 10-minute meditation timer to close the day.",
    display: { windows: ["evening", "night"], topic: "meditation", slot: "meditation" },
    blocks: [{ type: "timer", id: "winddown", label: "Wind down", durationSec: 600, style: "meditation" }],
  },
}, agent("sugiyama", "Sugiyama"));

let restore: (() => void) | undefined;
const roots = new Set<Root>();
class QuietObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  savePausedQuietWindow(null);
  try { window.localStorage?.clear(); } catch { /* ignore */ }
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  MotionGlobalConfig.skipAnimations = false;
  restore?.(); restore = undefined;
  setSystemTime();
});

async function mount(
  entries: HomeFeedEntry[],
  at = NIGHT,
  options?: { policy?: FeedPolicyV1; onSavePolicy?: (policy: FeedPolicyV1, promptText: string) => Promise<void> | void },
) {
  restore ??= installDom();
  setSystemTime(new Date(at));
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = QuietObserver;
  MotionGlobalConfig.skipAnimations = true;
  const messages: unknown[] = [];
  const snapshot = { entries, settings: { defaultSelector: "both" as const } };
  const source: HomeFeedSource = {
    currentSnapshot: () => snapshot,
    load: async () => snapshot,
    async saveResponse() { throw new Error("unused"); },
    async sendMessage(_entry, message) { messages.push(message); return { ...message, sequence: messages.length } as never; },
    async markSeen() {}, async snooze() {}, async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };
  const policy = options?.policy ?? (() => {
    const compiled = compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt);
    compiled.timezone = "UTC";
    return compiled;
  })();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(
    <MemoryRouter>
      <HomeFeedEntries
        source={source}
        adaptive={{
          enabled: true,
          policy,
          promptText: "daily rhythm",
          defaultSort: "adaptive",
          ...(options?.onSavePolicy ? { onSavePolicy: options.onSavePolicy } : {}),
        }}
      />
    </MemoryRouter>,
  ));
  await act(async () => {});
  return { host, messages, root };
}

test("in a Quiet window, decisions held in Later today are not counted as needing the owner now", async () => {
  const { host } = await mount([ask(1), ask(2), ask(3), timer]);
  const summary = host.querySelector("header p")!.textContent!;
  expect(summary).toContain("Nothing needs you now.");
  expect(summary).not.toContain("need you.");
  expect(host.querySelector("[data-held-needs]")?.textContent).toContain("3 decisions held for later.");
  expect(host.querySelector("[data-quiet-window-strip]")?.textContent).toContain("3 items held until Morning");
  expect(host.querySelector('section[aria-label="Needs you"]')).toBeNull();
});

test("the curated night timer is usable from its row, and nothing is logged until the owner taps Log session", async () => {
  const { host, messages } = await mount([ask(1), timer]);
  const night = host.querySelector<HTMLElement>('section[aria-label="Night"]')!;
  const row = night.querySelector<HTMLElement>('li[data-card-key*="winddown"]')!;
  expect(row.querySelector("[data-inline-blocks]")).not.toBeNull();
  const start = [...row.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === "Start Wind down");
  expect(start).toBeTruthy();
  await act(async () => start!.click());
  expect(messages).toHaveLength(0);
  expect(row.textContent).not.toContain("Session logged");
});

test("outside a Quiet window the same decisions count as needing the owner", async () => {
  const { host } = await mount([ask(1), ask(2)], Date.parse("2026-12-07T10:00:00Z"));
  expect(host.querySelector("header p")!.textContent).toContain("2 need you.");
  expect(host.querySelector("[data-held-needs]")).toBeNull();
});

test("Show full feed unlocks held cards for this night window, persists across reopen, and Back to quiet restores calm", async () => {
  const first = await mount([ask(1), ask(2), ask(3), timer], Date.parse("2026-12-06T23:45:00Z"));
  expect(first.host.querySelector('section[aria-label="Needs you"]')).toBeNull();

  await act(async () => {
    first.host.querySelector<HTMLButtonElement>("[data-show-full-feed]")!.click();
  });

  expect(first.host.querySelector("header p")!.textContent).toContain("3 need you.");
  expect(first.host.querySelector('section[aria-label="Needs you"]')?.textContent).toContain("Approve draft 1");
  expect(first.host.querySelector("[data-quiet-window-strip]")).toBeNull();
  expect(first.host.querySelector("[data-quiet-paused-strip]")?.textContent).toContain("Showing full feed");

  await act(async () => first.root.unmount());
  roots.delete(first.root);
  first.host.remove();

  // Reopening after midnight (00:15) during the same Night window stays paused without extra clicks.
  const reopened = await mount([ask(1), ask(2), ask(3), timer], Date.parse("2026-12-07T00:15:00Z"));
  expect(reopened.host.querySelector("header p")!.textContent).toContain("3 need you.");
  expect(reopened.host.querySelector("[data-quiet-paused-strip]")).not.toBeNull();

  await act(async () => {
    reopened.host.querySelector<HTMLButtonElement>("[data-resume-quiet]")!.click();
  });
  expect(reopened.host.querySelector("header p")!.textContent).toContain("Nothing needs you now.");
  expect(reopened.host.querySelector("[data-quiet-window-strip]")).not.toBeNull();
});

test("Later today Show all brings all held cards into the active feed", async () => {
  const { host } = await mount([ask(1), ask(2), timer]);
  expect(host.querySelector("[data-later-today-drawer]")?.textContent).toContain("2");
  await act(async () => {
    host.querySelector<HTMLButtonElement>("[data-later-show-all]")!.click();
  });
  expect(host.querySelector("header p")!.textContent).toContain("2 need you.");
  expect(host.querySelector("[data-later-today-drawer]")).toBeNull();
});

test("Decide mode shows pending decisions even during Quiet night", async () => {
  const { host } = await mount([ask(1), ask(2), timer]);
  expect(host.querySelector('section[aria-label="Needs you"]')).toBeNull();

  const decideBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "Decide");
  expect(decideBtn).toBeTruthy();
  await act(async () => decideBtn!.click());

  expect(host.querySelector("header p")!.textContent).toContain("2 need you.");
  expect(host.querySelector('section[data-stream="needs"]')?.textContent).toContain("Approve draft 1");
});

test("mismatched policy timezone offers Use local time and clears the stale timezone", async () => {
  const saved: FeedPolicyV1[] = [];
  const tokyoPolicy = compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt);
  tokyoPolicy.timezone = "Asia/Tokyo"; // 15:00 UTC is 00:00 JST (Quiet night)

  const RealDateTimeFormat = Intl.DateTimeFormat;
  const FakeDateTimeFormat = function (this: unknown, locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
    const instance = new RealDateTimeFormat(locales, options);
    return new Proxy(instance, {
      get(target, prop, receiver) {
        if (prop === "resolvedOptions") {
          return () => ({ ...target.resolvedOptions(), timeZone: "UTC" });
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  } as unknown as typeof Intl.DateTimeFormat;
  Object.setPrototypeOf(FakeDateTimeFormat, RealDateTimeFormat);
  (Intl as { DateTimeFormat: typeof Intl.DateTimeFormat }).DateTimeFormat = FakeDateTimeFormat;

  try {
    let activePolicy = tokyoPolicy;
    const mounted = await mount([ask(1), ask(2)], Date.parse("2026-12-07T15:00:00Z"), {
      policy: activePolicy,
      onSavePolicy: (next) => {
        saved.push(next);
        activePolicy = next;
      },
    });
    expect(mounted.host.querySelector("[data-quiet-window-strip]")?.textContent).toContain("Using Asia/Tokyo");
    const useLocalBtn = mounted.host.querySelector<HTMLButtonElement>("[data-use-local-time]");
    expect(useLocalBtn).not.toBeNull();

    await act(async () => useLocalBtn!.click());
    expect(saved).toHaveLength(1);
    expect(saved[0]!.timezone).toBeUndefined();

    // Re-render with updated policy (simulating useFeedPolicy update) -> no longer held in Night.
    await act(async () => {
      mounted.root.render(
        <MemoryRouter>
          <HomeFeedEntries
            source={{
              currentSnapshot: () => ({ entries: [ask(1), ask(2)], settings: { defaultSelector: "both" } }),
              load: async () => ({ entries: [ask(1), ask(2)], settings: { defaultSelector: "both" } }),
              async saveResponse() { throw new Error("unused"); },
              async markSeen() {},
              async snooze() {},
              async setDefaultSelector() {},
              subscribe() { return () => {}; },
            }}
            adaptive={{ enabled: true, policy: activePolicy, promptText: "daily rhythm", defaultSort: "adaptive" }}
          />
        </MemoryRouter>,
      );
    });
    expect(mounted.host.querySelector("[data-quiet-window-strip]")).toBeNull();
  } finally {
    (Intl as { DateTimeFormat: typeof Intl.DateTimeFormat }).DateTimeFormat = RealDateTimeFormat;
  }
});

test("visibilitychange after crossing from Quiet night into Morning releases held cards automatically", async () => {
  const { host } = await mount([ask(1), ask(2)], Date.parse("2026-12-07T05:29:00Z"));
  expect(host.querySelector("[data-quiet-window-strip]")).not.toBeNull();

  setSystemTime(new Date("2026-12-07T05:30:10Z"));
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  try {
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(host.querySelector("header p")!.textContent).toContain("2 need you.");
    expect(host.querySelector("[data-quiet-window-strip]")).toBeNull();
  } finally {
    delete (document as unknown as Record<string, unknown>).visibilityState;
  }
});
