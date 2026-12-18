import { useId, useState } from "react";
import { XIcon } from "lucide-react";
import {
  FEED_RATING_NOTE_MAX,
  FEED_RATING_REASONS,
  normalizeCardRatingNote,
  type FeedRatingReasonId,
} from "./cardRating";

export interface CardRatingTrayProps {
  vote: "up" | "down";
  initialReason?: string;
  initialNote?: string;
  busy?: boolean;
  onSelectReason: (reason: FeedRatingReasonId, rawNote: string) => void;
  onSubmitNote: (rawNote: string, reason?: string) => void;
  onClose: () => void;
}

const NOTE_COUNTER_THRESHOLD = 220;

const chipBase =
  "inline-flex min-h-11 items-center rounded-full border px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 fine:min-h-9";

export function CardRatingTray({
  vote,
  initialReason,
  initialNote,
  busy = false,
  onSelectReason,
  onSubmitNote,
  onClose,
}: CardRatingTrayProps) {
  const noteErrorId = useId();
  const noteCounterId = useId();
  const [selectedReason, setSelectedReason] = useState<string | undefined>(initialReason);
  const [rawNote, setRawNote] = useState(initialNote ?? "");

  const initialNormalized = normalizeCardRatingNote(initialNote ?? "") ?? "";
  const normalized = normalizeCardRatingNote(rawNote) ?? "";
  const charCount = normalized.length;
  const overLimit = charCount > FEED_RATING_NOTE_MAX;
  const showCounter = charCount >= NOTE_COUNTER_THRESHOLD || overLimit;
  const describedBy = [overLimit ? noteErrorId : undefined, showCounter ? noteCounterId : undefined].filter(Boolean).join(" ") || undefined;
  const noteChanged = normalized !== initialNormalized;
  const reasonChanged = vote === "down" && selectedReason !== initialReason;
  const canSend = !busy && !overLimit && (noteChanged || reasonChanged);

  function handleChipTap(reasonId: FeedRatingReasonId) {
    if (busy) return;
    if (overLimit) {
      setSelectedReason(reasonId);
      return;
    }
    setSelectedReason(reasonId);
    onSelectReason(reasonId, rawNote);
  }

  return (
    <div
      data-rating-tray="open"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      className="mt-2 min-w-0 rounded-xl border border-border bg-muted/40 p-2.5 text-sm focus:outline-none"
    >
      {vote === "down" && (
        <div role="group" aria-label="What wasn't helpful?" className="mb-2 flex flex-wrap gap-1.5">
          {FEED_RATING_REASONS.map((reason) => {
            const pressed = selectedReason === reason.id;
            return (
              <button
                key={reason.id}
                type="button"
                aria-pressed={pressed}
                disabled={busy}
                onClick={() => handleChipTap(reason.id)}
                className={`${chipBase} ${
                  pressed
                    ? "border-foreground bg-foreground text-background"
                    : "border-border bg-background text-foreground hover:bg-surface-2"
                }`}
              >
                {reason.label}
              </button>
            );
          })}
        </div>
      )}

      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!canSend) return;
          onSubmitNote(rawNote, vote === "down" ? selectedReason : undefined);
        }}
        className="flex min-w-0 items-center gap-1.5"
      >
        <input
          type="text"
          value={rawNote}
          disabled={busy}
          onChange={(event) => setRawNote(event.currentTarget.value)}
          placeholder="Optional note"
          aria-label={vote === "down" ? "Note about why this card was bad" : "Note about why this card was good"}
          aria-invalid={overLimit || undefined}
          aria-describedby={describedBy}
          className="min-h-11 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 fine:min-h-9 fine:text-sm"
        />
        <button
          type="submit"
          disabled={!canSend}
          className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg bg-foreground px-3 text-xs font-semibold text-background transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 fine:min-h-9 fine:min-w-0"
        >
          Send
        </button>
        <button
          type="button"
          aria-label="Close rating note"
          onClick={onClose}
          className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9 fine:min-w-9"
        >
          <XIcon aria-hidden className="size-4" />
        </button>
      </form>

      {(overLimit || showCounter) && (
        <div className="mt-1.5 flex items-center gap-2 text-xs">
          {overLimit && (
            <p id={noteErrorId} role="alert" className="font-medium text-red-700 dark:text-red-400">
              280 characters max
            </p>
          )}
          {showCounter && (
            <span
              id={noteCounterId}
              data-rating-note-counter=""
              {...(!overLimit ? { role: "status", "aria-live": "polite" as const } : {})}
              className={`ml-auto tabular-nums ${
                overLimit ? "font-medium text-red-700 dark:text-red-400" : "text-muted-foreground"
              }`}
            >
              {charCount} / {FEED_RATING_NOTE_MAX}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
