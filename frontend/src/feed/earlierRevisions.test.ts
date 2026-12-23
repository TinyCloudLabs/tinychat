import { expect, test } from "bun:test";
import type { FeedCard, FeedSource } from "@tinycloud/sdk-services/feed";
import { plainConversation } from "./CardConversation";
import { keptEarlierRevisions } from "./earlierRevisions";
import { lineageIndex } from "./feedLineage";
import type { HomeFeedEntry } from "./feedStoreTypes";
import { namedCard } from "./RulesPanel";
import { autoApprovalMatched } from "./ruleSuggest";

const source = { sourceId: "board", agentDid: "did:key:board", label: "Board" } as unknown as FeedSource;
const typed = (revision: number, extra: Record<string, unknown> = {}): FeedCard => ({ cardId: "c", revision, issuanceId: `i${revision}`, kind: "decision", needsResponse: true, title: "T", body: "", urgency: 1, createdAt: `2026-12-0${revision}T00:00:00.000Z`,
  choices: [{ id: "yes", label: "Yes" }], payload: { type: "do", project: "p", priority: 3, outward: false, destructive: false, sitrep: { version: 1, record: { kind: "ask", id: "a", rev: revision } }, ...extra } } as FeedCard);
const plain = (revision: number, replies: string[] = []): FeedCard => ({ cardId: "c", revision, issuanceId: `i${revision}`, kind: "decision", needsResponse: true, title: "T", body: "", urgency: 1, createdAt: `2026-12-0${revision}T00:00:00.000Z`,
  choices: [{ id: "yes", label: "Yes" }], payload: { type: "do", project: "p", priority: 3, outward: false, destructive: false, ...(replies.length ? { render: "thread", replies: replies.map((text) => ({ text })) } : {}) } } as FeedCard);
const entryOf = (card: FeedCard, earlierRevisions: FeedCard[]): HomeFeedEntry => ({ source, state: { card, response: null, acknowledgement: null, outcome: null },
  view: { sourceId: "board", cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId }, responses: [], earlierRevisions });

test("a plain card keeps every earlier revision, typed ones included", () => {
  const earlier = [plain(1), typed(2), plain(3, ["hi"])];
  expect(keptEarlierRevisions(plain(4, ["hi"]), earlier)).toEqual(earlier);
});

test("a typed card drops its typed, reply-less revisions and keeps plain ones and typed ones with replies", () => {
  const withReplies = typed(3, { replies: [{ text: "agent reply" }] });
  expect(keptEarlierRevisions(typed(5), [plain(1), typed(2), withReplies, typed(4, { replies: [] })]).map((card) => card.revision)).toEqual([1, 3]);
  expect(keptEarlierRevisions(typed(5, { sitrep: undefined, sitrepThread: { parent: {} } }), [typed(1)])).toEqual([]);
});

test("every reader sees the same thing for a typed card with or without the dropped revisions", () => {
  const all = [plain(1, ["first"]), typed(2), typed(3, { replies: [{ text: "first" }, { text: "second", at: "2026-12-03T05:00:00.000Z" }] }), typed(4)];
  const full = entryOf(typed(5), all);
  const slim = entryOf(typed(5), keptEarlierRevisions(full.state.card, all));
  expect(slim.earlierRevisions!.length).toBeLessThan(all.length);
  const a = lineageIndex([full]); const b = lineageIndex([slim]);
  expect(b.replyChain(slim).length).toBe(a.replyChain(full).length);
  expect(b.answeredIn(slim)).toEqual(a.answeredIn(full));
  const others = (index: ReturnType<typeof lineageIndex>, entry: HomeFeedEntry) => index.revisionsOf(entry).filter((candidate) => candidate !== entry);
  expect(plainConversation(slim, others(b, slim))).toEqual(plainConversation(full, others(a, full)));
  // An auto-approval naming a dropped typed revision: not matched either way (a typed card is never answered by rule).
  const claim = { ...plain(6), kind: "update", needsResponse: false, createdAt: "2026-12-09T00:00:00.000Z", payload: { autoApproval: { ruleId: "r", choiceId: "yes", cardId: "c", revision: 2, issuanceId: "i2" } } } as FeedCard;
  const views = [{ sourceId: "board", status: "active", rule: { id: "r", condition: { type: "do", project: "p" }, action: { choiceId: "yes", choiceLabel: "Yes" }, createdAt: "2026-12-01T00:00:00.000Z", expiresAt: null, state: "active" } }] as never;
  expect(namedCard(claim, "board", [full])?.revision).toBe(2);
  expect(namedCard(claim, "board", [slim])).toBeNull();
  expect(autoApprovalMatched(claim, "board", views, namedCard(claim, "board", [slim]))).toBe(autoApprovalMatched(claim, "board", views, namedCard(claim, "board", [full])));
  expect(autoApprovalMatched(claim, "board", views, namedCard(claim, "board", [full]))).toBe(false);
  // Control: the same claim naming a plain revision 2 is matched, so the "false" above is the typed floor.
  const plainNamed = entryOf(typed(5), [plain(1), plain(2)]);
  expect(autoApprovalMatched(claim, "board", views, namedCard(claim, "board", [plainNamed]))).toBe(true);
});
