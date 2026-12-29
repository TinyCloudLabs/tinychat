import { afterEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import { awaitingConfirmation, CardConversation, chatItems, COMMENT_MAX_LENGTH, livePlainConversation, plainConversation, type ConversationLine } from "./CardConversation";
import { isReplyOnlyRevision } from "./replyOnlyRevision";
import type { HomeFeedEntry } from "./feedStoreTypes";

const mine = (key: string, at: string, extra: Partial<ConversationLine> = {}): ConversationLine => ({ key, mine: true, text: key, at, who: "Agent", ...extra });
const theirs = (key: string, at: string, replyTo?: string): ConversationLine => ({ key, mine: false, text: key, at, who: "Agent", ...(replyTo ? { replyTo } : {}) });

test("the chat draws each of your comments alone and the agent's lines in runs, one run per comment answered", () => {
  const shape = chatItems([
    mine("me:1", "2026-11-01T10:00:00Z"),
    theirs("agent:0", "2026-11-01T10:05:00Z", "me:1"),
    theirs("agent:1", "2026-11-01T10:06:00Z", "me:1"),
    theirs("agent:2", "2026-11-01T10:07:00Z"),
    mine("me:2", "2026-11-01T10:08:00Z"),
  ]).map((item) => item.kind === "mine" ? item.line.key : item.lines.map((line) => line.key));
  expect(shape).toEqual(["me:1", ["agent:0", "agent:1"], ["agent:2"], "me:2"]);
});

test("a comment waits for confirmation unless received, replied to, held, or sent again since", () => {
  const lines = [
    mine("me:a", "2026-11-01T10:00:00Z", { text: "same" }),
    mine("me:b", "2026-11-01T10:01:00Z", { received: true }),
    mine("me:c", "2026-11-01T10:02:00Z"),
    theirs("agent:0", "2026-11-01T10:03:00Z", "me:c"),
    mine("held:d", "2026-11-01T10:04:00Z", { held: true }),
    mine("me:e", "2026-11-01T10:05:00Z", { text: "same" }),
  ];
  expect(awaitingConfirmation(lines).map((line) => line.key)).toEqual(["me:e"]);
});

test("a plain card's conversation: messages and replies with replyTo; only the reserved owner actions are hidden", () => {
  const entry = {
    source: { label: "Helper" },
    state: { card: { revision: 1, createdAt: "2026-11-01T09:00:00Z", payload: { replies: [{ text: "On it", at: "2026-11-01T10:01:00Z", replyTo: "r1" }] } } },
    responses: [
      { responseId: "r1", kind: "message", text: "Please hurry", createdAt: "2026-11-01T10:00:00Z" },
      { responseId: "r2", kind: "message", text: "Dropped", payloadType: "feed.drop", payloadVersion: 1, createdAt: "2026-11-01T10:02:00Z" },
      // Not one of the three reserved actions at version 1: it shows as an ordinary message, never hidden.
      { responseId: "r4", kind: "message", text: "Archive", payloadType: "feed.archive", payloadVersion: 1, createdAt: "2026-11-01T10:04:00Z" },
      { responseId: "r5", kind: "message", text: "Dropped twice", payloadType: "feed.drop", payloadVersion: 2, createdAt: "2026-11-01T10:05:00Z" },
      { responseId: "r3", kind: "answer", choiceId: "a", createdAt: "2026-11-01T10:03:00Z" },
    ],
    responseHandling: { r1: { acknowledgement: { at: "2026-11-01T10:00:05Z" } } },
  } as unknown as HomeFeedEntry;
  expect(plainConversation(entry).map(({ key, mine, text, received, replyTo }) => ({ key, mine, text, received, replyTo }))).toEqual([
    { key: "me:r1", mine: true, text: "Please hurry", received: true, replyTo: undefined },
    { key: "agent:0", mine: false, text: "On it", received: undefined, replyTo: "me:r1" },
    { key: "me:r4", mine: true, text: "Archive", received: false, replyTo: undefined },
    { key: "me:r5", mine: true, text: "Dropped twice", received: false, replyTo: undefined },
  ]);
});

const makeRev = (
  revision: number,
  body: string,
  replies: unknown[] = [],
  responses: HomeFeedEntry["responses"] = [],
  extra: { render?: string; acks?: HomeFeedEntry["responseHandling"] } = {},
): HomeFeedEntry => ({
  source: { sourceId: "helper", agentDid: "did:key:helper", label: "Helper" },
  state: {
    card: {
      cardId: "card-1",
      revision,
      issuanceId: `iss-${revision}`,
      kind: "decision",
      needsResponse: true,
      title: "Approve rollout?",
      body,
      urgency: 2,
      createdAt: `2026-11-01T10:0${revision}:00.000Z`,
      choices: [{ id: "yes", label: "Yes" }],
      payload: {
        ...(extra.render ? { render: extra.render } : {}),
        ...(replies.length ? { replies } : {}),
      },
    },
    response: null,
    acknowledgement: null,
    outcome: null,
  },
  responses,
  ...(extra.acks ? { responseHandling: extra.acks } : {}),
  view: { sourceId: "helper", cardId: "card-1", revision, issuanceId: `iss-${revision}` },
} as unknown as HomeFeedEntry);

test("conversation orders offsets by instant, keeping ties, undated fallback and raw timestamps", () => {
  const utc = { text: "UTC reply", at: "2026-11-01T10:01:00Z" };
  const undated = { text: "Undated reply" };
  const negative = { text: "Same instant with a negative offset", at: "2026-11-01T05:01:00-05:00" };
  const positive = { text: "Earlier reply with milliseconds", at: "2026-11-01T19:00:30.200+09:00" };
  const invalid = { text: "Reply with a malformed date", at: "2026-11-01T15:not-a-time" };
  const entry = makeRev(1, "Original body", [utc, invalid, undated, negative, positive]);
  expect(plainConversation(entry).map(({ text, at }) => ({ text, at }))).toEqual([
    positive, utc, { ...undated, at: entry.state.card.createdAt }, negative, invalid,
  ]);
});

test("a plain rewrite interleaves an offset reply with earlier conversation by instant", () => {
  const entry = makeRev(2, "Rewritten body", [{ id: "offset", text: "An earlier reply included on the rewrite", at: "2026-11-01T19:00:30+09:00" }]);
  entry.earlierConversation = [mine("A carried comment", "2026-11-01T10:01:00.000Z")];
  expect(livePlainConversation(entry, [], true).map((line) => line.text))
    .toEqual(["An earlier reply included on the rewrite", "A carried comment"]);
});

test("plainConversation deduplicates across content-changing revisions omitting prior replies and preserves revisedCard + dividers", () => {
  const rev1 = makeRev(
    1,
    "Original body",
    [{ id: "r1", text: "First reply", at: "2026-11-01T10:02:00.000Z", replyTo: "c1" }],
    [{ responseId: "c1", cardId: "card-1", revision: 1, issuanceId: "iss-1", kind: "message", text: "Check timing", createdAt: "2026-11-01T10:01:30.000Z" } as NonNullable<HomeFeedEntry["responses"]>[number]],
    {
      acks: {
        c1: { acknowledgement: { responseId: "c1", handlingId: "h1", phase: "acknowledged", createdAt: "2026-11-01T10:01:40.000Z", detail: { kind: "delivery" } } as never, outcome: null },
      },
    },
  );
  // rev 2 changes body and carries r1 (by id) + r2 with revisedCard
  const rev2 = makeRev(
    2,
    "Updated body after comment",
    [
      { id: "r1", text: "First reply", at: "2026-11-01T10:02:00.000Z", replyTo: "c1" },
      { id: "r2", text: "Updated card details", at: "2026-11-01T10:03:00.000Z", replyTo: "c1", revisedCard: true },
    ],
  );
  // rev 3 changes body without any linked reply (only an unlinked owner comment c2 came before it) -> neutral divider
  const rev2WithC2: HomeFeedEntry = {
    ...rev2,
    responses: [{ responseId: "c2", cardId: "card-1", revision: 2, issuanceId: "iss-2", kind: "message", text: "Another note", createdAt: "2026-11-01T10:03:30.000Z" } as NonNullable<HomeFeedEntry["responses"]>[number]],
  };
  const rev3 = makeRev(3, "Yet another body update");

  const lines = plainConversation(rev3, [rev1, rev2WithC2]);
  // delivery-only ack stays received: false; c2 is confirmed by rev1/rev2/rev3? only c1 preceded r2; let's inspect lines:
  const c1 = lines.find((l) => l.key === "me:c1");
  expect(c1?.received).toBe(false);
  expect(lines.filter((l) => l.key === "agent:r1")).toHaveLength(1);
  expect(lines.find((l) => l.key === "agent:r2")?.revisedCard).toEqual({ revision: 2 });
  expect(lines.some((l) => l.divider && l.text === "Helper updated the card")).toBe(true);
});

test("card-changing revision omitting earlier anonymous reply still preserves both replies without duplicating", () => {
  const rev1 = makeRev(1, "V1", [{ text: "Earlier reply", at: "2026-11-01T10:01:30.000Z" }]);
  const rev2 = makeRev(2, "V2", [{ text: "Later reply", at: "2026-11-01T10:02:30.000Z" }]);
  const lines = plainConversation(rev2, [rev1]);
  expect(lines.filter((l) => !l.divider).map((l) => l.text)).toEqual(["Earlier reply", "Later reply"]);

  // Repeating identical anonymous reply on rev2 does not duplicate it:
  const rev2Repeated = makeRev(2, "V2", [
    { text: "Earlier reply", at: "2026-11-01T10:01:30.000Z" },
    { text: "Later reply", at: "2026-11-01T10:02:30.000Z" },
  ]);
  expect(plainConversation(rev2Repeated, [rev1]).filter((l) => !l.divider).map((l) => l.text)).toEqual(["Earlier reply", "Later reply"]);
});

test("awaitingConfirmation clears when an unlinked later agent reply arrives at or after the comment", () => {
  const lines: ConversationLine[] = [
    mine("me:1", "2026-11-01T10:00:00Z"),
    theirs("agent:0", "2026-11-01T10:01:00Z"),
    mine("me:2", "2026-11-01T10:02:00Z"),
  ];
  expect(awaitingConfirmation(lines).map((l) => l.key)).toEqual(["me:2"]);
});

test("isReplyOnlyRevision accepts unchanged render values including post, link, and thread", () => {
  for (const render of ["post", "link", "thread"]) {
    const a = makeRev(1, "Same", [], [], { render });
    const b = makeRev(2, "Same", [{ id: "r1", text: "Reply", at: "2026-11-01T10:05:00Z" }], [], { render });
    expect(isReplyOnlyRevision(a, b)).toBe(true);
  }
  const postA = makeRev(1, "Post", [], [], { render: "post" });
  const postB = makeRev(2, "Post", [{ id: "r1", text: "First reply", at: "2026-11-01T10:05:00Z" }], [], { render: "thread" });
  expect(isReplyOnlyRevision(postA, postB)).toBe(true);
  const c = makeRev(2, "Changed body", [{ id: "r1", text: "Reply" }], [], { render: "thread" });
  expect(isReplyOnlyRevision(makeRev(1, "Original", [], [], { render: "thread" }), c)).toBe(false);
});

let restoreDom: (() => void) | undefined;
let mountedRoot: Root | undefined;
afterEach(() => {
  if (mountedRoot) act(() => mountedRoot!.unmount());
  mountedRoot = undefined;
  restoreDom?.();
  restoreDom = undefined;
});

test("CardConversation shows 2,500-char live counter, keeps input untruncated, and disables Send past 2,500", () => {
  expect(COMMENT_MAX_LENGTH).toBe(2500);
  restoreDom = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  act(() => {
    mountedRoot!.render(React.createElement(CardConversation, {
      lines: [],
      to: "Helper",
      composer: { open: true, onOpenChange: () => {} },
      onSend: async () => true,
    }));
  });
  const textarea = host.querySelector("textarea")!;
  const setNativeValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
  const typeText = (val: string) => {
    act(() => {
      setNativeValue.call(textarea, val);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  typeText("a".repeat(2500));
  const counterEl = host.querySelector("[data-comment-counter]")!;
  expect(counterEl.textContent).toBe("2,500 / 2,500");
  expect(textarea.getAttribute("aria-invalid")).toBeNull();
  expect(textarea.getAttribute("aria-describedby")).toBeNull();
  const sendBtn = [...host.querySelectorAll<HTMLButtonElement>("form button")].find((b) => b.textContent?.trim() === "Send")!;
  expect(sendBtn.disabled).toBe(false);

  typeText("a".repeat(2503));
  expect(textarea.value.length).toBe(2503);
  expect(counterEl.textContent).toBe("2,503 / 2,500 · 3 over");
  expect(textarea.getAttribute("aria-invalid")).toBe("true");
  expect(textarea.getAttribute("aria-describedby")).toBe(counterEl.id);
  expect(counterEl.id).toBeTruthy();
  expect(sendBtn.disabled).toBe(true);
});

test("CardConversation counts UTF-16 code units (.length) for emoji/surrogate pairs matching backend 2,500 limit", () => {
  restoreDom = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  act(() => {
    mountedRoot!.render(React.createElement(CardConversation, {
      lines: [],
      to: "Helper",
      composer: { open: true, onOpenChange: () => {} },
      onSend: async () => true,
    }));
  });
  const textarea = host.querySelector("textarea")!;
  const setNativeValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
  const typeText = (val: string) => {
    act(() => {
      setNativeValue.call(textarea, val);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const sendBtn = [...host.querySelectorAll<HTMLButtonElement>("form button")].find((b) => b.textContent?.trim() === "Send")!;

  const atLimit = "😀".repeat(1250);
  expect(atLimit.length).toBe(2500);
  typeText(atLimit);
  expect(host.querySelector("[data-comment-counter]")?.textContent).toBe("2,500 / 2,500");
  expect(sendBtn.disabled).toBe(false);

  const oneEmojiOver = "😀".repeat(1251);
  expect(oneEmojiOver.length).toBe(2502);
  typeText(oneEmojiOver);
  expect(textarea.value.length).toBe(2502);
  expect(host.querySelector("[data-comment-counter]")?.textContent).toBe("2,502 / 2,500 · 2 over");
  expect(sendBtn.disabled).toBe(true);

  const manyEmoji = "😀".repeat(1300);
  expect(manyEmoji.length).toBe(2600);
  typeText(manyEmoji);
  expect(host.querySelector("[data-comment-counter]")?.textContent).toBe("2,600 / 2,500 · 100 over");
  expect(sendBtn.disabled).toBe(true);
});

test("CardConversation earlier-messages toggle uses accessible hit-area and focus ring classes", () => {
  restoreDom = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  mountedRoot = createRoot(host);
  act(() => {
    mountedRoot!.render(React.createElement(CardConversation, {
      lines: [
        { key: "me:1", id: "1", mine: true, text: "First", at: "2026-11-01T10:00:00Z", who: "Helper", received: true },
        { key: "agent:1", mine: false, text: "Reply 1", at: "2026-11-01T10:01:00Z", who: "Helper", replyTo: "me:1" },
        { key: "me:2", id: "2", mine: true, text: "Second", at: "2026-11-01T10:02:00Z", who: "Helper", received: true },
        { key: "agent:2", mine: false, text: "Reply 2", at: "2026-11-01T10:03:00Z", who: "Helper", replyTo: "me:2" },
        { key: "me:3", id: "3", mine: true, text: "Third", at: "2026-11-01T10:04:00Z", who: "Helper", received: true },
        { key: "agent:3", mine: false, text: "Reply 3", at: "2026-11-01T10:05:00Z", who: "Helper", replyTo: "me:3" },
      ],
      to: "Helper",
      onSend: async () => true,
    }));
  });
  const toggleBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Show 2 earlier messages"));
  expect(toggleBtn).toBeDefined();
  expect(toggleBtn!.className).toContain("min-h-11");
  expect(toggleBtn!.className).toContain("fine:min-h-9");
  expect(toggleBtn!.className).toContain("focus-visible:ring-2");
});
