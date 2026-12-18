import { afterAll, afterEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { act, cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";

const actualRadixDialog = { ...(await import("@radix-ui/react-dialog")) };
afterAll(() => {
  mock.module("@radix-ui/react-dialog", () => actualRadixDialog);
});
mock.module("@radix-ui/react-dialog", () => ({
  ...actualRadixDialog,
  Root: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <>{children}</> : null),
  Portal: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Overlay: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Content: ({ children }: { children?: ReactNode }) =>
    isValidElement(children) ? cloneElement(children as ReactElement<Record<string, unknown>>, { role: "dialog" }) : <div role="dialog">{children}</div>,
  Title: ({ className, children }: { className?: string; children?: ReactNode }) => <h2 className={className}>{children}</h2>,
  Close: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

const { AnswerOptions } = await import("./AnswerOptions");
const { CardDetails, footActionClass } = await import("./CardActions");
const { FilterPanel } = await import("./FilterPanel");
const { HomeFeedEntries } = await import("./HomeFeedEntries");
const { PostPage } = await import("./PostPage");
const { SendPills } = await import("./SendPills");
import type { FeedResponse, HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";

function makeEntry(cardId: string, title: string, kind = "ask", needsResponse = true): HomeFeedEntry {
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
        revision: 1,
        issuanceId: `issuance-${cardId}-1`,
        kind,
        needsResponse,
        title,
        body: "Details body",
        urgency: 1,
        createdAt: "2026-10-28T12:00:00Z",
        choices: needsResponse ? [{ id: "proceed", label: "Proceed" }, { id: "hold", label: "Hold" }] : undefined,
        payload: { summary: title },
      },
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: { sourceId: "agent-one", cardId, revision: 1, issuanceId: `issuance-${cardId}-1` },
  };
}

let restore: (() => void) | undefined;
let clock: FakeClock | undefined;
const roots = new Set<Root>();
const originalFetch = globalThis.fetch;

class QuietObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
}

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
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

function createStore(entries: HomeFeedEntry[]) {
  const stored = structuredClone(entries);
  const writes: FeedResponse[] = [];
  const source: HomeFeedSource = {
    load: async () => structuredClone({
      entries: stored,
      historicalEntries: [],
      settings: { defaultSelector: "needs-action" as const },
    }),
    async saveResponse(target, response) {
      const saved = { ...response, sequence: writes.length + 1 } as FeedResponse;
      writes.push(saved);
      stored.find((candidate) => candidate.state.card.cardId === target.state.card.cardId)!.state.response = saved;
      return saved;
    },
    async markSeen() {},
    async snooze() {},
    async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };
  return { source, writes };
}

async function mountFeed(source: HomeFeedSource, width = 1280): Promise<HTMLElement> {
  restore ??= installDom();
  clock ??= installFakeClock();
  window.innerWidth = width;
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
  globalThis.matchMedia = window.matchMedia.bind(window);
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

const keydown = (target: EventTarget, key: string, init: KeyboardEventInit = {}) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));

describe("Feed keyboard guards, overlays, and card UX", () => {
  test("blocks global shortcuts when feed is inert/aria-hidden, when overlays are open, or when focus is in an input", async () => {
    const feed = createStore([makeEntry("alpha", "Ship alpha?"), makeEntry("bravo", "Ship bravo?")]);
    const host = await mountFeed(feed.source);
    const rows = () => [...host.querySelectorAll<HTMLElement>("li[data-card-key]")];
    expect(rows()[0]!.className).toContain("scroll-mt-16");

    // 1) Inert ancestor (such as AppLockGate setting inert on #root) blocks j/k
    host.setAttribute("inert", "");
    await act(async () => { keydown(window, "j"); });
    expect(rows()[0]!.hasAttribute("data-kb-focused")).toBe(false);
    host.removeAttribute("inert");

    // aria-hidden ancestor also blocks j/k
    host.setAttribute("aria-hidden", "true");
    await act(async () => { keydown(window, "j"); });
    expect(rows()[0]!.hasAttribute("data-kb-focused")).toBe(false);
    host.removeAttribute("aria-hidden");

    // 2) Active recorder sheet, alertdialog, or modal dialog blocks shortcuts
    for (const overlayAttr of [
      { role: "dialog" },
      { role: "alertdialog" },
      { "data-recorder-sheet": "" },
    ]) {
      const overlay = document.createElement("div");
      for (const [k, v] of Object.entries(overlayAttr)) overlay.setAttribute(k, v);
      document.body.append(overlay);
      await act(async () => { keydown(window, "j"); });
      expect(rows()[0]!.hasAttribute("data-kb-focused")).toBe(false);
      overlay.remove();
    }

    // 3) Focus inside an editable control blocks window-dispatched shortcuts
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    textarea.focus();
    await act(async () => { keydown(window, "j"); });
    expect(rows()[0]!.hasAttribute("data-kb-focused")).toBe(false);
    textarea.remove();

    // 4) Once clear, j focuses row 0
    await act(async () => { keydown(window, "j"); });
    expect(rows()[0]!.hasAttribute("data-kb-focused")).toBe(true);
  });

  test("hides the stream filter/sort toolbar when viewing AgentView", async () => {
    const feed = createStore([makeEntry("alpha", "Ship alpha?")]);
    const host = await mountFeed(feed.source);
    expect(host.querySelector('button[aria-controls="home-feed-filters"]')).not.toBeNull();
    expect(host.querySelector('button[aria-controls="home-feed-sort"]')).not.toBeNull();

    const agentsPill = host.querySelector<HTMLButtonElement>('header button[aria-label^="Agents"]')!;
    await act(async () => agentsPill.click());
    for (let i = 0; i < 10; i++) await act(async () => { await Promise.resolve(); });

    expect(host.querySelector('button[aria-controls="home-feed-filters"]')).toBeNull();
    expect(host.querySelector('button[aria-controls="home-feed-sort"]')).toBeNull();
    expect(host.querySelector('nav[aria-label="Feed sections"]')).toBeNull();
  });

  test("DesktopCard keeps header and footer pinned with internal scroll body and yields Tab trap to top dialogs", async () => {
    const feed = createStore([makeEntry("alpha", "Ship alpha?"), makeEntry("bravo", "Ship bravo?")]);
    const host = await mountFeed(feed.source, 1280);
    const firstBtn = host.querySelector<HTMLButtonElement>("li[data-card-key] button[aria-expanded]")!;
    await act(async () => firstBtn.click());
    await clock!.advance(50);

    const dialog = [...document.querySelectorAll<HTMLElement>("[role=dialog]")].find((el) => !el.closest("[inert]"))!;
    expect(dialog.className).toContain("flex");
    expect(dialog.className).toContain("flex-col");
    expect(dialog.className).toContain("overflow-hidden");
    const scrollBody = dialog.firstElementChild as HTMLElement;
    expect(scrollBody.className).toContain("min-h-0");
    expect(scrollBody.className).toContain("flex-1");
    expect(scrollBody.className).toContain("overflow-y-auto");
    expect(dialog.textContent).toContain("Next decision");

    // Mount a top sheet/dialog (e.g. BriefSheet / LinkSheet) above DesktopCard: Tab inside it must NOT wrap back into DesktopCard
    const topDialog = document.createElement("div");
    topDialog.setAttribute("role", "dialog");
    const topBtn = document.createElement("button");
    topBtn.textContent = "Sheet action";
    topDialog.append(topBtn);
    document.body.append(topDialog);
    topBtn.focus();
    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    await act(async () => { dialog.dispatchEvent(tabEvent); });
    expect(tabEvent.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(topBtn);
    topDialog.remove();
  });

  test("CardFacts renders Reference once without a duplicate Card ID label on plain cards", async () => {
    const feed = createStore([makeEntry("alpha", "Ship alpha?")]);
    const host = await mountFeed(feed.source, 390);
    const rowOpener = host.querySelector<HTMLButtonElement>("li[data-card-key] button[aria-expanded=false]");
    if (rowOpener) await act(async () => rowOpener.click());
    const detailsToggle = [...host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find((b) => b.textContent?.trim().startsWith("Details"))!;
    await act(async () => detailsToggle.click());
    const thisCard = host.querySelector<HTMLElement>('section[aria-label="This card"]')!;
    expect(thisCard.textContent).toContain("Reference");
    expect(thisCard.textContent).not.toContain("Card ID");
    expect(thisCard.querySelector('[aria-label="Card reference"]')?.textContent).toContain("F-alpha");
  });

  test("AnswerOptions exposes aria-keyshortcuts and data-key-hint for 1-4 without altering button.textContent", async () => {
    restore ??= installDom();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.add(root);
    await act(async () => root.render(
      <AnswerOptions
        options={[
          { id: "a", label: "Approve" },
          { id: "b", label: "Defer" },
        ]}
        onChoose={() => {}}
        onUndo={() => {}}
        own={{ open: false, onOpen: () => {}, box: null }}
      />,
    ));
    const buttons = [...host.querySelectorAll("button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Approve", "Defer", "Your own answer"]);
    expect(buttons[0]!.getAttribute("aria-keyshortcuts")).toBe("1");
    expect(buttons[0]!.getAttribute("data-key-hint")).toBe("1");
    expect(buttons[0]!.className).toContain("fine:after:content-[attr(data-key-hint)]");
    expect(buttons[1]!.getAttribute("aria-keyshortcuts")).toBe("2");
    expect(buttons[1]!.getAttribute("data-key-hint")).toBe("2");
    expect(buttons[2]!.getAttribute("aria-keyshortcuts")).toBeNull();
    expect(buttons[2]!.getAttribute("data-key-hint")).toBeNull();
  });

  test("SendPills, FilterPanel, CardActions, and PostPage carry responsive touch-target and viewport classes", async () => {
    restore ??= installDom();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.add(root);

    await act(async () => root.render(
      <div>
        <SendPills items={[{ id: "p1", text: "Proceed", seconds: 4, status: "Sending", onUndo: () => {}, onSendNow: () => {} }]} />
        <FilterPanel
          agents={[]} agent="" kinds={["ask", "ship", "daily-digest"]} kind=""
          taskTypes={[]} taskType="" setTaskType={() => {}}
          projects={[]} project="" priorityMax="" sortBy="recent"
          snoozedOnly={false} expiredOnly={false} expiredCount={0} filtersOn={0}
          setFilter={(fn) => fn()} setAgent={() => {}} setKind={() => {}}
          setProject={() => {}} setPriorityMax={() => {}} setSortBy={() => {}}
          setSnoozedOnly={() => {}} setExpiredOnly={() => {}} clearFilters={() => {}}
          viewMode="compact" setViewMode={() => {}}
        />
        <CardDetails
          card={makeEntry("c1", "Title").state.card}
          agent="Avery"
          close={{ kind: "drop", onTap: () => {} }}
          actions={<button type="button" className={footActionClass}>Ask me later</button>}
          secondary={<button type="button" className={footActionClass}>Comment</button>}
        >
          <p>Facts</p>
        </CardDetails>
      </div>,
    ));

    const sendNowBtn = document.querySelector<HTMLButtonElement>("[data-send-pills] [data-send-now]")!;
    const undoBtn = [...document.querySelectorAll<HTMLButtonElement>("[data-send-pills] button")].find((b) => b.textContent === "Undo")!;
    expect(sendNowBtn.className).toContain("min-h-11");
    expect(sendNowBtn.className).toContain("fine:min-h-8");
    expect(undoBtn.className).toContain("min-h-11");
    expect(undoBtn.className).toContain("fine:min-h-8");

    const filterPanel = host.querySelector<HTMLElement>("#home-feed-filters")!;
    expect(filterPanel.className).toContain("max-h-[min(24rem,calc(var(--tc-app-height,100dvh)-8rem))]");
    expect(filterPanel.className).toContain("overflow-y-auto");
    const typeSelect = filterPanel.querySelector<HTMLSelectElement>('select[aria-label="Filter by type"]')!;
    expect([...typeSelect.options].map((o) => o.textContent)).toEqual(["All types", "Question", "Release", "Daily digest"]);

    const cardActions = host.querySelector<HTMLElement>('[aria-label="Card actions"]')!;
    expect(cardActions.parentElement!.className).toContain("[container-type:inline-size]");
    for (const row of [...cardActions.children] as HTMLElement[]) {
      expect(row.className).toContain("flex-wrap");
    }

    // PostPage surface uses --tc-app-height and 1.5rem safe-area bottom inset
    const postHost = document.createElement("div");
    document.body.append(postHost);
    const postRoot = createRoot(postHost);
    roots.add(postRoot);
    const postEntry = makeEntry("post-1", "Review launch");
    await act(async () => postRoot.render(
      <PostPage
        entry={postEntry}
        page={{ image: "/img.png", imageAlt: "Preview", questions: [{ id: "q1", question: "Looks good?", options: [{ label: "Yes" }] }] }}
        source={createStore([postEntry]).source}
        author="Avery"
        card={(children) => <div>{children}</div>}
        status={null}
        footer={null}
        onRefused={() => {}}
        onSaved={() => {}}
        onClose={() => {}}
      />,
    ));
    const postDialog = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].at(-1)!;
    expect(postDialog.className).toContain("min-h-[var(--tc-app-height,100dvh)]");
    expect([...postDialog.querySelectorAll("div")].some((d) => d.className.includes("pb-[max(1.5rem,env(safe-area-inset-bottom))]"))).toBe(true);
  });
});

// Changed: an expired post used to hide Send answers and the comment box. A late answer is now taken, with one line
// saying the agent may no longer be waiting, right above Send answers.
describe("An expired post", () => {
  const page = { image: "https://example.org/a.png", imageAlt: "A picture", questions: [{ id: "q1", question: "Which one?", options: [{ label: "Left" }, { label: "Right" }] }] };
  const post = (cardId: string, title: string, expiresAt: string, answered?: { acknowledged?: boolean }) => {
    const entry = makeEntry(cardId, title);
    entry.state.card.choices = undefined;
    entry.state.card.payload = { summary: title, expiresAt, page };
    if (answered) {
      entry.state.response = { cardId, revision: 1, issuanceId: `issuance-${cardId}-1`, responseId: `r-${cardId}`, sequence: 1, kind: "answer", text: "Left", createdAt: "2026-11-10T11:30:00.000Z" } as FeedResponse;
      if (answered.acknowledged) entry.state.acknowledgement = { cardId, revision: 1, issuanceId: `issuance-${cardId}-1`, responseId: `r-${cardId}`, createdAt: "2026-11-10T11:40:00.000Z" } as never;
    }
    return entry;
  };
  const open = async (entry: HomeFeedEntry) => {
    const store = createStore([entry]);
    store.source.sendMessage = async (_entry, message) => ({ ...message, sequence: 1 }) as FeedResponse;
    const host = await mountFeed(store.source);
    const historyToggle = host.querySelector<HTMLButtonElement>('section[aria-label="History"] button[data-history-toggle][aria-expanded="false"]');
    if (historyToggle) await act(async () => historyToggle.click());
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("li[data-card-key] button")].find((node) => node.getAttribute("aria-haspopup") === "dialog")!.click());
    for (let tick = 0; tick < 5; tick++) await act(async () => {});
    const dialog = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find((node) => node.textContent?.includes("Which one?"));
    expect(dialog).toBeDefined();
    return { dialog: dialog!, store, host };
  };
  const reset = async () => {
    for (const root of roots) await act(async () => root.unmount());
    roots.clear();
    document.body.replaceChildren();
  };
  const buttons = (scope: HTMLElement, label: string) => [...scope.querySelectorAll<HTMLButtonElement>("button")].filter((node) => node.textContent?.trim() === label);
  const PRE = "You can still answer. Avery may no longer be waiting for it.";
  const POST = "You answered after it expired. Avery may not act on it.";
  const lines = (scope: HTMLElement, text: string) => [...scope.querySelectorAll("p")].filter((node) => node.textContent === text);

  test("its page says it expired and still takes an answer and a comment, with one line above Send answers", async () => {
    setSystemTime(new Date("2026-11-10T12:00:00.000Z"));
    // A live post, for contrast, has no such line.
    const live = (await open(post("post-live", "Post post-live", "2026-11-11T12:00:00.000Z"))).dialog;
    expect(buttons(live, "Send answers")).toHaveLength(1);
    expect(live.textContent).not.toContain("This card is now expired");
    expect(live.textContent).not.toContain(PRE);
    await reset();

    const { dialog } = await open(post("post-expired", "Post post-expired", "2026-11-10T11:00:00.000Z"));
    expect(dialog.textContent).toContain("This card is now expired · ");
    const send = buttons(dialog, "Send answers");
    expect(send).toHaveLength(1);
    expect(dialog.textContent).toContain("Leave a comment for");
    expect(dialog.querySelector("textarea")).not.toBeNull();
    const line = lines(dialog, PRE);
    expect(line).toHaveLength(1);
    expect(line[0]!.compareDocumentPosition(send[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const option = [...dialog.querySelectorAll<HTMLButtonElement>("fieldset button")].find((node) => node.textContent?.includes("Left"));
    expect(option?.disabled).toBe(false);
  });

  test("answered late, its page says the agent may not act on it, until the agent acknowledges", async () => {
    setSystemTime(new Date("2026-11-10T12:00:00.000Z"));
    const answered = (await open(post("post-late", "Post post-late", "2026-11-10T11:00:00.000Z", {}))).dialog;
    expect(lines(answered, POST)).toHaveLength(1);
    expect(answered.textContent).not.toContain(PRE);
    await reset();

    const acknowledged = (await open(post("post-ack", "Post post-ack", "2026-11-10T11:00:00.000Z", { acknowledged: true }))).dialog;
    expect(acknowledged.textContent).not.toContain(POST);
    expect(acknowledged.textContent).not.toContain(PRE);
  });
});
