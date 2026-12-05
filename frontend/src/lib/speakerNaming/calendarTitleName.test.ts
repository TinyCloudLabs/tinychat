import { describe, expect, test } from "bun:test";
import { linkedCalendarLink, parseCalendarLink, type CalendarLink, type GoogleCalendarAttendee } from "@tinyboilerplate/core";

import type { FirefliesSentence } from "@/lib/connectors/firefliesClient";

import { calendarLinkPersonNames, extractOneOnOneTitleName, inferOwnerNameFromCalendarTitles, readCalendarOwnerName } from "./calendarTitleName";
import { inviteeSuggestion } from "./inviteeSuggestion";
import { reconcileWithCalendarGuest } from "./namingRunner";

const ME_BLANK: GoogleCalendarAttendee = { self: true, responseStatus: "accepted", organizer: true };
const OTHER_BLANK: GoogleCalendarAttendee = { responseStatus: "accepted" };

function linkFor(summary: string, attendees: GoogleCalendarAttendee[]): CalendarLink | null {
  return parseCalendarLink(JSON.parse(JSON.stringify(linkedCalendarLink({
    id: "evt-title-1",
    status: "confirmed",
    summary,
    start: { dateTime: "2026-11-20T10:00:00Z" },
    end: { dateTime: "2026-11-20T10:30:00Z" },
    attendees,
  }, { method: "time_overlap", confidence: "medium", overlap: 1 }, "2026-11-20T11:00:00.000Z"))));
}

const TWO_SIDED: FirefliesSentence[] = [
  { index: 0, speaker_name: "Me", text: "Hello.", start_time: 0, end_time: 5, channel: 0 },
  { index: 1, speaker_name: "Them", text: "Hi there, good to connect today.", start_time: 6, end_time: 22, channel: 1, speaker_id: "2A" },
];

describe("extractOneOnOneTitleName", () => {
  test("extracts the guest name from common 1:1 scheduling titles", () => {
    expect(extractOneOnOneTitleName("Call with Hugo", ["Robin Sample"])).toBe("Hugo");
    expect(extractOneOnOneTitleName("30 min call between Robin Sample and Mattia Pomelli", ["Robin Sample"])).toBe("Mattia Pomelli");
    expect(extractOneOnOneTitleName("Hunter<>Robin", ["Robin Sample"])).toBe("Hunter");
    expect(extractOneOnOneTitleName("Robin Sample and Albiona Hoti", ["Robin Sample"])).toBe("Albiona Hoti");
    expect(extractOneOnOneTitleName("1:1 with Armand du Plessis", ["Robin Sample"])).toBe("Armand du Plessis");
  });

  test("rejects generic topic titles, company pairings, and ambiguous two-sided titles without a self match", () => {
    expect(extractOneOnOneTitleName("Quarterly pricing review", ["Robin Sample"])).toBeNull();
    expect(extractOneOnOneTitleName("TinyCloud Team Sync", ["Robin Sample"])).toBeNull();
    expect(extractOneOnOneTitleName("TinyCloud<>Sparq", ["Robin Sample"])).toBeNull();
    expect(extractOneOnOneTitleName("CL-test invited", ["Robin Sample"])).toBeNull();
    expect(extractOneOnOneTitleName("Alice Smith and Bob Jones", [])).toBeNull();
  });
});

describe("1:1 calendar title fallback in inviteeSuggestion and candidate names", () => {
  test("fills in blank displayName on an accepted 1:1 while preserving displayName priority and group-call safety", () => {
    const titled = linkFor("30 min call between Robin Sample and Mattia Pomelli", [ME_BLANK, OTHER_BLANK]);
    expect(calendarLinkPersonNames(titled, ["Robin Sample"])).toEqual(["Mattia Pomelli"]);
    expect(inviteeSuggestion(titled, null, TWO_SIDED, ["Robin Sample"])).toEqual({ label: "Them", name: "Mattia Pomelli" });

    // Existing Google displayName wins over the title.
    const named = linkFor("Call with Mattia", [ME_BLANK, { displayName: "Mattia Pomelli", responseStatus: "accepted" }]);
    expect(inviteeSuggestion(named, null, TWO_SIDED, ["Robin Sample"])).toEqual({ label: "Them", name: "Mattia Pomelli" });

    // Group call (>1 non-declined other invitee) never extracts from title.
    const group = linkFor("Call with Hugo", [ME_BLANK, OTHER_BLANK, { responseStatus: "accepted" }]);
    expect(calendarLinkPersonNames(group, ["Robin Sample"])).toEqual([]);
    expect(inviteeSuggestion(group, null, TWO_SIDED, ["Robin Sample"])).toBeNull();

    // needsAction still receives candidate spelling for LLM naming, but is not auto-suggested as invited.
    const pending = linkFor("Call with Hugo", [ME_BLANK, { responseStatus: "needsAction" }]);
    expect(calendarLinkPersonNames(pending, ["Robin Sample"])).toEqual(["Hugo"]);
    expect(inviteeSuggestion(pending, null, TWO_SIDED, ["Robin Sample"])).toBeNull();
  });
});

describe("reconcileWithCalendarGuest", () => {
  test("drops a conflicting weak inferred LLM guess on a 1:1 while keeping strong transcript evidence or compatible names", () => {
    const calGuest = { label: "Them", name: "Mattia Pomelli" };
    expect(reconcileWithCalendarGuest({
      Them: { name: "Francesco Renzi", basis: "inferred", quote: "Francesco told me" },
    }, calGuest)).toEqual({});

    expect(reconcileWithCalendarGuest({
      Them: { name: "Mattia Pomelli", basis: "inferred", quote: "booked a call with Mattia" },
    }, calGuest)).toEqual({
      Them: { name: "Mattia Pomelli", basis: "inferred", quote: "booked a call with Mattia" },
    });

    expect(reconcileWithCalendarGuest({
      Them: { name: "Dana Lee", basis: "self-introduction", quote: "I'm Dana Lee filling in" },
    }, calGuest)).toEqual({
      Them: { name: "Dana Lee", basis: "self-introduction", quote: "I'm Dana Lee filling in" },
    });
  });
});

describe("inferOwnerNameFromCalendarTitles and readCalendarOwnerName", () => {
  test("identifies the unique person paired with 2+ distinct partners across 1:1 titles and prefers full name", () => {
    expect(inferOwnerNameFromCalendarTitles([
      "Hunter<>Robin",
      "30 min call between Robin Sample and Mattia Pomelli",
      "Robin Sample and Albiona Hoti",
      "Call with Hugo",
      "TinyCloud<>Sparq",
    ])).toBe("Robin Sample");
  });

  test("returns null when fewer than 2 distinct partners or ambiguous", () => {
    expect(inferOwnerNameFromCalendarTitles(["Hunter<>Robin"])).toBeNull();
    expect(inferOwnerNameFromCalendarTitles(["Alice Smith and Bob Jones", "Alice Smith and Carol Lee", "Bob Jones and Carol Lee"])).toBeNull();
  });

  test("caches the owner lookup per space instance and falls back cleanly on query error", async () => {
    let calls = 0;
    const space = {
      sql: {
        db: () => ({
          query: async () => {
            calls += 1;
            return { ok: true as const, data: { rows: [["Hunter<>Robin"], ["Robin Sample and Albiona Hoti"]] } };
          },
        }),
      },
    } as never;
    expect(await readCalendarOwnerName(space)).toBe("Robin Sample");
    expect(await readCalendarOwnerName(space)).toBe("Robin Sample");
    expect(calls).toBe(1);

    const broken = { sql: { db: () => ({ query: async () => { throw new Error("down"); } }) } } as never;
    expect(await readCalendarOwnerName(broken)).toBeNull();
  });

  test("calendarLinkPersonNames includes both sides of a two-sided 1:1 title for LLM spelling even when self is unknown", () => {
    const titled = linkFor("30 min call between Robin Sample and Mattia Pomelli", [ME_BLANK, OTHER_BLANK]);
    expect(calendarLinkPersonNames(titled, [])).toEqual(["Robin Sample", "Mattia Pomelli"]);
  });

  test("strips leading/trailing meeting wrappers and topic suffixes attached to self on two-sided 1:1 titles", () => {
    expect(extractOneOnOneTitleName("Alex<>Robin Sync", ["Robin Sample"])).toBe("Alex");
    expect(extractOneOnOneTitleName("Catch up Robin/Alex", ["Robin Sample"])).toBe("Alex");
    expect(extractOneOnOneTitleName("Alex<>Robin ProjectX", ["Robin Sample"])).toBe("Alex");
    expect(extractOneOnOneTitleName("AcmeCorp <> Alex", ["Robin Sample"])).toBeNull();
  });
});
