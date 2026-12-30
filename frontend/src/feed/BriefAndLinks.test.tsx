import { afterEach, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { linkify } from "@tinyboilerplate/core/feed/sitrep";
import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";
import { BriefMarkdown } from "./BriefMarkdown";
import { CardConversation } from "./CardConversation";
import { FeedCommentDraftScope } from "./commentDrafts";
import { shownTitle } from "./cardTitle";
import { HomeCardView } from "./FeedView";
import { HomeFeedEntries } from "./HomeFeedEntries";
import type { HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";
import { PostPage } from "./PostPage";
import { SitrepCard } from "./SitrepCard";
import { syntheticRecord } from "./sitrep.fixtures";
import { typedContexts } from "./sitrepProjection";

const ONE_TAP = `https://openkey.so/a/${"a".repeat(26)}`;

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

test("HomeCardView renders bullet lists, Markdown links, bare URLs and TinyCloud/tailnet hosts as clickable links while refusing unsafe or secret targets", () => {
  const body = [
    "- Do: Calls with Sam today. Briefs: [Veer](https://reports.synthetic-example.ts.net/brief-veer.html) · [cyber.Fund](https://reports.synthetic-example.ts.net/brief-cyberfund.html)",
    "- Do: Put Drive at explorer.tinycloud.xyz and check https://en.wikipedia.org/wiki/Rust_(programming_language).",
    `- Unsafe: [Run](javascript:alert(1)) and [Secret](${ONE_TAP}) stay unlinked.`,
  ].join("\n");

  const html = renderToStaticMarkup(
    <HomeCardView
      sample={false}
      card={{
        key: "brief-card",
        at: "2026-12-03T06:56:00Z",
        author: { name: "Nimbus" },
        render: "thread",
        title: "Brief, Thu 03 Dec",
        lead: { text: body },
        replies: [{ text: "Follow-up at [Drive](https://explorer.tinycloud.xyz/files) and protocol.tinycloud.xyz." }],
      }}
    />,
  );

  expect(html).toContain("<ul");
  expect(html).toContain('href="https://reports.synthetic-example.ts.net/brief-veer.html"');
  expect(html).toContain(">Veer</a>");
  expect(html).toContain('href="https://reports.synthetic-example.ts.net/brief-cyberfund.html"');
  expect(html).toContain(">cyber.Fund</a>");
  expect(html).toContain('href="https://explorer.tinycloud.xyz"');
  expect(html).toContain(">explorer.tinycloud.xyz</a>");
  expect(html).toContain('href="https://en.wikipedia.org/wiki/Rust_(programming_language)"');
  expect(html).toContain('href="https://explorer.tinycloud.xyz/files"');
  expect(html).toContain('href="https://protocol.tinycloud.xyz"');
  expect(html).not.toContain("javascript:");
  expect(html).not.toContain(ONE_TAP);
});

test("sitrep linkify parses Markdown [label](url), balanced parens and TinyCloud/tailnet hosts without linking secrets", () => {
  const parts = linkify(
    `Read [Veer](https://reports.synthetic-example.ts.net/brief.html), [Docs](<https://protocol.tinycloud.xyz/spec(v2)>), explorer.tinycloud.xyz, and [Approve](${ONE_TAP}).`,
  );
  const links = parts.filter((part): part is Extract<typeof part, { href: string }> => "href" in part);
  expect(links).toEqual([
    { href: "https://reports.synthetic-example.ts.net/brief.html", label: "Veer", kind: "url" },
    { href: "https://protocol.tinycloud.xyz/spec(v2)", label: "Docs", kind: "url" },
    { href: "https://explorer.tinycloud.xyz/", label: "explorer.tinycloud.xyz", kind: "url" },
  ]);
  expect(linkify("Edited card.md and BriefSheet.tsx in v0.23.10.").some((part) => "href" in part)).toBe(false);
});

test("shownTitle unwraps Markdown [label](url) to its label while still scrubbing links or secrets inside the label", () => {
  expect(shownTitle("Briefs: [Veer](https://example.com/veer) · [cyber.Fund](https://example.com/cf)")).toBe("Briefs: Veer · cyber.Fund");
  expect(shownTitle(`Tap [https://example.com/secret](${ONE_TAP})`)).toBe("Tap [link]");
});

test("agent reply bubbles in CardConversation and BriefMarkdown turn inline links into clickable anchors", () => {
  const chatHtml = renderToStaticMarkup(
    <CardConversation
      lines={[
        { key: "agent:0", mine: false, who: "Nimbus", at: "2026-12-03T07:00:00Z", text: "Deployed at [Explorer](https://explorer.tinycloud.xyz) and tinycloud.one/chat." },
      ]}
      onSend={async () => true}
    />,
  );
  expect(chatHtml).toContain('href="https://explorer.tinycloud.xyz"');
  expect(chatHtml).toContain(">Explorer</a>");
  expect(chatHtml).toContain('href="https://tinycloud.one/chat"');

  const briefHtml = renderToStaticMarkup(
    <BriefMarkdown markdown={"## Background\n\nReview [Teleport preview](https://explorer.tinycloud.xyz/review) before shipping."} />,
  );
  expect(briefHtml).toContain("<h3");
  expect(briefHtml).toContain('href="https://explorer.tinycloud.xyz/review"');
  expect(briefHtml).toContain(">Teleport preview</a>");
  expect(PostPage).toBeDefined();
});

test("A Feed card keeps its comment draft after leaving and returning to the render window", async () => {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  const render = (inWindow: boolean) => act(async () => root.render(
    <FeedCommentDraftScope account="test-account">
      <main>
        {inWindow && <article><CardConversation lines={[]} to="Agent" draftKey="question" onSend={async () => true} /></article>}
      </main>
    </FeedCommentDraftScope>
  ));
  const openComment = async () => {
    await act(async () => host.querySelector<HTMLButtonElement>("article button")!.click());
    return host.querySelector<HTMLTextAreaElement>("article textarea")!;
  };

  await render(true);
  const feed = host.querySelector("main");
  const field = await openComment();
  await act(async () => {
    field.value = "Check the baggage allowance.";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await render(false);
  expect(field.isConnected).toBe(false);
  expect(host.querySelector("main")).toBe(feed);
  await render(true);
  expect((await openComment()).value).toBe("Check the baggage allowance.");
});

test("Unmounting a stale comment composer cannot restore its refused send over the current draft", async () => {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  const sent: string[] = [];
  const render = (old: "active" | "stale" | "gone", editor?: string) => act(async () => root.render(
    <FeedCommentDraftScope account="test-account">
      {old !== "gone" && <div key="old" id="old"><CardConversation lines={[]} to={old === "active" ? "Agent" : undefined}
        stale={old === "stale"} draftKey="question" onSend={async (text) => { sent.push(text); return true; }} /></div>}
      {editor && <div key={editor} id="current"><CardConversation lines={[]} to="Agent" draftKey="question"
        onSend={async (text) => { sent.push(text); return true; }} /></div>}
    </FeedCommentDraftScope>
  ));
  const type = (parent: string, value: string) => act(async () => {
    const field = host.querySelector<HTMLTextAreaElement>(`${parent} textarea`)!;
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const click = (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());

  await render("active");
  await click("#old button");
  await type("#old", "Old send");
  await click("#old form button:not([aria-label])");
  expect(host.querySelector("#old [data-outgoing=held]")?.textContent).toContain("Old send");
  await render("stale", "first");
  await click("#current button");
  await type("#current", "Current unsent text");
  await render("gone", "second");
  await click("#current button");
  expect(host.querySelector<HTMLTextAreaElement>("#current textarea")?.value).toBe("Current unsent text");
  expect(sent).toEqual([]);
});

test("BriefSheet avoids WebKit sm:h-fit collapse, LinkSheet layers above z-50 dialogs, and DesktopCard yields Escape and focus when a top dialog is open", async () => {
  const briefSource = readFileSync(new URL("./BriefSheet.tsx", import.meta.url), "utf8");
  expect(briefSource).not.toContain("sm:h-fit");
  expect(briefSource).toContain("sm:h-[min(88vh,calc(var(--tc-app-height,100dvh)-2rem))]");
  expect(briefSource).toContain("sm:max-w-3xl");

  const linkSheetSource = readFileSync(new URL("./LinkSheet.tsx", import.meta.url), "utf8");
  expect(linkSheetSource).toContain('overlayClassName="z-[60]"');
  expect(linkSheetSource).toContain("z-[60]");

  restore = installDom();
  clock = installFakeClock();
  window.innerWidth = 1280;
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
  globalThis.matchMedia = window.matchMedia.bind(window);
  (globalThis as { history?: History }).history ??= window.history;
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = QuietObserver;
  MotionGlobalConfig.skipAnimations = true;

  const card: HomeFeedEntry = {
    source: {
      sourceId: "agent-one",
      agentDid: "did:key:isolated-test-agent",
      label: "Nimbus",
      output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_testone" },
      responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_testone" },
    },
    state: {
      card: {
        cardId: "teleport-review",
        revision: 1,
        issuanceId: "issuance-teleport-1",
        kind: "ask",
        needsResponse: true,
        title: "Ready to answer the Teleport review round?",
        body: "Review [Teleport preview](https://explorer.tinycloud.xyz/review).",
        urgency: 2,
        createdAt: "2026-12-03T09:00:00Z",
        choices: [{ id: "ship", label: "Ship it for review" }, { id: "wait", label: "Wait for now" }],
        payload: {
          summary: "Ready to answer the Teleport review round?",
          brief: { title: "Ready to answer the Teleport review round?", markdown: "## Background\n\nFull details." },
        },
      },
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: { sourceId: "agent-one", cardId: "teleport-review", revision: 1, issuanceId: "issuance-teleport-1" },
  };

  const source: HomeFeedSource = {
    load: async () => structuredClone({ entries: [card], historicalEntries: [], settings: { defaultSelector: "needs-action" as const } }),
    async saveResponse(_target, response) { return { ...response, sequence: 1 }; },
    async markSeen() {},
    async snooze() {},
    async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<MemoryRouter><HomeFeedEntries source={source} /></MemoryRouter>));
  await act(async () => {});
  await act(async () => {});

  const rowBtn = host.querySelector<HTMLButtonElement>("li[data-card-key] button[aria-expanded]")!;
  await act(async () => rowBtn.click());
  await clock.advance(50);

  const desktopDialog = document.querySelector<HTMLElement>("[role=dialog]")!;
  expect(desktopDialog.getAttribute("aria-label")).toBe("Ready to answer the Teleport review round?");
  expect(desktopDialog.querySelector('a[href="https://explorer.tinycloud.xyz/review"]')).not.toBeNull();

  // Mount a top-level sheet dialog (representing BriefSheet / LinkSheet) outside DesktopCard and verify DesktopCard yields Escape and focus.
  const topDialog = document.createElement("div");
  topDialog.setAttribute("role", "dialog");
  const topClose = document.createElement("button");
  topClose.textContent = "Close brief";
  topDialog.append(topClose);
  document.body.append(topDialog);
  topClose.focus();
  expect(document.activeElement).toBe(topClose);

  await act(async () => {
    topClose.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await clock.advance(50);

  // DesktopCard stays open while the top dialog was present.
  expect(document.querySelectorAll("[role=dialog]")).toHaveLength(2);

  // Once the top dialog closes, Escape closes DesktopCard as usual.
  topDialog.remove();
  const cardClose = document.querySelector<HTMLButtonElement>("[data-desktop-close]")!;
  cardClose.focus();
  await act(async () => {
    cardClose.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await clock.advance(100);
  expect(document.querySelectorAll("[role=dialog]")).toHaveLength(0);
});

test("SitrepCard renders duplicate link URLs without React duplicate-key warnings", async () => {
  restore = installDom();
  const duplicateUrl = "https://lightning-node-1.gecko-snares.ts.net/agent-secret-request/";
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };

  try {
    const record = {
      ...syntheticRecord("ask"),
      id: "dup-links-card",
      title: "Approve agent secret request",
      links: [
        { url: duplicateUrl, label: "Open request" },
        { url: duplicateUrl, label: "Audit log" },
      ],
    };
    const entry: HomeFeedEntry = {
      source: {
        sourceId: "agent-a",
        agentDid: "did:key:synthetic-publisher",
        label: "Nimbus",
        output: { spaceId: "isolated-owner", database: "xyz.tinycloud.tinychat/feed/feed_output_synthetic" },
        responses: { spaceId: "isolated-owner", database: "xyz.tinycloud.tinychat/feed/feed_responses_synthetic" },
      },
      view: { sourceId: "agent-a", cardId: "dup-links-card", revision: 1, issuanceId: "iss-dup-links" },
      state: {
        card: {
          cardId: "dup-links-card",
          revision: 1,
          issuanceId: "iss-dup-links",
          kind: "ask",
          title: "Approve agent secret request",
          body: String(record.body),
          urgency: 2,
          needsResponse: true,
          createdAt: String(record.createdAt),
          payload: { sitrep: { version: 1, record } },
        },
        response: null,
        acknowledgement: null,
        outcome: null,
      },
    };
    const context = typedContexts([entry], undefined, Date.parse("2026-12-06T21:10:00Z"))(entry)!;
    expect(context).toBeTruthy();

    const source: HomeFeedSource = {
      async load() { return { entries: [entry] }; },
      async saveResponse() { throw new Error("unused"); },
      async snooze() {},
      subscribe() { return () => {}; },
    };

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.add(root);
    await act(async () => {
      root.render(
        <MemoryRouter>
          <SitrepCard
            entry={entry}
            record={context.record}
            records={context.records}
            entries={context.entries}
            owner={context.owner}
            projection={context.projection}
            source={source}
            now={Date.parse("2026-12-06T21:10:00Z")}
            expanded
            onSaved={() => {}}
            onSnoozed={() => {}}
            onGroup={() => {}}
          />
        </MemoryRouter>,
      );
    });

    const renderedLinks = host.querySelectorAll(`a[href="${duplicateUrl}"]`);
    expect(renderedLinks.length).toBeGreaterThanOrEqual(2);
    expect(errors.some((line) => line.includes("same key"))).toBe(false);
  } finally {
    console.error = originalError;
  }
});
