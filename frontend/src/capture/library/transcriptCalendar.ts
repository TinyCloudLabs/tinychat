// The Library's recording calendar: a year of days in week columns (Sunday at
// the top), each shaded by how many recordings started that local day. A pure
// function of the rows already in the Library: no reads of its own.

/** Weeks shown, the current one included: a year, like a contribution graph. */
export const CALENDAR_WEEKS = 53;

/** 0 = nothing that day; 1–4 = a quarter of the busiest day's count or less, up to the busiest. */
export type DensityLevel = 0 | 1 | 2 | 3 | 4;

export interface CalendarDay<T> {
  /** The local day, "2026-12-09". */
  key: string;
  date: Date;
  items: T[];
  /** Spoken seconds of the day's recordings that have a length. */
  seconds: number;
  level: DensityLevel;
}

export interface CalendarMonth {
  label: string;
  /** The week column its first Sunday-started week begins in. */
  week: number;
}

export interface TranscriptCalendar<T> {
  /** Week columns, oldest first; each holds Sunday..Saturday, with null for days after today. */
  weeks: (CalendarDay<T> | null)[][];
  months: CalendarMonth[];
  /** Days with at least one recording, by key. */
  days: ReadonlyMap<string, CalendarDay<T>>;
  /** Recordings in the shown year. */
  total: number;
}

export function localDayKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** The local day key of an ISO time, or null when it is missing or unreadable. */
export function dayKeyOf(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : localDayKey(date);
}

export function densityLevel(count: number, busiest: number): DensityLevel {
  if (count <= 0 || busiest <= 0) return 0;
  return Math.min(4, Math.max(1, Math.ceil((count / busiest) * 4))) as DensityLevel;
}

export function buildTranscriptCalendar<T extends { startedAt: string | null; durationSecs?: number | null }>(
  items: readonly T[],
  now: Date,
  weeks = CALENDAR_WEEKS,
): TranscriptCalendar<T> {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const first = new Date(today.getFullYear(), today.getMonth(), today.getDate() - today.getDay() - (weeks - 1) * 7);
  const firstKey = localDayKey(first);
  const todayKey = localDayKey(today);

  const byDay = new Map<string, { items: T[]; seconds: number }>();
  for (const item of items) {
    const key = dayKeyOf(item.startedAt);
    if (!key || key < firstKey || key > todayKey) continue;
    const day = byDay.get(key) ?? { items: [], seconds: 0 };
    day.items.push(item);
    day.seconds += item.durationSecs ?? 0;
    byDay.set(key, day);
  }
  let busiest = 0;
  let total = 0;
  for (const day of byDay.values()) {
    busiest = Math.max(busiest, day.items.length);
    total += day.items.length;
  }

  const days = new Map<string, CalendarDay<T>>();
  const columns: (CalendarDay<T> | null)[][] = [];
  const months: CalendarMonth[] = [];
  for (let week = 0; week < weeks; week += 1) {
    const column: (CalendarDay<T> | null)[] = [];
    for (let weekday = 0; weekday < 7; weekday += 1) {
      // Built from parts, not by adding milliseconds, so a daylight-saving change never skips or repeats a day.
      const date = new Date(first.getFullYear(), first.getMonth(), first.getDate() + week * 7 + weekday);
      if (date > today) {
        column.push(null);
        continue;
      }
      const key = localDayKey(date);
      const found = byDay.get(key);
      const day: CalendarDay<T> = {
        key,
        date,
        items: found?.items ?? [],
        seconds: found?.seconds ?? 0,
        level: densityLevel(found?.items.length ?? 0, busiest),
      };
      if (found) days.set(key, day);
      column.push(day);
      if (date.getDate() === 1 || (week === 0 && weekday === 0)) {
        months.push({ label: date.toLocaleDateString(undefined, { month: "short" }), week });
      }
    }
    columns.push(column);
  }
  // A first label that would sit on top of the next month's (a partial first month) is dropped.
  if (months.length > 1 && months[1]!.week - months[0]!.week < 3) months.shift();
  return { weeks: columns, months, days, total };
}
