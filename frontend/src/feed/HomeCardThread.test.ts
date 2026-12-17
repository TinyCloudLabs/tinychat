import { expect, test } from "bun:test";
import { awaitingConfirmation, chatItems, plainConversation, type ConversationLine } from "./CardConversation";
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

function revisionOf(revision: number, replies: unknown[], responses: unknown[] = []): HomeFeedEntry {
  return {
    source: { label: "Helper" },
    state: { card: { revision, createdAt: `2026-11-01T0${revision}:00:00Z`, payload: { replies } } },
    responses,
  } as unknown as HomeFeedEntry;
}

test("an earlier revision's conversation shows the later replies to its own comments, and nothing else from later revisions", () => {
  const older = revisionOf(1, [], [{ responseId: "c1", kind: "message", text: "Before you ship", createdAt: "2026-11-01T01:30:00Z" }]);
  const newer = revisionOf(2, [
    { text: "Noted, holding", at: "2026-11-01T02:10:00Z", replyTo: "c1" },
    { text: "Unrelated update", at: "2026-11-01T02:20:00Z" },
    { text: "To someone else", at: "2026-11-01T02:30:00Z", replyTo: "c9" },
  ]);
  expect(plainConversation(older, [newer]).map(({ key, mine, text, replyTo }) => ({ key, mine, text, replyTo }))).toEqual([
    { key: "me:c1", mine: true, text: "Before you ship", replyTo: undefined },
    { key: "agent:0", mine: false, text: "Noted, holding", replyTo: "me:c1" },
  ]);
});

test("the latest revision's conversation keeps comments left on an earlier revision", () => {
  const older = revisionOf(1, [], [{ responseId: "c1", kind: "message", text: "Before you ship", createdAt: "2026-11-01T01:30:00Z" }]);
  const newer = revisionOf(2, [{ text: "Noted, holding", at: "2026-11-01T02:10:00Z", replyTo: "c1" }]);
  expect(plainConversation(newer, [older]).map(({ key, text, replyTo }) => ({ key, text, replyTo }))).toEqual([
    { key: "me:c1", text: "Before you ship", replyTo: undefined },
    { key: "agent:0", text: "Noted, holding", replyTo: "me:c1" },
  ]);
});
