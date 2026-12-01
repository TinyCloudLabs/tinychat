// Feed ordering and persistence: default Needs you ordering prioritizes P0-P5,
// overdue/soonest deadlines, urgency, and age; explicit sort choices persist per device.

export type FeedSortBy = "" | "priority" | "due" | "expires";

export const FEED_SORT_VALUES: readonly FeedSortBy[] = ["", "priority", "due", "expires"];
export const DEFAULT_FEED_SORT: FeedSortBy = "";
export const FEED_SORT_KEY = "tinychat:feed-sort-by:v1";

/** Reads the saved sort preference, falling back to default if missing, invalid, or storage is unavailable. */
export function readFeedSort(): FeedSortBy {
  try {
    if (typeof window === "undefined" || !window.localStorage) return DEFAULT_FEED_SORT;
    const saved = window.localStorage.getItem(FEED_SORT_KEY);
    return FEED_SORT_VALUES.find((value) => value === saved) ?? DEFAULT_FEED_SORT;
  } catch {
    return DEFAULT_FEED_SORT;
  }
}

/** Persists the sort preference, ignoring storage errors when unavailable or full. */
export function saveFeedSort(sortBy: FeedSortBy): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(FEED_SORT_KEY, sortBy);
  } catch {
    /* localStorage full or disabled: the choice lasts while the page is open. */
  }
}

/** Parses an ISO timestamp for ascending deadline/expiry comparisons, placing absent or invalid values last. */
export function deadlineSortMs(iso?: string): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

export interface NeedsSortKey {
  priority?: number;
  deadline?: string;
  urgency: number;
  createdAt: string;
  tieBreak: string;
}

/**
 * Default Needs you comparator:
 * priority ASC (P0 first, unset last) -> overdue/soonest deadline (unset last) -> urgency DESC -> createdAt ASC.
 */
export function compareNeedsKeys(a: NeedsSortKey, b: NeedsSortKey): number {
  const priorityA = a.priority ?? Number.POSITIVE_INFINITY;
  const priorityB = b.priority ?? Number.POSITIVE_INFINITY;
  if (priorityA !== priorityB) return priorityA - priorityB;

  const deadlineA = deadlineSortMs(a.deadline);
  const deadlineB = deadlineSortMs(b.deadline);
  if (deadlineA !== deadlineB) return deadlineA - deadlineB;

  if (a.urgency !== b.urgency) return b.urgency - a.urgency;

  const created = a.createdAt.localeCompare(b.createdAt);
  if (created !== 0) return created;

  return a.tieBreak.localeCompare(b.tieBreak);
}
