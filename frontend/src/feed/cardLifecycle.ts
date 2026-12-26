// Three optional parts of a plain Feed card's payload, read defensively: every field is untrusted agent data, and a card
// without them behaves exactly as before.
//
// - `payload.waitingOn` / `payload.resolution`: what the card waits on (a GitHub pull request) and, once the agent's
//   reconcile sees it done, a new revision saying why the card no longer needs the owner (resolved, expired, superseded).
// - Editable choices ("Request edits"): `choices[].edit`, or `payload.edit` naming the choice, prefill an inline text box;
//   the answer carries `choiceId` and the edited `text`.
// - `payload.batch`: a low-risk card that opts in to Approve several. The risk rule lives here and nowhere else.
import type { FeedCard, FeedChoice } from "@tinycloud/sdk-services/feed";
import { findSecrets } from "@tinyboilerplate/core/feed/sitrep";
import { plainText } from "../bots/askText";
import { safeUrl } from "./feedData";

/** The most characters an edited answer can carry (the same cap as `FEED_EDIT_TEXT_MAX` in @tinycloud/sdk-services). */
export const EDIT_TEXT_MAX = 10_000;
const PLACEHOLDER_MAX = 200;
/** A resolution's reason is shown on one or two lines of the card. */
const REASON_MAX = 280;

const isoOrUndefined = (value: unknown): string | undefined =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
const cleanUrl = (value: unknown): string | undefined => safeUrl(value) && findSecrets(value).length === 0 ? value : undefined;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

// ---------------------------------------------------------------------------------------------------------------------
// Waiting on and resolution

export const GITHUB_PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})\/pull\/([1-9][0-9]{0,9})$/;

export interface WaitingOn { kind: "github_pr"; url: string; label: string; resolveOn: ("merged" | "closed")[] }

/** What the card waits on: only a GitHub pull request URL, shown as `owner/repo#n`. */
export function waitingOnOf(card: Pick<FeedCard, "payload">): WaitingOn | undefined {
  const raw = record(card.payload?.waitingOn);
  if (!raw || raw.kind !== "github_pr" || typeof raw.url !== "string") return undefined;
  const match = GITHUB_PR_URL.exec(raw.url);
  if (!match) return undefined;
  const states = Array.isArray(raw.resolveOn) ? raw.resolveOn.filter((state): state is "merged" | "closed" => state === "merged" || state === "closed") : [];
  return { kind: "github_pr", url: raw.url, label: `${match[1]}/${match[2]}#${match[3]}`, resolveOn: states.length ? [...new Set(states)] : ["merged", "closed"] };
}

export type ResolutionState = "resolved" | "expired" | "superseded";
export interface Resolution { state: ResolutionState; reason: string; url?: string; at?: string }

/** Why the agent says this card no longer needs the owner: a later revision's `payload.resolution`. */
export function resolutionOf(card: Pick<FeedCard, "payload">): Resolution | undefined {
  const raw = record(card.payload?.resolution);
  if (!raw || (raw.state !== "resolved" && raw.state !== "expired" && raw.state !== "superseded")) return undefined;
  const reason = typeof raw.reason === "string" ? raw.reason.trim().replace(/\s+/g, " ") : "";
  const url = cleanUrl(raw.url);
  const at = isoOrUndefined(raw.at);
  return {
    state: raw.state,
    reason: reason ? (reason.length > REASON_MAX ? `${reason.slice(0, REASON_MAX - 1)}…` : reason) : RESOLUTION_WORD[raw.state],
    ...(url ? { url } : {}),
    ...(at ? { at } : {}),
  };
}

export const RESOLUTION_WORD: Record<ResolutionState, string> = { resolved: "Resolved", expired: "Expired", superseded: "Superseded" };

/** The most characters of a reported place ("Day Planner"). */
const WHERE_MAX = 40;
/** Quotation marks, and signs that look like them. */
const QUOTE_MARKS = /[\p{Quotation_Mark}`´ʹ-ʽ˝ˮ״′-‷⁗❛-❠〃🙶-🙸]+/gu;
/** An agent's words for the inside of a quotation: one visible line, with no quotation mark that could end it early. */
const quotable = (value: unknown, max: number): string => typeof value !== "string" ? ""
  : plainText(value.replace(/\p{Default_Ignorable_Code_Point}/gu, "").replace(/[\s\u2800]+/gu, " ").replace(QUOTE_MARKS, "'"), max);

/** What an agent says the owner answered somewhere other than the Feed: one of the card's choices (`choice`, its label), or words. */
export type ReportedAnswer = { where: string } & ({ choice: string } | { text: string });

/**
 * The answer a closed decision's agent reports (`resolution.reportedAnswer`, written by `tinycloud feed answered`). It is
 * the agent's word, shown as such and used for nothing else: never an owner response, and a real answer on the card wins
 * over it. Undefined when any part of it can't be read, and the card is then only resolved.
 */
export function reportedAnswerOf(card: Pick<FeedCard, "kind" | "needsResponse" | "choices" | "payload">): ReportedAnswer | undefined {
  if (card.kind !== "decision" || card.needsResponse || card.payload?.sitrep !== undefined || card.payload?.sitrepThread !== undefined || card.payload?.page !== undefined) return undefined;
  const resolution = record(card.payload?.resolution);
  const raw = resolution?.state === "resolved" ? record(resolution.reportedAnswer) : undefined;
  if (!raw || (raw.choiceId === undefined) === (raw.text === undefined)) return undefined;
  const said = raw.text ?? card.choices?.find((choice) => choice.id === raw.choiceId)?.label;
  const where = quotable(raw.where, WHERE_MAX);
  const words = quotable(said, REASON_MAX);
  if (!where || !words) return undefined;
  return { where, ...(raw.text === undefined ? { choice: words } : { text: words }) };
}

/** The line under such a card. It names the agent that says so and quotes everything the agent wrote, so it never reads as an answer given here. */
export const reportedAnswerLine = (reported: ReportedAnswer, agent: string): string =>
  `${agent} says you ${"choice" in reported ? `chose “${reported.choice}”` : `answered “${reported.text}”`} in “${reported.where}”.`;

/** A plain card is over when its agent resolved it or its `payload.expiresAt` passed: no longer pending or actionable. */
export function lifecycleOver(card: Pick<FeedCard, "payload">, now: number): "resolved" | "superseded" | "expired" | undefined {
  const resolution = resolutionOf(card);
  if (resolution) return resolution.state;
  const expiresAt = typeof card.payload?.expiresAt === "string" ? Date.parse(card.payload.expiresAt) : Number.NaN;
  return Number.isFinite(expiresAt) && expiresAt <= now ? "expired" : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// Draft first

export const DRAFT_KINDS = ["post", "email", "pr", "text"] as const;
export type DraftKind = (typeof DRAFT_KINDS)[number];
const DRAFT_TITLE_MAX = 200;
export const DRAFT_KIND_WORD: Record<DraftKind, string> = { post: "post", email: "email", pr: "pull request", text: "text" };

export interface CardDraft { kind: DraftKind; title?: string; markdown: string; maxLength: number }

/**
 * The thing a card asks about, drafted in full (`payload.draft`): shown first, with Approve / Edit / Skip right under it.
 * A malformed draft is ignored (the card shows as it would without one).
 */
export function draftOf(card: Pick<FeedCard, "payload">): CardDraft | undefined {
  const raw = record(card.payload?.draft);
  if (!raw || !DRAFT_KINDS.includes(raw.kind as DraftKind)) return undefined;
  const { markdown, title, maxLength } = raw;
  if (typeof markdown !== "string" || !markdown.trim() || markdown.length > EDIT_TEXT_MAX) return undefined;
  if (title !== undefined && (typeof title !== "string" || title.length > DRAFT_TITLE_MAX)) return undefined;
  if (maxLength !== undefined && (typeof maxLength !== "number" || !Number.isInteger(maxLength) || maxLength < 1 || maxLength > EDIT_TEXT_MAX)) return undefined;
  const limit = typeof maxLength === "number" ? maxLength : EDIT_TEXT_MAX;
  if (markdown.length > limit) return undefined;
  return { kind: raw.kind as DraftKind, ...(typeof title === "string" && title.trim() ? { title: title.trim() } : {}), markdown, maxLength: limit };
}

// ---------------------------------------------------------------------------------------------------------------------
// Editable choices

export interface ChoiceEdit { prefill: string; maxLength: number; placeholder?: string }

function parseEdit(raw: Record<string, unknown>): ChoiceEdit | null {
  const { prefill, maxLength, placeholder } = raw;
  if (prefill !== undefined && (typeof prefill !== "string" || prefill.length > EDIT_TEXT_MAX)) return null;
  if (maxLength !== undefined && (typeof maxLength !== "number" || !Number.isInteger(maxLength) || maxLength < 1 || maxLength > EDIT_TEXT_MAX)) return null;
  if (placeholder !== undefined && (typeof placeholder !== "string" || placeholder.length > PLACEHOLDER_MAX)) return null;
  const limit = typeof maxLength === "number" ? maxLength : EDIT_TEXT_MAX;
  if (typeof prefill === "string" && prefill.length > limit) return null;
  return { prefill: typeof prefill === "string" ? prefill : "", maxLength: limit, ...(typeof placeholder === "string" && placeholder.trim() ? { placeholder: placeholder.trim() } : {}) };
}

/**
 * A choice's edit settings: `choices[].edit`, else `payload.edit` naming the choice (older CLIs drop unknown keys on a
 * choice but keep the payload). `undefined`: not editable. `null`: edit settings that are malformed, so the choice can't
 * be answered with edits (it stays a plain choice's tap off; see AnswerForm).
 */
export function choiceEdit(card: Pick<FeedCard, "choices" | "payload">, choiceId: string): ChoiceEdit | null | undefined {
  const choice = card.choices?.find((candidate) => candidate.id === choiceId) as (FeedChoice & { edit?: unknown }) | undefined;
  if (!choice) return undefined;
  const raw = choice.edit !== undefined ? record(choice.edit) : undefined;
  if (choice.edit !== undefined && !raw) return null;
  const fromPayload = record(card.payload?.edit);
  const settings = raw ?? (fromPayload && fromPayload.choiceId === choiceId ? fromPayload : undefined);
  if (!settings) return undefined;
  const edit = parseEdit(settings);
  // Draft first: Edit starts from the draft and keeps to its limit, unless the choice says otherwise.
  const draft = draftOf(card);
  if (!edit || !draft) return edit;
  return {
    ...edit,
    ...(settings.prefill === undefined ? { prefill: draft.markdown } : {}),
    ...(settings.maxLength === undefined ? { maxLength: draft.maxLength } : {}),
  };
}

/**
 * Why the store refuses this answer's words, or undefined: edited text on an editable choice keeps to the choice's limit
 * (the same rule @tinycloud/sdk-services applies where the answer is saved). Answers to other choices are unchanged.
 */
export function editRefusal(card: Pick<FeedCard, "choices" | "payload">, response: { choiceId?: string; text?: string }): string | undefined {
  if (response.choiceId === undefined || response.text === undefined) return undefined;
  const edit = choiceEdit(card, response.choiceId);
  if (edit === undefined) return undefined;
  return edit === null || response.text.length > edit.maxLength ? "The edited text is longer than this choice allows" : undefined;
}

/** Why edited words can't be sent, or undefined when they can. */
export function editedTextProblem(text: string, edit: ChoiceEdit): string | undefined {
  if (!text.trim()) return "Write your edits first.";
  if (text.length > edit.maxLength) return `Shorten this by ${text.length - edit.maxLength} characters to send it.`;
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// Approve several

/**
 * The only task types a card can be approved in a batch for: work the owner reviews or directs. Spend, access, send,
 * publish, ship and rule (and a card with no known type) always need their own tap.
 */
export const BATCH_TYPES: ReadonlySet<string> = new Set(["do", "review", "direction", "answer"]);
/** P0 and P1 always need their own tap: a batch card is P2 (normal) or lower. */
export const BATCH_MIN_PRIORITY = 2;
/** Urgency 2 and 3 always need their own tap. */
export const BATCH_MAX_URGENCY = 1;

export interface BatchApproval { choiceId: string; label: string }

/**
 * The approve choice of a card that can go in Approve several, or undefined. Every part must hold; the card's own opt-in
 * is necessary and never sufficient:
 * - an untyped card with choices that still needs an answer (the caller checks it is in Needs you, unanswered and not over),
 * - `payload.batch.eligible === true` and `payload.batch.choiceId` naming one of its choices, which is not editable,
 * - no `payload.draft` of any shape, and not outward-facing or destructive (riskFlagged),
 * - `payload.type` in BATCH_TYPES, `payload.priority` an integer from BATCH_MIN_PRIORITY to 5, and `urgency` an
 *   integer from 0 to BATCH_MAX_URGENCY,
 * - not resolved or expired.
 */
/**
 * True when the card says it is outward-facing or destructive. Fails closed, as the publisher does: any value of
 * `payload.outward` or `payload.destructive` other than undefined or false ("true", 1, "yes") counts.
 */
export const riskFlagged = (payload: Record<string, unknown>) =>
  (payload.outward !== undefined && payload.outward !== false) || (payload.destructive !== undefined && payload.destructive !== false);

export function batchApprovalOf(card: FeedCard, now: number): BatchApproval | undefined {
  const payload = card.payload ?? {};
  if (!card.needsResponse || !card.choices?.length) return undefined;
  if (payload.sitrep !== undefined || payload.sitrepThread !== undefined) return undefined;
  const batch = record(payload.batch);
  if (!batch || batch.eligible !== true || typeof batch.choiceId !== "string") return undefined;
  const choice = card.choices?.find((candidate) => candidate.id === batch.choiceId);
  if (!choice || choiceEdit(card, choice.id) !== undefined) return undefined;
  // A drafted post, email or PR is read before it is approved: never in a batch. Any `draft` key counts, even one too
  // malformed to show, so a broken draft can't slip a card into a batch.
  if (payload.draft !== undefined) return undefined;
  if (riskFlagged(payload)) return undefined;
  if (typeof payload.type !== "string" || !BATCH_TYPES.has(payload.type)) return undefined;
  const priority = payload.priority;
  if (typeof priority !== "number" || !Number.isInteger(priority) || priority < BATCH_MIN_PRIORITY || priority > 5) return undefined;
  if (!Number.isInteger(card.urgency) || card.urgency < 0 || card.urgency > BATCH_MAX_URGENCY) return undefined;
  if (lifecycleOver(card, now)) return undefined;
  return { choiceId: choice.id, label: choice.label };
}
