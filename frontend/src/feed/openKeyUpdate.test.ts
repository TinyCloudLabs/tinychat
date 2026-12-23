import { describe, expect, test } from "bun:test";
import type { BoardRecord, ThreadMessage } from "@tinyboilerplate/core/feed/sitrep";
import { SamThreadMessageSchema } from "@tinyboilerplate/core/feed/sitrep";
import { latestOpenKeyUpdate, openKeyUpdateText, parseOpenKeyUpdate } from "./openKeyUpdate";
import { OPENKEY_ONE_TAP_VALID_RECORD } from "./sitrep.conformance";

const record = { ...OPENKEY_ONE_TAP_VALID_RECORD, issuedAt: "2026-10-29T11:30:00.000Z" } as unknown as BoardRecord & { kind: "approval" };
let made = 0;
const message = (text: string, at: string, side: "sam" | "officer" = "sam") =>
  ({ side, kind: "approval", id: record.id, at, text, messageId: `${at.replace(/[-:.]/g, "")}-${String(made++).padStart(32, "0")}`, ...(side === "officer" ? { from: "Nova" } : {}) }) as ThreadMessage;
const storable = (text: string) => SamThreadMessageSchema.safeParse({ kind: "approval", id: record.id, at: record.issuedAt, text }).success;

describe("OpenKey updates", () => {
  test("each result reads back as it was written, and fits a card comment", () => {
    for (const result of [{ outcome: "approved" as const }, { outcome: "approved" as const, code: "ABCD-2345" }, { outcome: "declined" as const }]) {
      const text = openKeyUpdateText(result);
      expect(parseOpenKeyUpdate(text)).toEqual(result);
      expect(storable(text)).toBe(true);
    }
  });

  test("a code a comment cannot hold is left for OK, and the agent still hears of the approval", () => {
    for (const code of ["a".repeat(3000), `eyJ${"a".repeat(12)}.${"b".repeat(12)}.${"c".repeat(12)}`]) {
      const text = openKeyUpdateText({ outcome: "approved", code });
      expect(text).toBe("Approved in OpenKey. The approval code comes when I press OK.");
      expect(parseOpenKeyUpdate(text)).toEqual({ outcome: "approved" });
      expect(storable(text)).toBe(true);
    }
  });

  test("the owner's own words are never taken for a result", () => {
    for (const text of ["Approved in OpenKey. Approval code: use the old one", "Approved in OpenKey, go on", "Declined"]) expect(parseOpenKeyUpdate(text)).toBeNull();
  });

  test("the latest result of this issuance counts, never an earlier issuance's or the agent's words", () => {
    const old = message("Approved in OpenKey. Approval code: OLD1-CODE", "2026-10-29T11:00:00.000Z");
    const declined = message("Declined in OpenKey.", "2026-10-29T11:40:00.000Z");
    const approved = message("Approved in OpenKey.", "2026-10-29T11:50:00.000Z");
    const officer = message("Declined in OpenKey.", "2026-10-29T11:55:00.000Z", "officer");
    expect(latestOpenKeyUpdate(record, [old])).toBeUndefined();
    expect(latestOpenKeyUpdate(record, [approved, old, declined, officer])).toEqual({ message: approved, result: { outcome: "approved" } });
    expect(latestOpenKeyUpdate({ ...record, approvalType: "go" } as BoardRecord, [approved])).toBeUndefined();
  });
});
