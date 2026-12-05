import { describe, expect, test } from "bun:test";
import type { FeedCard } from "@tinycloud/sdk-services/feed";
import { batchApprovalOf, choiceEdit, draftOf, EDIT_TEXT_MAX, editRefusal } from "./cardLifecycle";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const draft = { kind: "post", title: "Router update", markdown: "Shipped **sync** today.", maxLength: 280 };
function card(payload: Record<string, unknown>, choices: FeedCard["choices"] = [{ id: "approve", label: "Approve" }, { id: "edit", label: "Edit", edit: {} } as never, { id: "skip", label: "Skip" }]): FeedCard {
  return { cardId: "c", revision: 1, issuanceId: "i", kind: "decision", needsResponse: true, title: "Post this?", body: "", urgency: 1, createdAt: "2026-12-03T10:00:00Z", choices, payload };
}

describe("payload.draft", () => {
  test("reads a well-formed draft", () => {
    expect(draftOf(card({ draft }))).toEqual(draft as never);
    expect(draftOf(card({ draft: { kind: "email", markdown: "Hi" } }))).toEqual({ kind: "email", markdown: "Hi", maxLength: EDIT_TEXT_MAX });
    expect(draftOf(card({}))).toBeUndefined();
  });

  test("ignores a malformed draft", () => {
    for (const bad of [
      { kind: "tweet", markdown: "x" }, { kind: "post", markdown: "" }, { kind: "post", markdown: "   " }, { kind: "post" },
      { kind: "post", markdown: "x".repeat(EDIT_TEXT_MAX + 1) }, { kind: "post", markdown: "toolong", maxLength: 3 },
      { kind: "post", markdown: "x", maxLength: 0 }, { kind: "post", markdown: "x", title: "t".repeat(201) }, "post",
    ]) expect(draftOf(card({ draft: bad }))).toBeUndefined();
  });

  test("Edit starts from the draft and keeps to its limit, unless the choice says otherwise", () => {
    expect(choiceEdit(card({ draft }), "edit")).toEqual({ prefill: draft.markdown, maxLength: 280 });
    expect(choiceEdit(card({ draft }, [{ id: "edit", label: "Edit", edit: { prefill: "Own", maxLength: 50 } } as never]), "edit")).toEqual({ prefill: "Own", maxLength: 50 });
    expect(choiceEdit(card({ draft, edit: { choiceId: "edit" } }, [{ id: "approve", label: "Approve" }, { id: "edit", label: "Edit" }]), "edit")).toEqual({ prefill: draft.markdown, maxLength: 280 });
    expect(editRefusal(card({ draft }), { choiceId: "edit", text: "y".repeat(281) })).toBeDefined();
    expect(editRefusal(card({ draft }), { choiceId: "edit", text: "y".repeat(280) })).toBeUndefined();
  });

  test("a card with a draft is never batch-approved", () => {
    const batch = { type: "review", priority: 3, batch: { eligible: true, choiceId: "approve" } };
    expect(batchApprovalOf(card(batch), NOW)).toBeDefined();
    expect(batchApprovalOf(card({ ...batch, draft }), NOW)).toBeUndefined();
  });

  test("a card with any draft key, even a malformed one, is never batch-approved", () => {
    const batch = { type: "review", priority: 3, batch: { eligible: true, choiceId: "approve" } };
    for (const bad of [{ kind: "tweet", markdown: "x" }, { kind: "post", markdown: "" }, { kind: "post", markdown: "x", maxLength: 0 }, "post", null, 0, false, []]) {
      expect(batchApprovalOf(card({ ...batch, draft: bad }), NOW)).toBeUndefined();
    }
  });
});
