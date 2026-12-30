// Client for the tiny bots routes (TC-2808, docs/plans/tiny-bots-slice1.md): the backend proxies them
// to the bots service with the owner taken from the session, so these calls carry only the session bearer.
import { DEFAULT_REQUEST_HEADER_NAME, DEFAULT_REQUEST_HEADER_VALUE } from "@tinyboilerplate/client";
import { isSha256Hex, isTcapCardComment, TCAP_MAX_CARD_COMMENTS, type TcapCardComment } from "@tinyboilerplate/core/tcap";
import { getAppSessionStore } from "../lib/androidSessionStore";

import { deadlineSignal } from "../lib/abortTimeout";
import { currentAgentClientContext } from "../lib/agentChatApi";

import type { BotsErrorCode } from "./botsStrings";
import { parseAccessOffers, type AccessOffer } from "./webHost";

export type { AccessOffer, TcapCardComment };

export interface BotMessage {
  id: string;
  role: "user" | "bot";
  text: string;
  at: string;
  /** Set locally for an archived batch that cannot be opened with its key. */
  unreadableHistory?: true;
  /** Set by the service on a message the app sent for the owner (a decision on a request or proposal card), not typed by the owner. */
  origin?: "app";
  /** On an app message: what the owner decided. */
  decision?: AppDecision;
  /** On an app message about a secret request: what the owner's chat line names. */
  secret?: SecretLine;
}

/** What a bot did on its computer, as the service records it: fixed verbs and counts, never words the model wrote. */
export interface BotActivity {
  id: string;
  verb: "ran_commands" | "changed_files";
  count: number;
  at: string;
}

/** What a bot is doing, as the service names it: one of a fixed set, never a tool's arguments or what it returned. */
export const BOT_STEPS = [
  "thinking", "search", "read_page", "commands", "files", "request", "secret", "meetings", "feed", "feed_post", "chats", "telegram", "bot_message", "tool",
] as const;
export type BotStep = (typeof BOT_STEPS)[number];

/** One event of Main's reply stream. Error codes are the service's; anything else arrives as `failed`. */
export type MainEvent =
  | { type: "status"; state: "starting" | "working" }
  | { type: "delta"; text: string }
  | { type: "activity"; activity: BotActivity }
  | { type: "step"; step: BotStep; host?: string }
  | { type: "done"; messageId: string; offers?: AccessOffer[] }
  | { type: "error"; code: BotsErrorCode };

export class BotsError extends Error {
  constructor(readonly code: BotsErrorCode) {
    super(`Bots request failed: ${code}`);
    this.name = "BotsError";
  }
}

/** The service answered 404: the route is not deployed there. For the owner it is a plain failure, like any other. */
export class BotsRouteMissing extends BotsError {
  constructor() {
    super("failed");
    this.name = "BotsRouteMissing";
  }
}

/** The service answered 409 `no_reply` to an app reply: nothing was left to send for that request. Not a failure to show. */
export class BotsNoReply extends BotsError {
  constructor() {
    super("failed");
    this.name = "BotsNoReply";
  }
}

/** The service answered 409 `held` to a Send: the chat holds the owner's meeting data, so nothing goes to other bots. */
export class BotsHeld extends BotsError {
  constructor() {
    super("failed");
    this.name = "BotsHeld";
  }
}

/** The service answered 409 `terms_changed`: the card changed since it was shown, so the decision wasn't saved. */
export class BotsTermsChanged extends BotsError {
  constructor() {
    super("failed");
    this.name = "BotsTermsChanged";
  }
}

/** The service answered 400 `snooze_blocked`: permissions, secret requests, and imminent deadlines cannot be snoozed. */
export class BotsSnoozeBlocked extends BotsError {
  constructor() {
    super("invalid");
    this.name = "BotsSnoozeBlocked";
  }
}

/** The service answered 400 `secret_blocked`: raw secrets or live approval links aren't allowed in card comments. */
export class BotsSecretBlocked extends BotsError {
  constructor() {
    super("invalid");
    this.name = "BotsSecretBlocked";
  }
}

/** The service answered 409 `limit_reached`: this card already has the maximum number of comments. */
export class BotsCommentLimit extends BotsError {
  constructor() {
    super("failed");
    this.name = "BotsCommentLimit";
  }
}

export type MainWebMode = "off" | "listed" | "any";

/** Main's web access setting, as the service reports it. `hosts` is the owner's list, used only in `listed` mode. */
export interface MainWebSettings {
  mode: MainWebMode;
  hosts: string[];
  /** False when the service has no search provider, so no on-preset can work. */
  available: boolean;
  today: { searches: number; pages: number; blocked: number };
}

export type AskState = "pending" | "answered" | "declined" | "stopped" | "expired";

/** What the owner decided, as the service marks the app's message about it. */
export type AppDecision = "answered" | "declined" | "stopped" | "approved" | "revoked" | "action_approved" | "action_declined" | "access_granted";

/** A secret request names a secret, never carries its value. */
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_SECRET_SITES = 3;
const SITE_NAME = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;

/** What a chat line about a secret request names: the secret, its sites, the service for a known one, and an approval's end. */
export interface SecretLine {
  name: string;
  sites: string[];
  service?: string;
  until?: string;
}

export type SecretState = "pending" | "approved" | "declined" | "stopped" | "revoked" | "expired" | "ended" | "failed";

/** One secret Main asked to use. A name, the sites it may be used with and what was decided; never a value. */
export interface SecretRequest extends SecretLine {
  id: string;
  kind: "secret";
  state: SecretState;
  askedAt: string;
  expiresAt: string;
  /** Main's one sentence on what it is for, while pending. */
  why?: string;
  /** The OpenKey page where the owner approves it; set once the service has one. */
  approveUrl?: string;
  /** The write methods Main may use it with (a known secret only); absent when it can only read. */
  writes?: string[];
  /** Non-answering inline comments attached while pending. */
  comments?: TcapCardComment[];
  outside: boolean;
  undelivered: boolean;
  resolvedAt?: string;
}

export type MainRequest = AskRequest | SecretRequest | ActionRequest;

/** One question Main asked the owner. The service keeps `question` and `choices` only while pending. */
export interface AskRequest {
  id: string;
  kind: "ask";
  state: AskState;
  askedAt: string;
  expiresAt: string;
  question?: string;
  choices?: string[];
  /** TCAP v1 exact-terms SHA-256 digest of this pending question card. */
  termsOf?: string;
  /** ISO 8601 UTC timestamp while this pending question is snoozed. */
  snoozedUntil?: string;
  /** Non-answering inline comments attached while pending. */
  comments?: TcapCardComment[];
  /** True when Main read something from outside the chat in the turn that asked. */
  outside: boolean;
  /** True while the owner's decision has not yet reached Main. */
  undelivered: boolean;
  resolvedAt?: string;
}

export interface SecretCallDetails {
  secretName: string;
  method: "POST" | "PUT" | "PATCH" | "DELETE";
  host: string;
  path: string;
  bodyPreview?: string;
}

/** One proposal from Main (either a message to sibling bots or a mutating secret-backed call). */
export interface ActionRequest {
  id: string;
  kind: "action";
  action: "message_bots" | "secret_call";
  state: "pending" | "sending" | "done" | "declined" | "expired" | "stopped";
  askedAt: string;
  expiresAt: string;
  outside: boolean;
  undelivered: boolean;
  resolvedAt?: string;
  /** Each recipient with its current name; null when the bot is gone. */
  targets: { key: string; name: string | null }[];
  /** Main's message, while pending (for message_bots). */
  text?: string;
  /** Exact request details shown on the confirmation card (for secret_call). */
  secretCall?: SecretCallDetails;
  /** Once done (for secret_call): whether the request succeeded. */
  secretOk?: boolean;
  /** While pending: what Send / Allow once must name, so only the shown payload runs. */
  binding?: string;
  /** Once done (for message_bots): which recipients got it. */
  outcomes?: { key: string; delivered: boolean }[];
  /** Non-answering inline comments attached while pending. */
  comments?: TcapCardComment[];
}

export type AskDecision =
  | { decision: "decline"; termsOf?: string }
  | { decision: "answer"; answer: string; termsOf?: string }
  | { decision: "answer"; choice: number; termsOf?: string }
  | { decision: "approve"; binding: string };

/** Decline a pending secret request, stop an approved one, try a failed one again. */
export type SecretDecision = { decision: "decline" } | { decision: "stop" } | { decision: "retry" };

/** Asks or continuations the app sends to Main; the service composes the words. */
export interface SendOptions {
  appReply?: { requestId: string };
  continuation?: true;
}

export interface BotsApi {
  getBotsStatus(signal?: AbortSignal): Promise<{ enabled: boolean }>;
  listMainMessages(signal?: AbortSignal): Promise<BotMessage[]>;
  getMainWeb(signal?: AbortSignal): Promise<MainWebSettings>;
  /** Resolves with the stored setting; throws BotsError("invalid") when the service refuses the list. */
  setMainWeb(settings: Pick<MainWebSettings, "mode" | "hosts">, signal?: AbortSignal): Promise<MainWebSettings>;
  /** Whether Main may ask the owner things; the service answers 404 when it has no such route. */
  getAsks(signal?: AbortSignal): Promise<{ enabled: boolean }>;
  setAsks(settings: { enabled: boolean }, signal?: AbortSignal): Promise<{ enabled: boolean }>;
  /** Pending requests first, then recent resolved ones: questions, secret requests and proposals. */
  listRequests(signal?: AbortSignal): Promise<MainRequest[]>;
  /** Records the owner's decision; throws when the request can no longer take it. */
  answerRequest(id: string, decision: AskDecision | SecretDecision, signal?: AbortSignal): Promise<MainRequest>;
  /** Attaches a non-answering inline comment to a pending card without resolving or approving it. */
  commentRequest?(id: string, text: string, signal?: AbortSignal): Promise<{ request: MainRequest; comment: TcapCardComment }>;
  /** Snoozes an eligible ask card until `until` (ISO UTC), or clears snooze when `until` is null. */
  snoozeRequest?(id: string, until: string | null, signal?: AbortSignal): Promise<MainRequest>;
  /**
   * Resolves after the stream's `done` or `error` event; throws BotsError when the stream fails or ends without one.
   * With `options.appReply` the message is the app's report of the owner's decision on that request: no text goes
   * with it (the service composes it), and `text` is ignored.
   */
  sendToMain(text: string, onEvent: (event: MainEvent) => void, signal?: AbortSignal, options?: SendOptions): Promise<void>;
}

const STREAM_ERROR_CODES: Record<string, BotsErrorCode> = {
  bot_unavailable: "bot_unavailable",
  model_unavailable: "model_unavailable",
  reply_interrupted: "reply_interrupted",
  turn_timeout: "turn_timeout",
  busy: "busy",
  at_capacity: "at_capacity",
  history_unavailable: "history_unavailable",
  invalid: "invalid",
};

/** A JSON value's fields, each still unknown: any non-null object may be read this way. */
function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** The record when it has exactly the service's shape; anything else is not an activity line. */
export function toActivity(value: unknown): BotActivity | null {
  const record = fields(value);
  if (record.type !== "activity" || Object.keys(record).length !== 5) return null;
  const { id, verb, count, at } = record;
  return typeof id === "string" && /^[a-f0-9]{32}$/.test(id)
    && (verb === "ran_commands" || verb === "changed_files")
    && typeof count === "number" && Number.isInteger(count) && count >= 1 && count <= 256
    && typeof at === "string" && Number.isFinite(Date.parse(at))
    ? { id, verb, count, at }
    : null;
}

function toEvent(name: string, data: string): MainEvent | null {
  if (name !== "status" && name !== "delta" && name !== "activity" && name !== "step" && name !== "done" && name !== "error") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new BotsError("failed");
  }
  const value = fields(parsed);
  // An activity line is a note beside the reply: one that does not check out is left out, and the turn goes on.
  if (name === "activity") {
    const activity = toActivity(value);
    return activity ? { type: "activity", activity } : null;
  }
  // A step is a note beside the reply too: one this app does not know is left out. A host comes only with a page read.
  if (name === "step") {
    const step = BOT_STEPS.find((id) => id === value.step);
    if (!step) return null;
    const host = step === "read_page" && typeof value.host === "string" && SITE_NAME.test(value.host) ? value.host : undefined;
    return { type: "step", step, ...(host ? { host } : {}) };
  }
  if (name === "status" && (value.state === "starting" || value.state === "working")) return { type: "status", state: value.state };
  if (name === "delta" && typeof value.text === "string") return { type: "delta", text: value.text };
  if (name === "done" && typeof value.messageId === "string") {
    const offers = value.offers !== undefined ? parseAccessOffers(value.offers) : [];
    return offers.length > 0 ? { type: "done", messageId: value.messageId, offers } : { type: "done", messageId: value.messageId };
  }
  if (name === "error") {
    const code = (typeof value.code === "string" && Object.hasOwn(STREAM_ERROR_CODES, value.code) && STREAM_ERROR_CODES[value.code]) || "failed";
    return { type: "error", code };
  }
  throw new BotsError("failed");
}

/**
 * An incremental `text/event-stream` parser: feed it decoded text in any chunking; it calls
 * `onEvent` once per complete event. Unknown event names are skipped; a malformed known event throws.
 */
export function createMainEventParser(onEvent: (event: MainEvent) => void): (chunk: string) => void {
  let buffer = "";
  let name = "";
  let data: string[] = [];
  const line = (raw: string) => {
    if (raw === "") {
      const event = data.length ? toEvent(name || "message", data.join("\n")) : null;
      name = "";
      data = [];
      if (event) onEvent(event);
      return;
    }
    if (raw.startsWith(":")) return;
    const colon = raw.indexOf(":");
    const field = colon < 0 ? raw : raw.slice(0, colon);
    const value = colon < 0 ? "" : raw.slice(colon + 1).replace(/^ /, "");
    if (field === "event") name = value;
    else if (field === "data") data.push(value);
  };
  return (chunk) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const raw = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      line(raw);
    }
  };
}

export function toMessages(payload: unknown): BotMessage[] {
  const list = fields(payload).messages;
  if (!Array.isArray(list)) throw new BotsError("failed");
  return list.flatMap((item: unknown) => {
    const value = fields(item);
    if (typeof value.id !== "string" || (value.role !== "user" && value.role !== "bot") || typeof value.text !== "string") return [];
    const app = value.origin === "app";
    const secret = app ? toSecretLine(value.secret) : undefined;
    return [{
      id: value.id, role: value.role, text: value.text, at: typeof value.at === "string" ? value.at : "",
      ...(app ? { origin: "app" as const } : {}),
      ...(app && isAppDecision(value.decision) ? { decision: value.decision } : {}),
      ...(secret ? { secret } : {}),
    }];
  });
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

function toWebSettings(payload: unknown): MainWebSettings {
  const value = fields(payload);
  const { mode, hosts, available } = value;
  const today = fields(value.today);
  if (
    (mode !== "off" && mode !== "listed" && mode !== "any") ||
    !Array.isArray(hosts) || !hosts.every((host): host is string => typeof host === "string") ||
    typeof available !== "boolean" ||
    !isCount(today.searches) || !isCount(today.pages) || !isCount(today.blocked)
  ) throw new BotsError("failed");
  return { mode, hosts: [...hosts], available, today: { searches: today.searches, pages: today.pages, blocked: today.blocked } };
}

const isoTime = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));

const ACTION_STATES: readonly ActionRequest["state"][] = ["pending", "sending", "done", "declined", "expired", "stopped"];

function toComments(value: unknown): TcapCardComment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const valid = value.slice(0, TCAP_MAX_CARD_COMMENTS)
    .filter(isTcapCardComment)
    .map(({ id, author, text, at }) => ({ id, author, text, at }));
  return valid.length > 0 ? valid : undefined;
}

function toActionRequest(value: Record<string, unknown>): ActionRequest {
  const { id, action, state, askedAt, expiresAt, outside, resolvedAt, targets, text, binding, outcomes, secretCall, secretOk } = value;
  const known = ACTION_STATES.find((candidate) => candidate === state);
  if (typeof id !== "string" || id.length === 0 || id.length > 64 || (action !== "message_bots" && action !== "secret_call") || !known
    || !isoTime(askedAt) || !isoTime(expiresAt)) throw new BotsError("failed");
  const comments = toComments(value.comments);
  if (action === "secret_call") {
    const sc = fields(secretCall);
    const method = sc.method;
    if (typeof sc.secretName !== "string" || !SECRET_NAME.test(sc.secretName)
      || (method !== "POST" && method !== "PUT" && method !== "PATCH" && method !== "DELETE")
      || typeof sc.host !== "string" || !SITE_NAME.test(sc.host)
      || typeof sc.path !== "string" || !sc.path.startsWith("/")) throw new BotsError("failed");
    return {
      id, kind: "action", action: "secret_call", state: known, askedAt, expiresAt,
      outside: outside === true,
      undelivered: value.undelivered === true,
      ...(isoTime(resolvedAt) ? { resolvedAt } : {}),
      targets: [],
      secretCall: {
        secretName: sc.secretName,
        method,
        host: sc.host,
        path: sc.path,
        ...(typeof sc.bodyPreview === "string" ? { bodyPreview: sc.bodyPreview } : {}),
      },
      ...(typeof secretOk === "boolean" ? { secretOk } : {}),
      ...(typeof binding === "string" ? { binding } : {}),
      ...(comments ? { comments } : {}),
    };
  }
  if (!Array.isArray(targets)) throw new BotsError("failed");
  return {
    id, kind: "action", action: "message_bots", state: known, askedAt, expiresAt,
    outside: outside === true,
    undelivered: value.undelivered === true,
    ...(isoTime(resolvedAt) ? { resolvedAt } : {}),
    targets: targets.flatMap((target: unknown) => {
      const { key, name } = fields(target);
      return typeof key === "string" ? [{ key, name: typeof name === "string" ? name : null }] : [];
    }),
    ...(typeof text === "string" ? { text } : {}),
    ...(typeof binding === "string" ? { binding } : {}),
    ...(Array.isArray(outcomes) ? {
      outcomes: outcomes.flatMap((outcome: unknown) => {
        const { key, delivered } = fields(outcome);
        return typeof key === "string" && typeof delivered === "boolean" ? [{ key, delivered }] : [];
      }),
    } : {}),
    ...(comments ? { comments } : {}),
  };
}

const APP_DECISIONS: readonly unknown[] = ["answered", "declined", "stopped", "approved", "revoked", "action_approved", "action_declined", "access_granted"] satisfies AppDecision[];
export const isAppDecision = (value: unknown): value is AppDecision => APP_DECISIONS.includes(value);

const SECRET_STATES: readonly unknown[] = ["pending", "approved", "declined", "stopped", "revoked", "expired", "ended", "failed"] satisfies SecretState[];
const isSites = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length >= 1 && value.length <= MAX_SECRET_SITES && value.every(site => typeof site === "string" && SITE_NAME.test(site));

const WRITE_METHODS: readonly string[] = ["POST", "PUT", "PATCH", "DELETE"];
const isWrites = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length >= 1 && value.length <= WRITE_METHODS.length && value.every(method => typeof method === "string" && WRITE_METHODS.includes(method));

/** A secret line from the service or the history: a valid name and sites, or nothing. */
export function toSecretLine(payload: unknown): SecretLine | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const { name, sites, service, until } = fields(payload);
  if (typeof name !== "string" || !SECRET_NAME.test(name) || !isSites(sites)) return undefined;
  return {
    name, sites: [...sites],
    ...(typeof service === "string" && service.length > 0 && service.length <= 60 ? { service } : {}),
    ...(isoTime(until) ? { until } : {}),
  };
}

function toRequest(payload: unknown): MainRequest {
  const value = fields(payload);
  if (value.kind === "action") return toActionRequest(value);
  const { id, kind, state, askedAt, expiresAt, question, choices, termsOf, snoozedUntil, answer, outside, resolvedAt } = value;
  if (typeof id !== "string" || id.length === 0 || id.length > 64 || !isoTime(askedAt) || !isoTime(expiresAt)) throw new BotsError("failed");
  const comments = toComments(value.comments);
  const common = {
    id, askedAt, expiresAt,
    outside: outside === true,
    undelivered: value.undelivered === true || typeof answer === "string",
    ...(isoTime(resolvedAt) ? { resolvedAt } : {}),
    ...(comments ? { comments } : {}),
  };
  if (kind === "secret") {
    const line = toSecretLine(value);
    if (!line || !SECRET_STATES.includes(state)) throw new BotsError("failed");
    const { why, approveUrl, writes } = value;
    return {
      ...common, ...line, kind, state: state as SecretState,
      ...(typeof why === "string" ? { why } : {}),
      ...(typeof approveUrl === "string" && approveUrl.length <= 2048 && approveUrl.startsWith("https://") ? { approveUrl } : {}),
      ...(isWrites(writes) ? { writes: [...writes] } : {}),
    };
  }
  if (kind !== "ask" || (state !== "pending" && state !== "answered" && state !== "declined" && state !== "stopped" && state !== "expired")) {
    throw new BotsError("failed");
  }
  return {
    ...common, kind, state,
    ...(typeof question === "string" ? { question } : {}),
    ...(Array.isArray(choices) ? { choices: choices.filter((choice): choice is string => typeof choice === "string") } : {}),
    ...(isSha256Hex(termsOf) ? { termsOf } : {}),
    ...(isoTime(snoozedUntil) ? { snoozedUntil } : {}),
  };
}

function toRequests(payload: unknown): MainRequest[] {
  const list = fields(payload).requests;
  if (!Array.isArray(list)) throw new BotsError("failed");
  return list.flatMap((item: unknown) => { try { return [toRequest(item)]; } catch { return []; } });
}

function toAsks(payload: unknown): { enabled: boolean } {
  const { enabled } = fields(payload);
  if (typeof enabled !== "boolean") throw new BotsError("failed");
  return { enabled };
}

export interface BotsApiOptions {
  baseUrl: string;
  getToken: () => string | null;
  fetch?: typeof fetch;
  /** Tests only: the per-call deadline. */
  deadlineMs?: number;
  /** Tests only: the clock the status cache reads. */
  now?: () => number;
}

/**
 * Each bots call answers within this, or fails as `failed` (the caller's retry path). A JSON call is bounded
 * end to end; a reply stream only until its response starts, since a long answer streams for minutes.
 */
export const BOTS_CALL_DEADLINE_MS = 15_000;
/** A successful `bots/status` is reused for this long per session token; failures are never kept. */
export const BOTS_STATUS_TTL_MS = 30_000;

export function createBotsApi({
  baseUrl, getToken, fetch: fetchImpl = (input, init) => globalThis.fetch(input, init), deadlineMs = BOTS_CALL_DEADLINE_MS, now = Date.now,
}: BotsApiOptions): BotsApi {
  const base = baseUrl.replace(/\/$/, "");

  /** `signal` already carries the deadline; `caller` is the caller's own, which decides abort vs. failure. */
  async function request(method: "GET" | "POST" | "PUT", path: string, signal: AbortSignal, caller?: AbortSignal, body?: string): Promise<Response> {
    const token = getToken();
    if (!token) throw new BotsError("signed_out");
    let response: Response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          [DEFAULT_REQUEST_HEADER_NAME]: DEFAULT_REQUEST_HEADER_VALUE,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body,
        signal,
      });
    } catch {
      caller?.throwIfAborted();
      throw new BotsError("failed");
    }
    if (response.status === 401) throw new BotsError("signed_out");
    if (response.status === 400) {
      const refusal = fields(await response.json().catch(() => null)).error;
      if (refusal === "snooze_blocked") throw new BotsSnoozeBlocked();
      if (refusal === "secret_blocked") throw new BotsSecretBlocked();
      throw new BotsError("invalid");
    }
    if (response.status === 404) throw new BotsRouteMissing();
    if (response.status === 503 && fields(await response.json().catch(() => null)).error === "account_erasing") throw new BotsError("account_erasing");
    // The service refuses an app reply for a request that has nothing to deliver (already sent, or not decided).
    if (response.status === 409) {
      const refusal = fields(await response.json().catch(() => null)).error;
      if (refusal === "no_reply") throw new BotsNoReply();
      if (refusal === "held") throw new BotsHeld();
      if (refusal === "terms_changed") throw new BotsTermsChanged();
      if (refusal === "limit_reached") throw new BotsCommentLimit();
    }
    if (!response.ok) throw new BotsError("failed");
    return response;
  }

  async function readJson(response: Response, caller?: AbortSignal): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      caller?.throwIfAborted();
      throw new BotsError("failed");
    }
  }

  /**
   * Settle `work` no later than `signal` aborting, even when the fetch ignores its signal: as the caller's abort
   * when the caller left, otherwise (the deadline) as `failed`, the callers' retry path.
   */
  async function untilAborted<T>(work: Promise<T>, signal: AbortSignal, caller?: AbortSignal): Promise<T> {
    let onAbort = () => {};
    const stopped = new Promise<never>((_, reject) => {
      onAbort = () => reject(caller?.aborted ? caller.reason : new BotsError("failed"));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    stopped.catch(() => {});
    work.catch(() => {});
    try {
      return await Promise.race([work, stopped]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** One JSON call, request and body, under the deadline. A hung call fails as `failed`; a caller's abort still aborts. */
  async function json(method: "GET" | "POST" | "PUT", path: string, caller?: AbortSignal, body?: string): Promise<unknown> {
    const deadline = deadlineSignal(deadlineMs, caller);
    try {
      return await untilAborted((async () => readJson(await request(method, path, deadline.signal, caller, body), caller))(),
        deadline.signal, caller);
    } finally {
      deadline.clear();
    }
  }

  // bots/status per session token: concurrent callers share one request, and a success is reused briefly.
  // Memory only; a new token (sign-in, account switch) is a different key, and the last entry is all that is kept.
  let status: { token: string; at: number; value?: { enabled: boolean }; pending?: Promise<{ enabled: boolean }> } | null = null;
  function sharedStatus(token: string): Promise<{ enabled: boolean }> {
    if (status?.token === token) {
      if (status.value && now() - status.at < BOTS_STATUS_TTL_MS) return Promise.resolve(status.value);
      if (status.pending) return status.pending;
    }
    const entry: NonNullable<typeof status> = { token, at: now() };
    entry.pending = json("GET", "/api/bots/status").then((payload) => ({ enabled: fields(payload).enabled === true })).then(
      (value) => {
        if (status === entry) { entry.value = value; entry.at = now(); entry.pending = undefined; }
        return value;
      },
      (error: unknown) => {
        if (status === entry) status = null;
        throw error;
      },
    );
    status = entry;
    return entry.pending;
  }

  return {
    async getBotsStatus(signal) {
      const token = getToken();
      if (!token) return { enabled: false };
      signal?.throwIfAborted();
      const shared = sharedStatus(token);
      if (!signal) return shared;
      // One caller leaving does not cancel the request the others share.
      let onAbort = () => {};
      const left = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      left.catch(() => {});
      try {
        return await Promise.race([shared, left]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },

    async listMainMessages(signal) {
      return toMessages(await json("GET", "/api/bots/main/messages", signal));
    },

    async getMainWeb(signal) {
      return toWebSettings(await json("GET", "/api/bots/main/web", signal));
    },

    async setMainWeb({ mode, hosts }, signal) {
      return toWebSettings(await json("PUT", "/api/bots/main/web", signal, JSON.stringify({ mode, hosts })));
    },

    async getAsks(signal) {
      return toAsks(await json("GET", "/api/bots/main/asks", signal));
    },

    async setAsks({ enabled }, signal) {
      return toAsks(await json("PUT", "/api/bots/main/asks", signal, JSON.stringify({ enabled })));
    },

    async listRequests(signal) {
      return toRequests(await json("GET", "/api/bots/main/requests", signal));
    },

    async answerRequest(id, decision, signal) {
      const path = `/api/bots/main/requests/${encodeURIComponent(id)}/answer`;
      return toRequest(await json("POST", path, signal, JSON.stringify(decision)));
    },

    async commentRequest(id, text, signal) {
      const path = `/api/bots/main/requests/${encodeURIComponent(id)}/comment`;
      const payload = fields(await json("POST", path, signal, JSON.stringify({ text })));
      if (!isTcapCardComment(payload.comment)) throw new BotsError("failed");
      const { id: commentId, author, text: commentText, at } = payload.comment;
      return { request: toRequest(payload.request), comment: { id: commentId, author, text: commentText, at } };
    },

    async snoozeRequest(id, until, signal) {
      const path = `/api/bots/main/requests/${encodeURIComponent(id)}/snooze`;
      return toRequest(await json("POST", path, signal, JSON.stringify({ until })));
    },

    async sendToMain(text, onEvent, signal, options) {
      // A typed message carries the owner's local date and time zone, as the meeting chat sends them, so the bot reads
      // "today" as the owner does.
      const body = options?.appReply
        ? { appReply: { requestId: options.appReply.requestId } }
        : options?.continuation
          ? { continuation: true }
          : { text, clientContext: currentAgentClientContext() };
      // The deadline covers the wait for the reply to start; the stream itself runs as long as the answer does,
      // and the caller's own abort still cancels it at any point.
      const controller = new AbortController();
      const onCallerAbort = () => controller.abort(signal?.reason);
      if (signal?.aborted) controller.abort(signal.reason);
      else signal?.addEventListener("abort", onCallerAbort, { once: true });
      const startTimer = setTimeout(() => controller.abort(new BotsError("failed")), deadlineMs);
      try {
        const response = await untilAborted(
          request("POST", "/api/bots/main/messages", controller.signal, signal, JSON.stringify(body)), controller.signal, signal);
        clearTimeout(startTimer);
        if (!response.body) throw new BotsError("failed");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let ended = false;
        const push = createMainEventParser((event) => {
          if (ended) return;
          if (event.type === "done" || event.type === "error") ended = true;
          onEvent(event);
        });
        try {
          while (!ended) {
            const { done, value } = await reader.read();
            if (done) {
              push(decoder.decode());
              break;
            }
            push(decoder.decode(value, { stream: true }));
          }
        } catch (cause) {
          signal?.throwIfAborted();
          throw cause instanceof BotsError ? cause : new BotsError("failed");
        } finally {
          void reader.cancel().catch(() => {});
        }
        if (!ended) throw new BotsError("failed");
      } finally {
        clearTimeout(startTimer);
        signal?.removeEventListener("abort", onCallerAbort);
      }
    },
  };
}

// Same backend origin and session store that App.tsx gives the chat (see lib/signatureClient.ts).
const BACKEND_URL = import.meta.env.VITE_BACKEND_URL || `${globalThis.location?.protocol ?? "http:"}//localhost:3014`;

export const botsApi: BotsApi = createBotsApi({
  baseUrl: BACKEND_URL,
  getToken: () => getAppSessionStore().getToken(),
});

export const {
  getBotsStatus, listMainMessages, getMainWeb, setMainWeb, getAsks, setAsks, listRequests, answerRequest,
  commentRequest, snoozeRequest, sendToMain,
} = botsApi;
