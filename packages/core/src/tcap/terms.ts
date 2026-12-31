// TCAP v1 exact-terms digests, snooze policy, card comments, and 4-part report cards.
// Shared byte-for-byte between bots/src/tcap/ and packages/core/src/tcap/.

import { canonicalJson, sha256Hex } from "./sha256.js";

/** Domain separation tag for exact-terms digests of ask_owner question cards. */
export const TCAP_ASK_TERMS_DOMAIN = "tinycloud-tcap-ask-terms/1" as const;
/** Domain separation tag matching bots/src/actions.ts `actionBinding`. */
export const TCAP_ACTION_TERMS_DOMAIN = "tinycloud-action/1" as const;

/** Undo window (in seconds) for bot decision and report cards before submission commits. */
export const TCAP_CARD_UNDO_SECONDS = 6 as const;
/** Cards expiring within this window cannot be snoozed. */
export const TCAP_SNOOZE_DEADLINE_BUFFER_MS = 2 * 60 * 60 * 1000;

export const TCAP_REPORT_FIELD_MAX_CHARS = 600;
export const TCAP_MAX_CARD_COMMENTS = 10;
export const TCAP_MAX_CARD_COMMENT_CHARS = 500;

export interface TcapAskTermsInput {
  readonly id: string;
  readonly question: string;
  readonly choices: readonly string[];
  readonly outside: boolean;
  /** ISO 8601 UTC timestamp or epoch milliseconds; normalized to ISO 8601 UTC when provided. */
  readonly expiresAt?: string | number;
}

function normalizeTimestampIso(value: string | number | undefined): string | null {
  if (value === undefined) return null;
  const ms = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : String(value);
}

/**
 * Deterministic SHA-256 digest of the exact terms shown on an `ask_owner` question card.
 * Preserves choice order (indices are semantically bound to taps) and normalizes `expiresAt`.
 */
export function computeAskTermsOf(input: TcapAskTermsInput): string {
  return sha256Hex(canonicalJson([
    TCAP_ASK_TERMS_DOMAIN,
    input.id,
    input.question,
    [...input.choices],
    input.outside,
    normalizeTimestampIso(input.expiresAt),
  ]));
}

export interface TcapActionMessageBotsPayload {
  readonly kind: "message_bots";
  readonly targets: readonly string[];
  readonly text: string;
}

export interface TcapActionSecretCallPayload {
  readonly kind: "secret_call";
  readonly secretId: string;
  readonly secretName: string;
  readonly method: string;
  readonly url: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly body?: string;
}

export type TcapActionTermsPayload = TcapActionMessageBotsPayload | TcapActionSecretCallPayload;

function canonicalSecretHeaders(headers: ReadonlyArray<readonly [string, string]>): [string, string][] {
  return [...headers]
    .map(([name, value]): [string, string] => [name.toLowerCase(), value])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
}

/**
 * Deterministic SHA-256 exact-terms digest for an action proposal.
 * Byte-for-byte aligned with `actionBinding(ownerId, botId, payload)` in `bots/src/actions.ts`.
 */
export function computeActionTermsOf(ownerId: string, botId: string, payload: TcapActionTermsPayload): string {
  if (payload.kind === "secret_call") {
    return sha256Hex(JSON.stringify([
      TCAP_ACTION_TERMS_DOMAIN,
      ownerId,
      botId,
      "secret_call",
      payload.secretId,
      payload.secretName,
      payload.method,
      payload.url,
      canonicalSecretHeaders(payload.headers),
      payload.body === undefined ? null : sha256Hex(payload.body),
    ]));
  }
  return sha256Hex(JSON.stringify([
    TCAP_ACTION_TERMS_DOMAIN,
    ownerId,
    botId,
    payload.kind,
    [...payload.targets].sort(),
    payload.text,
  ]));
}

export interface TcapSnoozeCardInput {
  readonly kind: "ask" | "secret" | "action";
  readonly action?: "message_bots" | "secret_call";
  /** ISO 8601 timestamp or Unix epoch ms when the card expires. */
  readonly expiresAt?: string | number;
  /** Explicit deadline flag or timestamp; cards with explicit deadlines cannot be snoozed. */
  readonly deadline?: string | number | boolean;
  /** Optional target snooze timestamp (ISO 8601 or Unix epoch ms). */
  readonly until?: string | number;
}

export type TcapSnoozeBlockReason =
  | "secret_request"
  | "secret_call"
  | "permission_action"
  | "explicit_deadline"
  | "imminent_deadline"
  | "invalid_until";

export type TcapSnoozeCheck =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: TcapSnoozeBlockReason };

function parseEpochMs(value: string | number): number {
  return typeof value === "number" ? value : Date.parse(value);
}

/**
 * Evaluates whether a card may be snoozed ("Later"), returning the exact block reason when disallowed.
 * Hard-blocks secret requests, action/secret_call approvals, explicit deadlines, and cards within 2h of expiry.
 */
export function checkSnoozeCard(card: TcapSnoozeCardInput, now: number = Date.now()): TcapSnoozeCheck {
  if (card.kind === "secret") return { allowed: false, reason: "secret_request" };
  if (card.kind === "action") {
    return { allowed: false, reason: card.action === "secret_call" ? "secret_call" : "permission_action" };
  }
  if (card.deadline !== undefined && card.deadline !== false && card.deadline !== "") {
    return { allowed: false, reason: "explicit_deadline" };
  }
  let expiresMs: number | undefined;
  if (card.expiresAt !== undefined) {
    expiresMs = parseEpochMs(card.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs - now <= TCAP_SNOOZE_DEADLINE_BUFFER_MS) {
      return { allowed: false, reason: "imminent_deadline" };
    }
  }
  if (card.until !== undefined) {
    const untilMs = parseEpochMs(card.until);
    if (!Number.isFinite(untilMs) || untilMs <= now || (expiresMs !== undefined && untilMs >= expiresMs)) {
      return { allowed: false, reason: "invalid_until" };
    }
  }
  return { allowed: true };
}

/** True iff the card is eligible for timed Later/Snooze at `now`. */
export function canSnoozeCard(card: TcapSnoozeCardInput, now: number = Date.now()): boolean {
  return checkSnoozeCard(card, now).allowed;
}

/** Structured 4-part Report Card payload carried optionally on private feed posts. */
export interface TcapReportCard {
  readonly why: string;
  readonly found: string;
  readonly meaning: string;
  readonly nextStep: string;
}

/** Non-answering inline comment attached to a pending card; never resolves or approves the card. */
export interface TcapCardComment {
  readonly id: string;
  readonly author: "owner" | "bot";
  readonly text: string;
  readonly at: string;
}

export function isTcapReportCard(value: unknown): value is TcapReportCard {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 4) return false;
  const validField = (field: unknown): field is string =>
    typeof field === "string" && field.trim().length > 0 && [...field].length <= TCAP_REPORT_FIELD_MAX_CHARS;
  return validField(record.why) && validField(record.found) && validField(record.meaning) && validField(record.nextStep);
}

export function isTcapCardComment(value: unknown): value is TcapCardComment {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string"
    && /^[0-9a-f]{1,64}$/.test(record.id)
    && (record.author === "owner" || record.author === "bot")
    && typeof record.text === "string"
    && record.text.trim().length > 0
    && [...record.text].length <= TCAP_MAX_CARD_COMMENT_CHARS
    && typeof record.at === "string"
    && Number.isFinite(Date.parse(record.at))
  );
}
