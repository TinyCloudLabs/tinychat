import { expect, test } from "bun:test";
import { initialOpenKeyModalState, transitionOpenKeyModal } from "./openKeyApprovalMachine";

test("connecting -> slow -> ready -> settled transitions and ignores late timeouts", () => {
  const s0 = initialOpenKeyModalState("req-1", 480);
  expect(s0).toEqual({ phase: "connecting", requestId: "req-1", frameHeight: 480 });

  const s1 = transitionOpenKeyModal(s0, { type: "ready_timeout" });
  expect(s1.phase).toBe("slow");

  const s2 = transitionOpenKeyModal(s1, { type: "resize", height: 600 });
  expect(s2.frameHeight).toBe(600);

  const s3 = transitionOpenKeyModal(s2, { type: "ready" });
  expect(s3).toEqual({ phase: "ready", requestId: "req-1", frameHeight: 600 });

  expect(transitionOpenKeyModal(s3, { type: "ready_timeout" })).toBe(s3);

  const s4 = transitionOpenKeyModal(s3, { type: "result", outcome: "approved", code: "ABCD-1234" });
  expect(s4).toEqual({
    phase: "settled",
    requestId: "req-1",
    frameHeight: 600,
    outcome: "approved",
    code: "ABCD-1234",
  });

  // Single-shot settlement ignores duplicate results, resizes, ready, and timeouts.
  expect(transitionOpenKeyModal(s4, { type: "result", outcome: "declined" })).toBe(s4);
  expect(transitionOpenKeyModal(s4, { type: "ready_timeout" })).toBe(s4);
  expect(transitionOpenKeyModal(s4, { type: "ready" })).toBe(s4);
  expect(transitionOpenKeyModal(s4, { type: "resize", height: 400 })).toBe(s4);
});

test("close transitions to terminal closed state until reset with a new requestId", () => {
  const s0 = initialOpenKeyModalState("req-1", 480);
  const closed = transitionOpenKeyModal(s0, { type: "close" });
  expect(closed.phase).toBe("closed");
  expect(transitionOpenKeyModal(closed, { type: "ready" })).toBe(closed);
  expect(transitionOpenKeyModal(closed, { type: "result", outcome: "approved", code: "ZZZZ-9999" })).toBe(closed);

  const reset = transitionOpenKeyModal(closed, { type: "reset", requestId: "req-2", defaultHeight: 500 });
  expect(reset).toEqual({ phase: "connecting", requestId: "req-2", frameHeight: 500 });
});

test("declined outcome strips any code field", () => {
  const s0 = initialOpenKeyModalState("req-decline");
  const s1 = transitionOpenKeyModal(s0, { type: "result", outcome: "declined", code: "IGNORED" });
  expect(s1).toEqual({ phase: "settled", requestId: "req-decline", frameHeight: 480, outcome: "declined" });
});
