import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { feedCardSchema, type FeedCard, type FeedSource } from "@tinycloud/sdk-services/feed";
import { CARD_MD_DEFAULT, CARD_MD_DEFAULT_VERSION, CARD_MD_EXAMPLES } from "./cardMdDefault";
import { cardUnshown } from "./unshownCard";
import { briefOf } from "./brief";
import { isReplyOnlyRevision, storedRevisionEntry } from "./replyOnlyRevision";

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

test("the decision has a brief with the five sections in Pyramid order, and the page has the image and questions the Feed needs", () => {
  const decision = blocks.find((card) => card.kind === "decision")!;
  const brief = briefOf(decision.payload as Record<string, unknown>);
  const ordered = ["Recommendation", "Why now", "The options", "If you don't answer", "Background & details"];
  const positions = ordered.map((section) => brief?.markdown?.indexOf(`## ${section}\n`) ?? -1);
  for (const pos of positions) expect(pos).toBeGreaterThanOrEqual(0);
  for (let i = 1; i < positions.length; i++) expect(positions[i]!).toBeGreaterThan(positions[i - 1]!);
  const page = (blocks.find((card) => card.kind === "page")!.payload as { page: { image: unknown; questions: unknown } }).page;
  expect(typeof page.image).toBe("string");
  expect(Array.isArray(page.questions)).toBe(true);
});

test("the default text follows the public text rules", () => {
  expect(CARD_MD_DEFAULT).not.toMatch(/\byet\b/i);
  expect(CARD_MD_DEFAULT).not.toMatch(/encrypt|secure|security|ready|readiness/i);
  expect(CARD_MD_DEFAULT).not.toMatch(/\b(Sam|Naomi|Holden|Monica|Alex|Bobbie|Clarissa|Hunter|Amos|Fable|Astra)\b/);
});

test("CARD_MD_DEFAULT_VERSION matches the SHA-256 prefix and covers Pyramid titles, same-day update expiry, inline replies, and direct OpenKey approvals", () => {
  const hash = createHash("sha256").update(CARD_MD_DEFAULT, "utf8").digest("hex").slice(0, 12);
  expect(CARD_MD_DEFAULT_VERSION).toBe(hash);
  expect(CARD_MD_DEFAULT_VERSION).toBe("b16bec4f091f");

  // Pyramid Principle: point -> supporting facts -> unfolding detail -> decision
  expect(CARD_MD_DEFAULT).toContain("Follow the Pyramid Principle on every card");
  expect(CARD_MD_DEFAULT).toContain("Plain words first, takeaway at the top");
  expect(CARD_MD_DEFAULT).toContain("Every card stands alone");
  for (const card of blocks) {
    const title = String(card.title ?? "");
    const summary = String((card.payload as { summary?: unknown }).summary ?? "");
    expect(title).not.toMatch(/\bTC-\d+\b|#\d+|\b[0-9a-f]{7,40}\b/i);
    expect(summary).not.toMatch(/\bTC-\d+\b|#\d+|\b[0-9a-f]{7,40}\b/i);
  }

  // TC-4741: Same-day expiry on transient kind: "update" cards
  expect(CARD_MD_DEFAULT).toContain("Transient `kind: \"update\"` status or wait cards must expire the same day");
  for (const card of blocks.filter((item) => item.kind === "update")) {
    const createdMs = Date.parse(String(card.createdAt));
    const expiresAt = (card.payload as { expiresAt?: unknown }).expiresAt;
    expect(typeof expiresAt).toBe("string");
    const expiresMs = Date.parse(String(expiresAt));
    expect(expiresMs - createdMs).toBeGreaterThan(0);
    expect(expiresMs - createdMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
  }

  // TC-4691: payload.replies, 2,500-char limit, links allowed, render compatibility, never silent edit
  expect(CARD_MD_DEFAULT).toContain("## Replying to comments");
  expect(CARD_MD_DEFAULT).toContain("payload.replies");
  expect(CARD_MD_DEFAULT).toContain("exact `responseId` (never prefixed)");
  expect(CARD_MD_DEFAULT).toContain("Keep every earlier reply unchanged and in order");
  expect(CARD_MD_DEFAULT).toContain("2,500 characters. Links are allowed");
  expect(CARD_MD_DEFAULT).toContain("`**bold**`, headings, and other markdown show as typed");
  expect(CARD_MD_DEFAULT).toContain("\"revisedCard\": true");
  expect(CARD_MD_DEFAULT).toContain("Keep `payload.render` unchanged when adding replies");
  expect(CARD_MD_DEFAULT).toContain("`render: \"thread\"` stays accepted");

  // TC-4689: Direct OpenKey approval links on typed approval cards
  expect(CARD_MD_DEFAULT).toContain("approvalType: \"openkey\"");
  expect(CARD_MD_DEFAULT).toContain("Approval (OpenKey)");
});

test("a revision 2 reply on the update example passes schema/unshown checks and keeps lineage for both unchanged render and thread compatibility", () => {
  const update = blocks.find((card) => card.cardId === "weight-2026-11-03") as unknown as FeedCard;
  const source = { sourceId: "agent", agentDid: "did:key:agent", label: "Agent" } as FeedSource;
  for (const render of ["post", "thread"] as const) {
    const reply = {
      ...update,
      revision: 2,
      issuanceId: `weight-2026-11-03-r2-${render}`,
      payload: {
        ...(update.payload as Record<string, unknown>),
        render,
        replies: [
          {
            text: "Before breakfast, like every weigh-in this month.",
            at: "2026-11-03T08:05:00Z",
            replyTo: "5b1d3c8e-2f4a-4e7b-9c61-0d8a7f3e2b94",
          },
        ],
      },
    };
    const parsed = feedCardSchema.parse(reply);
    expect(parsed as unknown).toEqual(reply);
    expect(cardUnshown(parsed as FeedCard)).toEqual([]);
    expect(isReplyOnlyRevision(storedRevisionEntry(source, update), storedRevisionEntry(source, parsed as FeedCard))).toBe(true);
  }
});
