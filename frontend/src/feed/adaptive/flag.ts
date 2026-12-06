/**
 * Adaptive Feed build flag. Off (unset) in every normal build until Phase 1 ships.
 * Enables `feed_policy` loading/sync, the `"For you"` time-aware sort, Adaptive Card Blocks,
 * and the "Tune feed" conversational compiler.
 */
export function adaptiveFeedEnabled(
  env: { VITE_ADAPTIVE_FEED?: string } = import.meta.env,
): boolean {
  return env.VITE_ADAPTIVE_FEED === "true";
}
