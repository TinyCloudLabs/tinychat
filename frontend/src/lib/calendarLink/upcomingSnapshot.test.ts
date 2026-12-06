import { describe, expect, test } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { GoogleCalendarEvent } from "@tinyboilerplate/core";
import {
  loadUpcomingCalendarSnapshot,
  parseUpcomingCalendarSnapshot,
  toUpcomingCalendarSnapshot,
  UPCOMING_CALENDAR_KV_KEY,
  UPCOMING_CALENDAR_SCHEMA,
} from "./upcomingSnapshot";

const NOW_MS = Date.parse("2026-12-06T09:00:00Z");

describe("upcomingCalendarSnapshot", () => {
  test("filters cancelled/past events, extracts safe join links, strips unsafe/secret links, and sorts chronologically", () => {
    const raw: GoogleCalendarEvent[] = [
      {
        id: "cancelled-1",
        status: "cancelled",
        summary: "Cancelled sync",
        start: { dateTime: "2026-12-06T10:00:00Z" },
        end: { dateTime: "2026-12-06T10:30:00Z" },
      },
      {
        id: "past-1",
        summary: "Yesterday's standup",
        start: { dateTime: "2026-12-05T15:00:00Z" },
        end: { dateTime: "2026-12-05T15:30:00Z" },
      },
      {
        id: "too-far",
        summary: "Next week offsite",
        start: { dateTime: "2026-12-10T10:00:00Z" },
        end: { dateTime: "2026-12-10T11:00:00Z" },
      },
      {
        id: "later-2",
        summary: "1:1 with Sam",
        start: { dateTime: "2026-12-06T14:30:00Z" },
        end: { dateTime: "2026-12-06T15:00:00Z" },
        conferenceData: {
          entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/abc-defg-hij" }],
        },
        attendees: [{ displayName: "Sam" }, { displayName: "Alex" }],
      },
      {
        id: "next-1",
        summary: "Acme Contract Review",
        start: { dateTime: "2026-12-06T10:00:00Z" },
        end: { dateTime: "2026-12-06T10:45:00Z" },
        hangoutLink: "javascript:alert(1)",
      },
      {
        id: "in-progress",
        summary: "Morning Deep Dive",
        start: { dateTime: "2026-12-06T08:45:00Z" },
        end: { dateTime: "2026-12-06T09:15:00Z" },
        hangoutLink: "https://meet.google.com/xyz-uvwx-yzq",
      },
    ];

    const snap = toUpcomingCalendarSnapshot(raw, NOW_MS, 48);
    expect(snap.schema).toBe(UPCOMING_CALENDAR_SCHEMA);
    expect(snap.windowHours).toBe(48);
    expect(snap.events.map((e) => e.id)).toEqual(["in-progress", "next-1", "later-2"]);
    expect(snap.events[0]!.joinUrl).toBe("https://meet.google.com/xyz-uvwx-yzq");
    expect(snap.events[1]!.joinUrl).toBeUndefined();
    expect(snap.events[2]!.joinUrl).toBe("https://meet.google.com/abc-defg-hij");
    expect(snap.events[2]!.attendeeCount).toBe(2);
  });

  test("round-trips through KV and fails closed on corrupt JSON", async () => {
    const snap = toUpcomingCalendarSnapshot(
      [
        {
          id: "m1",
          summary: "Design Review",
          start: { dateTime: "2026-12-06T13:00:00Z" },
          end: { dateTime: "2026-12-06T13:45:00Z" },
        },
      ],
      NOW_MS,
    );
    const kvData = new Map<string, string>([[UPCOMING_CALENDAR_KV_KEY, JSON.stringify(snap)]]);
    const tcw = {
      kv: {
        async get(key: string) {
          const val = kvData.get(key);
          return val !== undefined ? { ok: true, data: { data: val } } : { ok: false, error: { code: "KV_NOT_FOUND", message: "missing" } };
        },
        async put(key: string, val: string) {
          kvData.set(key, val);
          return { ok: true, data: {} };
        },
      },
    } as unknown as TinyCloudWeb;

    expect(await loadUpcomingCalendarSnapshot(tcw)).toEqual(snap);
    expect(parseUpcomingCalendarSnapshot("{not-json")).toBeNull();
    expect(parseUpcomingCalendarSnapshot({ schema: "wrong/v0", updatedAt: snap.updatedAt, windowHours: 48, events: [] })).toBeNull();
  });
});
