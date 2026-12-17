import { expect, test } from "bun:test";
import { entryKey, lineageIndex } from "./feedLineage";
import type { FeedResponse, HomeFeedEntry } from "./feedStoreTypes";

const source = {
  sourceId: "agent-one", agentDid: "did:key:isolated-test-agent", label: "Avery",
  output: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_output_testone" },
  responses: { spaceId: "test-space", database: "xyz.tinycloud.tinychat/feed_responses_testone" },
};
function revision(cardId: string, rev: number, replies: string[], over: { title?: string; answered?: boolean; typed?: boolean } = {}): HomeFeedEntry {
  const issuanceId = `issuance-${cardId}-${rev}`;
  return {
    source,
    state: {
      card: { cardId, revision: rev, issuanceId, kind: "ask", needsResponse: true, title: over.title ?? "Ship it?", body: "", urgency: 1, createdAt: `2026-10-28T12:0${rev}:00Z`,
        payload: over.typed ? { sitrep: { version: 1, record: {} } } : { replies: replies.map((text) => ({ text })) } },
      response: over.answered ? { responseId: `r-${cardId}-${rev}`, cardId, revision: rev, issuanceId, kind: "answer", choiceId: "yes", createdAt: "2026-10-28T13:00:00Z", sequence: 1 } as FeedResponse : null,
      acknowledgement: null, outcome: null,
    },
    view: { sourceId: source.sourceId, cardId, revision: rev, issuanceId },
  };
}

test("revisions that only add agent replies share one lineage, and the answer is found along it", () => {
  const first = revision("ask", 1, [], { answered: true });
  const replied = revision("ask", 2, ["On it"]);
  const index = lineageIndex([replied, first]);
  expect(index.revisionsOf(replied).map((entry) => entry.state.card.revision)).toEqual([1, 2]);
  expect(index.replyChain(replied)).toEqual([first, replied]);
  expect(index.lineageKey(replied)).toBe(entryKey(first));
  expect(index.answeredIn(replied)).toBe(first);
});

test("a revision that changes the card starts a new lineage", () => {
  const first = revision("ask", 1, []);
  const changed = revision("ask", 2, [], { title: "Ship it today?" });
  const index = lineageIndex([first, changed]);
  expect(index.lineageKey(changed)).toBe(entryKey(changed));
  expect(index.answeredIn(changed)).toBeUndefined();
});

test("stored earlier revisions count, and a typed card is its own chain", () => {
  const latest = { ...revision("ask", 3, ["a", "b"]), earlierRevisions: [revision("ask", 2, ["a"]).state.card] };
  const index = lineageIndex([latest]);
  expect(index.revisionsOf(latest).map((entry) => entry.state.card.revision)).toEqual([2, 3]);
  expect(index.replyChain(latest).map((entry) => entry.state.card.revision)).toEqual([2, 3]);
  const typed = revision("typed", 1, [], { typed: true });
  expect(lineageIndex([typed]).replyChain(typed)).toEqual([typed]);
  expect(lineageIndex([typed]).answeredIn(typed)).toBeUndefined();
});

test("an entry outside the index is resolved against the indexed revisions", () => {
  const first = revision("ask", 1, []);
  const outside = revision("ask", 2, ["later"]);
  expect(lineageIndex([first]).lineageKey(outside)).toBe(entryKey(first));
});

test("an edited card splits its lineage, and the latest still carries the commented earlier revision", () => {
  const commented: HomeFeedEntry = { ...revision("ask", 1, []), currentIssuance: false,
    responses: [{ responseId: "c1", cardId: "ask", revision: 1, issuanceId: "issuance-ask-1", kind: "message", text: "Is Friday too late?", createdAt: "2026-10-28T12:01:30Z", sequence: 1 } as FeedResponse] };
  const edited: HomeFeedEntry = { ...revision("ask", 2, ["Friday is fine."], { title: "Ship it Friday?" }), currentIssuance: true };
  const index = lineageIndex([edited, commented]);
  expect(index.lineageKey(edited)).not.toBe(index.lineageKey(commented));
  expect(index.revisionsOf(edited)).toEqual([commented, edited]);
});

test("replies that turn a post with replies into a thread keep one lineage", () => {
  const post = revision("ask", 1, ["One"]);
  post.state.card.payload = { ...post.state.card.payload, render: "post" };
  const thread = revision("ask", 2, ["One", "Two"]);
  thread.state.card.payload = { ...thread.state.card.payload, render: "thread" };
  const index = lineageIndex([post, thread]);
  expect(index.lineageKey(thread)).toBe(entryKey(post));
  expect(index.replyChain(thread)).toEqual([post, thread]);
});
