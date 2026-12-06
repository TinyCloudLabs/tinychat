// Feed ordering and persistence: default ordering shows most recent cards first;
// explicit sort choices persist per device.

export type FeedSortBy = "adaptive" | "recent" | "priority" | "due" | "expires";

export const FEED_SORT_VALUES: readonly FeedSortBy[] = ["adaptive", "recent", "priority", "due", "expires"];
export const DEFAULT_FEED_SORT: FeedSortBy = "recent";
export const FEED_SORT_KEY = "tinychat:feed-sort-by:v1";

export const ADAPTIVE_FEED_SORT_OPTION: { value: FeedSortBy; label: string } = {
  value: "adaptive",
  label: "For you",
};

export const FEED_SORT_OPTIONS: readonly { value: FeedSortBy; label: string }[] = [
  { value: "recent", label: "Most recent" },
  { value: "priority", label: "Priority first" },
  { value: "due", label: "Due first" },
  { value: "expires", label: "Expires first" },
];

/** Available sort options; prepends "For you" when Adaptive Feed is enabled and has an active policy. */
export function feedSortOptions(includeAdaptive = false): readonly { value: FeedSortBy; label: string }[] {
  return includeAdaptive ? [ADAPTIVE_FEED_SORT_OPTION, ...FEED_SORT_OPTIONS] : FEED_SORT_OPTIONS;
}

/** Plain-language label for a feed sort option. */
export function feedSortLabel(sortBy: FeedSortBy): string {
  if (sortBy === "adaptive") return ADAPTIVE_FEED_SORT_OPTION.label;
  return FEED_SORT_OPTIONS.find((option) => option.value === sortBy)?.label ?? "Most recent";
}

/** Reads the saved sort preference, migrating legacy default ("") or invalid values to Most recent. */
export function readFeedSort(): FeedSortBy {
  try {
    if (typeof window === "undefined" || !window.localStorage) return DEFAULT_FEED_SORT;
    const saved = window.localStorage.getItem(FEED_SORT_KEY);
    if (!saved) return DEFAULT_FEED_SORT;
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
