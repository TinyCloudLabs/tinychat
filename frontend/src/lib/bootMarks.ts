/**
 * Boot milestones on the page's Performance timeline, so a warm reload can be read phase by phase in DevTools
 * (Performance panel, or `performance.getEntriesByType("mark")`) or by a trace script, in ms since navigation:
 *
 * - `tc:boot`              main.tsx starts loading the app graph
 * - `tc:tcw_ready`         the session is restored (or signed in) and the app has a TinyCloud client
 * - `tc:feed_local_copy`   the Feed has its device copy in hand (or knows there is none)
 * - `tc:feed_first_card`   the Feed has committed a render with at least one card
 * - `tc:feed_network_fresh` the first network load of the Feed has landed
 * - `tc:ask_box`           the ask box is on screen
 *
 * Each mark is set once per page load. Marks carry no data (no account, no card), only a name and a time.
 */
export type BootMark = "tc:boot" | "tc:tcw_ready" | "tc:feed_local_copy" | "tc:feed_first_card" | "tc:feed_network_fresh" | "tc:ask_box";

const marked = new Set<BootMark>();

export function markBoot(name: BootMark): void {
  if (marked.has(name)) return;
  marked.add(name);
  try {
    globalThis.performance?.mark?.(name);
  } catch {
    // A runtime without the User Timing API just has no marks.
  }
}

/** The milestones set so far, in ms since navigation, in the order they happened. */
export function bootMarks(): Record<string, number> {
  const marks: Record<string, number> = {};
  try {
    for (const entry of globalThis.performance?.getEntriesByType?.("mark") ?? []) {
      if (entry.name.startsWith("tc:")) marks[entry.name] ??= Math.round(entry.startTime);
    }
  } catch {
    // No timeline.
  }
  return marks;
}

/** Tests only. */
export function resetBootMarksForTests(): void {
  marked.clear();
}
