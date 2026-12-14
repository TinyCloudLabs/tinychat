import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomUUID } from "node:crypto";
import type { Express, NextFunction, Request, RequestHandler, Response } from "express";
import type { FailureCause, ReplyOutcome } from "./billing/settle.js";
import type { CalendarAutojoinLogEvent } from "./services/calendar-autojoin-log-events.js";
import type { TrustBotReadSettledEvent } from "./trustbot-reads/audit.js";

// Legacy Private/hosted correlation headers intentionally keep their existing broader UUID syntax.
const LEGACY_CORRELATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const METHODS: Record<string, true> = {
  GET: true, HEAD: true, POST: true, PUT: true, PATCH: true, DELETE: true,
  OPTIONS: true, CONNECT: true, TRACE: true,
};

export type StreamOutcome = "done" | "error" | "aborted";
export type CreditsBucket = "0" | "1-9" | "10-99" | "100-999" | "1000+";
export type AgentChatBudgetMode = "log" | "enforce" | "off";
export type AgentChatBudgetBucket = "lt0" | "0-99" | "100-319" | "320-999" | "1000+" | "unknown";
export type AgentChatBudgetTier = "free" | "plus" | "pro";
/** Which path set the remaining budget: the ledger, the local counter, or the local counter standing in for an unreadable ledger. */
export type AgentChatBudgetSource = "ledger" | "local" | "outage";

export type RequestEvent = {
  event: "tinychat_request";
  request_id: string;
  request_id_replaced: boolean;
  method: string;
  /** Registered route template (mount template + terminal template), never baseUrl/originalUrl values. */
  route: string;
  status: number;
  duration_ms: number;
  correlation_id?: string;
  /** Streaming routes only: how the stream ended, plus a fixed error code. */
  stream?: StreamOutcome;
  code?: string;
  /** Failed streams only: whether the model's own output (charged) or we (free) caused the failure. */
  failure_cause?: FailureCause;
  /** `upstream_failed` streams only: which hop failed, and the upstream HTTP status when a response was received. */
  failure_hop?: FailureHop;
  upstream_status?: number;
  /** Failed meeting interpretation replies only: a short identifier from the provider's error body (its `code`, else `type`) and its `param`; never the message. */
  upstream_error?: string;
  upstream_error_param?: string;
  /** Agent turns whose meeting interpretation step ran: its elapsed milliseconds, whatever the stream outcome. */
  interpretation_ms?: number;
  /** `interpretation_timeout` and `upstream_incomplete` streams only, once the provider sent a body byte: milliseconds to the first body chunk and to the first content or tool-call frame, and the count and UTF-8 byte total of reasoning deltas (never their text). */
  interp_ttfb_ms?: number;
  interp_first_ms?: number;
  interp_rsn_frames?: number;
  interp_rsn_bytes?: number;
  /** Agent chat and plain chat: the resolved model id when the server admits it, else "other"; never the raw request value. */
  model?: string;
  /** Bucket of the credits recorded for this request, when any were charged. */
  credits?: CreditsBucket;
  /** Keyed HMAC of the authenticated account and the record's UTC month; omitted when unauthenticated or no key is configured. */
  account_hash?: string;
} | {
  event: "agent_chat_budget_preflight";
  mode: AgentChatBudgetMode;
  /** The remaining budget is known and under the per-turn minimum, whatever the mode. */
  would_block: boolean;
  /** would_block under `enforce`: the turn was refused. */
  blocked: boolean;
  remaining_known: boolean;
  remaining_bucket: AgentChatBudgetBucket;
  minimum: number;
  tier: AgentChatBudgetTier;
  source: AgentChatBudgetSource;
  /** Keyed monthly pseudonym of the authenticated account; omitted when no key is configured. */
  account_hash?: string;
  /** The same ID as this request's `tinychat_request` record. */
  request_id?: string;
  /** Present (true) only when the model had no catalog price and the fallback rates set `minimum`. */
  unpriced?: true;
} | {
  event: "agent_turn_settled";
  /** Unclamped credit cost of the settled turn. */
  raw_credits: number;
  /** Credits actually charged after clamping to the budget. */
  charged: number;
  window_kind: "day" | "week";
  outcome: ReplyOutcome;
  /** Provider rounds started; only the Eliza task path knows it. */
  started_attempts?: number;
  /** Present (true) only for a timeout charged as a Stop because the account had used its free timeouts. */
  timeout_capped?: true;
} | {
  event: "tinychat_request_diagnostic";
  request_id: string;
  level: "info" | "error";
} | {
  event: "tinychat_background_diagnostic";
  level: "info" | "error";
};

type EventSink = (event: RequestEvent) => void;
const context = new AsyncLocalStorage<{ requestId?: string; emit: EventSink }>();

/** Per-response facts a handler adds to its request record. Keyed by the response object, so it needs no async context. */
type RecordNotes = {
  mountBase?: string;
  mountTemplate?: string;
  stream?: StreamOutcome;
  code?: string;
  failureCause?: FailureCause;
  failureHop?: FailureHop;
  upstreamStatus?: number;
  upstreamError?: string;
  upstreamErrorParam?: string;
  interpretationMs?: number;
  interpTtfbMs?: number;
  interpFirstMs?: number;
  interpRsnFrames?: number;
  interpRsnBytes?: number;
  model?: string;
  credits?: number;
  holds: number;
  release?: () => void;
};
const notes = new WeakMap<object, RecordNotes>();
const RECORD_CODE = /^[a-z][a-z0-9_]{0,59}$/;
const RECORD_MODEL = /^[a-z0-9][a-z0-9._/:-]{0,63}$/;
/** A provider error identifier is recorded only in this shape; any other string is recorded as `other`. */
export const RECORD_UPSTREAM_ERROR = /^[a-z0-9_.-]{1,40}$/;
/** Upper bounds of the interpretation stream timing fields: milliseconds, reasoning frames and reasoning bytes. */
export const INTERP_MS_MAX = 600_000;
export const INTERP_FRAMES_MAX = 1_000_000;
export const INTERP_BYTES_MAX = 100_000_000;
/** A held record is emitted anyway this long after the response ended, so a stuck handler never loses it. */
const RECORD_HOLD_LIMIT_MS = 30_000;

let accountHashKey: string | undefined;

/** Set once at startup from REQUEST_LOG_HMAC_KEY (already validated). Undefined disables account_hash. */
export function configureRequestLogAccountHash(key: string | undefined): void {
  accountHashKey = key?.trim() || undefined;
}

/** hex(HMAC-SHA256(key, "account\0" || UTC "YYYY-MM" of `at` || "\0" || lowercase address)): a pseudonym that
 * changes every calendar month, never the address itself. Contract and vectors: tinycloud-dev ops/logging/pseudonyms.md.
 */
export function requestLogAccountHash(address: string, at: Date = new Date()): string | undefined {
  if (!accountHashKey) return undefined;
  const month = at.toISOString().slice(0, 7);
  return createHmac("sha256", accountHashKey).update(`account\0${month}\0${address.toLowerCase()}`).digest("hex");
}

/** hex(HMAC-SHA256(key, "calendar-invite\0" || UTC "YYYY-MM" of `at` || "\0" || lowercase address)): the same key under a
 * separate label, so it differs from the account pseudonym and links only to other invite decisions of the same month.
 */
export function requestLogInviteHash(address: string, at: Date = new Date()): string | undefined {
  if (!accountHashKey) return undefined;
  const month = at.toISOString().slice(0, 7);
  return createHmac("sha256", accountHashKey).update(`calendar-invite\0${month}\0${address.toLowerCase()}`).digest("hex");
}

/** The shipped record carries only the order of magnitude of a request's credits. */
export function requestLogCreditsBucket(credits: number): CreditsBucket {
  // Anything that is not a finite count (NaN, ±Infinity) and any negative lands in "0", never in "1000+".
  if (!Number.isFinite(credits) || credits < 1) return "0";
  if (credits < 10) return "1-9";
  if (credits < 100) return "10-99";
  if (credits < 1000) return "100-999";
  return "1000+";
}

/** One agent chat credit check (TC-3734), emitted for every turn that reaches the budget check, whatever the mode.
 * It carries the decision inputs as buckets and flags, the request's own ID and the keyed account pseudonym, never an
 * address, message text or exact credit count. Like the request record it goes through the typed sink, because the log
 * boundary reduces any console output inside a request to a level. Outside a request scope nothing is emitted.
 * Best effort: it never breaks a turn.
 */
export function recordAgentChatBudgetPreflight(args: {
  address: string;
  mode: AgentChatBudgetMode;
  remaining: number | null;
  minimum: number;
  tier: AgentChatBudgetTier;
  source: AgentChatBudgetSource;
  /** The model had no catalog price, so the fallback rates set `minimum`. */
  unpriced?: boolean;
}): void {
  const active = context.getStore();
  if (!active) return;
  try {
    const { mode, remaining, minimum } = args;
    const wouldBlock = remaining !== null && remaining < minimum;
    const accountHash = requestLogAccountHash(args.address);
    active.emit({
      event: "agent_chat_budget_preflight",
      mode,
      would_block: wouldBlock,
      blocked: wouldBlock && mode === "enforce",
      remaining_known: remaining !== null,
      remaining_bucket: budgetRemainingBucket(remaining),
      minimum,
      tier: args.tier,
      source: args.source,
      ...(accountHash ? { account_hash: accountHash } : {}),
      ...(active.requestId ? { request_id: active.requestId } : {}),
      ...(args.unpriced === true ? { unpriced: true as const } : {}),
    });
  } catch {
    // Diagnostics only.
  }
}

/** One settled agent chat turn (TC-3734): the real per-turn credit cost beside what was charged, so the per-turn
 * minimum can be checked against observed costs. No ID, address, model or text is a field. Emitted through the typed
 * sink; outside a request scope nothing is emitted. A non-integer or negative cost skips the event; an invalid
 * started_attempts is omitted. Best effort: it never breaks a turn.
 */
export function recordAgentTurnSettled(args: {
  rawCredits: number;
  charged: number;
  windowKind: "day" | "week";
  outcome: ReplyOutcome;
  startedAttempts?: number;
  timeoutCapped?: boolean;
}): void {
  const active = context.getStore();
  if (!active) return;
  try {
    const { rawCredits, charged, startedAttempts } = args;
    if (!isCount(rawCredits) || !isCount(charged)) return;
    active.emit({
      event: "agent_turn_settled",
      raw_credits: rawCredits,
      charged,
      window_kind: args.windowKind,
      outcome: args.outcome,
      ...(isCount(startedAttempts) ? { started_attempts: startedAttempts } : {}),
      ...(args.timeoutCapped ? { timeout_capped: true as const } : {}),
    });
  } catch {
    // Diagnostics only.
  }
}

function isCount(value: number | undefined): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function budgetRemainingBucket(remaining: number | null): AgentChatBudgetBucket {
  if (remaining === null || Number.isNaN(remaining)) return "unknown";
  if (remaining < 0) return "lt0";
  if (remaining < 100) return "0-99";
  if (remaining < 320) return "100-319";
  if (remaining < 1000) return "320-999";
  return "1000+";
}

/** The hop that failed an `upstream_failed` stream: a closed set, never free text. */
export const FAILURE_HOPS = ["http_status", "aci_connect", "stream_error_frame", "stream_read", "fetch_other"] as const;
export type FailureHop = (typeof FAILURE_HOPS)[number];
/** What an `upstream_failed` failure may disclose: the hop and, when a response arrived, its HTTP status. */
export interface UpstreamFailureDetail {
  hop?: FailureHop;
  status?: number;
  /** Failed meeting interpretation replies only: identifiers from the provider's error body. */
  error?: string;
  param?: string;
  /** `interpretation_timeout` and `upstream_incomplete` meeting interpretation failures only: how the provider's stream behaved. */
  interp?: InterpretationTiming;
}

/** What the request record may disclose of an interpretation call's stream; every field is set once a body byte arrived, none before. */
export interface InterpretationTiming {
  ttfbMs?: number;
  firstMs?: number;
  rsnFrames?: number;
  rsnBytes?: number;
}

/** The two codes whose records carry the interpretation stream timing. */
export function carriesInterpretationTiming(code: string | undefined): boolean {
  return code === "interpretation_timeout" || code === "upstream_incomplete";
}

/** Add the stream outcome, a fixed error code, the failure cause, the upstream failure hop and status, the interpretation time and stream timing, the model id or charged credits to this response's request record. */
export function noteRequestRecord(res: object, fields: { stream?: StreamOutcome; code?: string; failureCause?: FailureCause; failureHop?: FailureHop; upstreamStatus?: number; upstreamError?: string; upstreamErrorParam?: string; interpretationMs?: number; interpTtfbMs?: number; interpFirstMs?: number; interpRsnFrames?: number; interpRsnBytes?: number; model?: string; credits?: number }): void {
  const note = notes.get(res);
  if (!note) return;
  if (fields.stream) note.stream = fields.stream;
  if (fields.code !== undefined && RECORD_CODE.test(fields.code)) note.code = fields.code;
  if (fields.failureCause === "model" || fields.failureCause === "ours") note.failureCause = fields.failureCause;
  if (typeof fields.failureHop === "string" && (FAILURE_HOPS as readonly string[]).includes(fields.failureHop)) note.failureHop = fields.failureHop;
  if (typeof fields.upstreamStatus === "number" && Number.isInteger(fields.upstreamStatus) && fields.upstreamStatus >= 100 && fields.upstreamStatus <= 599) note.upstreamStatus = fields.upstreamStatus;
  if (typeof fields.upstreamError === "string" && RECORD_UPSTREAM_ERROR.test(fields.upstreamError)) note.upstreamError = fields.upstreamError;
  if (typeof fields.upstreamErrorParam === "string" && RECORD_UPSTREAM_ERROR.test(fields.upstreamErrorParam)) note.upstreamErrorParam = fields.upstreamErrorParam;
  if (typeof fields.interpretationMs === "number" && Number.isInteger(fields.interpretationMs) && fields.interpretationMs >= 0 && fields.interpretationMs <= 600_000) note.interpretationMs = fields.interpretationMs;
  if (typeof fields.interpTtfbMs === "number" && Number.isInteger(fields.interpTtfbMs) && fields.interpTtfbMs >= 0 && fields.interpTtfbMs <= INTERP_MS_MAX) note.interpTtfbMs = fields.interpTtfbMs;
  if (typeof fields.interpFirstMs === "number" && Number.isInteger(fields.interpFirstMs) && fields.interpFirstMs >= 0 && fields.interpFirstMs <= INTERP_MS_MAX) note.interpFirstMs = fields.interpFirstMs;
  if (typeof fields.interpRsnFrames === "number" && Number.isInteger(fields.interpRsnFrames) && fields.interpRsnFrames >= 0 && fields.interpRsnFrames <= INTERP_FRAMES_MAX) note.interpRsnFrames = fields.interpRsnFrames;
  if (typeof fields.interpRsnBytes === "number" && Number.isInteger(fields.interpRsnBytes) && fields.interpRsnBytes >= 0 && fields.interpRsnBytes <= INTERP_BYTES_MAX) note.interpRsnBytes = fields.interpRsnBytes;
  if (typeof fields.model === "string" && (fields.model === "other" || RECORD_MODEL.test(fields.model))) note.model = fields.model;
  if (fields.credits !== undefined && Number.isSafeInteger(fields.credits) && fields.credits >= 0) {
    note.credits = (note.credits ?? 0) + fields.credits;
  }
}

function holdRequestRecord(res: object): () => void {
  const note = notes.get(res);
  if (!note) return () => {};
  note.holds++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    note.holds--;
    note.release?.();
  };
}

/** For handlers that settle their outcome or charge after the response ends (streams): the request record
 * waits until the handler's promise settles, so it carries them.
 */
export function recordAfterHandler(handler: (req: Request, res: Response, next: NextFunction) => unknown): RequestHandler {
  return async (req, res, next) => {
    const release = holdRequestRecord(res);
    try {
      await handler(req, res, next);
    } finally {
      release();
    }
  };
}

/** Record each string mount's template (e.g. "/api/chat") so the request record can name the full route
 * template without reading baseUrl, whose values can carry path parameters. Call before mounting routers.
 */
export function recordMountTemplates(app: Express): void {
  const use = app.use;
  // Express types `use` as an overload set; this wrapper only passes arguments through.
  Reflect.set(app, "use", (...args: unknown[]) => {
    const [template, ...handlers] = args;
    if (typeof template !== "string" || handlers.length === 0) return Reflect.apply(use, app, args);
    const mark: RequestHandler = (req, res, next) => {
      const note = notes.get(res);
      if (note) {
        note.mountBase = req.baseUrl;
        note.mountTemplate = template;
      }
      next();
    };
    return Reflect.apply(use, app, [template, mark, ...handlers]);
  });
}

function routeTemplate(req: Request, note: RecordNotes): string {
  const terminal: unknown = req.route?.path;
  if (typeof terminal !== "string") return "unmatched";
  let route = terminal;
  // baseUrl is compared, never copied: only the template recorded for the same mount is used.
  if (req.baseUrl && note.mountTemplate !== undefined && note.mountBase === req.baseUrl) {
    route = note.mountTemplate + (terminal === "/" ? "" : terminal);
  }
  return route.length <= 256 ? route : "unmatched";
}

/** The backend entry ID, available to outbound HTTP without threading credentials or request objects. */
export function currentRequestId(): string | undefined {
  return context.getStore()?.requestId;
}

/** Shared TC-959 full-value predicate; HTTP frameworks may fold repeated fields with commas. */
export function normalizeRequestId(incoming: string | undefined): string | undefined {
  if (incoming === undefined || incoming.length !== 36 || !REQUEST_ID.test(incoming)) return undefined;
  return incoming.toLowerCase();
}

/** Restore only an item's origin ID, never its HTTP request/emitter. Undefined removes attribution
 * while retaining payload-safe diagnostics for shared drains, sweeps and cleanup.
 */
export function runWithRequestId<T>(requestId: string | undefined, operation: () => T): T {
  return context.run({ requestId: normalizeRequestId(requestId), emit: emitToStdout }, operation);
}

/** Explicit classification, separate from configurable PTX destinations. Empty means deny all. */
export function parseRequestIdFirstPartyOrigins(value: string | undefined): ReadonlySet<string> {
  const origins = new Set<string>();
  if (!value?.trim()) return origins;
  for (const entry of value.split(",")) {
    try {
      const url = new URL(entry.trim());
      if ((url.protocol !== "https:" && url.protocol !== "http:") || url.href !== url.origin + "/") throw new Error();
      origins.add(url.origin);
    } catch {
      throw new Error("REQUEST_ID_FIRST_PARTY_ORIGINS must contain only comma-separated HTTP(S) origins");
    }
  }
  return origins;
}

export function emitToStdout(event: RequestEvent | CalendarAutojoinLogEvent | TrustBotReadSettledEvent): void {
  // Only this typed projection bypasses the request output boundary.
  context.exit(() => process.stdout.write(JSON.stringify(event) + "\n"));
}

export function createRequestContextMiddleware(emit: EventSink = emitToStdout): RequestHandler {
  return (req, res, next) => {
    const incoming = req.get("x-request-id");
    const normalized = normalizeRequestId(incoming);
    const requestId = normalized ?? randomUUID();
    const started = performance.now();
    res.setHeader("X-Request-Id", requestId);
    const note: RecordNotes = { holds: 0 };
    notes.set(res, note);
    let ended: number | undefined;
    let emitted = false;
    let holdLimit: NodeJS.Timeout | undefined;
    const send = () => {
      if (emitted || ended === undefined) return;
      emitted = true;
      // Nothing may keep this request (and its parsed body) reachable once the record is out.
      clearTimeout(holdLimit);
      holdLimit = undefined;
      note.release = undefined;
      res.off("finish", end);
      res.off("close", end);
      try {
        const correlation = res.getHeader("x-correlation-id");
        const address = req.user?.address;
        const accountHash = address ? requestLogAccountHash(address) : undefined;
        const interp = note.stream === "error" && carriesInterpretationTiming(note.code);
        emit({
          event: "tinychat_request",
          request_id: requestId,
          request_id_replaced: incoming !== undefined && normalized === undefined,
          method: Object.hasOwn(METHODS, req.method) ? req.method : "OTHER",
          route: routeTemplate(req, note),
          // 499: the client closed the connection before any response was sent.
          status: res.headersSent ? res.statusCode : 499,
          duration_ms: Math.max(0, ended - started),
          // Private/hosted correlation remains independent, including when callers send both IDs.
          ...(typeof correlation === "string" && LEGACY_CORRELATION_ID.test(correlation) ? { correlation_id: correlation.toLowerCase() } : {}),
          ...(note.stream ? { stream: note.stream } : {}),
          ...(note.code ? { code: note.code } : {}),
          ...(note.stream === "error" && note.failureCause ? { failure_cause: note.failureCause } : {}),
          ...(note.stream === "error" && note.code === "upstream_failed" && note.failureHop ? { failure_hop: note.failureHop } : {}),
          ...(note.stream === "error" && note.code === "upstream_failed" && note.upstreamStatus !== undefined ? { upstream_status: note.upstreamStatus } : {}),
          ...(note.stream === "error" && note.code === "upstream_failed" && note.upstreamError ? { upstream_error: note.upstreamError } : {}),
          ...(note.stream === "error" && note.code === "upstream_failed" && note.upstreamErrorParam ? { upstream_error_param: note.upstreamErrorParam } : {}),
          ...(note.model ? { model: note.model } : {}),
          ...(note.interpretationMs !== undefined ? { interpretation_ms: note.interpretationMs } : {}),
          ...(interp && note.interpTtfbMs !== undefined ? { interp_ttfb_ms: note.interpTtfbMs } : {}),
          ...(interp && note.interpFirstMs !== undefined ? { interp_first_ms: note.interpFirstMs } : {}),
          ...(interp && note.interpRsnFrames !== undefined ? { interp_rsn_frames: note.interpRsnFrames } : {}),
          ...(interp && note.interpRsnBytes !== undefined ? { interp_rsn_bytes: note.interpRsnBytes } : {}),
          ...(note.credits !== undefined ? { credits: requestLogCreditsBucket(note.credits) } : {}),
          ...(accountHash ? { account_hash: accountHash } : {}),
        });
      } catch {
        // The record is best effort: it never breaks or delays a response.
      }
    };
    note.release = () => { if (note.holds === 0) send(); };
    const end = () => {
      if (ended !== undefined) return;
      ended = performance.now();
      if (note.holds === 0) return send();
      holdLimit = setTimeout(send, RECORD_HOLD_LIMIT_MS);
      holdLimit.unref?.();
    };
    context.run({ requestId, emit }, () => {
      res.once("finish", end);
      // A client that disconnects first may never produce "finish".
      res.once("close", end);
      next();
    });
  };
}

let installed = false;

/** Keep scoped request/worker diagnostics observable without inspecting their payloads.
 * Logging outside an opted-in scope is unchanged.
 */
export function installRequestLogBoundary(): void {
  if (installed) return;
  installed = true;
  // Bun's console can bypass process.stdout.write, so guard both entry points.
  for (const method of [
    "log", "info", "debug", "warn", "error", "trace", "dir", "dirxml", "table", "assert",
    "count", "countReset", "time", "timeEnd", "timeLog", "group", "groupCollapsed", "groupEnd",
  ] as const) {
    const original = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      const active = context.getStore();
      if (!active) return Reflect.apply(original, console, args);
      const level = method === "warn" || method === "error" || method === "trace" || method === "assert" ? "error" : "info";
      active.emit(active.requestId === undefined
        ? { event: "tinychat_background_diagnostic", level }
        : { event: "tinychat_request_diagnostic", request_id: active.requestId, level });
    };
  }
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write;
    stream.write = function (
      this: typeof stream,
      ...args: [
        chunk: string | Uint8Array,
        encodingOrCallback?: BufferEncoding | ((error?: Error) => void),
        callback?: (error?: Error) => void,
      ]
    ): boolean {
      const active = context.getStore();
      if (!active) return Reflect.apply(original, this, args);
      const level = stream === process.stderr ? "error" : "info";
      active.emit(active.requestId === undefined
        ? { event: "tinychat_background_diagnostic", level }
        : { event: "tinychat_request_diagnostic", request_id: active.requestId, level });
      const [, encodingOrCallback, callback] = args;
      const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
      if (done) queueMicrotask(done);
      return true;
    };
  }
}
