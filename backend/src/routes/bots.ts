// /api/bots — tiny bots slice 1 (TC-2808): the owner's Main bot, proxied to the bots service.
//
// The owner is always the authenticated session address; the body and request headers never choose it.
// Each call to the service is signed (bots-signed-call.ts). Message content is neither logged nor stored here.

import { botsConnectFetch, validateBotsConnectHost } from "../bots-transport";
import { type Environment, signedCallHeader } from "../bots-signed-call";
import { Router } from "express";
import { feedPostCommand, feedPostsAcceptV2, feedPostsView, feedTaskAcceptV2, feedTaskCommand, feedTasksView } from "@tinyboilerplate/core";
import {
  isSha256Hex, isTcapCardComment, TCAP_MAX_CARD_COMMENT_CHARS, TCAP_MAX_CARD_COMMENTS,
  type TcapCardComment, type TcapSnoozeBlockReason,
} from "@tinyboilerplate/core/tcap";
import type { Request, RequestHandler, Response } from "express";
import { botCaps, CAP_MODE, type CapMode, type PlanName } from "../bot-caps";
import { isBotActivityRecord } from "../bot-history.js";
import { BOT_KEY, MAIN_BOT_KEY, MAIN_BOT_NAME, orderedBots, publicBot, publicDeleted, type Bot, type BotsRegistry } from "../bots-registry";
import { clientContextFrom } from "../client-context";
import { sanitizeSseBlock } from "../web-host";

export interface BotsConfig {
  serviceUrl: string;
  serviceSecret: string;
  /** The environment of the service at serviceUrl, signed into every call. Default `private`. */
  environment?: Environment;
  accountAllowed: (address: string) => boolean;
  /** Overall proxy deadline, at least the configured bot turn budget plus transport/ startup margin. */
  postTimeoutMs: number;
  fetchImpl?: typeof fetch;
  onTurnFinished?: () => void;
  /** Recover an enrolled sibling's existing grant after the supervisor restarts before the first turn. */
  restoreHistory?: (address: string, key: string) => Promise<boolean>;
  /** Hydrate per-bot sovereign state into an empty supervisor disk before the first turn (Slice 1B seam). */
  hydrateState?: (address: string, key: string) => Promise<boolean>;
  /** Current owner-scoped admission for an outgoing turn, supplied by the registry. */
  listForTurn?: (ownerDid: string, sourceKey: string) => Promise<string[]>;
  /** The name the owner sees for the bot a turn goes to, supplied by the registry; it only words the bot's prompt. */
  nameForTurn?: (ownerDid: string, key: string) => Promise<string | undefined>;
  /** TC-4416: stops every call this backend signs for an address while its erase runs. Absent when there is no erase. */
  callGate?: BotsCallGate;
}

/**
 * TC-4416: the bots service re-creates a bot for any signed call, so no call of the backend's own may reach it for an
 * address while that address is being erased. `enter` is taken for the length of one call (or one request that makes
 * calls) and refused while the erase is unfinished; `settle` waits for the calls already begun. The erase's own calls
 * (the owner-wide erase, the sibling deletions) do not enter: they are what the gate protects.
 */
export class BotsCallGate {
  readonly #active = new Map<string, Set<Promise<void>>>();
  readonly #pending: (address: string) => boolean;
  readonly #erasedSince: (address: string, atMs: number) => boolean;

  readonly #settleLimitMs: number;
  readonly #timer: (ms: number) => { elapsed: Promise<void>; cancel: () => void };

  constructor(ports: {
    pending: (address: string) => boolean;
    erasedSince: (address: string, atMs: number) => boolean;
    /** How long `settle` waits for work in flight. Default 60 s. */
    settleLimitMs?: number;
    /** The clock `settle` is bounded by. Default: a timer that does not keep the process alive. */
    timer?: (ms: number) => { elapsed: Promise<void>; cancel: () => void };
  }) {
    this.#pending = ports.pending;
    this.#erasedSince = ports.erasedSince;
    this.#settleLimitMs = ports.settleLimitMs ?? 60_000;
    this.#timer = ports.timer ?? (ms => {
      let handle: ReturnType<typeof setTimeout> | undefined;
      const elapsed = new Promise<void>(resolve => { handle = setTimeout(resolve, ms); handle.unref(); });
      return { elapsed, cancel: () => clearTimeout(handle) };
    });
  }

  /**
   * True while calls for the address are stopped: its erase is unfinished, or (with `since`) an erase happened at or
   * after `since`, the time a pass that holds a list of addresses began.
   */
  stopped(address: string, since?: number): boolean {
    return this.#pending(address) || (since !== undefined && this.#erasedSince(address, since));
  }

  /** The release to call when the work ends, or undefined when the address is stopped. */
  enter(address: string, since?: number): (() => void) | undefined {
    if (this.stopped(address, since)) return undefined;
    const id = address.toLowerCase();
    let end!: () => void;
    const entry = new Promise<void>(resolve => { end = resolve; });
    let set = this.#active.get(id);
    if (!set) this.#active.set(id, set = new Set());
    set.add(entry);
    return () => {
      set.delete(entry);
      if (set.size === 0 && this.#active.get(id) === set) this.#active.delete(id);
      end();
    };
  }

  /**
   * True once no work that entered for the address is running; false when the limit passed first (a response that never
   * ends). The caller has already made the address stopped, so nothing new enters while this waits.
   */
  async settle(address: string): Promise<boolean> {
    const limit = this.#timer(this.#settleLimitMs);
    try {
      const idle = (async () => {
        for (let set = this.#active.get(address.toLowerCase()); set && set.size > 0; set = this.#active.get(address.toLowerCase())) {
          await Promise.all([...set]);
        }
        return true;
      })();
      return await Promise.race([idle, limit.elapsed.then(() => false)]);
    } finally {
      limit.cancel();
    }
  }
}

/** Runs `work` for the address inside the gate; false, with `work` not run, when the address is stopped. */
export async function withBotsCallGate(config: Pick<BotsConfig, "callGate">, address: string, work: () => Promise<void>, since?: number): Promise<boolean> {
  const release = config.callGate?.enter(address, since);
  if (config.callGate && !release) return false;
  try { await work(); } finally { release?.(); }
  return true;
}

/** Refuses a request for an address that is being erased and holds the gate until the response ends. */
export function enterBotsCalls(config: Pick<BotsConfig, "callGate"> | undefined, address: string, res: Response): boolean {
  if (!config?.callGate) return true;
  const release = config.callGate.enter(address);
  if (!release) {
    res.status(503).json({ error: "account_erasing", message: "This account is being erased." });
    return false;
  }
  res.once("close", release);
  return true;
}

// Legacy history may restore a sandbox before OMP can answer. Keep this GET bounded independently of turns.
export const BOTS_HISTORY_GET_TIMEOUT_MS = 300_000;
export const BOTS_DEFAULT_TURN_TIMEOUT_MS = 300_000;
export const BOTS_POST_TIMEOUT_MARGIN_MS = 60_000;
const MAX_TEXT = 8000;
const UNAVAILABLE = { code: "bot_unavailable", message: `${MAIN_BOT_NAME} isn't available. Try again later.` };

/** Same canonical owner DID as MCP chat: did:pkh on chain 1 with the lowercased address. */
export function botOwnerDid(address: string): string {
  return `did:pkh:eip155:1:${address.toLowerCase()}`;
}

const WEB_MODES = ["off", "listed", "any"] as const;
type WebMode = (typeof WEB_MODES)[number];
const MAX_WEB_HOSTS = 50;
const MAX_WEB_HOST_LENGTH = 253;
const MAX_WEB_MESSAGE = 200;
const WEB_INVALID_MESSAGE = "Those sites weren't accepted. Use site names like example.com, one per line, up to 50. Shared domains like github.io or co.uk need your own name in front, like you.github.io.";

const isWebMode = (value: unknown): value is WebMode => WEB_MODES.some(mode => mode === value);

/** The only two fields a browser may set; anything else in the body is dropped. */
function webSettingsBody(body: unknown): { mode: WebMode; hosts: string[] } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { mode, hosts } = body as { mode?: unknown; hosts?: unknown };
  if (!isWebMode(mode) || !Array.isArray(hosts) || hosts.length > MAX_WEB_HOSTS) return null;
  if (!hosts.every(host => typeof host === "string" && host.length <= MAX_WEB_HOST_LENGTH)) return null;
  return { mode, hosts: hosts as string[] };
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

/** Rebuilds the service's answer from the contract fields; null when it does not have the contract's shape. */
function toWebSettings(payload: unknown): { mode: WebMode; hosts: string[]; available: boolean; today: { searches: number; pages: number; blocked: number } } | null {
  if (!payload || typeof payload !== "object") return null;
  const { mode, hosts, available, today } = payload as { mode?: unknown; hosts?: unknown; available?: unknown; today?: unknown };
  if (!isWebMode(mode) || !Array.isArray(hosts) || !hosts.every(host => typeof host === "string") || typeof available !== "boolean") return null;
  if (!today || typeof today !== "object") return null;
  const { searches, pages, blocked } = today as { searches?: unknown; pages?: unknown; blocked?: unknown };
  if (!isCount(searches) || !isCount(pages) || !isCount(blocked)) return null;
  return { mode, hosts: [...hosts], available, today: { searches, pages, blocked } };
}

const ASK_REQUEST_ID = /^[0-9a-f]{1,64}$/;
const MAX_ASK_ANSWER = 280;
const MAX_ASK_CHOICES = 4;
const MAX_LISTED_REQUESTS = 50;
const ASK_STATES = ["pending", "answered", "declined", "stopped", "expired"] as const;
type AskState = (typeof ASK_STATES)[number];
const SECRET_STATES = ["pending", "approved", "declined", "stopped", "revoked", "expired", "ended", "failed"] as const;
type SecretState = (typeof SECRET_STATES)[number];
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_SECRET_SITES = 3;
const MAX_SECRET_WHY = 200;
/** The only page a secret request's approval may open. */
const OPENKEY_APPROVE = "https://openkey.so/";

/** Which decision to tell Main about. The only thing a browser names for an app-originated message. */
export interface AppReply {
  requestId: string;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function appReplyBody(value: unknown): AppReply | null {
  if (!isPlainObject(value) || Object.keys(value).length !== 1) return null;
  return typeof value.requestId === "string" && ASK_REQUEST_ID.test(value.requestId) ? { requestId: value.requestId } : null;
}

/** `{ enabled }` and nothing else. */
function asksSettingsBody(body: unknown): { enabled: boolean } | null {
  return isPlainObject(body) && Object.keys(body).length === 1 && typeof body.enabled === "boolean" ? { enabled: body.enabled } : null;
}

type AskAnswerBody =
  | { decision: "decline"; termsOf?: string }
  | { decision: "stop" | "retry" }
  | { decision: "answer"; answer: string; termsOf?: string }
  | { decision: "answer"; choice: number; termsOf?: string }
  | { decision: "approve"; binding: string };

const ACTION_BINDING = /^[0-9a-f]{64}$/;
const SNOOZE_BLOCK_REASONS: readonly TcapSnoozeBlockReason[] = [
  "secret_request", "secret_call", "permission_action", "explicit_deadline", "imminent_deadline", "invalid_until",
];

function isSnoozeBlockReason(value: unknown): value is TcapSnoozeBlockReason {
  return typeof value === "string" && SNOOZE_BLOCK_REASONS.some(reason => reason === value);
}

/** `{ text }` and nothing else, bounded before reaching the bots service. */
function askCommentBody(body: unknown): { text: string } | null {
  if (!isPlainObject(body) || Object.keys(body).length !== 1) return null;
  return typeof body.text === "string" && body.text.length >= 1 && body.text.length <= TCAP_MAX_CARD_COMMENT_CHARS * 2
    ? { text: body.text }
    : null;
}

/** `{ until: "<ISO 8601>" | null }` and nothing else. */
function askSnoozeBody(body: unknown): { until: string | null } | null {
  if (!isPlainObject(body) || Object.keys(body).length !== 1) return null;
  if (body.until === null) return { until: null };
  return shortText(body.until, 40) && Number.isFinite(Date.parse(body.until)) ? { until: body.until } : null;
}

function toCardComments(value: unknown): TcapCardComment[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > TCAP_MAX_CARD_COMMENTS) return null;
  const comments: TcapCardComment[] = [];
  for (const entry of value) {
    if (!isTcapCardComment(entry)) return null;
    comments.push({ id: entry.id, author: entry.author, text: entry.text, at: entry.at });
  }
  return comments;
}

/**
 * A decline, stop (an approved secret request) or retry (a failed one), an answer given as text (1 to 280 characters)
 * or as the index of one of the choices (with optional TCAP `termsOf` digest), or the owner's Send on a proposal card
 * naming the binding the card showed; nothing else is taken. The service checks which fits the request.
 */
function askAnswerBody(body: unknown): AskAnswerBody | null {
  if (!isPlainObject(body)) return null;
  const keys = Object.keys(body);
  if (body.decision === "stop" || body.decision === "retry") return keys.length === 1 ? { decision: body.decision } : null;
  if (body.decision === "approve") return keys.length === 2 && typeof body.binding === "string" && ACTION_BINDING.test(body.binding) ? { decision: "approve", binding: body.binding } : null;
  const hasTerms = Object.hasOwn(body, "termsOf");
  if (hasTerms && !isSha256Hex(body.termsOf)) return null;
  const terms = hasTerms ? { termsOf: body.termsOf as string } : {};
  if (body.decision === "decline") return keys.length === (hasTerms ? 2 : 1) ? { decision: "decline", ...terms } : null;
  if (body.decision !== "answer" || keys.length !== (hasTerms ? 3 : 2)) return null;
  if (typeof body.answer === "string") return body.answer.length >= 1 && body.answer.length <= MAX_ASK_ANSWER * 2 ? { decision: "answer", answer: body.answer, ...terms } : null;
  return typeof body.choice === "number" && Number.isInteger(body.choice) && body.choice >= 0 && body.choice < MAX_ASK_CHOICES ? { decision: "answer", choice: body.choice, ...terms } : null;
}

function toAsksSettings(payload: unknown): { enabled: boolean } | null {
  return isPlainObject(payload) && typeof payload.enabled === "boolean" ? { enabled: payload.enabled } : null;
}

interface QuestionRequestView {
  id: string;
  kind: "ask";
  state: AskState;
  askedAt: string;
  expiresAt: string;
  outside: boolean;
  resolvedAt?: string;
  question?: string;
  choices?: string[];
  termsOf?: string;
  snoozedUntil?: string;
  comments?: TcapCardComment[];
  answer?: string;
  undelivered?: true;
}

/** A secret request: a name, sites and what was decided; never a value. */
interface SecretRequestView {
  id: string;
  kind: "secret";
  state: SecretState;
  askedAt: string;
  expiresAt: string;
  outside: boolean;
  resolvedAt?: string;
  name: string;
  sites: string[];
  service?: string;
  why?: string;
  approveUrl?: string;
  until?: string;
  comments?: TcapCardComment[];
  undelivered?: true;
}

type AskRequestView = QuestionRequestView | SecretRequestView;

const shortText = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;

/** A site the service named for a secret: a lowercase host name, nothing a browser could take for an address with a path. */
const isSiteName = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(value);

function toSecretRequest(value: Record<string, unknown>, common: Omit<SecretRequestView, "kind" | "state" | "name" | "sites">): SecretRequestView | null {
  const { state, name, sites, service, why, approveUrl, until } = value;
  if (!SECRET_STATES.some(known => known === state) || typeof name !== "string" || !SECRET_NAME.test(name)) return null;
  if (!Array.isArray(sites) || sites.length < 1 || sites.length > MAX_SECRET_SITES || !sites.every(isSiteName)) return null;
  if (service !== undefined && !shortText(service, 60)) return null;
  if (why !== undefined && !shortText(why, MAX_SECRET_WHY * 2)) return null;
  if (approveUrl !== undefined && (!shortText(approveUrl, 2048) || !approveUrl.startsWith(OPENKEY_APPROVE))) return null;
  if (until !== undefined && (!shortText(until, 40) || Number.isNaN(Date.parse(until)))) return null;
  return {
    ...common, kind: "secret", state: state as SecretState, name, sites: [...sites as string[]],
    ...(service !== undefined ? { service } : {}),
    ...(why !== undefined ? { why } : {}),
    ...(approveUrl !== undefined ? { approveUrl } : {}),
    ...(until !== undefined ? { until } : {}),
  };
}

/** Rebuilds one request from the contract fields; null when the service's answer does not have the contract's shape. */
function toAskRequest(value: unknown): AskRequestView | null {
  if (!isPlainObject(value)) return null;
  const { id, kind, state, askedAt, expiresAt, outside, resolvedAt, question, choices, termsOf, snoozedUntil, comments: rawComments, answer, undelivered } = value;
  if (typeof id !== "string" || !ASK_REQUEST_ID.test(id)) return null;
  if (!shortText(askedAt, 40) || !shortText(expiresAt, 40) || typeof outside !== "boolean") return null;
  if (resolvedAt !== undefined && !shortText(resolvedAt, 40)) return null;
  if (undelivered !== undefined && undelivered !== true) return null;
  const comments = toCardComments(rawComments);
  if (comments === null) return null;
  const common = {
    id, askedAt, expiresAt, outside,
    ...(resolvedAt !== undefined ? { resolvedAt } : {}),
    ...(comments?.length ? { comments } : {}),
    ...(undelivered ? { undelivered: true as const } : {}),
  };
  if (kind === "secret") return toSecretRequest(value, common);
  if (kind !== "ask" || !ASK_STATES.some(known => known === state)) return null;
  if (question !== undefined && !shortText(question, MAX_ASK_ANSWER * 2)) return null;
  if (answer !== undefined && !shortText(answer, MAX_ASK_ANSWER * 2)) return null;
  if (choices !== undefined && (!Array.isArray(choices) || choices.length > MAX_ASK_CHOICES || !choices.every(choice => shortText(choice, 120)))) return null;
  if (termsOf !== undefined && !isSha256Hex(termsOf)) return null;
  if (snoozedUntil !== undefined && (!shortText(snoozedUntil, 40) || !Number.isFinite(Date.parse(snoozedUntil)))) return null;
  return {
    id, kind: "ask", state: state as AskState, askedAt, expiresAt, outside,
    ...(resolvedAt !== undefined ? { resolvedAt } : {}),
    ...(question !== undefined ? { question } : {}),
    ...(choices !== undefined ? { choices: [...(choices as string[])] } : {}),
    ...(termsOf !== undefined ? { termsOf } : {}),
    ...(snoozedUntil !== undefined ? { snoozedUntil } : {}),
    ...(comments?.length ? { comments } : {}),
    ...(answer !== undefined ? { answer } : {}),
    ...(undelivered ? { undelivered: true as const } : {}),
  };
}

const ACTION_STATES = ["pending", "sending", "done", "declined", "expired", "stopped"] as const;
const MAX_ACTION_TARGETS = 8;
const MAX_ACTION_TEXT = 2000;
const SECRET_WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
type SecretWriteMethod = (typeof SECRET_WRITE_METHODS)[number];

interface SecretCallView {
  secretName: string;
  method: SecretWriteMethod;
  host: string;
  path: string;
  bodyPreview?: string;
}

/** A proposal from Main for the owner's card. `targets` carries each recipient's current name, null when it is gone. */
interface ActionRequestView {
  id: string;
  kind: "action";
  action: "message_bots" | "secret_call";
  state: (typeof ACTION_STATES)[number];
  askedAt: string;
  expiresAt: string;
  outside: boolean;
  resolvedAt?: string;
  targets: { key: string; name: string | null }[];
  text?: string;
  secretCall?: SecretCallView;
  secretOk?: boolean;
  binding?: string;
  outcomes?: { key: string; delivered: boolean }[];
  comments?: TcapCardComment[];
  undelivered?: true;
}

/** Rebuilds one proposal from the contract fields, with recipients' names from `names`; null when the shape is wrong. */
function toActionRequest(value: Record<string, unknown>, names: ReadonlyMap<string, string>): ActionRequestView | null {
  const { id, action, state, askedAt, expiresAt, outside, resolvedAt, targets, text, binding, outcomes, comments: rawComments, undelivered, secretCall, secretOk } = value;
  if (typeof id !== "string" || !ASK_REQUEST_ID.test(id) || (action !== "message_bots" && action !== "secret_call") || !ACTION_STATES.some(known => known === state)) return null;
  if (!shortText(askedAt, 40) || !shortText(expiresAt, 40) || typeof outside !== "boolean") return null;
  if (resolvedAt !== undefined && !shortText(resolvedAt, 40)) return null;
  if (binding !== undefined && (typeof binding !== "string" || !ACTION_BINDING.test(binding))) return null;
  if (undelivered !== undefined && undelivered !== true) return null;
  const comments = toCardComments(rawComments);
  if (comments === null) return null;
  if (action === "secret_call") {
    if (!isPlainObject(secretCall)) return null;
    const { secretName, method, host, path, bodyPreview } = secretCall;
    if (typeof secretName !== "string" || !SECRET_NAME.test(secretName)) return null;
    if (typeof method !== "string" || !SECRET_WRITE_METHODS.some(m => m === method)) return null;
    if (!isSiteName(host)) return null;
    if (typeof path !== "string" || !path.startsWith("/") || path.length > 2048) return null;
    if (bodyPreview !== undefined && !shortText(bodyPreview, 1000)) return null;
    if (secretOk !== undefined && typeof secretOk !== "boolean") return null;
    return {
      id, kind: "action", action: "secret_call", state: state as ActionRequestView["state"], askedAt, expiresAt, outside,
      ...(resolvedAt !== undefined ? { resolvedAt } : {}),
      targets: [],
      secretCall: {
        secretName,
        method: method as SecretWriteMethod,
        host,
        path,
        ...(bodyPreview !== undefined ? { bodyPreview } : {}),
      },
      ...(typeof secretOk === "boolean" ? { secretOk } : {}),
      ...(binding !== undefined ? { binding } : {}),
      ...(comments?.length ? { comments } : {}),
      ...(undelivered ? { undelivered: true as const } : {}),
    };
  }
  if (!Array.isArray(targets) || targets.length > MAX_ACTION_TARGETS || !targets.every(key => typeof key === "string" && BOT_KEY.test(key))) return null;
  if (text !== undefined && !shortText(text, MAX_ACTION_TEXT * 2)) return null;
  if (outcomes !== undefined && (!Array.isArray(outcomes) || outcomes.length > MAX_ACTION_TARGETS
    || !outcomes.every(outcome => isPlainObject(outcome) && typeof outcome.key === "string" && BOT_KEY.test(outcome.key) && typeof outcome.delivered === "boolean"))) return null;
  return {
    id, kind: "action", action: "message_bots", state: state as ActionRequestView["state"], askedAt, expiresAt, outside,
    ...(resolvedAt !== undefined ? { resolvedAt } : {}),
    targets: (targets as string[]).map(key => ({ key, name: names.get(key) ?? null })),
    ...(text !== undefined ? { text } : {}),
    ...(binding !== undefined ? { binding } : {}),
    ...(outcomes !== undefined ? { outcomes: (outcomes as { key: string; delivered: boolean }[]).map(({ key, delivered }) => ({ key, delivered })) } : {}),
    ...(comments?.length ? { comments } : {}),
    ...(undelivered ? { undelivered: true as const } : {}),
  };
}

/** One question or proposal, by its kind. */
function toRequest(value: unknown, names: ReadonlyMap<string, string>): AskRequestView | ActionRequestView | null {
  if (isPlainObject(value) && value.kind === "action") return toActionRequest(value, names);
  return toAskRequest(value);
}

function toAskRequests(payload: unknown, names: ReadonlyMap<string, string>): { requests: (AskRequestView | ActionRequestView)[] } | null {
  if (!isPlainObject(payload) || !Array.isArray(payload.requests) || payload.requests.length > MAX_LISTED_REQUESTS) return null;
  const requests = payload.requests.map(request => toRequest(request, names));
  return requests.every(request => request !== null) ? { requests: requests as (AskRequestView | ActionRequestView)[] } : null;
}

/**
 * Builds the internal send body from the authenticated owner and route's admitted bot. With a typed message, the
 * browser's local date and time zone go along only when they are well formed; anything else is dropped and the turn
 * still runs. The bot's name goes along as `botName`, which only words its prompt.
 */
export async function botTurnBody(
  config: BotsConfig, address: string, sourceKey: string, text: string, appReply?: AppReply, clientContext?: unknown, continuation = false,
) {
  const context = appReply || continuation ? undefined : clientContextFrom(clientContext);
  const content = appReply ? { appReply } : continuation ? { continuation: true } : { text, ...(context ? { clientContext: context } : {}) };
  const ownerDid = botOwnerDid(address);
  // A registry read failure leaves the turn without messaging, and the bot's prompt with its default name.
  const [messageableBotKeys, botName] = await Promise.all([
    config.listForTurn?.(ownerDid, sourceKey).catch(() => undefined),
    config.nameForTurn?.(ownerDid, sourceKey).catch(() => undefined),
  ]);
  return { ...content, ...(messageableBotKeys?.length ? { messageableBotKeys } : {}), ...(botName !== undefined ? { botName } : {}) };
}

/**
 * Headers for one signed call to the bots service at `url`, with exactly `body`. Each call needs its own headers.
 */
export function botsServiceHeaders(config: BotsConfig, ownerDid: string, method: string, url: string, body?: string): Record<string, string> {
  const { pathname, search } = new URL(url);
  const bot = /^\/v1\/bots\/([^/]+)/.exec(pathname)?.[1] ?? "";
  const authorization = signedCallHeader(config.serviceSecret, {
    direction: "to-service", environment: config.environment ?? "private", owner: ownerDid, bot, method, path: pathname + search, body,
  });
  return body === undefined ? { authorization } : { authorization, "content-type": "application/json" };
}

/**
 * Bots are off unless BOTS_ENABLED is exactly "true" AND BOTS_SERVICE_URL, BOTS_SERVICE_SECRET and a non-empty
 * BOTS_TEST_ACCOUNTS are set. The single entry `*` admits every account; an empty list admits nobody.
 */
export function botsFromEnv(env: Record<string, string | undefined>): BotsConfig | undefined {
  const connectHost = env.BOTS_SERVICE_CONNECT_HOST?.trim();
  if (connectHost) validateBotsConnectHost(env.BOTS_SERVICE_URL ?? "", connectHost);
  if (env.BOTS_ENABLED !== "true") return undefined;
  const serviceUrl = env.BOTS_SERVICE_URL?.trim().replace(/\/$/, "");
  const serviceSecret = env.BOTS_SERVICE_SECRET;
  const accounts = new Set((env.BOTS_TEST_ACCOUNTS ?? "").split(",").map(value => value.trim().toLowerCase()).filter(Boolean));
  if (!serviceUrl || !serviceSecret || accounts.size === 0) {
    console.warn("[startup] BOTS_ENABLED is set but the bots configuration is incomplete; bots are disabled.");
    return undefined;
  }
  const postTimeoutMs = Number(env.BOTS_POST_TIMEOUT_MS ?? "");
  const turnTimeoutMs = Number(env.BOTS_TURN_TIMEOUT_MS ?? "");
  const validTimeout = (ms: number) => Number.isSafeInteger(ms) && ms > 0 && ms <= 2_147_483_647 - BOTS_POST_TIMEOUT_MARGIN_MS;
  const minimumPostTimeout = (validTimeout(turnTimeoutMs) ? turnTimeoutMs : BOTS_DEFAULT_TURN_TIMEOUT_MS) + BOTS_POST_TIMEOUT_MARGIN_MS;
  if (validTimeout(postTimeoutMs) && postTimeoutMs < minimumPostTimeout) {
    console.warn("[startup] BOTS_POST_TIMEOUT_MS was shorter than the bot turn budget; extending it to include the turn and transport margin.");
  }
  return {
    serviceUrl, serviceSecret,
    ...(connectHost ? { fetchImpl: botsConnectFetch(serviceUrl, connectHost) } : {}),
    postTimeoutMs: Math.max(validTimeout(postTimeoutMs) ? postTimeoutMs : 0, minimumPostTimeout),
    accountAllowed: address => accounts.has("*") || accounts.has(address.toLowerCase()) };
}

/**
 * Tells the service a bot's state under the counter of the owner's record. The service ignores anything older than
 * what it holds, so a late or repeated call is harmless. Answers whether the service took it.
 */
export async function announceBot(config: BotsConfig, address: string, key: string, state: "active" | "suspended" | "deleting", seq: number): Promise<boolean> {
  try {
    const url = `${config.serviceUrl}/v1/bots/${key}`;
    const body = JSON.stringify({ state, seq });
    const response = await (config.fetchImpl ?? fetch)(url, { method: "PUT", headers: botsServiceHeaders(config, botOwnerDid(address), "PUT", url, body), body, signal: AbortSignal.timeout(10_000) });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Asks the bots service to remove a bot's working state. The service is first told the bot is being deleted, under
 * the counter of the owner's record, so a removal can never act on an older state. Only an explicit answer counts as
 * `gone`; anything unclear is `failed`, and the caller tries again later.
 */
export async function removeBotFromService(config: BotsConfig, address: string, key: string, seq: number): Promise<"gone" | "waiting" | "failed"> {
  if (!(await announceBot(config, address, key, "deleting", seq))) return "failed";
  try {
    const url = `${config.serviceUrl}/v1/bots/${key}`;
    const response = await (config.fetchImpl ?? fetch)(url, { method: "DELETE", headers: botsServiceHeaders(config, botOwnerDid(address), "DELETE", url), signal: AbortSignal.timeout(30_000) });
    // The service was just told about this bot, so "not found" means it has already removed it for good.
    if (response.status === 404) return "gone";
    if (!response.ok) return "failed";
    const answer: unknown = await response.json();
    const outcome = typeof answer === "object" && answer !== null && "outcome" in answer ? answer.outcome : undefined;
    return outcome === "gone" || outcome === "waiting" ? outcome : "failed";
  } catch {
    return "failed";
  }
}

/**
 * Asks the bots service to erase everything it holds for the owner (Main's state and the owner's file): `POST /v1/bots/main/erase`,
 * empty body, signed with the owner from the address only. The service does not check the account list, so an account taken off
 * it can still be erased. Only `200 {"outcome":"gone"}` counts as `gone`; a service without the route answers 404, which is NOT
 * gone here (unlike `removeBotFromService`). A `409 {"outcome":"pending"}` is called again soon. Every other answer, an
 * unreadable body, a timeout or a network error is `failed`, and the caller tries again later. It first waits for the gate's
 * calls in flight for the address (see `BotsCallGate`); if they do not end within its limit nothing is sent and the answer is `pending`. Nothing is logged: the answer
 * carries a fixed cause word at most, and no owner, key or content.
 */
export async function eraseMainBotData(config: BotsConfig, address: string): Promise<"gone" | "pending" | "failed"> {
  // Calls for the address that began before its erase finish first, so none lands after the service's answer. When one
  // does not finish within the gate's limit the erase call is not sent and the answer is `pending`: the next pass tries again.
  if (config.callGate && !(await config.callGate.settle(address))) return "pending";
  try {
    const url = `${config.serviceUrl}/v1/bots/${MAIN_BOT_KEY}/erase`;
    const response = await (config.fetchImpl ?? fetch)(url, { method: "POST", headers: botsServiceHeaders(config, botOwnerDid(address), "POST", url), signal: AbortSignal.timeout(30_000) });
    const expected = response.status === 200 ? "gone" : response.status === 409 ? "pending" : undefined;
    if (!expected) return "failed";
    const answer: unknown = await response.json();
    return typeof answer === "object" && answer !== null && "outcome" in answer && answer.outcome === expected ? expected : "failed";
  } catch {
    return "failed";
  }
}

/** The same answer as UNAVAILABLE, for a bot other than Main. */
const BOT_UNAVAILABLE = { code: "bot_unavailable", message: "This bot can't be reached right now. Try again shortly." };

export function createBotsRouter(opts: {
  config?: BotsConfig; authMiddleware: RequestHandler; paidLimiter?: RequestHandler; registry?: BotsRegistry; capMode?: CapMode;
  /** The backend mounted the private bot history routes. */
  historyEnabled?: boolean;
  /** Checked only for an owner message to a private bot with an explicit Meetings permission. */
  meetingsAvailable?: (address: string) => Promise<boolean>;
  /** The plan of an account, for the per-plan limit rule. */
  planOf?: (address: string) => Promise<PlanName | undefined>;
  /** Called once a bot is recorded as being deleted, to have the deletion carried out. It does not wait for it. */
  onDeleting?: (address: string, key: string) => void;
}): Router {
  const { registry } = opts;
  const capMode = opts.capMode ?? CAP_MODE;
  /** The account's plan, asked for only under the per-plan rule. One that cannot be read is undefined: none is guessed. */
  const accountPlan = async (address: string): Promise<PlanName | undefined> => {
    if (capMode !== "table") return undefined;
    try {
      return await opts.planOf?.(address);
    } catch {
      return undefined;
    }
  };
  const router = Router();
  const { config } = opts;
  const canArchiveHistory = opts.historyEnabled === true && config?.environment !== "regular";
  router.use(opts.authMiddleware);

  const enabledFor = (req: Request): boolean => Boolean(config && req.user && config.accountAllowed(req.user.address));
  const gate = (req: Request, res: Response): string | null => {
    if (!req.user) { res.status(401).json({ error: "unauthenticated", message: "Authentication required" }); return null; }
    if (!enabledFor(req)) { res.status(404).json({ error: "not_found" }); return null; }
    if (!enterBotsCalls(config, req.user.address, res)) return null;
    return req.user.address;
  };

  /**
   * Tells the service a bot's state under the record's counter. The service ignores anything older than what it
   * holds, so a late or repeated call is harmless. Answers whether the service took it.
   */
  const announce = (address: string, key: string, state: "active" | "suspended" | "deleting", seq: number): Promise<boolean> => announceBot(config!, address, key, state, seq);

  router.get("/status", (req, res) => {
    res.json({ enabled: enabledFor(req) });
  });

  // The owner's bots, and how many more may be created. The owner is the session address; nothing in the request names one.
  router.get("/", async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    if (!registry) { res.status(404).json({ error: "not_found" }); return; }
    try {
      const row = await registry.read(address);
      res.json({ bots: orderedBots(row).map(publicBot), deleted: row.deleted.map(publicDeleted), ...botCaps(capMode, await accountPlan(address), row),
        ...(canArchiveHistory ? { canArchiveHistory: true } : {}) });
    } catch {
      res.status(503).json({ error: "bots_unavailable" });
    }
  });

  // Main's web access setting (user-enabled, off by default). The service owns the rules; this only proxies, and
  // rebuilds the answer from the contract fields so nothing else the service returns reaches the browser.
  const webUrl = `/v1/bots/main/web`;
  const callWeb = async (address: string, init: { method: "GET" | "PUT"; body?: string }): Promise<globalThis.Response> =>
    (config!.fetchImpl ?? fetch)(`${config!.serviceUrl}${webUrl}`, {
      method: init.method,
      headers: botsServiceHeaders(config!, botOwnerDid(address), init.method, `${config!.serviceUrl}${webUrl}`, init.body),
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: AbortSignal.timeout(10_000),
    });
  const sendWeb = async (res: Response, upstream: Promise<globalThis.Response>): Promise<void> => {
    try {
      const response = await upstream;
      if (response.status === 400) {
        const message: unknown = ((await response.json().catch(() => null)) as { message?: unknown } | null)?.message;
        res.status(400).json({ error: "invalid", message: typeof message === "string" && message.length > 0 && message.length <= MAX_WEB_MESSAGE ? message : WEB_INVALID_MESSAGE });
        return;
      }
      if (!response.ok) throw new Error("upstream");
      const settings = toWebSettings(await response.json());
      if (!settings) throw new Error("shape");
      res.json(settings);
    } catch {
      res.status(502).json({ error: UNAVAILABLE.code, message: UNAVAILABLE.message });
    }
  };

  router.get("/main/web", async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    await sendWeb(res, callWeb(address, { method: "GET" }));
  });

  router.put("/main/web", async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    const body = webSettingsBody(req.body);
    if (!body) { res.status(400).json({ error: "invalid", message: WEB_INVALID_MESSAGE }); return; }
    await sendWeb(res, callWeb(address, { method: "PUT", body: JSON.stringify(body) }));
  });

  // Private Feed controls belong to the authenticated owner. Keep each write inside the erase barrier
  // until the service answers even if the browser disconnects before receiving the result.
  const feedControl = (resource: "feed-tasks" | "feed-posts") => async (req: Request, res: Response) => {
    res.set("Cache-Control", resource === "feed-posts" ? "private, no-store" : "no-store");
    if (resource === "feed-posts") res.vary("Accept");
    if (!req.user) { res.status(401).json({ error: "unauthenticated" }); return; }
    if (!config || !enabledFor(req) || config.environment === "regular") { res.status(404).json({ error: "not_found" }); return; }
    if ((req.method !== "GET" && req.method !== "PUT") || req.url.includes("?")) { res.status(400).json({ error: "invalid" }); return; }
    const command = resource === "feed-posts" ? feedPostCommand : feedTaskCommand;
    const change = req.method === "PUT" ? command.safeParse(req.body) : undefined;
    if (change && !change.success) { res.status(400).json({ error: "invalid" }); return; }
    // Older clients have a strict Feed-only schema. Sign the version into the service path
    // so the gateway can check the requested task's source atomically with every mutation.
    const mixed = resource === "feed-tasks" && req.get("accept") === feedTaskAcceptV2;
    if (!mixed && change?.data.action === "create" && change.data.meetingQuery !== undefined) {
      res.status(400).json({ error: "invalid" });
      return;
    }
    const address = req.user.address;
    const ran = await withBotsCallGate(config, address, async () => {
      const input = change?.data;
      // The registry binds each rule to a private assistant of this owner. An old post can still
      // be dismissed or removed after its author is deleted, without reopening that bot.
      if (input?.action === "set_mode") {
        if (!registry) { res.status(404).json({ error: "not_found" }); return; }
        try {
          const bot = (await registry.read(address)).bots.find(candidate => candidate.key === input.bot);
          if (!bot || bot.environment !== "private" || bot.state !== "active") {
            res.status(409).json({ error: "conflict" });
            return;
          }
        } catch {
          res.status(503).json({ error: "bots_unavailable" });
          return;
        }
      }
      const url = `${config.serviceUrl}/v1/bots/main/${resource}${mixed ? "/v2" : ""}`;
      const body = input ? JSON.stringify(input) : undefined;
      try {
        const response = await (config.fetchImpl ?? fetch)(url, {
          method: req.method, headers: botsServiceHeaders(config, botOwnerDid(address), req.method, url, body),
          body, redirect: "error", signal: AbortSignal.timeout(12_000),
        });
        if (response.status !== 200) {
          await response.body?.cancel();
          if (resource === "feed-posts" && response.status === 409) {
            res.status(409).json({ error: "conflict" });
            return;
          }
          if (response.status === 404 || response.status === 400) {
            res.status(response.status).json({ error: response.status === 404 ? "not_found" : "invalid" });
            return;
          }
          throw new Error("upstream");
        }
        const reply = await response.json();
        if (resource === "feed-posts") {
          const view = feedPostsView.parse(reply);
          if (req.get("accept") !== feedPostsAcceptV2) {
            for (const post of view.posts) delete post.report;
          }
          res.json(view);
        } else {
          const view = feedTasksView.parse(reply);
          res.json(mixed ? view : { tasks: view.tasks.filter(task => task.meetingQuery === undefined) });
        }
      } catch {
        res.status(502).json({ error: UNAVAILABLE.code, message: UNAVAILABLE.message });
      }
    });
    if (!ran) res.status(503).json({ error: "account_erasing" });
  };
  const feedTasks = feedControl("feed-tasks");
  const feedPosts = feedControl("feed-posts");
  router.get("/main/feed-posts", feedPosts);
  router.put("/main/feed-posts", feedPosts);
  router.get("/main/feed-tasks", feedTasks);
  router.put("/main/feed-tasks", feedTasks);

  // Questions from Main (on until the owner turns them off). The service holds the setting and the requests; this proxies them
  // with the owner taken from the session, and rebuilds each answer from the contract fields. A service that does not
  // have them answers 404, which is passed on so the app can leave the feature out.
  const callAsks = async (address: string, init: { method: "GET" | "PUT" | "POST"; path: string; body?: string }): Promise<globalThis.Response> => {
    const url = `${config!.serviceUrl}/v1/bots/main${init.path}`;
    return (config!.fetchImpl ?? fetch)(url, {
      method: init.method,
      headers: botsServiceHeaders(config!, botOwnerDid(address), init.method, url, init.body),
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: AbortSignal.timeout(10_000),
    });
  };
  const sendAsks = async (res: Response, upstream: Promise<globalThis.Response>, rebuild: (payload: unknown) => unknown | Promise<unknown>, decided = false): Promise<void> => {
    try {
      const response = await upstream;
      const upstreamBody = (decided && (response.status === 409 || response.status === 400))
        ? (await response.clone().json().catch(() => null) as { error?: unknown; reason?: unknown } | null)
        : null;
      const conflictError = decided && response.status === 409 ? upstreamBody?.error : undefined;
      const badError = decided && response.status === 400 ? upstreamBody?.error : undefined;
      const refused = response.status === 404 ? { status: 404, body: { error: "not_found" } }
        : conflictError === "terms_changed" ? { status: 409, body: { error: "terms_changed" } }
        : conflictError === "held" ? { status: 409, body: { error: "held" } }
        : conflictError === "limit_reached" ? { status: 409, body: { error: "limit_reached" } }
        : decided && response.status === 409 ? { status: 409, body: { error: "not_pending" } }
        : badError === "snooze_blocked" ? { status: 400, body: { error: "snooze_blocked", ...(isSnoozeBlockReason(upstreamBody?.reason) ? { reason: upstreamBody.reason } : {}) } }
        : badError === "secret_blocked" ? { status: 400, body: { error: "secret_blocked" } }
        : response.status === 400 ? { status: 400, body: { error: "invalid" } } : undefined;
      if (refused) {
        await response.body?.cancel();
        res.status(refused.status).json(refused.body);
        return;
      }
      if (!response.ok) throw new Error("upstream");
      const shaped = await rebuild(await response.json());
      if (shaped === null) throw new Error("shape");
      res.json(shaped);
    } catch {
      res.status(502).json({ error: UNAVAILABLE.code, message: UNAVAILABLE.message });
    }
  };

  router.get("/main/asks", async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    await sendAsks(res, callAsks(address, { method: "GET", path: "/asks" }), toAsksSettings);
  });

  router.put("/main/asks", async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    const body = asksSettingsBody(req.body);
    if (!body) { res.status(400).json({ error: "invalid" }); return; }
    await sendAsks(res, callAsks(address, { method: "PUT", path: "/asks", body: JSON.stringify(body) }), toAsksSettings);
  });

  /** The owner's bots' names by key, for proposal cards; empty when there is no registry or it cannot be read. */
  const botNames = async (address: string): Promise<Map<string, string>> => {
    try {
      return new Map(registry ? (await registry.read(address)).bots.map(bot => [bot.key, bot.name]) : []);
    } catch {
      return new Map();
    }
  };

  router.get("/main/requests", async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    await sendAsks(res, callAsks(address, { method: "GET", path: "/requests" }), async payload => toAskRequests(payload, await botNames(address)));
  });

  router.post("/main/requests/:id/answer", async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    const id = req.params.id;
    if (!ASK_REQUEST_ID.test(id)) { res.status(404).json({ error: "not_found" }); return; }
    const body = askAnswerBody(req.body);
    if (!body) { res.status(400).json({ error: "invalid" }); return; }
    // A Send reaches only the bots the registry admits for Main now; the service checks each again as it delivers.
    let sent: Record<string, unknown> = body;
    if (body.decision === "approve") {
      try {
        sent = { ...body, messageableBotKeys: await config!.listForTurn?.(botOwnerDid(address), MAIN_BOT_KEY) ?? [] };
      } catch {
        res.status(502).json({ error: UNAVAILABLE.code, message: UNAVAILABLE.message });
        return;
      }
    }
    await sendAsks(res, callAsks(address, { method: "POST", path: `/requests/${id}/answer`, body: JSON.stringify(sent) }), async payload => toRequest(payload, await botNames(address)), true);
  });

  router.post("/main/requests/:id/comment", async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    const id = req.params.id;
    if (!ASK_REQUEST_ID.test(id)) { res.status(404).json({ error: "not_found" }); return; }
    const body = askCommentBody(req.body);
    if (!body) { res.status(400).json({ error: "invalid" }); return; }
    await sendAsks(
      res,
      callAsks(address, { method: "POST", path: `/requests/${id}/comment`, body: JSON.stringify(body) }),
      async payload => {
        if (!isPlainObject(payload) || !isTcapCardComment(payload.comment)) return null;
        const request = toRequest(payload.request, await botNames(address));
        if (!request) return null;
        const { id: commentId, author, text, at } = payload.comment;
        return { request, comment: { id: commentId, author, text, at } };
      },
      true,
    );
  });

  router.post("/main/requests/:id/snooze", async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    const id = req.params.id;
    if (!ASK_REQUEST_ID.test(id)) { res.status(404).json({ error: "not_found" }); return; }
    const body = askSnoozeBody(req.body);
    if (!body) { res.status(400).json({ error: "invalid" }); return; }
    await sendAsks(
      res,
      callAsks(address, { method: "POST", path: `/requests/${id}/snooze`, body: JSON.stringify(body) }),
      async payload => toRequest(payload, await botNames(address)),
      true,
    );
  });

  // The owner's "Start a new chat" with Main: the service clears the conversation and its pending questions, and keeps
  // the owner's settings. Only this route asks for it, with the owner taken from the session; no bot, tool or turn can.
  router.post("/main/new-chat", async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    try {
      const response = await callAsks(address, { method: "POST", path: "/new-chat" });
      const payload = (await response.json().catch(() => null)) as { outcome?: unknown; error?: unknown } | null;
      if (response.ok && payload?.outcome === "cleared") { res.json({ outcome: "cleared" }); return; }
      if (response.status === 409 && (payload?.error === "busy" || payload?.error === "archive_pending")) { res.status(409).json({ error: payload.error }); return; }
      if (response.status === 404) { res.status(404).json({ error: "not_found" }); return; }
    } catch { /* answered below */ }
    res.status(502).json({ error: UNAVAILABLE.code, message: UNAVAILABLE.message });
  });

  // Creates a bot for the signed-in owner. Its key is chosen here; the request names neither an owner nor a key.
  router.post("/", async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    if (!registry) { res.status(404).json({ error: "not_found" }); return; }
    const archiveHistory: unknown = req.body?.archiveHistory;
    if (archiveHistory === true && !canArchiveHistory) { res.status(503).json({ error: "bots_unavailable" }); return; }
    try {
      const { limits } = botCaps(capMode, await accountPlan(address), await registry.read(address));
      if (!limits) { res.status(503).json({ error: "bots_unavailable" }); return; }
      const created = await registry.create(address, { name: req.body?.name, shape: req.body?.shape, colour: req.body?.colour, archiveHistory }, limits.private.max);
      if (!created.ok) {
        const status = created.error === "name_taken" || created.error === "bot_limit" ? 409 : 400;
        res.status(status).json(created.error === "bot_limit" ? { error: "bot_limit", environment: "private" } : { error: created.error });
        return;
      }
      // If this fails the bot still exists; a message to it announces it again.
      await announce(address, created.bot.key, "active", created.seq);
      res.status(201).json({ bot: publicBot(created.bot) });
    } catch {
      res.status(503).json({ error: "bots_unavailable" });
    }
  });

  /**
   * The bot a keyed route acts on, taken from the signed-in owner's own record. A malformed key is refused before
   * anything is looked up, and a key that is not in that record before the service is called. Answers 404 or 503
   * itself and returns undefined.
   */
  const ownBot = async (res: Response, address: string, key: string): Promise<{ bot: Bot; seq: number } | undefined> => {
    if (!registry || !BOT_KEY.test(key)) { res.status(404).json({ error: "not_found" }); return undefined; }
    try {
      const row = await registry.read(address);
      const bot = row.bots.find(candidate => candidate.key === key);
      if (bot) return { bot, seq: row.seq };
      res.status(404).json({ error: "not_found" });
    } catch {
      res.status(503).json({ error: "bots_unavailable" });
    }
    return undefined;
  };

  /**
   * One call to the service for a bot. Main exists there without being announced; any other bot exists there only
   * once announced. So if the service does not know a bot the record says is active, it is told again, once, and
   * the call is made again. `call` builds a fresh request each time. `seq` is the record's counter, absent for Main.
   */
  const callBot = async (address: string, key: string, seq: number | undefined, call: () => Promise<globalThis.Response>): Promise<globalThis.Response> => {
    const first = await call();
    if (first.status !== 404 || seq === undefined || !(await announce(address, key, "active", seq))) return first;
    await first.body?.cancel();
    return call();
  };

  const readMessages = async (res: Response, address: string, key: string, seq?: number): Promise<void> => {
    const unavailable = key === MAIN_BOT_KEY ? UNAVAILABLE : BOT_UNAVAILABLE;
    try {
      const url = `${config!.serviceUrl}/v1/bots/${key}/messages`;
      const upstream = await callBot(address, key, seq, () => (config!.fetchImpl ?? fetch)(url, {
        headers: botsServiceHeaders(config!, botOwnerDid(address), "GET", url),
        signal: AbortSignal.timeout(key === MAIN_BOT_KEY ? BOTS_HISTORY_GET_TIMEOUT_MS : 10_000),
      }));
      if (!upstream.ok) { res.status(502).json({ error: unavailable.code, message: unavailable.message }); return; }
      const listed = await upstream.json() as { messages: unknown; activity?: unknown };
      if (listed && Object.hasOwn(listed, "activity")) {
        const { activity, ...rest } = listed;
        const records = Array.isArray(activity) ? activity.filter(isBotActivityRecord) : [];
        res.json({ ...rest, ...(records.length ? { activity: records } : {}) });
      } else {
        res.json(listed);
      }
    } catch {
      res.status(502).json({ error: unavailable.code, message: unavailable.message });
    }
  };

  router.get("/main/messages", async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    await readMessages(res, address, MAIN_BOT_KEY);
  });

  router.get("/:key/messages", async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    const own = await ownBot(res, address, req.params.key);
    if (!own) return;
    // The service answers the same for a bot that is being deleted; say so here, without asking it.
    if (own.bot.state === "deleting") { res.status(409).json({ error: "bot_not_active", state: own.bot.state }); return; }
    await readMessages(res, address, own.bot.key, own.seq);
  });

  // One turn: the owner's text goes to the bot `key` names, and the service's events stream back.
  const sendMessage = async (req: Request, res: Response, address: string, key: string, seq?: number, requireHistory = false, meetingsRevision?: number): Promise<void> => {
    // An owner's decision on a question from Main goes to Main as `appReply`: only the request's id is taken from the
    // browser. The text Main receives is composed by the service from what it stored; any `text` sent with it is not forwarded.
    const rawReply: unknown = req.body?.appReply;
    const checkedReply = rawReply === undefined ? undefined : appReplyBody(rawReply);
    if (checkedReply === null || (rawReply !== undefined && key !== MAIN_BOT_KEY)) {
      res.status(400).json({ error: "invalid", message: "That reply can't be sent." });
      return;
    }
    const appReply = checkedReply;
    const continuation = req.body?.continuation === true;
    if (req.body?.continuation !== undefined && (!continuation || key !== MAIN_BOT_KEY || appReply !== undefined)) {
      res.status(400).json({ error: "invalid", message: "That reply can't be sent." });
      return;
    }
    const text: unknown = req.body?.text;
    if (!appReply && !continuation && (typeof text !== "string" || text.length < 1 || text.length > MAX_TEXT)) {
      res.status(400).json({ error: "invalid", message: "Messages can be up to 8,000 characters." });
      return;
    }

    const controller = new AbortController();
    const abort = () => controller.abort();
    res.on("close", abort);
    let timedOut = false;
    let upstreamAccepted = false;
    const timer = setTimeout(() => { timedOut = true; abort(); }, config!.postTimeoutMs);

    const open = () => {
      if (res.headersSent) return;
      res.status(200);
      res.setHeader("content-type", "text/event-stream");
      res.setHeader("cache-control", "no-cache, no-transform");
      res.setHeader("x-accel-buffering", "no");
      res.flushHeaders();
    };
    // A normal turn opens its stream at once; a reply waits for the service's answer so a refusal can be a plain 409.
    if (!appReply) open();

    try {
      const url = `${config!.serviceUrl}/v1/bots/${key}/messages${requireHistory ? "/with-history" : ""}`;
      const [turn, canRead] = await Promise.all([
        botTurnBody(config!, address, key, typeof text === "string" ? text : "", appReply, req.body?.clientContext, continuation),
        meetingsRevision && opts.meetingsAvailable?.(address).catch(() => false),
      ]);
      const body = JSON.stringify(canRead ? { ...turn, meetingReadRevision: meetingsRevision } : turn);
      const dispatch = () => callBot(address, key, seq, () => (config!.fetchImpl ?? fetch)(url, {
        method: "POST",
        headers: botsServiceHeaders(config!, botOwnerDid(address), "POST", url, body),
        body,
        signal: controller.signal,
      }));
      let upstream = await dispatch();
      // A 428 means the supervisor has not started the turn. Never retry a timeout, interrupted
      // stream or other ambiguous response. Sign the retry afresh, with the original owner and key.
      if (upstream.status === 428 && config!.hydrateState) {
        const precheck = await upstream.clone().json().catch(() => null) as { error?: unknown } | null;
        if (precheck?.error === "state_hydration_required") {
          await upstream.body?.cancel();
          controller.signal.throwIfAborted();
          const hydrated = await config!.hydrateState(address, key);
          controller.signal.throwIfAborted();
          if (!hydrated) throw new Error("upstream");
          upstream = await dispatch();
          if (upstream.status === 428) {
            const retryCheck = await upstream.clone().json().catch(() => null) as { error?: unknown } | null;
            if (retryCheck?.error === "state_hydration_required") {
              await upstream.body?.cancel();
              throw new Error("upstream");
            }
          }
        }
      }
      if (requireHistory && upstream.status === 428) {
        await upstream.body?.cancel();
        controller.signal.throwIfAborted();
        const restored = await config!.restoreHistory?.(address, key);
        controller.signal.throwIfAborted();
        if (restored) upstream = await dispatch();
        if (upstream.status === 428) {
          if (restored) await upstream.body?.cancel();
          res.write('event: error\ndata: {"code":"history_unavailable"}\n\n');
          return;
        }
      }
      // A decision that cannot be delivered (not decided, already delivered, not this owner's) is a plain 409, before any stream is opened.
      if (appReply && upstream.status === 409) {
        await upstream.body?.cancel();
        res.status(409).json({ error: "no_reply" });
        return;
      }
      if (!upstream.ok || !upstream.body) throw new Error("upstream");
      upstreamAccepted = true;
      if (controller.signal.aborted) {
        void upstream.body.cancel().catch(() => {});
        throw new Error("aborted");
      }
      open();
      const writeChunk = async (chunk: string): Promise<void> => {
        if (!res.write(chunk)) {
          // Backpressure: read the next upstream chunk only once the client has taken this one (or the turn ended).
          let resolve!: () => void;
          const drained = new Promise<void>(done => { resolve = done; }); // backend lib predates Promise.withResolvers
          res.once("drain", resolve);
          controller.signal.addEventListener("abort", resolve);
          await drained;
          res.off("drain", resolve);
          controller.signal.removeEventListener("abort", resolve);
        }
      };
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = "";
      // Release a pending read even if the upstream body ignores the abort signal.
      controller.signal.addEventListener("abort", () => { reader.cancel().catch(() => {}); }, { once: true });
      const flushBlocks = async (): Promise<void> => {
        for (;;) {
          const match = /\r?\n\r?\n/.exec(sseBuffer);
          if (!match) break;
          const block = sseBuffer.slice(0, match.index);
          sseBuffer = sseBuffer.slice(match.index + match[0].length);
          if (block.length === 0) continue;
          await writeChunk(sanitizeSseBlock(block));
          if (controller.signal.aborted) throw new Error("aborted");
        }
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (controller.signal.aborted) throw new Error("aborted");
        if (done) {
          sseBuffer += decoder.decode();
          await flushBlocks();
          // Any remaining trailing fragment lacked a blank-line terminator and is discarded rather than forwarded raw.
          sseBuffer = "";
          break;
        }
        sseBuffer += decoder.decode(value, { stream: true });
        await flushBlocks();
      }
    } catch {
      open();
      if ((timedOut || !controller.signal.aborted) && !res.writableEnded) {
        const error = upstreamAccepted || timedOut
          ? { code: "reply_interrupted", message: "The connection ended before a result arrived. Check the conversation before sending again." }
          : key === MAIN_BOT_KEY ? UNAVAILABLE : BOT_UNAVAILABLE;
        res.write(`event: error\ndata: ${JSON.stringify(error)}\n\n`);
      }
    } finally {
      clearTimeout(timer);
      res.off("close", abort);
      if (!res.writableEnded) res.end();
      config!.onTurnFinished?.();
    }
  };

  const paidLimiter: RequestHandler = opts.paidLimiter ?? ((_req, _res, next) => next());

  // Each send starts a model call in the bot, so it is charged to the paid-chat limiter like /api/agent/chat.
  router.post("/main/messages", paidLimiter, async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    await sendMessage(req, res, address, MAIN_BOT_KEY);
  });

  router.post("/:key/messages", paidLimiter, async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    const own = await ownBot(res, address, req.params.key);
    if (!own) return;
    if (own.bot.state !== "active") { res.status(409).json({ error: "bot_not_active", state: own.bot.state }); return; }
    // The roster is authoritative even for an older client unaware of archive enrollment.
    if (own.bot.archiveHistory && !canArchiveHistory) { res.status(503).json({ error: "history_unavailable" }); return; }
    // Neither the browser's body nor bot-to-bot dispatch may assert a permission revision.
    const revision = own.bot.environment === "private" && own.bot.meetingReads?.allowed ? own.bot.meetingReads.revision : undefined;
    await sendMessage(req, res, address, own.bot.key, own.seq, own.bot.archiveHistory, revision);
  });

  // Renames or restyles a bot, Main included. Only the name, the shape and the colour are taken from the request.
  router.patch("/:key", async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    if (!registry) { res.status(404).json({ error: "not_found" }); return; }
    try {
      const updated = await registry.update(address, req.params.key, { name: req.body?.name, shape: req.body?.shape, colour: req.body?.colour });
      if (updated.ok) { res.json({ bot: updated.bot }); return; }
      const status = updated.error === "not_found" ? 404 : updated.error === "name_taken" || updated.error === "bot_deleting" ? 409 : 400;
      res.status(status).json({ error: updated.error });
    } catch {
      res.status(503).json({ error: "bots_unavailable" });
    }
  });

  // Starts deleting a bot. The record says so before the service is told, and everything after that happens later.
  router.delete("/:key", async (req, res) => {
    const address = gate(req, res);
    if (!address) return;
    if (!registry) { res.status(404).json({ error: "not_found" }); return; }
    try {
      const begun = await registry.beginDelete(address, req.params.key);
      if (!begun.ok) { res.status(begun.error === "not_found" ? 404 : 409).json({ error: begun.error }); return; }
      // If this fails the deletion still stands: the service is told again when the deletion is carried out.
      await announce(address, begun.bot.key, "deleting", begun.seq);
      opts.onDeleting?.(address, begun.bot.key);
      res.status(202).json({ bot: publicBot(begun.bot) });
    } catch {
      res.status(503).json({ error: "bots_unavailable" });
    }
  });

  return router;
}
