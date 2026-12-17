import type { FeedResponse, FeedResponseIdentity, FeedResponsePayload, JSONValue, NewFeedMessage } from "@tinycloud/sdk-services/feed";
import {
  CARD_RATING_MESSAGE_TYPE,
  CARD_RATING_VERSION,
  FEED_RATING_NOTE_MAX,
  FEED_RATING_REASONS,
  FEED_RATING_REASON_RE,
  FEED_RATING_SUPERSEDES_ID_MAX,
  FEED_RATING_SUPERSEDES_ID_RE,
  FEED_RATING_TEXT_RE,
  isCardRating,
  type CardRatingResponseLike,
  type FeedRatingReasonId,
  type FeedRatingVote,
} from "./cardRatingNames";

export {
  CARD_RATING_MESSAGE_TYPE,
  CARD_RATING_VERSION,
  FEED_RATING_NOTE_MAX,
  FEED_RATING_REASONS,
  FEED_RATING_REASON_RE,
  FEED_RATING_SUPERSEDES_ID_MAX,
  FEED_RATING_SUPERSEDES_ID_RE,
  FEED_RATING_TEXT_RE,
  isCardRating,
};
export type { CardRatingResponseLike, FeedRatingReasonId, FeedRatingVote };

export interface FeedCardRatingPayloadData {
  vote: FeedRatingVote;
  reason?: string;
  /** Well-formed, trimmed, single-line normalized, <= 280 UTF-16 code units; disallowed when vote === "clear". */
  note?: string;
  /** Previous feed.rating responseId on the same card lineage when toggling, switching, or adding a note. */
  supersedesResponseId?: string;
}

export interface FeedCardRatingPayload {
  type: typeof CARD_RATING_MESSAGE_TYPE;
  version: typeof CARD_RATING_VERSION;
  data: FeedCardRatingPayloadData;
}

export interface ParsedFeedCardRating {
  vote: FeedRatingVote;
  reason?: string;
  note?: string;
}

export interface ActiveCardRating {
  responseId: string;
  sequence: number;
  createdAt: string;
  vote: "up" | "down";
  reason?: string;
  note?: string;
}

const ALLOWED_DATA_KEYS = new Set(["vote", "reason", "note", "supersedesResponseId"]);

// Strip bidi controls, invisible formatting characters, and Unicode tag characters while preserving ZWJ (U+200D), ZWNJ (U+200C), and variation selectors (U+FE0F).
const FEED_RATING_STRIP_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u200b\u2060-\u2064\u00ad\ufeff\u{E0000}-\u{E007F}]/gu;
// Collapse C0/DEL/C1 control characters and whitespace into a single ASCII space.
// eslint-disable-next-line no-control-regex
const FEED_RATING_SPACE_RE = /[\u0000-\u001f\u007f-\u009f\s]+/g;

type WellFormedString = string & {
  toWellFormed?: () => string;
  isWellFormed?: () => boolean;
};

function toWellFormedString(value: string): string {
  const fn = (value as WellFormedString).toWellFormed;
  if (typeof fn === "function") return fn.call(value);
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[i + 1]!;
        i++;
      } else {
        out += "\ufffd";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "\ufffd";
    } else {
      out += value[i]!;
    }
  }
  return out;
}

function isWellFormedString(value: string): boolean {
  const fn = (value as WellFormedString).isWellFormed;
  if (typeof fn === "function") return fn.call(value);
  return toWellFormedString(value) === value;
}

/** Normalizes a card rating note to a single-line, trimmed string matching the SDK schema; returns undefined if empty. */
export function normalizeCardRatingNote(note: string): string | undefined {
  if (typeof note !== "string") return undefined;
  const normalized = toWellFormedString(note)
    .replace(FEED_RATING_STRIP_RE, "")
    .replace(FEED_RATING_SPACE_RE, " ")
    .trim();
  return normalized.length > 0 ? normalized : undefined;
}

/** Whether `note` is well-formed, trimmed, single-line normalized, non-empty, and within `FEED_RATING_NOTE_MAX` UTF-16 code units. */
export function isValidCardRatingNote(note: string): boolean {
  return (
    typeof note === "string" &&
    note.length >= 1 &&
    note.length <= FEED_RATING_NOTE_MAX &&
    isWellFormedString(note) &&
    normalizeCardRatingNote(note) === note
  );
}

function isValidSupersedesResponseId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= FEED_RATING_SUPERSEDES_ID_MAX &&
    FEED_RATING_SUPERSEDES_ID_RE.test(value)
  );
}

/** Type guard for valid card rating votes (`up`, `down`, or `clear`). */
export function isCardRatingVote(value: unknown): value is FeedRatingVote {
  return value === "up" || value === "down" || value === "clear";
}

/** Type guard for valid lowercase card rating reason slugs. */
export function isCardRatingReason(value: unknown): value is string {
  return typeof value === "string" && FEED_RATING_REASON_RE.test(value);
}

/** Human label for a preset reason slug, or undefined for custom/absent slugs. */
export function cardRatingReasonLabel(reason?: string): string | undefined {
  if (!reason) return undefined;
  return FEED_RATING_REASONS.find((item) => item.id === reason)?.label;
}

/** Validates a strict `feed.rating` v1 payload data object (already normalized). */
export function validCardRatingData(value: unknown): value is FeedCardRatingPayloadData {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_DATA_KEYS.has(key)) return false;
  }
  if (!isCardRatingVote(record.vote)) return false;
  if (record.vote === "clear") {
    if (record.reason !== undefined || record.note !== undefined) return false;
  }
  if (record.reason !== undefined && !isCardRatingReason(record.reason)) return false;
  if (record.note !== undefined && (typeof record.note !== "string" || !isValidCardRatingNote(record.note))) return false;
  if (record.supersedesResponseId !== undefined && !isValidSupersedesResponseId(record.supersedesResponseId)) {
    return false;
  }
  return true;
}

function normalizeCardRatingData(data: FeedCardRatingPayloadData): {
  vote: FeedRatingVote;
  reason?: string;
  note?: string;
} {
  if (!isCardRatingVote(data.vote)) {
    throw new Error("Invalid card rating vote");
  }
  if (data.vote === "clear") {
    if (data.reason !== undefined || data.note !== undefined) {
      throw new Error("Clear card ratings cannot include a reason or note");
    }
    return { vote: "clear" };
  }
  if (data.reason !== undefined && !isCardRatingReason(data.reason)) {
    throw new Error("Invalid card rating reason");
  }
  let normalizedNote: string | undefined;
  if (data.note !== undefined) {
    if (typeof data.note !== "string") {
      throw new Error("Card rating note must be a string");
    }
    normalizedNote = normalizeCardRatingNote(data.note);
    if (normalizedNote === undefined || normalizedNote.length > FEED_RATING_NOTE_MAX) {
      throw new Error(`Card rating note must be non-empty and at most ${FEED_RATING_NOTE_MAX} characters`);
    }
  }
  const normalized: { vote: FeedRatingVote; reason?: string; note?: string } = { vote: data.vote };
  if (data.reason !== undefined) normalized.reason = data.reason;
  if (normalizedNote !== undefined) normalized.note = normalizedNote;
  return normalized;
}

/** Serializes a card rating payload into its canonical deterministic header `text`. */
export function formatCardRatingText(data: FeedCardRatingPayloadData): string {
  const normalized = normalizeCardRatingData(data);
  let text = `Rating: ${normalized.vote}`;
  if (normalized.reason !== undefined) {
    text += ` [${normalized.reason}]`;
  }
  if (normalized.note !== undefined) {
    text += `: ${normalized.note}`;
  }
  return text;
}

/** Parses a canonical card rating header `text`, returning `null` when the string is not strictly canonical. */
export function parseCardRatingText(text: string): ParsedFeedCardRating | null {
  if (typeof text !== "string") return null;
  const match = FEED_RATING_TEXT_RE.exec(text);
  if (!match) return null;
  const vote = match[1] as FeedRatingVote;
  const reason = match[2];
  const note = match[3];
  if (vote === "clear" && (reason !== undefined || note !== undefined)) {
    return null;
  }
  if (note !== undefined && !isValidCardRatingNote(note)) {
    return null;
  }
  const parsed: ParsedFeedCardRating = { vote };
  if (reason !== undefined) parsed.reason = reason;
  if (note !== undefined) parsed.note = note;
  return parsed;
}

/**
 * Parses a stored or streamed feed response as a `feed.rating` v1 vote.
 * Gated strictly on {@link isCardRating}; returns `null` for plain comments,
 * other payload versions, or invalid header/payload content.
 */
export function parseCardRating(response: CardRatingResponseLike | null | undefined): ParsedFeedCardRating | null {
  if (!isCardRating(response) || response === null || response === undefined) return null;
  if (typeof response.text !== "string") return null;
  const fromText = parseCardRatingText(response.text);
  if (fromText === null) return null;
  if (response.payload !== null && response.payload !== undefined) {
    const payload = response.payload;
    if (
      typeof payload !== "object" ||
      payload.type !== CARD_RATING_MESSAGE_TYPE ||
      payload.version !== CARD_RATING_VERSION ||
      !validCardRatingData(payload.data)
    ) {
      return null;
    }
    try {
      if (formatCardRatingText(payload.data) !== response.text) return null;
    } catch {
      return null;
    }
  }
  return fromText;
}

/** Builds the `NewFeedMessage` header and `FeedResponsePayload` for a card rating on one exact card identity. */
export function cardRatingMessage(
  data: FeedCardRatingPayloadData,
  identity: FeedResponseIdentity,
  createdAt: string,
): { message: NewFeedMessage; payload: FeedResponsePayload } {
  const normalized = normalizeCardRatingData(data);
  if (data.supersedesResponseId !== undefined) {
    if (!isValidSupersedesResponseId(data.supersedesResponseId)) {
      throw new Error("Card rating supersedesResponseId must match the response ID format");
    }
    if (data.supersedesResponseId === identity.responseId) {
      throw new Error("Card rating cannot supersede its own response ID");
    }
  }

  const payloadData: Record<string, JSONValue> = { vote: normalized.vote };
  if (normalized.reason !== undefined) payloadData.reason = normalized.reason;
  if (normalized.note !== undefined) payloadData.note = normalized.note;
  if (data.supersedesResponseId !== undefined) payloadData.supersedesResponseId = data.supersedesResponseId;

  return {
    message: {
      responseId: identity.responseId,
      cardId: identity.cardId,
      revision: identity.revision,
      issuanceId: identity.issuanceId,
      kind: "message",
      text: formatCardRatingText(normalized),
      createdAt,
    },
    payload: {
      type: CARD_RATING_MESSAGE_TYPE,
      version: CARD_RATING_VERSION,
      data: payloadData,
    },
  };
}

/** Local defense-in-depth validation matching the SDK store contract before writing a `feed.rating` message. */
export function cardRatingRefusal(
  message: Pick<NewFeedMessage, "kind" | "text"> & Partial<Pick<NewFeedMessage, "responseId">>,
  payload: FeedResponsePayload,
): string | undefined {
  if (payload.type !== CARD_RATING_MESSAGE_TYPE) return undefined;
  if (message.kind !== "message") return "Card ratings must be sent as feed messages";
  if (payload.version !== CARD_RATING_VERSION || !validCardRatingData(payload.data)) {
    return "Invalid card rating payload";
  }
  if (
    payload.data.supersedesResponseId !== undefined &&
    message.responseId !== undefined &&
    payload.data.supersedesResponseId === message.responseId
  ) {
    return "Card rating cannot supersede its own response ID";
  }
  if (message.text !== formatCardRatingText(payload.data)) {
    return "Card rating message text must match the canonical rating header";
  }
  return undefined;
}

/** Returns the latest valid `feed.rating` v1 response by sequence across the supplied lineage responses. */
export function latestCardRatingResponse(
  responses: readonly FeedResponse[],
): { response: FeedResponse; parsed: ParsedFeedCardRating } | undefined {
  let latest: { response: FeedResponse; parsed: ParsedFeedCardRating } | undefined;
  for (const response of responses) {
    const parsed = parseCardRating(response);
    if (!parsed) continue;
    if (!latest || response.sequence >= latest.response.sequence) {
      latest = { response, parsed };
    }
  }
  return latest;
}

/** Resolves the active vote (`up` or `down`) across the supplied lineage responses; returns undefined when unrated or cleared. */
export function activeCardRating(responses: readonly FeedResponse[]): ActiveCardRating | undefined {
  const latest = latestCardRatingResponse(responses);
  if (!latest || latest.parsed.vote === "clear") return undefined;
  return {
    responseId: latest.response.responseId,
    sequence: latest.response.sequence,
    createdAt: latest.response.createdAt,
    vote: latest.parsed.vote,
    ...(latest.parsed.reason ? { reason: latest.parsed.reason } : {}),
    ...(latest.parsed.note ? { note: latest.parsed.note } : {}),
  };
}
