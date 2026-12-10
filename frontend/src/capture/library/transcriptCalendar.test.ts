// The recording calendar's model: a year of local days in Sunday-first week columns, shaded by count.
import { describe, expect, test } from "bun:test";

import { buildTranscriptCalendar, CALENDAR_WEEKS, dayKeyOf, densityLevel, localDayKey } from "./transcriptCalendar";

const NOW = new Date(2026, 11, 9, 16, 0); // Wednesday, Dec 9 2026
const at = (month: number, day: number, hour = 10) => new Date(2026, month, day, hour).toISOString();
const row = (startedAt: string | null, durationSecs: number | null = 60) => ({ startedAt, durationSecs });

describe("buildTranscriptCalendar", () => {
  test("a year of Sunday-first weeks ending with today, and no days after it", () => {
    const calendar = buildTranscriptCalendar([row(at(11, 9))], NOW);
    expect(calendar.weeks).toHaveLength(CALENDAR_WEEKS);
    const first = calendar.weeks[0]![0]!;
    expect(first.date.getDay()).toBe(0);
    const last = calendar.weeks[CALENDAR_WEEKS - 1]!;
    expect(last.map((day) => day?.key ?? null)).toEqual(["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", null, null, null]);
    const keys = calendar.weeks.flat().filter((day) => day !== null).map((day) => day!.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("counts recordings per local day, sums their length, and leaves out undated and out-of-range ones", () => {
    const calendar = buildTranscriptCalendar([
      row(at(11, 9, 9), 120), row(at(11, 9, 15), null), row(at(11, 8)), row(null), row("not a date"), row(new Date(2024, 0, 1, 10).toISOString()),
    ], NOW);
    expect(calendar.total).toBe(3);
    expect(calendar.days.get("2026-12-09")?.items).toHaveLength(2);
    expect(calendar.days.get("2026-12-09")?.seconds).toBe(120);
    expect([...calendar.days.keys()].sort()).toEqual(["2026-12-08", "2026-12-09"]);
  });

  test("shades each day against the busiest one", () => {
    const busy = Array.from({ length: 8 }, () => row(at(11, 1)));
    const calendar = buildTranscriptCalendar([...busy, row(at(11, 2)), row(at(11, 3)), row(at(11, 3)), row(at(11, 3)), row(at(11, 3)), row(at(11, 3))], NOW);
    expect(calendar.days.get("2026-12-01")?.level).toBe(4);
    expect(calendar.days.get("2026-12-02")?.level).toBe(1);
    expect(calendar.days.get("2026-12-03")?.level).toBe(3);
    const empty = calendar.weeks.flat().find((day) => day?.key === "2026-12-04");
    expect(empty?.level).toBe(0);
  });

  test("labels months where they begin", () => {
    const calendar = buildTranscriptCalendar([], NOW);
    expect(calendar.months.length).toBeGreaterThanOrEqual(12);
    expect(new Set(calendar.months.map((month) => month.week)).size).toBe(calendar.months.length);
  });
});

test("densityLevel and day keys", () => {
  expect(densityLevel(0, 5)).toBe(0);
  expect(densityLevel(1, 100)).toBe(1);
  expect(densityLevel(5, 5)).toBe(4);
  expect(localDayKey(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
  expect(dayKeyOf(null)).toBeNull();
  expect(dayKeyOf(new Date(2026, 2, 8, 1).toISOString())).toBe("2026-03-08");
});
