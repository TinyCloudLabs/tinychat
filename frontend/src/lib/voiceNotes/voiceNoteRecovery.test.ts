import { expect, test } from "bun:test";
import { canCreateWithCompleteInventory, staleRecoveryAge } from "./voiceNoteRecovery";

const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-03T14:00:00.000Z");

test("a saved 30-minute note becomes overdue after its audio is complete plus the two-hour upload window and a 30-minute margin", () => {
  const endedAt = NOW - 3 * HOUR;
  expect(staleRecoveryAge(new Date(endedAt - 30 * 60_000).toISOString(), 1800, NOW)).toBe(3 * HOUR);
  expect(staleRecoveryAge(new Date(NOW - 2 * HOUR - 29 * 60_000 - 30 * 60_000).toISOString(), 1800, NOW)).toBeNull();
});

test("a note recorded over 30 days ago needs manual attention rather than a paid automatic attempt", () => {
  expect(staleRecoveryAge(new Date(NOW - 31 * DAY).toISOString(), 900, NOW)).toBe("manual");
});

test("legacy recovery accepts only a complete owner job inventory without any potentially live result", () => {
  const failed = { status: "failed" as const };
  expect(canCreateWithCompleteInventory([failed], 100, NOW)).toBe(true);
  expect(canCreateWithCompleteInventory([{ status: "processing" }], 100, NOW)).toBe(false);
  expect(canCreateWithCompleteInventory([{ status: "completed", retention: { transcript_expires_at: new Date(NOW + HOUR).toISOString() } }], 100, NOW)).toBe(false);
  expect(canCreateWithCompleteInventory([{ status: "completed", retention: { transcript_expires_at: new Date(NOW - HOUR).toISOString() } }], 100, NOW)).toBe(true);
  expect(canCreateWithCompleteInventory([{ status: "completed" }], 100, NOW)).toBe(false);
  expect(canCreateWithCompleteInventory(Array.from({ length: 100 }, () => failed), 100, NOW)).toBe(false);
  expect(canCreateWithCompleteInventory([{ status: "unrecognized" }], 100, NOW)).toBe(false);
});
