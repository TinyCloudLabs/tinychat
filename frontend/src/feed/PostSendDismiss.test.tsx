import { afterAll, afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { act, createContext, useContext, type ComponentProps, type ReactNode } from "react";
import { MotionConfig, MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";
import { clearAllPostDrafts, postDraft, type LabPage } from "./postAnswers";
import type { FeedResponse, FeedResponsePayload, HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "./feedStoreTypes";

const actualDialog = { ...(await import("@radix-ui/react-dialog")) };
const DialogOpen = createContext(true);
afterAll(() => {
  mock.module("@radix-ui/react-dialog", () => actualDialog);
});
mock.module("@radix-ui/react-dialog", () => ({
  ...actualDialog,
  Root: ({ open, children, ...props }: ComponentProps<typeof actualDialog.Root>) => (
    <DialogOpen.Provider value={open !== false}>
      <actualDialog.Root open={open} {...props}>{children}</actualDialog.Root>
    </DialogOpen.Provider>
  ),
  Portal: ({ forceMount, children }: { forceMount?: boolean; children?: ReactNode }) => (
    useContext(DialogOpen) || forceMount ? <>{children}</> : null
  ),
}));

const NOW = "2026-10-28T12:00:00.000Z";
const originalFetch = globalThis.fetch;

let restore: (() => void) | undefined;
let clock: FakeClock | undefined;
const roots = new Set<Root>();

class QuietObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
}

beforeEach(() => {
  setSystemTime(new Date(NOW));
});

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  document.body.replaceChildren();
  clearAllPostDrafts();
  globalThis.fetch = originalFetch;
  delete (globalThis as { matchMedia?: unknown }).matchMedia;
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  MotionGlobalConfig.skipAnimations = false;
  clock?.restore();
  clock = undefined;
  restore?.();
  restore = undefined;
  setSystemTime();
});

const DEFAULT_PAGE: LabPage = {
  image: "https://example.org/post.png",
  imageAlt: "Preview image",
  questions: [
    {
      id: "q1",
      header: "Release",
      question: "Looks good to ship?",
      options: [{ label: "Ship" }, { label: "Wait" }],
    },
  ],
};

function makePostEntry(
  cardId: string,
  opts: {
    revision?: number;
    title?: string;
    summary?: string;
    minuteOffset?: number;
    answered?: FeedResponse;
    responsePayload?: FeedResponsePayload;
    page?: LabPage;
  } = {},
): HomeFeedEntry {
  const revision = opts.revision ?? 1;
  const issuanceId = `issuance-${cardId}-${revision}`;
  const createdAt = new Date(Date.parse(NOW) + (opts.minuteOffset ?? 0) * 60_000).toISOString();
  return {
    source: {
      sourceId: "agent-one",
      agentDid: "did:key:isolated-test-agent",
      label: "Avery",
      output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_testone" },
      responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_testone" },
    },
    state: {
      card: {
        cardId,
        revision,
        issuanceId,
        kind: "review",
        needsResponse: true,
        title: opts.title ?? `Post ${cardId}`,
        body: "Review this post draft",
        urgency: 1,
        createdAt,
        payload: {
          summary: opts.summary ?? `Summary for ${cardId}`,
          page: opts.page ?? DEFAULT_PAGE,
        },
      },
      response: opts.answered ?? null,
      acknowledgement: null,
      outcome: null,
    },
    ...(opts.answered && opts.responsePayload ? { responsePayloads: { [opts.answered.responseId]: opts.responsePayload } } : {}),
    view: {
      sourceId: "agent-one",
      cardId,
      revision,
      issuanceId,
    },
  };
}

function makeEditCardEntry(
  cardId: string,
  opts: {
    revision?: number;
    title?: string;
    minuteOffset?: number;
    expiresAt?: string;
    summary?: string;
  } = {},
): HomeFeedEntry {
  const revision = opts.revision ?? 1;
  const issuanceId = `issuance-${cardId}-${revision}`;
  const createdAt = new Date(Date.parse(NOW) + (opts.minuteOffset ?? 0) * 60_000).toISOString();
  return {
    source: {
      sourceId: "agent-one",
      agentDid: "did:key:isolated-test-agent",
      label: "Avery",
      output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_testone" },
      responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_testone" },
    },
    state: {
      card: {
        cardId,
        revision,
        issuanceId,
        kind: "ask",
        needsResponse: true,
        title: opts.title ?? `Draft ${cardId}`,
        body: "Review draft body",
        urgency: 1,
        createdAt,
        choices: [
          { id: "approve", label: "Approve" },
          { id: "edit", label: "Edit", edit: { prefill: "Initial post text", maxLength: 200 } },
        ],
        payload: {
          summary: opts.summary ?? `Summary ${cardId}`,
          ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
          draft: { kind: "post", title: "Post draft", markdown: "Initial post text", maxLength: 200 },
          edit: { choiceId: "edit", prefill: "Initial post text", maxLength: 200 },
        },
      },
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: {
      sourceId: "agent-one",
      cardId,
      revision,
      issuanceId,
    },
  };
}

function createFeedStore(initialEntries: HomeFeedEntry[], defaultSelector: "needs-action" | "both" = "needs-action") {
  let stored = structuredClone(initialEntries);
  const history: HomeFeedEntry[] = [];
  const writes: { response: FeedResponse; payload?: FeedResponsePayload }[] = [];
  const messages: FeedResponse[] = [];
  const failing = new Set<string>();
  const listeners = new Set<() => void>();
  const source: HomeFeedSource = {
    load: async (): Promise<HomeFeedSnapshot> => structuredClone({
      entries: stored,
      historicalEntries: history,
      settings: { defaultSelector },
    }),
    async saveResponse(target, response, payload) {
      if (failing.has(target.state.card.cardId)) throw new Error("save failed");
      const saved = { ...response, sequence: writes.length + 1 } as FeedResponse;
      writes.push({ response: saved, ...(payload ? { payload } : {}) });
      const idx = stored.findIndex((candidate) => candidate.state.card.cardId === target.state.card.cardId);
      if (idx >= 0) {
        stored[idx]!.state.response = saved;
        if (payload) stored[idx]!.responsePayloads = { ...(stored[idx]!.responsePayloads ?? {}), [saved.responseId]: payload };
      }
      return saved;
    },
    async sendMessage(target, message) {
      const saved = { ...message, sequence: messages.length + 1 } as FeedResponse;
      messages.push(saved);
      const idx = stored.findIndex((candidate) => candidate.state.card.cardId === target.state.card.cardId);
      if (idx >= 0) stored[idx]!.responses = [...(stored[idx]!.responses ?? []), saved];
      return saved;
    },
    async markSeen() {},
    async snooze() {},
    async setDefaultSelector() {},
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return {
    source,
    writes,
    messages,
    failing,
    get entries() { return stored; },
    set entries(next: HomeFeedEntry[]) { stored = structuredClone(next); },
    appendReply(cardId: string, text: string) {
      const idx = stored.findIndex((candidate) => candidate.state.card.cardId === cardId);
      if (idx < 0) return;
      const cur = structuredClone(stored[idx]!);
      const rev = cur.state.card.revision + 1;
      const prevReplies = Array.isArray(cur.state.card.payload?.replies) ? cur.state.card.payload!.replies : [];
      const earlier = [...(cur.earlierRevisions ?? []), structuredClone(cur.state.card)];
      stored[idx] = {
        ...cur,
        earlierRevisions: earlier,
        state: {
          ...cur.state,
          card: {
            ...cur.state.card,
            revision: rev,
            issuanceId: `issuance-${cardId}-${rev}`,
            payload: {
              ...(cur.state.card.payload ?? {}),
              replies: [...prevReplies, { replyId: `reply-${rev}`, text, at: NOW }],
            },
          },
        },
        view: { ...cur.view, revision: rev, issuanceId: `issuance-${cardId}-${rev}` },
      };
    },
    reissue(cardId: string, patch?: Partial<HomeFeedEntry["state"]["card"]>) {
      const idx = stored.findIndex((candidate) => candidate.state.card.cardId === cardId);
      if (idx < 0) return;
      const cur = structuredClone(stored[idx]!);
      history.push(structuredClone(cur));
      const rev = cur.state.card.revision + 1;
      stored[idx] = {
        ...cur,
        state: {
          ...cur.state,
          card: {
            ...cur.state.card,
            ...patch,
            revision: rev,
            issuanceId: `issuance-${cardId}-${rev}`,
          },
          response: null,
        },
        view: { ...cur.view, revision: rev, issuanceId: `issuance-${cardId}-${rev}` },
      };
    },
    async notify() {
      await act(async () => { for (const listener of listeners) listener(); });
      await act(async () => {});
    },
  };
}

async function mountFeed(source: HomeFeedSource, opts: { desktop?: boolean } = {}) {
  restore ??= installDom();
  const { HomeFeedEntries } = await import("./HomeFeedEntries");
  clock ??= installFakeClock();
  setSystemTime(new Date(NOW));
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
  if (opts.desktop) {
    globalThis.matchMedia = ((query: string) => ({
      matches: query === "(min-width: 1024px) and (pointer: fine)",
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    window.innerWidth = 1280;
  } else {
    globalThis.matchMedia = window.matchMedia.bind(window);
    window.innerWidth = 800;
  }
  (globalThis as { history?: History }).history ??= window.history;
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = QuietObserver;
  MotionGlobalConfig.skipAnimations = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<MemoryRouter><HomeFeedEntries source={source} /></MemoryRouter>));
  await act(async () => {});
  await act(async () => {});
  return host;
}

async function flushLazy(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await clock?.advance(10);
    await act(async () => { await Promise.resolve(); });
  }
}

const rowsOf = (host: HTMLElement, cardId?: string) =>
  [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].filter((row) => !cardId || row.dataset.cardKey?.includes(cardId));

const rowOf = (host: HTMLElement, cardId: string) => rowsOf(host, cardId)[0];

const dialogs = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].filter((node) => !node.closest("[inert]"));

const pillText = (host: HTMLElement) => {
  const pill = document.querySelector("[data-send-pills]") ?? host.querySelector("[data-send-pills]");
  return pill?.textContent?.trim() ?? "";
};

const button = (scope: ParentNode, text: string) =>
  [...scope.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === text);

const optionButton = (scope: ParentNode, label: string) =>
  [...scope.querySelectorAll<HTMLButtonElement>("fieldset button[aria-pressed]")].find((node) => node.textContent?.includes(label));

async function typeInto(field: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("Feed post send auto-dismiss", () => {
  test("PostPage Send answers dismisses the modal at once, shows Send now / Undo pill, and saves after countdown", async () => {
    const post = makePostEntry("post-dismiss-1");
    const feed = createFeedStore([post]);
    const host = await mountFeed(feed.source, { desktop: true });

    await act(async () => rowOf(host, "post-dismiss-1")!.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!.click());
    await flushLazy();
    expect(dialogs()).toHaveLength(1);

    const dialog = dialogs()[0]!;
    await act(async () => button(dialog, "Ship")!.click());
    await typeInto(dialog.querySelector("textarea")!, "Edited launch note");
    await act(async () => button(dialog, "Send answers")!.click());
    await flushLazy();

    // Dialog dismissed immediately, row hidden from stream, and Undo/Send now pill active with nothing written yet.
    expect(dialogs()).toHaveLength(0);
    expect(rowOf(host, "post-dismiss-1")).toBeUndefined();
    expect(pillText(host)).toBe("Your answer·Send now·Undo·5");
    expect(feed.writes).toHaveLength(0);

    await clock!.advance(5000);
    await flushLazy();

    expect(feed.writes).toHaveLength(1);
    expect(feed.writes[0]!.response).toMatchObject({
      cardId: "post-dismiss-1",
      kind: "answer",
      text: "Release: Ship. Edited launch note",
    });
    expect(feed.writes[0]!.payload).toEqual({
      type: "feed.page",
      version: 1,
      data: { answers: { q1: { choices: ["Ship"], note: "Edited launch note" } } },
    });
    expect(postDraft(post, DEFAULT_PAGE)).toBeUndefined();
    expect(host.querySelector('section[aria-label="Pending"]')).not.toBeNull();
    expect(pillText(host)).toContain("Sent to Avery");
  });

  test("PostPage Undo during countdown (even while exit animation has not completed) writes nothing and reopens with edited draft", async () => {
    const post = makePostEntry("post-undo-1");
    const feed = createFeedStore([post]);
    const host = await mountFeed(feed.source);

    await act(async () => rowOf(host, "post-undo-1")!.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!.click());
    await flushLazy();
    await act(async () => button(dialogs()[0]!, "Wait")!.click());
    await typeInto(dialogs()[0]!.querySelector("textarea")!, "Hold until tomorrow");

    // Disable skipAnimations so exit transition overlaps with an immediate Undo click.
    MotionGlobalConfig.skipAnimations = false;
    await act(async () => button(dialogs()[0]!, "Send answers")!.click());
    await clock!.advance(20);
    await act(async () => { await Promise.resolve(); });

    const undoBtn = button(document, "Undo")!;
    expect(undoBtn).toBeDefined();
    await act(async () => undoBtn.click());
    await clock!.advance(300);
    MotionGlobalConfig.skipAnimations = true;
    await flushLazy(12);
    await clock!.advance(6000);
    await flushLazy();

    expect(feed.writes).toHaveLength(0);
    expect(dialogs()).toHaveLength(1);
    expect(dialogs()[0]!.querySelector("textarea")!.value).toBe("Hold until tomorrow");
    expect(button(dialogs()[0]!, "Wait")?.getAttribute("aria-pressed")).toBe("true");
  });

  test("PostPage follow-up Send again from Pending dismisses immediately and writes followup", async () => {
    const initialResp: FeedResponse = {
      responseId: "resp-init-1",
      cardId: "post-followup-1",
      revision: 1,
      issuanceId: "issuance-post-followup-1-1",
      kind: "answer",
      text: "Release: Ship",
      createdAt: NOW,
      sequence: 1,
    } as FeedResponse;
    const initialPayload: FeedResponsePayload = {
      type: "feed.page",
      version: 1,
      data: { answers: { q1: { choices: ["Ship"] } } },
    };
    const post = makePostEntry("post-followup-1", { answered: initialResp, responsePayload: initialPayload });
    const feed = createFeedStore([post], "both");
    const host = await mountFeed(feed.source, { desktop: true });

    const pendingToggle = host.querySelector<HTMLButtonElement>('section[aria-label="Pending"] > button[aria-expanded="false"]')!;
    await act(async () => pendingToggle.click());
    await act(async () => rowOf(host, "post-followup-1")!.querySelector<HTMLButtonElement>("button[data-card-row]")!.click());
    await flushLazy();

    const dialog = dialogs()[0]!;
    await typeInto(dialog.querySelector("textarea")!, "Actually hold for Friday");
    await act(async () => button(dialog, "Send again")!.click());
    await flushLazy();

    expect(dialogs()).toHaveLength(0);
    expect(pillText(host)).toBe("Your answer·Send now·Undo·5");
    await act(async () => document.querySelector<HTMLButtonElement>("[data-send-pills] [data-send-now]")!.click());
    await flushLazy();

    expect(feed.writes).toHaveLength(1);
    expect(feed.writes[0]!.response).toMatchObject({
      cardId: "post-followup-1",
      kind: "followup",
      supersedesResponseId: "resp-init-1",
      text: "Release: Ship. Actually hold for Friday",
    });
  });

  test("PostPage refuses send if a substantive new revision arrives before countdown commits, keeping draft intact", async () => {
    const post = makePostEntry("post-stale-1");
    const feed = createFeedStore([post]);
    const host = await mountFeed(feed.source);

    await act(async () => rowOf(host, "post-stale-1")!.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!.click());
    await flushLazy();
    await act(async () => button(dialogs()[0]!, "Ship")!.click());
    await typeInto(dialogs()[0]!.querySelector("textarea")!, "Preserved note");
    await act(async () => button(dialogs()[0]!, "Send answers")!.click());
    await flushLazy();

    feed.reissue("post-stale-1", { title: "Updated post v2" });
    await feed.notify();

    await clock!.advance(5000);
    await flushLazy();

    expect(feed.writes).toHaveLength(0);
    expect(postDraft(post, DEFAULT_PAGE)).toEqual({ q1: { choices: ["Ship"], note: "Preserved note" } });
    expect(host.textContent).toContain("This post changed or closed");
  });

  test("standalone PostPage auto-dismisses on Send success and stays open on failure", async () => {
    restore ??= installDom();
    const [{ MotionFeatures }, { PostPage }] = await Promise.all([import("./densityMorph"), import("./PostPage")]);
    clock ??= installFakeClock();
    setSystemTime(new Date(NOW));
    (globalThis as { history?: History }).history ??= window.history;
    MotionGlobalConfig.skipAnimations = true;

    const post = makePostEntry("post-standalone-1");
    const feed = createFeedStore([post]);
    feed.failing.add("post-standalone-1");

    let closedCount = 0;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.add(root);

    await act(async () => root.render(
      <MotionFeatures>
        <MotionConfig reducedMotion="user">
          <PostPage
            entry={post}
            page={DEFAULT_PAGE}
            source={feed.source}
            author="Avery"
            card={(children: ReactNode) => <div>{children}</div>}
            status={null}
            footer={null}
            onRefused={() => {}}
            onSaved={() => {}}
            onClose={() => { closedCount += 1; }}
          />
        </MotionConfig>
      </MotionFeatures>,
    ));
    await flushLazy();

    await act(async () => button(document, "Ship")!.click());
    await act(async () => button(document, "Send answers")!.click());
    await clock!.advance(5000);
    await flushLazy();

    expect(closedCount).toBe(0);
    expect(document.body.textContent).toContain("Your answer wasn't saved.");

    feed.failing.delete("post-standalone-1");
    await act(async () => button(document, "Send answers")!.click());
    await clock!.advance(5000);
    await flushLazy();

    expect(feed.writes).toHaveLength(1);
    expect(closedCount).toBe(1);
  });

  test("editing an Updated (::update::) card slot hides the live slot during Send, clears opened slot on settle, and hides standalone frozen cards during Send", async () => {
    const first = makeEditCardEntry("first-edit", { minuteOffset: 40 });
    const second = makeEditCardEntry("second-anchor", { minuteOffset: 30 });
    const feed = createFeedStore([first, second], "both");
    const host = await mountFeed(feed.source);

    // Engage second-anchor so first-edit is strictly above anchor.
    await act(async () => rowOf(host, "second-anchor")!.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    await flushLazy();

    // Reply-only revision on first-edit keeps a frozen slot above anchor and inserts a live ::update:: slot at next + 1.
    feed.appendReply("first-edit", "Agent reply triggers ::update:: slot");
    await feed.notify();

    const firstRows = rowsOf(host, "first-edit");
    expect(firstRows).toHaveLength(2);
    const frozenRow = firstRows.find((r) => r.dataset.sessionFrozen === "true")!;
    const liveUpdateRow = firstRows.find((r) => (r.dataset.sessionSlot ?? "").includes("::update::"))!;
    expect(frozenRow).toBeDefined();
    expect(liveUpdateRow).toBeDefined();

    // Open the live ::update:: slot, click Edit, modify text, and hit Send.
    await act(async () => liveUpdateRow.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    await flushLazy();
    await act(async () => optionButton(liveUpdateRow, "Edit")!.click());
    await typeInto(liveUpdateRow.querySelector("textarea")!, "Edited update slot copy");
    await act(async () => button(liveUpdateRow, "Send")!.click());
    await flushLazy();

    expect(liveUpdateRow.hasAttribute("hidden")).toBe(true);
    expect(frozenRow.hasAttribute("hidden")).toBe(false);

    await clock!.advance(5000);
    await flushLazy();

    expect(feed.writes).toHaveLength(1);
    expect(feed.writes[0]!.response).toMatchObject({ choiceId: "edit", text: "Edited update slot copy" });

    // Expanding Pending must show first-edit folded (::update:: slot was cleaned from opened state).
    const pendingToggle = host.querySelector<HTMLButtonElement>('section[aria-label="Pending"] > button[aria-expanded="false"]')!;
    await act(async () => pendingToggle.click());
    const pendingRow = host.querySelector<HTMLElement>('section[aria-label="Pending"] li[data-card-key*="first-edit"]')!;
    expect(pendingRow.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("false");

    // Clean up and verify standalone frozen card (expires above anchor with no live copy) hides on Send.
    for (const root of roots) await act(async () => root.unmount());
    roots.clear();
    clock?.restore();
    clock = undefined;
    const soonExpiring = makeEditCardEntry("expiring-frozen", {
      minuteOffset: 40,
      expiresAt: new Date(Date.parse(NOW) + 60_000).toISOString(),
    });
    const anchorCard = makeEditCardEntry("anchor-below", { minuteOffset: 30 });
    const feed2 = createFeedStore([soonExpiring, anchorCard], "both");
    const host2 = await mountFeed(feed2.source);

    // Anchor on anchor-below (index 1), then advance clock past expiry so soonExpiring freezes in-place alone.
    await act(async () => rowOf(host2, "anchor-below")!.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    await clock!.advance(65_000);
    await flushLazy();

    const soloFrozenRow = rowOf(host2, "expiring-frozen")!;
    expect(soloFrozenRow.dataset.sessionFrozen).toBe("true");
    await act(async () => soloFrozenRow.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    await flushLazy();
    await act(async () => optionButton(soloFrozenRow, "Edit")!.click());
    await typeInto(soloFrozenRow.querySelector("textarea")!, "Edited before closing");
    await act(async () => button(soloFrozenRow, "Send")!.click());
    await flushLazy();

    expect(soloFrozenRow.hasAttribute("hidden")).toBe(true);
    await clock!.advance(5000);
    await flushLazy();
    expect(feed2.writes).toHaveLength(1);
    expect(feed2.writes[0]!.response).toMatchObject({ choiceId: "edit", text: "Edited before closing" });
  });

  test("CardConversation comment inside desktop lifted DesktopCard stays on the same card with Undo visible", async () => {
    const alpha = makeEditCardEntry("alpha-comment", { title: "Alpha decision", minuteOffset: 40 });
    const bravo = makeEditCardEntry("bravo-next", { title: "Bravo decision", minuteOffset: 30 });
    const feed = createFeedStore([alpha, bravo]);
    const host = await mountFeed(feed.source, { desktop: true });

    await act(async () => rowOf(host, "alpha-comment")!.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    await flushLazy();
    expect(dialogs()).toHaveLength(1);
    expect(dialogs()[0]!.getAttribute("aria-label")).toBe("Alpha decision");

    const commentOpener = button(dialogs()[0]!, "Leave a comment for Avery")!;
    await act(async () => commentOpener.click());
    await typeInto(dialogs()[0]!.querySelector("textarea")!, "Waiting on one clarification");
    await act(async () => button(dialogs()[0]!, "Send")!.click());
    await flushLazy();

    // Desktop card stays open on Alpha with inline comment Undo, without auto-advancing to Bravo.
    expect(dialogs()).toHaveLength(1);
    expect(dialogs()[0]!.getAttribute("aria-label")).toBe("Alpha decision");
    expect(dialogs()[0]!.textContent).toContain("Sending in 5s");
    expect(button(dialogs()[0]!, "Undo")).toBeDefined();
    expect(feed.messages).toHaveLength(0);

    await clock!.advance(5000);
    await flushLazy();
    expect(feed.messages).toHaveLength(1);
    expect(feed.messages[0]!.text).toBe("Waiting on one clarification");
  });
});
