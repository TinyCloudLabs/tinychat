import { describe, expect, test } from "bun:test";
import type { FeedCard } from "@tinycloud/sdk-services/feed";
import { batchApprovalOf, choiceEdit, EDIT_TEXT_MAX, editedTextProblem, editRefusal, lifecycleOver, reportedAnswerLine, reportedAnswerOf, resolutionOf, waitingOnOf } from "./cardLifecycle";
import { cardStatus } from "./cardStatus";
import type { HomeFeedEntry } from "./feedStoreTypes";

const NOW = Date.parse("2026-12-03T12:00:00Z");

function card(payload: Record<string, unknown> = {}, over: Partial<FeedCard> = {}): FeedCard {
  return {
    cardId: "card-1", revision: 1, issuanceId: "issuance-1", kind: "decision", needsResponse: true,
    title: "Merge the docs fix?", body: "Small docs change.", urgency: 1, createdAt: "2026-12-03T10:00:00Z",
    choices: [{ id: "approve", label: "Approve" }, { id: "hold", label: "Hold" }],
    payload: { type: "review", priority: 3, batch: { eligible: true, choiceId: "approve" }, ...payload }, ...over,
  };
}

describe("waitingOn", () => {
  test("accepts only a GitHub pull request URL and labels it owner/repo#n", () => {
    expect(waitingOnOf(card({ waitingOn: { kind: "github_pr", url: "https://github.com/TinyCloudLabs/js-sdk/pull/1243" } }))).toEqual({
      kind: "github_pr", url: "https://github.com/TinyCloudLabs/js-sdk/pull/1243", label: "TinyCloudLabs/js-sdk#1243", resolveOn: ["merged", "closed"],
    });
    expect(waitingOnOf(card({ waitingOn: { kind: "github_pr", url: "https://github.com/a/b/pull/7", resolveOn: ["merged", "bogus"] } }))?.resolveOn).toEqual(["merged"]);
    for (const url of [
      "http://github.com/a/b/pull/1", "https://github.com.evil.example/a/b/pull/1", "https://github.com/a/b/pull/1/files",
      "https://github.com/a/b/pull/1?x=1", "https://github.com/a/b/issues/1", "https://github.com/a/b/pull/0", "javascript:alert(1)",
    ]) expect(waitingOnOf(card({ waitingOn: { kind: "github_pr", url } }))).toBeUndefined();
    expect(waitingOnOf(card({ waitingOn: { kind: "jira", url: "https://github.com/a/b/pull/1" } }))).toBeUndefined();
  });
});

describe("resolution", () => {
  test("reads state, a trimmed reason and a safe url; anything else is ignored", () => {
    expect(resolutionOf(card({ resolution: { state: "resolved", reason: "  Merged   as #1243 ", url: "https://github.com/a/b/pull/1243", at: "2026-12-03T11:00:00Z" } }))).toEqual({
      state: "resolved", reason: "Merged as #1243", url: "https://github.com/a/b/pull/1243", at: "2026-12-03T11:00:00Z",
    });
    expect(resolutionOf(card({ resolution: { state: "done", reason: "x" } }))).toBeUndefined();
    expect(resolutionOf(card({ resolution: { state: "superseded" } }))?.reason).toBe("Superseded");
    expect(resolutionOf(card({ resolution: { state: "resolved", reason: "r", url: "javascript:alert(1)" } }))?.url).toBeUndefined();
    expect(resolutionOf(card({ resolution: { state: "resolved", reason: "r", url: "https://example.com/cb?token=abcdefgh123" } }))?.url).toBeUndefined();
    expect(resolutionOf(card({ resolution: { state: "resolved", reason: "y".repeat(400) } }))?.reason.length).toBe(280);
  });

  test("a card is over when resolved, superseded, or past payload.expiresAt", () => {
    expect(lifecycleOver(card(), NOW)).toBeUndefined();
    expect(lifecycleOver(card({ expiresAt: "2026-12-03T11:59:59Z" }), NOW)).toBe("expired");
    expect(lifecycleOver(card({ expiresAt: "2026-12-04T00:00:00Z" }), NOW)).toBeUndefined();
    expect(lifecycleOver(card({ resolution: { state: "superseded", reason: "Replaced by a newer card" } }), NOW)).toBe("superseded");
  });

  test("the card's status word follows the resolution", () => {
    const entry = (payload: Record<string, unknown>): HomeFeedEntry => ({
      source: { sourceId: "a", agentDid: "did:key:a", label: "Avery", output: { spaceId: "s", database: "o" }, responses: { spaceId: "s", database: "r" } },
      state: { card: card(payload), response: null, acknowledgement: null, outcome: null },
      view: { sourceId: "a", cardId: "card-1", revision: 1, issuanceId: "issuance-1" },
    } as HomeFeedEntry);
    expect(cardStatus(entry({}), undefined, NOW, "Avery")).toBe("Needs you");
    expect(cardStatus(entry({ resolution: { state: "resolved", reason: "Merged" } }), undefined, NOW, "Avery")).toBe("Resolved");
    expect(cardStatus(entry({ resolution: { state: "superseded", reason: "Newer card" } }), undefined, NOW, "Avery")).toBe("Superseded");
    expect(cardStatus(entry({ resolution: { state: "expired", reason: "Window passed" } }), undefined, NOW, "Avery")).toBe("Expired");
  });
});

describe("an answer its agent says was given elsewhere", () => {
  const closed = (reportedAnswer: unknown, over: Partial<FeedCard> = {}, resolution: Record<string, unknown> = {}) =>
    card({ resolution: { state: "resolved", reason: "r", reportedAnswer, ...resolution } }, { needsResponse: false, ...over });

  test("reads one of the card's own choices, or words, and names who says so", () => {
    expect(reportedAnswerOf(closed({ where: "Day Planner", choiceId: "hold" }))).toEqual({ where: "Day Planner", choice: "Hold" });
    expect(reportedAnswerOf(closed({ where: "Day Planner", text: "Wait a week" }))).toEqual({ where: "Day Planner", text: "Wait a week" });
    expect(reportedAnswerLine({ where: "Day Planner", choice: "Hold" }, "Avery")).toBe("Avery says you chose “Hold” in “Day Planner”.");
    expect(reportedAnswerLine({ where: "Day Planner", text: "Wait a week" }, "Avery")).toBe("Avery says you answered “Wait a week” in “Day Planner”.");
  });

  test("anything it can't read whole, or on a card that can't carry it, is only a resolution", () => {
    for (const reported of [
      undefined, null, "Hold", [], {}, { where: "Day Planner" }, { choiceId: "hold" }, { where: "", choiceId: "hold" }, { where: 7, choiceId: "hold" },
      { where: "Day Planner", choiceId: "gone" }, { where: "Day Planner", choiceId: 1 }, { where: "Day Planner", text: " " }, { where: "Day Planner", text: {} },
      { where: "Day Planner", choiceId: "hold", text: "both" }, { where: "\u200b\u3164", choiceId: "hold" }, { where: "Day Planner", text: "\u2800\u2060" },
    ]) {
      expect(reportedAnswerOf(closed(reported))).toBeUndefined();
      expect(resolutionOf(closed(reported))?.state).toBe("resolved");
    }
    const good = { where: "Day Planner", choiceId: "hold" };
    expect(reportedAnswerOf(closed(good, { needsResponse: true }))).toBeUndefined();
    expect(reportedAnswerOf(closed(good, { kind: "update" }))).toBeUndefined();
    expect(reportedAnswerOf(closed(good, {}, { state: "superseded" }))).toBeUndefined();
    for (const key of ["sitrep", "sitrepThread", "page"]) expect(reportedAnswerOf({ ...closed(good), payload: { ...closed(good).payload, [key]: { version: 1 } } })).toBeUndefined();
  });

  test("no quotation mark inside its words can close the quotation around them", () => {
    for (const mark of ["”", "“", "\"", "''", "«", "»", "„", "‟", "＂", "″", "❞", "``", "”\u200b”"]) {
      expect(reportedAnswerOf(closed({ where: `a${mark}b`, text: `c${mark}d` }))).toEqual({ where: "a'b", text: "c'd" });
      expect(reportedAnswerOf(closed({ where: "Day Planner", choiceId: "x" }, { choices: [{ id: "x", label: `e${mark}f` }] }))).toEqual({ where: "Day Planner", choice: "e'f" });
    }
  });

  test("its words are one short line without hidden or direction-changing characters", () => {
    const reported = reportedAnswerOf(closed({ where: `Day\u202E Planner\n${"x".repeat(200)}`, text: `yes\u200b\n\n${"y".repeat(400)}` }));
    if (!reported || !("text" in reported)) throw new Error("Expected reported words");
    expect(reported.where).toMatch(/^Day Planner x+…$/);
    expect(reported.where).toHaveLength(40);
    expect(reported.text).toMatch(/^yes y+…$/);
    expect(reported.text).toHaveLength(280);
  });
});

describe("editable choices", () => {
  const editable = (edit: unknown, payload: Record<string, unknown> = {}) => card(payload, { choices: [{ id: "post", label: "Post it" }, { id: "edit", label: "Request edits", ...(edit === undefined ? {} : { edit }) } as never] });

  test("reads choices[].edit, else payload.edit naming the choice; choices[].edit wins", () => {
    expect(choiceEdit(editable({ prefill: "Draft", maxLength: 280, placeholder: "Your post" }), "edit")).toEqual({ prefill: "Draft", maxLength: 280, placeholder: "Your post" });
    expect(choiceEdit(editable({}), "edit")).toEqual({ prefill: "", maxLength: EDIT_TEXT_MAX });
    expect(choiceEdit(editable(undefined, { edit: { choiceId: "edit", prefill: "From payload", maxLength: 50 } }), "edit")).toEqual({ prefill: "From payload", maxLength: 50 });
    expect(choiceEdit(editable(undefined, { edit: { choiceId: "post" } }), "edit")).toBeUndefined();
    expect(choiceEdit(editable({ maxLength: 10 }, { edit: { choiceId: "edit", maxLength: 99 } }), "edit")?.maxLength).toBe(10);
    expect(choiceEdit(editable(undefined), "post")).toBeUndefined();
  });

  test("malformed edit settings are null: never answerable with words", () => {
    for (const edit of [{ maxLength: 0 }, { maxLength: EDIT_TEXT_MAX + 1 }, { maxLength: 2.5 }, { prefill: "too long", maxLength: 3 }, { prefill: 5 }, { placeholder: "p".repeat(201) }, "yes"]) {
      expect(choiceEdit(editable(edit), "edit")).toBeNull();
    }
  });

  test("the limit holds in the text box and in the store", () => {
    const edit = choiceEdit(editable({ maxLength: 5 }), "edit")!;
    expect(editedTextProblem("", edit)).toBe("Write your edits first.");
    expect(editedTextProblem("   ", edit)).toBe("Write your edits first.");
    expect(editedTextProblem("12345", edit)).toBeUndefined();
    expect(editedTextProblem("123456", edit)).toBe("Shorten this by 1 characters to send it.");
    expect(editRefusal(editable({ maxLength: 5 }), { choiceId: "edit", text: "123456" })).toBeDefined();
    expect(editRefusal(editable({ maxLength: 5 }), { choiceId: "edit", text: "12345" })).toBeUndefined();
    expect(editRefusal(editable({ maxLength: 0 }), { choiceId: "edit", text: "x" })).toBeDefined();
    // Words with a choice that is not editable keep their earlier behavior.
    expect(editRefusal(editable({ maxLength: 5 }), { choiceId: "post", text: "a long answer in words" })).toBeUndefined();
    expect(editRefusal(editable({ maxLength: 5 }), { text: "own answer" })).toBeUndefined();
  });
});

describe("Approve several: the risk rule", () => {
  test("an opted-in, low-risk, untyped card is eligible with its approve choice", () => {
    expect(batchApprovalOf(card(), NOW)).toEqual({ choiceId: "approve", label: "Approve" });
    for (const type of ["do", "review", "direction", "answer"]) expect(batchApprovalOf(card({ type }), NOW)).toBeDefined();
    for (const priority of [2, 5]) expect(batchApprovalOf(card({ priority }), NOW)).toBeDefined();
  });

  test("the card's opt-in is necessary", () => {
    expect(batchApprovalOf(card({ batch: undefined }), NOW)).toBeUndefined();
    expect(batchApprovalOf(card({ batch: { eligible: "true", choiceId: "approve" } }), NOW)).toBeUndefined();
    expect(batchApprovalOf(card({ batch: { eligible: true } }), NOW)).toBeUndefined();
    expect(batchApprovalOf(card({ batch: { eligible: true, choiceId: "missing" } }), NOW)).toBeUndefined();
  });

  test("and never sufficient: high-risk types, P0/P1, urgent, editable, typed, over or answered-only cards need their own tap", () => {
    for (const type of ["spend", "access", "send", "publish", "ship", "rule", "news", "alert", undefined, "Review"]) {
      expect(batchApprovalOf(card({ type }), NOW)).toBeUndefined();
    }
    for (const priority of [0, 1, undefined, 6, 2.5, "3"]) expect(batchApprovalOf(card({ priority }), NOW)).toBeUndefined();
    for (const urgency of [2, 3, Number.NaN]) expect(batchApprovalOf(card({}, { urgency }), NOW)).toBeUndefined();
    expect(batchApprovalOf(card({}, { choices: [{ id: "approve", label: "Approve", edit: {} } as never, { id: "hold", label: "Hold" }] }), NOW)).toBeUndefined();
    expect(batchApprovalOf(card({ edit: { choiceId: "approve" } }), NOW)).toBeUndefined();
    expect(batchApprovalOf(card({ sitrep: { version: 1 } }), NOW)).toBeUndefined();
    expect(batchApprovalOf(card({ expiresAt: "2026-12-03T11:00:00Z" }), NOW)).toBeUndefined();
    expect(batchApprovalOf(card({ resolution: { state: "resolved", reason: "Merged" } }), NOW)).toBeUndefined();
    expect(batchApprovalOf(card({}, { needsResponse: false }), NOW)).toBeUndefined();
    expect(batchApprovalOf(card({}, { choices: [] }), NOW)).toBeUndefined();
  });

  test("urgency must be an integer from 0 to the batch maximum", () => {
    for (const urgency of [0, 1]) expect(batchApprovalOf(card({}, { urgency }), NOW)).toBeDefined();
    for (const urgency of [-9, -1, 0.5, 1.5, -0.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "1" as never]) {
      expect(batchApprovalOf(card({}, { urgency }), NOW)).toBeUndefined();
    }
  });
});
