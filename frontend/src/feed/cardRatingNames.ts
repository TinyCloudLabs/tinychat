// Minimal boot constants and header guard for feed card ratings (CardRatingTray loads on demand).
export const CARD_RATING_MESSAGE_TYPE = "feed.rating" as const;
export const CARD_RATING_VERSION = 1 as const;
export const FEED_RATING_NOTE_MAX = 280 as const;
export const FEED_RATING_SUPERSEDES_ID_MAX = 128 as const;

export type FeedRatingVote = "up" | "down" | "clear";

export const FEED_RATING_REASONS = [
  { id: "unnecessary_ask", label: "Didn't need me" },
  { id: "too_technical", label: "Too technical" },
  { id: "missing_context", label: "Missing info" },
  { id: "wrong_timing", label: "Wrong timing" },
] as const;

export type FeedRatingReasonId = (typeof FEED_RATING_REASONS)[number]["id"];

export const FEED_RATING_REASON_RE = /^[a-z][a-z0-9_]{0,31}$/;
export const FEED_RATING_SUPERSEDES_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
export const FEED_RATING_TEXT_RE = /^Rating: (up|down|clear)(?: \[([a-z][a-z0-9_]{0,31})\])?(?:: (.*))?$/s;

export interface CardRatingResponseLike {
  kind?: string | null;
  text?: string | null;
  payloadType?: string | null;
  payloadVersion?: number | null;
  payload?: { type?: string | null; version?: number | null; data?: unknown } | null;
}

/** Whether a stored response is a `feed.rating` v1 message rather than a conversation comment. */
export function isCardRating(response: CardRatingResponseLike | null | undefined): boolean {
  if (response === null || response === undefined || typeof response !== "object") return false;
  if (response.kind !== "message") return false;
  if (response.payloadType === CARD_RATING_MESSAGE_TYPE && response.payloadVersion === CARD_RATING_VERSION) {
    return true;
  }
  const payload = response.payload;
  return (
    response.payloadType == null &&
    response.payloadVersion == null &&
    payload !== null &&
    payload !== undefined &&
    typeof payload === "object" &&
    payload.type === CARD_RATING_MESSAGE_TYPE &&
    payload.version === CARD_RATING_VERSION
  );
}
