/**
 * An expired ask or task can still be answered late: its agent may no longer be waiting, but Home sends the answer and
 * says so. A card closed any other way (answered, stale, superseded) still refuses new messages, and an approval past
 * its expiry still refuses its code.
 */
import { expect, test } from "bun:test";
import { compactStamp, emptySitrepOwnerData, projectSitrepCard, threadClosed, validateRecord, validateSitrepAction } from "../src/feed/sitrep";
import type { BoardRecord, Kind } from "../src/feed/sitrep";

const T0 = "2026-11-12T09:00:00.000Z", T1 = "2026-11-13T09:00:00.000Z", NOW = "2026-11-13T10:00:00.000Z";
const context = {
  background: "This synthetic record exists only in a disposable local Home and board fixture.",
  whyNow: "The fixture needs an open card to answer.",
  ifNoAnswer: "Nothing happens outside this fixture.", known: [], related: [],
};

function record(kind: Kind, patch: Record<string, unknown> = {}): BoardRecord {
  const common = { kind, id: `${kind}-1`, from: "SyntheticOfficer", owner: "SyntheticOwner", title: `Synthetic ${kind}`, body: "Synthetic card body.", createdAt: T0, updatedAt: T0, links: [], urgency: 2, importance: 2 };
  const shapes: Partial<Record<Kind, Record<string, unknown>>> = {
    ask: { status: "open", askedAt: T0, context, options: [{ id: "yes", label: "Proceed" }, { id: "no", label: "Wait" }] },
    task: { status: "todo", context, steps: [{ id: "one", text: "First check" }] },
    approval: { status: "open", approvalType: "openkey", codeExpected: true, url: "https://openkey.so/delegate", issuedAt: T0, context },
  };
  const checked = validateRecord(kind, { ...common, ...shapes[kind], ...patch });
  if (!checked.ok) throw new Error(`Invalid synthetic ${kind}: ${checked.errors.join("; ")}`);
  return checked.value;
}

const reply = (at: string, extra: Record<string, unknown> = {}) => ({ askId: "ask-1", action: "answer", choice: "yes", text: "", at, ...extra });
const note = (kind: Kind, id: string) => ({ side: "sam", kind, id, at: T1, text: "Still useful?", messageId: `${compactStamp(T1)}-0123456789abcdef0123456789abcdef` });

test("an ask past its expiry, or marked expired on the board, still takes an answer", () => {
  const pastExpiry = record("ask", { expiresAt: T1 });
  expect(validateSitrepAction(pastExpiry, "sitrep.answer", reply(NOW), NOW).type).toBe("sitrep.answer");
  const boardExpired = record("ask", { status: "expired", expiredAt: T1 });
  expect(validateSitrepAction(boardExpired, "sitrep.answer", reply(NOW), NOW).type).toBe("sitrep.answer");
  // An unknown option is still refused, expired or not.
  expect(() => validateSitrepAction(boardExpired, "sitrep.answer", reply(NOW, { choice: "maybe" }), NOW)).toThrow("Unknown question option");
});

test("a comment on an expired ask or task is accepted; one on a stale or superseded card is refused", () => {
  for (const kind of ["ask", "task"] as const) {
    const expired = record(kind, { status: "expired", expiredAt: T1 });
    expect(threadClosed(expired)).toBe(false);
    expect(validateSitrepAction(expired, "sitrep.thread", note(kind, expired.id), NOW).type).toBe("sitrep.thread");
  }
  for (const status of ["stale", "superseded"]) {
    const closed = record("ask", { status });
    expect(threadClosed(closed)).toBe(true);
    expect(() => validateSitrepAction(closed, "sitrep.thread", note("ask", closed.id), NOW)).toThrow("This card is closed");
  }
});

test("an approval past its expiry still refuses its code", () => {
  const approval = record("approval", { expiresAt: T1 });
  const code = { askId: approval.id, action: "code", text: "123456", at: NOW, issuedAt: T0 };
  expect(() => validateSitrepAction(approval, "sitrep.answer", code, NOW)).toThrow("This approval is closed or expired");
  expect(validateSitrepAction(approval, "sitrep.answer", { ...code, at: T0 }, T0).type).toBe("sitrep.answer");
});

test("an expired ask reads expired until answered late, then waits on its agent and never reads expired again", () => {
  const now = Date.parse(NOW);
  for (const ask of [record("ask", { expiresAt: T1 }), record("ask", { status: "expired", expiredAt: T1 })]) {
    expect(projectSitrepCard(ask, [ask], emptySitrepOwnerData(), now).attention).toBe("expired");
    const answered = { ...emptySitrepOwnerData(), answers: [{ sourceKey: "late", card: { kind: "ask" as const, id: ask.id }, value: { askId: ask.id, action: "answer" as const, choice: "yes", text: "", at: NOW } }] };
    const projected = projectSitrepCard(ask, [ask], answered, now);
    expect(projected.attention).toBe("handled");
    expect(projected.needsAction).toBe(false);
  }
});

test("an expired task reads expired until marked done late, then waits on its agent", () => {
  const now = Date.parse(NOW);
  const task = record("task", { status: "expired", expiredAt: T1 });
  expect(projectSitrepCard(task, [task], emptySitrepOwnerData(), now).attention).toBe("expired");
  const done = { ...emptySitrepOwnerData(), states: [{ kind: "task" as const, id: task.id, steps: {}, updatedAt: NOW, doneAt: NOW, dismissedAt: NOW }] };
  expect(projectSitrepCard(task, [task], done, now).attention).toBe("handled");
});
