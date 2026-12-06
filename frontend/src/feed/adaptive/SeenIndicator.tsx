import { focusRing } from "../cardKit";
import "../blocks/tokens.css";

export interface SeenIndicatorProps {
  /** Whether the card is currently marked as seen. */
  seen: boolean;
  /** True right after crossing the dwell threshold (or manual mark) to play the calm bloom animation. */
  justSeen?: boolean;
  /** True when the user's feed policy keeps this card visible in its window even after being seen. */
  keptByAlgo?: boolean;
  /** Toggles between seen and unmarked-unseen. */
  onToggle: () => void;
}

/**
 * Calm, non-checkbox concentric iris mark in the card header.
 * Animates with a soft ring sweep and inner iris bloom once a card crosses the seen dwell
 * threshold, and can be clicked at any time to unmark ("keep in feed") or mark seen manually.
 */
export function SeenIndicator({ seen, justSeen = false, keptByAlgo = false, onToggle }: SeenIndicatorProps) {
  const label = seen
    ? keptByAlgo
      ? "Seen · kept in this window by your feed. Click to mark unseen"
      : "Seen · hides on next visit. Click to keep in feed"
    : "Unseen · click to mark as seen";

  const state = seen ? (justSeen ? "just-seen" : "seen") : "unseen";

  return (
    <button
      type="button"
      data-seen-indicator={state}
      aria-pressed={seen}
      aria-label={label}
      title={label}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
      className={`af-seen-btn -my-1.5 inline-flex size-9 shrink-0 items-center justify-center rounded-full transition-colors ${focusRing}`}
    >
      <span className="relative flex size-[18px] items-center justify-center" aria-hidden="true">
        {seen && justSeen && <span className="af-seen-ripple" />}
        <svg viewBox="0 0 18 18" className="size-[18px] overflow-visible" fill="none">
          {seen ? (
            <>
              <circle cx="9" cy="9" r="6.25" className="af-seen-fill" />
              <circle
                cx="9"
                cy="9"
                r="6.25"
                strokeWidth="1.5"
                strokeLinecap="round"
                className={justSeen ? "af-seen-ring af-seen-ring--animate" : "af-seen-ring"}
              />
              <circle
                cx="9"
                cy="9"
                r="2.65"
                className={justSeen ? "af-seen-iris af-seen-iris--animate" : "af-seen-iris"}
              />
            </>
          ) : (
            <>
              <circle
                cx="9"
                cy="9"
                r="6.25"
                strokeWidth="1.35"
                strokeDasharray="2.2 2.2"
                strokeLinecap="round"
                className="af-seen-unseen-ring"
              />
              <circle cx="9" cy="9" r="1.4" className="af-seen-unseen-dot" />
            </>
          )}
        </svg>
      </span>
    </button>
  );
}
