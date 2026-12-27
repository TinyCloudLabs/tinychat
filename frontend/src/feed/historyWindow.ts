/**
 * History is the stream's last and longest section (hundreds of rows on a long-lived account). Only its first page is
 * mounted; "Show more" mounts the next. The heading still counts every row, the island still jumps to the section, and
 * a card the owner is working on (opened, linked, focused, kept for a newer version) is always mounted, with every row
 * above it, so focus, scroll and deep links keep landing on a real element.
 */
export const HISTORY_PAGE_SIZE = 25;
/**
 * Expanded draws every card open, so its live sections are mounted a page at a time too: about three screens of cards
 * at first, and the next page well before scrolling reaches it (HomeFeedEntries.tsx).
 */
export const EXPANDED_INITIAL_SIZE = 6;
export const EXPANDED_PAGE_SIZE = 8;

export interface HistoryWindow<T> {
  /** The rows to mount, in order. */
  shown: readonly T[];
  /** Rows left unmounted below the window. */
  hidden: number;
}

/**
 * `limit`: rows the owner has asked to see so far (a multiple of the page size). `pinned`: a row that must be mounted
 * (the owner's open or linked card); the window grows to include it.
 */
export function historyWindow<T>(rows: readonly T[], limit: number, pinned?: (row: T) => boolean): HistoryWindow<T> {
  let end = Math.max(0, Math.min(rows.length, limit));
  if (pinned) {
    for (let index = rows.length - 1; index >= end; index -= 1) {
      if (pinned(rows[index]!)) { end = index + 1; break; }
    }
  }
  return end >= rows.length ? { shown: rows, hidden: 0 } : { shown: rows.slice(0, end), hidden: rows.length - end };
}
