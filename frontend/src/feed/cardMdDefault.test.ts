import { expect, test } from "bun:test";
import { feedCardSchema, type FeedCard } from "@tinycloud/sdk-services/feed";
import { CARD_MD_DEFAULT, CARD_MD_EXAMPLES } from "./cardMdDefault";
import { cardUnshown } from "./unshownCard";
import { briefOf } from "./brief";
import { plainConversation } from "./CardConversation";
import type { HomeFeedEntry } from "./feedStoreTypes";

/** The JSON blocks exactly as an agent reads them in the default text. */
const blocks = [...CARD_MD_DEFAULT.matchAll(/```json\n([\s\S]*?)\n```/g)].map((match) => JSON.parse(match[1]!) as Record<string, unknown>);

test("the default text carries one known-good card per kind: decision, update, link update and page", () => {
  expect(blocks).toEqual(CARD_MD_EXAMPLES.map(({ card }) => card as unknown as Record<string, unknown>));
  expect(blocks.map((card) => [card.kind, (card.payload as { render: string }).render])).toEqual([
    ["decision", "post"], ["update", "post"], ["update", "link"], ["page", "post"],
  ]);
});

for (const card of blocks) {
  test(`${card.cardId}: passes the publish check with nothing dropped, and the Feed draws every field`, () => {
    const parsed = feedCardSchema.parse(card);
    // feed publish keeps only what the schema knows: a dropped key would make the example lie.
    expect(parsed as unknown).toEqual(card);
    expect(cardUnshown(parsed as FeedCard)).toEqual([]);
    const payload = card.payload as { priority: number; summary?: string; agent?: unknown };
    expect(card.urgency).toBe(5 - payload.priority);
    expect(payload.summary && payload.agent).toBeTruthy();
  });
}

test("the decision has a brief with the five sections, and the page has the image and questions the Feed needs", () => {
  const decision = blocks.find((card) => card.kind === "decision")!;
  const brief = briefOf(decision.payload as Record<string, unknown>);
  for (const section of ["Background", "Why now", "If you don't answer", "The options", "Recommendation"]) expect(brief?.markdown).toContain(`## ${section}\n`);
  const page = (blocks.find((card) => card.kind === "page")!.payload as { page: { image: unknown; questions: unknown } }).page;
  expect(typeof page.image).toBe("string");
  expect(Array.isArray(page.questions)).toBe(true);
});

test("the default text follows the public text rules", () => {
  expect(CARD_MD_DEFAULT).not.toMatch(/\byet\b/i);
  expect(CARD_MD_DEFAULT).not.toMatch(/encrypt|secure|security|ready|readiness/i);
  expect(CARD_MD_DEFAULT).not.toMatch(/\b(Sam|Naomi|Holden|Monica|Alex|Bobbie|Clarissa|Hunter|Amos|Fable|Astra)\b/);
});

test("the replies the default text describes are the ones the Feed draws: by position, each quoting its comment", () => {
  for (const words of ["`payload.replies`", '`{"text", "at", "replyTo"}`', "`responseId`", "`revision` one higher", "add the new one at the end", "`\"render\": \"thread\"`", "`post` card"]) expect(CARD_MD_DEFAULT).toContain(words);
  const revision = (number: number, replies: unknown[]) => ({
    source: { label: "Helper" },
    state: { card: { revision: number, createdAt: `2026-11-01T1${number}:00:00Z`, payload: { replies } } },
    responses: number === 1 ? [{ responseId: "r1", kind: "message", text: "Is the hall booked?", createdAt: "2026-11-01T10:30:00Z" }] : [],
  }) as unknown as HomeFeedEntry;
  const first = { text: "Booked for Saturday.", replyTo: "r1" };
  const second = { text: "The deposit is paid: https://example.org/receipt", at: "2026-11-01T12:30:00Z" };
  const drawn = (entries: HomeFeedEntry[]) => plainConversation(entries.at(-1)!, entries.slice(0, -1)).map(({ key, text, at, replyTo }) => ({ key, text, at, replyTo }));

  // Kept in order with the new one at the end: both show, the first quoting the comment, each at its own time.
  expect(drawn([revision(1, [first]), revision(2, [first, second])])).toEqual([
    { key: "me:r1", text: "Is the hall booked?", at: "2026-11-01T10:30:00Z", replyTo: undefined },
    { key: "agent:0", text: "Booked for Saturday.", at: "2026-11-01T11:00:00Z", replyTo: "me:r1" },
    { key: "agent:1", text: second.text, at: "2026-11-01T12:30:00Z", replyTo: undefined },
  ]);
  // A revision that leaves the earlier reply out hides the new one, as the text warns.
  expect(drawn([revision(1, [first]), revision(2, [second])]).map(({ key }) => key)).toEqual(["me:r1", "agent:0"]);
});
