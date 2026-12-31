// Main proposing an action (`propose_action`) for its owner to approve on a card. The first kind is one message to
// one or more of the owner's other bots. The gateway takes the box's call, checks it, gives it an id and binds it to
// the owner, the bot, the kind, the recipients and the text; the supervisor collects it into `actions.json`, beside
// the requests of `ask_owner` and outside anything a sandbox mounts. Only the owner's tap on the card approves it, and
// the owner's tap names the binding of what the card showed. The supervisor then has the gateway spend the approval
// (once, and only for that binding) and delivers the message to each recipient by the path `message_bot` takes. Main
// learns the outcome only from a message this service composes. A declined or expired proposal is final: the gateway
// refuses the same proposal from then on.

import { createHash, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import { normalizedQuestion, plainAskText, readAsksEnabled, utcDay } from "./asks";
import { isRecord } from "./guards";
import type { BotLayout } from "./layout";
import { isBotKey, MAIN_KEY } from "./owner";
import { SECRET_NAME, WRITE_METHODS, type WriteMethod } from "./secret-catalog";
import { REQUEST_ID } from "./secret-store";
import {
  hasRawSecret, isTcapCardComment, TCAP_MAX_CARD_COMMENT_CHARS, TCAP_MAX_CARD_COMMENTS, type TcapCardComment,
} from "./tcap/index";
import { untrusted } from "./web";

export const ACTION_KINDS = ["message_bots", "secret_call"] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];
export const MIN_TARGETS = 1;
export const MAX_TARGETS = 8;
export const MAX_ACTION_TEXT = 2000;
export const MAX_BODY_PREVIEW_CHARS = 500;
export const MAX_SECRET_REPLY_CHARS = 8000;
export const MAX_PENDING_ACTIONS = 3;
export const MAX_ACTIONS_PER_DAY = 10;
export const ACTION_EXPIRY_MS = 24 * 60 * 60_000;
/** A send that has not finished by then (the supervisor stopped while sending) is over, with what it recorded. */
export const SENDING_LIMIT_MS = 15 * 60_000;
/** How long an outcome Main has not been told is kept. */
const REPLY_KEEP_MS = 12 * 60 * 60_000;
/** Metadata (recipients, state, hashes; no message text) of a finished proposal is kept this long, and at most this many. */
const META_KEEP_MS = 7 * 24 * 60 * 60_000;
const META_KEEP_COUNT = 200;
const LISTED_RESOLVED = 20;

/** Fixed sentences for the model. Never the message, a name, or anything the owner wrote. */
export const ACTION_ERRORS = {
  off: "The owner hasn't allowed requests from you. Carry on without proposing.",
  invalid: `A proposal names ${MIN_TARGETS} to ${MAX_TARGETS} different bots you can message and a message of 1 to ${MAX_ACTION_TEXT} characters.`,
  final: "The owner already declined this, or it expired. Don't propose it again, reword it or send it bot by bot.",
  pending: "Too many open requests for now. Carry on without proposing.",
  daily: "You've made enough requests for today. Carry on without proposing.",
} as const;

const listKeys = (keys: readonly string[]): string => keys.length < 2 ? keys.join("") : `${keys.slice(0, -1).join(", ")} and ${keys.at(-1)}`;

/** What the supervisor tells Main once a proposal is decided: fixed text around the recipients' keys or secret call metadata. */
export const ACTION_REPLIES = {
  sent: (delivered: readonly string[]) => `The owner approved your proposal. Your message was delivered to ${listKeys(delivered)}.`,
  partly: (delivered: readonly string[], failed: readonly string[]) =>
    `The owner approved your proposal. Your message was delivered to ${listKeys(delivered)}. It could not be delivered to ${listKeys(failed)}.`,
  notSent: "The owner approved your proposal, but it could not be sent. Nothing was delivered. Don't send it bot by bot.",
  declined: "The owner declined your proposal. Nothing was sent. Don't propose it again unless they bring it up.",
  secretDeclined: (secretName: string, host: string) =>
    `The owner declined your write call with ${secretName} to ${host}. Nothing was sent. Don't try it again unless they bring it up.`,
  secretFailed: (secretName: string, host: string) =>
    `The owner approved your write call with ${secretName} to ${host}, but the request could not be completed.`,
} as const;

const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/gu;

/**
 * A message from the box as plain text that keeps its lines: line separators become line breaks, every other control,
 * bidirectional or format character goes, trailing spaces go, three or more line breaks become two, ends are trimmed.
 * Undefined when the result is empty or longer than `max` characters. Nothing is truncated.
 */
export function plainMessage(input: unknown, max: number): string | undefined {
  if (typeof input !== "string" || input.length > max * 8) return undefined;
  const text = input
    // eslint-disable-next-line no-control-regex -- vertical tab and form feed are line breaks here
    .replace(/\r\n?|[\u000b\u000c\u0085\u2028\u2029]/g, "\n")
    .replace(/\t/g, " ")
    .split("\n").map(line => line.replace(UNSAFE, "").replace(/ +$/, "")).join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const length = [...text].length;
  return length >= 1 && length <= max ? text : undefined;
}

/** The recipients of a proposal: distinct sibling keys, in a fixed order, or undefined. Main is never one. */
export function checkedTargets(input: unknown): string[] | undefined {
  if (!Array.isArray(input) || input.length < MIN_TARGETS || input.length > MAX_TARGETS) return undefined;
  if (!input.every((key): key is string => typeof key === "string" && isBotKey(key) && key !== MAIN_KEY)) return undefined;
  const targets = [...new Set(input)].sort();
  return targets.length === input.length ? targets : undefined;
}

/** Bounded plain-text preview of a request body for the owner's confirmation card (never contains secret values). */
export function bodyPreviewOf(body: string | undefined): string | undefined {
  if (!body) return undefined;
  const cleaned = body
    // eslint-disable-next-line no-control-regex
    .replace(/\r\n?|[\u000b\u000c\u0085\u2028\u2029]/g, "\n")
    .replace(/\t/g, " ")
    .split("\n").map(line => line.replace(UNSAFE, "").replace(/ +$/, "")).join("\n")
    .trim();
  if (!cleaned) return undefined;
  const chars = [...cleaned];
  return chars.length <= MAX_BODY_PREVIEW_CHARS ? cleaned : `${chars.slice(0, MAX_BODY_PREVIEW_CHARS - 1).join("")}…`;
}

/** Bounds and frames an approved call's response after the gateway has cleaned its fields. */
function formatSecretCallReply(text: string): string {
  if (text.length > MAX_SECRET_REPLY_CHARS) {
    let count = 0;
    let end = 0;
    for (const char of text) {
      if (count++ === MAX_SECRET_REPLY_CHARS) {
        text = `${text.slice(0, end)}\n[truncated]`;
        break;
      }
      end += char.length;
    }
  }
  return untrusted("service response", text);
}

/** Validated template for a mutating call_with_secret awaiting owner confirmation. Never holds a plaintext secret value. */
export interface SecretCallPayload {
  kind: "secret_call";
  secretId: string;
  secretName: string;
  method: WriteMethod;
  url: string;
  host: string;
  path: string;
  headers: ReadonlyArray<readonly [string, string]>;
  body?: string;
}

/** Summary fields shown on the owner's confirmation card (never raw headers or full body). */
export interface SecretCallView {
  secretName: string;
  method: WriteMethod;
  host: string;
  path: string;
  bodyPreview?: string;
}

/** What one proposal is, as the gateway binds it and the supervisor checks it again before sending. */
export type ActionPayload =
  | { kind: "message_bots"; targets: readonly string[]; text: string }
  | SecretCallPayload;

function canonicalSecretHeaders(headers: ReadonlyArray<readonly [string, string]>): [string, string][] {
  return [...headers]
    .map(([name, value]): [string, string] => [name.toLowerCase(), value])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * The binding of an approval: the owner (the id of their Main), the bot, the kind, and the exact payload fields.
 * For `secret_call`, binds (ownerId, botId, "secret_call", secretName, method, canonicalUrl, canonicalHeaders, bodyHash).
 * The card's tap names it, the supervisor recomputes it from what it is about to send, and the gateway spends only it.
 */
export function actionBinding(ownerId: string, botId: string, payload: ActionPayload): string {
  if (payload.kind === "secret_call") {
    return createHash("sha256").update(JSON.stringify([
      "tinycloud-action/1",
      ownerId,
      botId,
      "secret_call",
      payload.secretId,
      payload.secretName,
      payload.method,
      payload.url,
      canonicalSecretHeaders(payload.headers),
      payload.body === undefined ? null : sha256Hex(payload.body),
    ])).digest("hex");
  }
  return createHash("sha256").update(JSON.stringify(["tinycloud-action/1", ownerId, botId, payload.kind, [...payload.targets].sort(), payload.text])).digest("hex");
}

/** The same proposal, whatever its id or wording of case, punctuation and spacing: a declined or expired one is final. */
export function actionHash(payload: ActionPayload): string {
  if (payload.kind === "secret_call") {
    return createHash("sha256").update(JSON.stringify([
      "tinycloud-action-final/1",
      "secret_call",
      payload.secretId,
      payload.secretName,
      payload.method,
      payload.url,
      payload.body === undefined ? null : sha256Hex(payload.body),
    ])).digest("hex");
  }
  return createHash("sha256").update(JSON.stringify(["tinycloud-action-final/1", payload.kind, [...payload.targets].sort(), normalizedQuestion(payload.text)])).digest("hex");
}

/** A checked proposal as the gateway hands it over. */
export type NewAction = ActionPayload & {
  id: string;
  binding: string;
  askedAt: number;
  expiresAt?: number;
  outside: boolean;
};

const ACTION_ID = /^[0-9a-f]{24}$/;
const HASH = /^[0-9a-f]{64}$/;
const SITE_HOST = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;

function validSecretHeaders(value: unknown): [string, string][] | undefined {
  if (!Array.isArray(value) || value.length > 32) return undefined;
  const out: [string, string][] = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || typeof entry[1] !== "string") return undefined;
    out.push([entry[0], entry[1]]);
  }
  return out;
}

export function parseNewActions(input: unknown): NewAction[] | undefined {
  if (!isRecord(input) || !Array.isArray(input.actions) || input.actions.length > MAX_PENDING_ACTIONS) return undefined;
  const actions: NewAction[] = [];
  for (const action of input.actions) {
    if (!isRecord(action) || typeof action.id !== "string" || !ACTION_ID.test(action.id) || typeof action.outside !== "boolean") return undefined;
    if (!ACTION_KINDS.some(kind => kind === action.kind) || typeof action.binding !== "string" || !HASH.test(action.binding)) return undefined;
    if (!Number.isSafeInteger(action.askedAt) || (action.askedAt as number) <= 0) return undefined;
    if (action.kind === "secret_call") {
      const headers = validSecretHeaders(action.headers);
      if (typeof action.secretId !== "string" || !REQUEST_ID.test(action.secretId)
        || typeof action.secretName !== "string" || !SECRET_NAME.test(action.secretName)
        || typeof action.method !== "string" || !WRITE_METHODS.includes(action.method as WriteMethod)
        || typeof action.url !== "string" || !action.url.startsWith("https://") || action.url.length > 2048
        || typeof action.host !== "string" || !SITE_HOST.test(action.host)
        || typeof action.path !== "string" || !action.path.startsWith("/") || action.path.length > 2048
        || !headers
        || (action.body !== undefined && (typeof action.body !== "string" || action.body.length > 1024 * 1024))) return undefined;
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(action.url);
      } catch {
        return undefined;
      }
      if (parsedUrl.protocol !== "https:" || parsedUrl.username !== "" || parsedUrl.password !== ""
        || parsedUrl.href !== action.url
        || parsedUrl.hostname.toLowerCase() !== action.host
        || `${parsedUrl.pathname}${parsedUrl.search}` !== action.path) return undefined;
      const askedAt = action.askedAt as number;
      if (action.expiresAt !== undefined) {
        if (typeof action.expiresAt !== "number" || !Number.isSafeInteger(action.expiresAt)
          || action.expiresAt <= askedAt || action.expiresAt > askedAt + ACTION_EXPIRY_MS) return undefined;
      }
      actions.push({
        id: action.id,
        kind: "secret_call",
        secretId: action.secretId,
        secretName: action.secretName,
        method: action.method as WriteMethod,
        url: action.url,
        host: action.host,
        path: action.path,
        headers,
        ...(action.body !== undefined ? { body: action.body } : {}),
        binding: action.binding,
        askedAt,
        ...(action.expiresAt !== undefined ? { expiresAt: action.expiresAt } : {}),
        outside: action.outside,
      });
      continue;
    }
    const targets = checkedTargets(action.targets);
    const text = plainMessage(action.text, MAX_ACTION_TEXT);
    if (!targets || text === undefined || text !== action.text) return undefined;
    actions.push({ id: action.id, kind: "message_bots", targets, text, binding: action.binding, askedAt: action.askedAt as number, outside: action.outside });
  }
  return actions;
}

/** The supervisor's push: the recipients Main may name this turn (absent: unchanged), counts, and final proposals. */
export interface ActionsPush {
  keys?: string[];
  pending: number;
  day: string;
  today: number;
  final: string[];
}

export function parseActionsPush(input: unknown): ActionsPush | undefined {
  if (!isRecord(input)) return undefined;
  const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100_000;
  if (!count(input.pending) || !count(input.today) || typeof input.day !== "string" || !/^\d{4}-\d\d-\d\d$/.test(input.day)) return undefined;
  if (!Array.isArray(input.final) || input.final.length > META_KEEP_COUNT || !input.final.every(hash => typeof hash === "string" && HASH.test(hash))) return undefined;
  let keys: string[] | undefined;
  if (input.keys !== undefined) {
    if (!Array.isArray(input.keys) || input.keys.length > 64 || !input.keys.every(key => typeof key === "string" && isBotKey(key))) return undefined;
    keys = [...input.keys as string[]];
  }
  return { ...(keys ? { keys } : {}), pending: input.pending, day: input.day, today: input.today, final: [...input.final as string[]] };
}

/**
 * `sending`: approved, the approval spent or being spent, delivery under way. `done`: over, with one outcome per
 * recipient. `stopped`: closed while pending because the owner turned requests off.
 */
export type ActionState = "pending" | "sending" | "done" | "declined" | "expired" | "stopped";
const ACTION_STATES: readonly ActionState[] = ["pending", "sending", "done", "declined", "expired", "stopped"];

export interface ActionOutcome {
  key: string;
  delivered: boolean;
}

interface StoredSecretCall {
  secretId: string;
  secretName: string;
  method: WriteMethod;
  host: string;
  path: string;
  /** Kept only while pending/sending; wiped immediately on resolve, decline, expiry, or cancel. */
  url?: string;
  headers?: [string, string][];
  body?: string;
  bodyPreview?: string;
  /** Outcome recorded once executed; wiped once delivered to Main. */
  ok?: boolean;
  replyText?: string;
}

interface StoredAction {
  id: string;
  kind: ActionKind;
  state: ActionState;
  askedAt: number;
  expiresAt: number;
  resolvedAt?: number;
  outside: boolean;
  binding: string;
  /** For finality: kept after the text is gone. */
  hash: string;
  targets: string[];
  /** Kept only until the proposal is over. */
  text?: string;
  outcomes?: ActionOutcome[];
  /** For secret_call proposals: template while pending/sending, metadata only once resolved. */
  secretCall?: StoredSecretCall;
  /** Done or declined, and Main has not been told yet. */
  undelivered?: true;
  /** Non-answering inline comments attached while pending; never resolve or approve the action. */
  comments?: TcapCardComment[];
}

/** A proposal as the owner's app sees it. Times are ISO 8601 UTC. The card is made from these fields. */
export interface ActionRequest {
  id: string;
  kind: "action";
  action: ActionKind;
  state: ActionState;
  askedAt: string;
  expiresAt: string;
  outside: boolean;
  resolvedAt?: string;
  targets: string[];
  /** The message, while pending: shown as written and labelled as Main's. */
  text?: string;
  /** For secret_call: exact method, host, path, secretName, and bounded body preview while pending. */
  secretCall?: SecretCallView;
  /** For secret_call once done: whether the request succeeded. */
  secretOk?: boolean;
  /** While pending: what the owner's tap must name. */
  binding?: string;
  outcomes?: ActionOutcome[];
  /** Non-answering inline comments while pending. */
  comments?: TcapCardComment[];
  undelivered?: true;
}

/** What a decided proposal says to Main: the composed message and which decision it carries. */
export interface ActionReply {
  text: string;
  decision: "action_approved" | "action_declined";
}

export type ActionResult = { ok: true; request: ActionRequest } | { ok: false; error: "not_pending" | "invalid" };

export type CommentActionResult =
  | { ok: true; request: ActionRequest; comment: TcapCardComment }
  | { ok: false; error: "not_pending" | "invalid" | "secret_blocked" | "limit_reached" };

/** The owner's Send approves only the stored payload named by the card's binding. */
export type ApproveResult = ActionResult;

/** The owner's tap on Send: `{ decision: "approve", binding }`, and the recipients the backend admits for Main's turn. */
export function parseApproveInput(input: unknown): { binding: string; keys: unknown } | undefined {
  if (!isRecord(input) || input.decision !== "approve" || typeof input.binding !== "string" || !HASH.test(input.binding)) return undefined;
  if (Object.keys(input).some(key => key !== "decision" && key !== "binding" && key !== "messageableBotKeys")) return undefined;
  return { binding: input.binding, keys: input.messageableBotKeys };
}

export const actionsFile = (layout: BotLayout): string => join(layout.dataDir, "actions.json");

function wipeSecretCall(secretCall: StoredSecretCall | undefined): void {
  if (!secretCall) return;
  delete secretCall.url;
  delete secretCall.headers;
  delete secretCall.body;
  delete secretCall.bodyPreview;
}

function validStored(value: unknown): value is StoredAction {
  if (!isRecord(value) || typeof value.id !== "string" || !ACTION_ID.test(value.id) || !ACTION_KINDS.some(kind => kind === value.kind)
    || !ACTION_STATES.some(state => state === value.state) || !Number.isSafeInteger(value.askedAt) || !Number.isSafeInteger(value.expiresAt)
    || typeof value.outside !== "boolean" || typeof value.binding !== "string" || typeof value.hash !== "string"
    || !Array.isArray(value.targets) || !value.targets.every(key => typeof key === "string")) return false;
  if (value.comments !== undefined && (!Array.isArray(value.comments) || value.comments.length > TCAP_MAX_CARD_COMMENTS || !value.comments.every(isTcapCardComment))) return false;
  if (value.kind === "secret_call") {
    const sc = value.secretCall;
    if (!isRecord(sc) || typeof sc.secretId !== "string" || !REQUEST_ID.test(sc.secretId)
      || typeof sc.secretName !== "string" || !SECRET_NAME.test(sc.secretName)
      || typeof sc.method !== "string" || !WRITE_METHODS.includes(sc.method as WriteMethod)
      || typeof sc.host !== "string" || !SITE_HOST.test(sc.host)
      || typeof sc.path !== "string" || !sc.path.startsWith("/")) return false;
  }
  return true;
}

/**
 * One bot's proposals in `actions.json`, read and written whole on every operation. Every operation first settles the
 * clock: a pending proposal past its 24 hours expires and loses its text; a send cut short by a stop is over with what
 * it recorded; an outcome Main has not been told within 12 hours is dropped; old metadata goes.
 */
export class ActionStore {
  readonly #layout: BotLayout;
  readonly #now: () => number;

  constructor(layout: BotLayout, now: () => number = Date.now) {
    this.#layout = layout;
    this.#now = now;
  }

  #read(): StoredAction[] {
    const file = actionsFile(this.#layout);
    try {
      if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return [];
      const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
      return isRecord(saved) && Array.isArray(saved.actions) ? saved.actions.filter(validStored) : [];
    } catch {
      return [];
    }
  }

  #settle(actions: StoredAction[]): boolean {
    const now = this.#now();
    let changed = false;
    for (const action of actions) {
      if (action.state === "pending" && action.expiresAt <= now) {
        action.state = "expired";
        action.resolvedAt = action.expiresAt;
        delete action.text;
        delete action.comments;
        wipeSecretCall(action.secretCall);
        changed = true;
      }
      if (action.state === "sending" && (action.resolvedAt ?? 0) + SENDING_LIMIT_MS <= now) {
        if (action.kind === "secret_call") this.#finishSecret(action, false, undefined);
        else this.#finish(action, action.outcomes ?? []);
        changed = true;
      }
      if (action.undelivered && (action.resolvedAt ?? 0) + REPLY_KEEP_MS <= now) {
        delete action.undelivered;
        if (action.secretCall) delete action.secretCall.replyText;
        changed = true;
      }
    }
    const open = (action: StoredAction) => action.state === "pending" || action.state === "sending";
    const kept = actions.filter(action => open(action) || (action.resolvedAt ?? action.askedAt) + META_KEEP_MS > now);
    const resolved = kept.filter(action => !open(action)).sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0));
    const drop = new Set(resolved.slice(META_KEEP_COUNT));
    const next = kept.filter(action => !drop.has(action));
    if (next.length !== actions.length) {
      actions.splice(0, actions.length, ...next);
      changed = true;
    }
    return changed;
  }

  /** Over: every recipient without a recorded delivery counts as not delivered. */
  #finish(action: StoredAction, outcomes: ActionOutcome[]): void {
    action.state = "done";
    action.outcomes = action.targets.map(key => ({ key, delivered: outcomes.some(outcome => outcome.key === key && outcome.delivered) }));
    action.undelivered = true;
    delete action.text;
  }

  /** Over for secret_call: wipes template headers/body/url immediately and frames external outcome for Main. */
  #finishSecret(action: StoredAction, ok: boolean, replyText: string | undefined): void {
    action.state = "done";
    action.undelivered = true;
    wipeSecretCall(action.secretCall);
    if (action.secretCall) {
      action.secretCall.ok = ok;
      if (replyText === undefined) delete action.secretCall.replyText;
      // A redirect already carries a framed address, separate from the gateway's own words.
      else action.secretCall.replyText = ok ? formatSecretCallReply(replyText) : replyText;
    }
  }

  #load(): StoredAction[] {
    const actions = this.#read();
    if (this.#settle(actions)) this.#save(actions);
    return actions;
  }

  #save(actions: StoredAction[]): void {
    mkdirSync(this.#layout.dataDir, { recursive: true, mode: 0o700 });
    const file = actionsFile(this.#layout);
    const fresh = `${file}.new`;
    const handle = openSync(fresh, "w", 0o600);
    try {
      writeSync(handle, JSON.stringify({ v: 1, actions }));
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    renameSync(fresh, file);
  }

  has(id: string): boolean {
    return this.#load().some(action => action.id === id);
  }

  kindOf(id: string): ActionKind | undefined {
    return this.#load().find(action => action.id === id)?.kind;
  }

  /** Records proposals the gateway collected; one already held (same id) is not added twice. */
  ingest(incoming: NewAction[]): void {
    const actions = this.#load();
    let changed = false;
    for (const action of incoming) {
      if (actions.some(held => held.id === action.id)) continue;
      if (action.kind === "secret_call") {
        const preview = bodyPreviewOf(action.body);
        const expiresAt = action.expiresAt !== undefined
          ? Math.min(action.askedAt + ACTION_EXPIRY_MS, action.expiresAt)
          : action.askedAt + ACTION_EXPIRY_MS;
        actions.push({
          id: action.id,
          kind: "secret_call",
          state: "pending",
          askedAt: action.askedAt,
          expiresAt,
          outside: action.outside,
          binding: action.binding,
          hash: actionHash(action),
          targets: [],
          secretCall: {
            secretId: action.secretId,
            secretName: action.secretName,
            method: action.method,
            host: action.host,
            path: action.path,
            url: action.url,
            headers: action.headers.map(([k, v]) => [k, v]),
            ...(action.body !== undefined ? { body: action.body } : {}),
            ...(preview !== undefined ? { bodyPreview: preview } : {}),
          },
        });
      } else {
        actions.push({
          id: action.id, kind: action.kind, state: "pending", askedAt: action.askedAt, expiresAt: action.askedAt + ACTION_EXPIRY_MS,
          outside: action.outside, binding: action.binding, hash: actionHash(action), targets: [...action.targets], text: action.text,
        });
      }
      changed = true;
    }
    if (changed) {
      this.#settle(actions);
      this.#save(actions);
    }
  }

  #view(action: StoredAction): ActionRequest {
    const comments = action.state === "pending" && action.comments?.length
      ? { comments: action.comments.map(entry => ({ ...entry })) }
      : {};
    if (action.kind === "secret_call" && action.secretCall) {
      const pending = action.state === "pending" && action.secretCall.url !== undefined;
      return {
        id: action.id,
        kind: "action",
        action: "secret_call",
        state: action.state,
        askedAt: new Date(action.askedAt).toISOString(),
        expiresAt: new Date(action.expiresAt).toISOString(),
        outside: action.outside,
        ...(action.resolvedAt !== undefined ? { resolvedAt: new Date(action.resolvedAt).toISOString() } : {}),
        targets: [],
        secretCall: {
          secretName: action.secretCall.secretName,
          method: action.secretCall.method,
          host: action.secretCall.host,
          path: action.secretCall.path,
          ...(pending && action.secretCall.bodyPreview !== undefined ? { bodyPreview: action.secretCall.bodyPreview } : {}),
        },
        ...(action.state === "done" && typeof action.secretCall.ok === "boolean" ? { secretOk: action.secretCall.ok } : {}),
        ...(pending ? { binding: action.binding } : {}),
        ...comments,
        ...(action.undelivered ? { undelivered: true as const } : {}),
      };
    }
    const pending = action.state === "pending" && action.text !== undefined;
    return {
      id: action.id, kind: "action", action: action.kind, state: action.state,
      askedAt: new Date(action.askedAt).toISOString(), expiresAt: new Date(action.expiresAt).toISOString(), outside: action.outside,
      ...(action.resolvedAt !== undefined ? { resolvedAt: new Date(action.resolvedAt).toISOString() } : {}),
      targets: [...action.targets],
      ...(pending ? { text: action.text, binding: action.binding } : {}),
      ...(action.outcomes ? { outcomes: action.outcomes.map(outcome => ({ ...outcome })) } : {}),
      ...comments,
      ...(action.undelivered ? { undelivered: true as const } : {}),
    };
  }

  /** Open first (oldest first), then the most recent finished. */
  list(): ActionRequest[] {
    const actions = this.#load();
    const open = actions.filter(action => action.state === "pending" || action.state === "sending").sort((a, b) => a.askedAt - b.askedAt);
    const resolved = actions.filter(action => action.state !== "pending" && action.state !== "sending")
      .sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0)).slice(0, LISTED_RESOLVED);
    return [...open, ...resolved].map(action => this.#view(action));
  }

  /** The owner's Don't send / Don't allow: final, wipes stored payload immediately, and Main is told. */
  decline(id: string): ActionResult {
    const actions = this.#load();
    const action = actions.find(held => held.id === id);
    if (!action || action.state !== "pending") return { ok: false, error: "not_pending" };
    action.state = "declined";
    action.resolvedAt = this.#now();
    action.undelivered = true;
    delete action.text;
    delete action.comments;
    wipeSecretCall(action.secretCall);
    this.#save(actions);
    return { ok: true, request: this.#view(action) };
  }

  /**
   * Appends a non-answering inline comment to a pending proposal. Never transitions `state` out of `"pending"`
   * and never approves, declines, or executes the proposal.
   */
  comment(id: string, text: string, author: "owner" | "bot" = "owner"): CommentActionResult {
    const actions = this.#load();
    const action = actions.find(held => held.id === id);
    if (!action || action.state !== "pending") return { ok: false, error: "not_pending" };
    const cleaned = plainAskText(text, TCAP_MAX_CARD_COMMENT_CHARS);
    if (cleaned === undefined) return { ok: false, error: "invalid" };
    if (hasRawSecret(text) || hasRawSecret(cleaned)) return { ok: false, error: "secret_blocked" };
    if ((action.comments?.length ?? 0) >= TCAP_MAX_CARD_COMMENTS) return { ok: false, error: "limit_reached" };
    const entry: TcapCardComment = {
      id: randomBytes(12).toString("hex"),
      author,
      text: cleaned,
      at: new Date(this.#now()).toISOString(),
    };
    action.comments = [...(action.comments ?? []), entry];
    this.#save(actions);
    return { ok: true, request: this.#view(action), comment: entry };
  }

  /**
   * The owner's Send / Allow once on a pending, unexpired proposal. `binding` is what the card showed; it must equal
   * the stored one, and the stored one must still be the binding of the stored payload. The proposal becomes `sending`
   * here, so a second tap is refused; the payload to execute is handed back with it.
   */
  approve(id: string, binding: string, ownerId: string): { ok: true; request: ActionRequest; payload: ActionPayload } | { ok: false; error: "not_pending" | "invalid" } {
    const actions = this.#load();
    const action = actions.find(held => held.id === id);
    if (!action || action.state !== "pending") return { ok: false, error: "not_pending" };
    let payload: ActionPayload;
    if (action.kind === "secret_call") {
      const sc = action.secretCall;
      if (!sc || !sc.url || !sc.headers) return { ok: false, error: "not_pending" };
      payload = {
        kind: "secret_call",
        secretId: sc.secretId,
        secretName: sc.secretName,
        method: sc.method,
        url: sc.url,
        host: sc.host,
        path: sc.path,
        headers: sc.headers.map(([k, v]) => [k, v] as const),
        ...(sc.body !== undefined ? { body: sc.body } : {}),
      };
    } else {
      if (action.text === undefined) return { ok: false, error: "not_pending" };
      payload = { kind: "message_bots", targets: [...action.targets], text: action.text };
    }
    if (binding !== action.binding || actionBinding(ownerId, this.#layout.botId, payload) !== action.binding) return { ok: false, error: "invalid" };
    action.state = "sending";
    action.resolvedAt = this.#now();
    delete action.comments;
    this.#save(actions);
    return { ok: true, request: this.#view(action), payload };
  }

  /** The send is over with these outcomes. Only a proposal that is sending can finish, once. */
  finish(id: string, outcomes: ActionOutcome[]): void {
    const actions = this.#load();
    const action = actions.find(held => held.id === id);
    if (action?.state !== "sending") return;
    this.#finish(action, outcomes);
    this.#save(actions);
  }

  /** Secret call execution finished: wipes stored headers/body immediately and records redacted outcome. */
  finishSecretCall(id: string, ok: boolean, replyText?: string): void {
    const actions = this.#load();
    const action = actions.find(held => held.id === id);
    if (action?.state !== "sending" || action.kind !== "secret_call") return;
    this.#finishSecret(action, ok, replyText);
    this.#save(actions);
  }

  /**
   * The owner turned asks off: pending `message_bots` proposals close without a message to Main.
   * Pending `secret_call` write confirmations stay open because they guard an approved secret write rather than
   * unsolicited questions.
   */
  cancelPending(includeSecretCalls = false): number {
    const actions = this.#load();
    let stopped = 0;
    for (const action of actions) {
      if (action.state !== "pending") continue;
      if (!includeSecretCalls && action.kind === "secret_call") continue;
      action.state = "stopped";
      action.resolvedAt = this.#now();
      delete action.text;
      delete action.comments;
      wipeSecretCall(action.secretCall);
      stopped++;
    }
    if (stopped > 0) this.#save(actions);
    return stopped;
  }

  /** The message for Main, composed from the stored outcome; undefined unless decided and not yet told. */
  reply(id: string): ActionReply | undefined {
    const action = this.#load().find(held => held.id === id);
    if (!action?.undelivered) return undefined;
    if (action.kind === "secret_call" && action.secretCall) {
      if (action.state === "declined") {
        return { text: ACTION_REPLIES.secretDeclined(action.secretCall.secretName, action.secretCall.host), decision: "action_declined" };
      }
      if (action.state !== "done") return undefined;
      const text = action.secretCall.replyText ?? ACTION_REPLIES.secretFailed(action.secretCall.secretName, action.secretCall.host);
      return { text, decision: "action_approved" };
    }
    if (action.state === "declined") return { text: ACTION_REPLIES.declined, decision: "action_declined" };
    if (action.state !== "done") return undefined;
    const delivered = (action.outcomes ?? []).filter(outcome => outcome.delivered).map(outcome => outcome.key);
    const failed = (action.outcomes ?? []).filter(outcome => !outcome.delivered).map(outcome => outcome.key);
    const text = delivered.length === 0 ? ACTION_REPLIES.notSent : failed.length === 0 ? ACTION_REPLIES.sent(delivered) : ACTION_REPLIES.partly(delivered, failed);
    return { text, decision: "action_approved" };
  }

  delivered(id: string): void {
    const actions = this.#load();
    const action = actions.find(held => held.id === id);
    if (!action?.undelivered) return;
    delete action.undelivered;
    if (action.secretCall) delete action.secretCall.replyText;
    this.#save(actions);
  }

  /** What the gateway holds its limits and finality from. Declined and expired proposals stay final while their metadata is kept. */
  push(): Omit<ActionsPush, "keys"> {
    const actions = this.#load();
    const day = utcDay(this.#now());
    return {
      pending: actions.filter(action => action.state === "pending").length,
      day,
      today: actions.filter(action => utcDay(action.askedAt) === day).length,
      final: [...new Set(actions.filter(action => action.state === "declined" || action.state === "expired").map(action => action.hash))],
    };
  }
}

/** The supervisor's calls to the gateway's control socket for proposals. */
export interface ActionsGateway {
  drain(): Promise<unknown>;
  push(body: ActionsPush): Promise<void>;
}

const chains = new Map<string, Promise<unknown>>();

function inOrder<T>(botId: string, task: () => Promise<T>): Promise<T> {
  const run = (chains.get(botId) ?? Promise.resolve()).catch(() => {}).then(task);
  chains.set(botId, run);
  void run.catch(() => {}).finally(() => { if (chains.get(botId) === run) chains.delete(botId); });
  return run;
}

/**
 * Collects new proposals, stores them while the owner's setting for requests is on (dropped while it is off), then
 * gives the gateway the counts, the final proposals and, at the start of a turn, the recipients Main may name. One at
 * a time per bot.
 */
export function syncActions(layout: BotLayout, gateway: ActionsGateway, keys?: readonly string[], now: () => number = Date.now): Promise<void> {
  return inOrder(layout.botId, async () => {
    const store = new ActionStore(layout, now);
    const collected = parseNewActions(await gateway.drain());
    const asksOn = readAsksEnabled(layout);
    // Secret write confirmations are ingested regardless of asks.enabled; message_bots proposals follow asks.enabled.
    const admitted = collected?.filter(action => action.kind === "secret_call" || asksOn);
    if (admitted?.length) store.ingest(admitted);
    await gateway.push({ ...store.push(), ...(keys ? { keys: [...keys] } : {}) });
  });
}
