// Internal HTTP API, called only by the TinyChat backend (docs/plans/tiny-bots-slice1.md, piece 1).
// Every SSE event is encoded here from checked fields; nothing from a sandbox is passed through raw.

import type { ActivityRecord, HistoryGrantUpdate, StagedHistory } from "./history";
import type { BotAdmission } from "./bot-admission";
import { type AppSource, type AsksSettings, type BotMessenger, type BotSendOptions, type EraseSkip, type ErrorCode, ERROR_MESSAGES, type ListedMessage, MAX_TEXT, type TurnSink, type WebSettings } from "./bot";
import { type OwnerDate, ownerDateFrom } from "./owner-date";
import { INVALID_HOSTS, parseWebPolicy, type WebPolicy } from "./web-policy";
import { type AnswerInput, type AnswerResult, type AskReply, type AskRequest, parseAnswerInput, parseCommentInput, parseSnoozeInput } from "./asks";
import { type ActionReply, type ActionRequest, type ActionResult, type ApproveResult, parseApproveInput } from "./actions";
import { parseAreas, type ReadArea, type ReadsSetting } from "./reads";
import { isMeetingRevision } from "./sibling-meetings";
import { isRecord } from "./guards";
import { readBody } from "./gateway";
import { ANNOUNCED_STATES, type AnnouncedState, type BotState, OwnerBotLimit } from "./manifest";
import { legacyOwnerHeaderAccepted } from "./config";
import { MESSAGING_STRINGS } from "./messaging-strings";
import { authorizedOwner, botNameFrom, isBotKey, MAIN_KEY, ownerAllowed } from "./owner";
import type { DeleteSkip } from "./retention";
import type { HostToolReply } from "./rpc";
import { type Environment, NonceGuard, SIGNED_SCHEME, verifyCall } from "./signed-call";
import { defaultRuntimeDescriptor, TCAP_CAPABILITIES_PATH, type TcapCardComment, type TcapRuntimeDescriptor, type TcapSnoozeBlockReason } from "./tcap/index";
import type { SupervisorTelemetry } from "./telemetry";

export { TCAP_CAPABILITIES_PATH };
export const INTERNAL_TELEMETRY_PATH = "/v1/internal/telemetry";
export const INTERNAL_SYSTEM_OWNER = "did:pkh:eip155:1:0x0000000000000000000000000000000000000000";

/** `/v1/bots/<key>` and what follows it. The key is checked before anything is built from it. */
const BOT_PATH = /^\/v1\/bots\/([^/]+)(\/.*)?$/;
const REQUEST_ID = /^[0-9a-f]{1,64}$/;
const ANSWER_PATH = /^\/requests\/([0-9a-f]{1,64})\/answer$/;
const COMMENT_PATH = /^\/requests\/([0-9a-f]{1,64})\/comment$/;
const SNOOZE_PATH = /^\/requests\/([0-9a-f]{1,64})\/snooze$/;

/** What a request does to a bot, which decides the states it is allowed in. */
type Operation = "turn" | "read" | "history";
const ALLOWED: Record<Operation, readonly BotState[]> = {
  turn: ["active"],
  read: ["active", "suspended"],
  // Saving history, its notice and its permission go on for a bot that is suspended or being deleted: a deletion
  // waits for exactly these.
  history: ["active", "suspended", "deleting"],
};

const isFeedControl = (rest: string) => rest === "/feed-tasks" || rest === "/feed-tasks/v2" || rest === "/feed-posts";
const isStateRoute = (rest: string) => rest === "/state" || rest.startsWith("/state/");

function operationOf(rest: string, method: string, eventWatchesEnabled: boolean, stateEnabled: boolean): Operation | undefined {
  if (isFeedControl(rest)) return method === "GET" ? "read" : method === "PUT" ? "turn" : undefined;
  if (stateEnabled && isStateRoute(rest)) return method === "GET" || method === "POST" ? "history" : method === "PUT" ? "read" : undefined;
  if (rest.startsWith("/courier/") || (eventWatchesEnabled && rest.startsWith("/mcp-events/"))) return "read";
  if (rest === "/web" || rest === "/asks" || rest === "/reads" || rest === "/requests" || ANSWER_PATH.test(rest) || COMMENT_PATH.test(rest) || SNOOZE_PATH.test(rest)) return "read";
  if (rest === "/messages/with-history") return method === "POST" ? "turn" : undefined;
  if (rest === "/messages") return method === "POST" ? "turn" : "read";
  if (rest === "/history" || rest === "/history/stage" || rest === "/history/permission" || rest === "/history/notice") return "history";
  // Only the owner's signed call reaches this: no tool, turn or other bot has a path to it.
  if (rest === "/new-chat") return method === "POST" ? "turn" : undefined;
  return undefined;
}

export type CommentResult =
  | { ok: true; request: AskRequest | ActionRequest; comment: TcapCardComment }
  | { ok: false; error: "not_pending" | "invalid" | "secret_blocked" | "limit_reached" };

export type SnoozeResult =
  | { ok: true; request: AskRequest }
  | { ok: false; error: "not_pending" | "invalid" | "snooze_blocked"; reason?: TcapSnoozeBlockReason };

export interface StateHandlerRequest {
  readonly req: Request;
  readonly url: URL;
  readonly owner: string;
  readonly key: string;
  /** Path suffix after `/state`, e.g. `""`, `"/pending"`, `"/ack"`, `"/laws"`. */
  readonly subpath: string;
  readonly bot: BotApi;
}

export type StateHandler = (request: StateHandlerRequest) => Promise<Response> | Response;

export interface BotApi {
  /**
   * `from` says who wrote the text; only the owner's own messages teach the bot which addresses it may read. An
   * `AppSource` is only ever this service's own composed reply. `date`, the owner's local date and time zone, is put on
   * the owner's own turns only.
   */
  send(text: string, sink: TurnSink, owner?: string, messenger?: BotMessenger, from?: "owner" | "bot" | AppSource, date?: OwnerDate, requireHistory?: boolean, meetingReadRevision?: number, options?: BotSendOptions): Promise<void>;
  /** The name the owner sees, for the prompt's wording at the next sandbox start; never a source of trust. */
  setName?(botName: string): void;
  list(): Promise<ListedMessage[]>;
  listActivities?(): Promise<ActivityRecord[]>;
  historyPending?(): Promise<unknown>;
  historyNeedsGrantTag?(): boolean;
  historyReady?(): boolean;
  historyStage?(staged: StagedHistory): Promise<void>;
  historyPermission?(owner: string, expiresAt?: number, validUntil?: number, grant?: HistoryGrantUpdate): Promise<void>;
  historyNotice?(): Promise<unknown>;
  historyNoticeAck?(id: string, receivedAt: number): Promise<void>;
  historyReceipt?(receipt: unknown): Promise<void>;
  webSettings?(): Promise<WebSettings>;
  setWebPolicy?(policy: WebPolicy): Promise<WebSettings>;
  /** The owner's setting for questions from Main, and their requests. Absent: the service does not have them (404). */
  asksSettings?(): Promise<AsksSettings>;
  setAsksEnabled?(enabled: boolean): Promise<AsksSettings>;
  /** Which areas of the owner's data Main may read (reads.ts). Set by the backend once it holds the owner's grant. */
  setReads?(owner: string, areas: ReadArea[]): Promise<ReadsSetting>;
  /** Whether this bot's current conversation holds owner data it read; it then sends nothing to other bots. */
  holdsOwnerData?(): Promise<boolean>;
  requests?(): Promise<(AskRequest | ActionRequest)[]>;
  answerRequest?(id: string, input: AnswerInput): Promise<AnswerResult | ActionResult>;
  /** The owner's Send / Allow once on a proposal card. Execution runs after it returns; Main is told the outcome by an app message. */
  approveRequest?(id: string, binding: string, messenger?: BotMessenger): Promise<ApproveResult>;
  /** Optional non-answering comment slot on pending cards (Slice 1C seam). */
  commentRequest?(id: string, text: string): Promise<CommentResult>;
  /** Optional timed snooze slot on eligible ask cards (Slice 1C seam). */
  snoozeRequest?(id: string, until: string | null): Promise<SnoozeResult>;
  /** The message for Main that tells it what the owner decided; undefined unless decided and not yet delivered. */
  appReply?(requestId: string): AskReply | ActionReply | undefined;
  appReplyDelivered?(requestId: string): void;
}

export interface AppOptions {
  /** This service's secret. */
  secret: string;
  accounts: Set<string> | "*";
  admit?: BotAdmission;
  /** The environment this service runs. Default `private`. */
  environment?: Environment;
  /** Unset: from BOTS_ACCEPT_LEGACY_OWNER_HEADER. */
  acceptLegacyOwnerHeader?: boolean;
  /** Gateway control socket; absent unless BOTS_COURIER_ENABLED is exactly true. */
  courierControlSocket?: string;
  /** Private Main Feed controls use the same local gateway socket independently of Courier. */
  feedTasksControlSocket?: string;
  /** Gateway control socket; absent unless BOTS_MCP_EVENTS_ENABLED is exactly true. */
  mcpEventsControlSocket?: string;
  bots: {
    forOwner(ownerDid: string): BotApi;
    /** A sibling by key. Without it the service has only Main. */
    forBot?(ownerDid: string, key: string): BotApi;
    deleteBot?(ownerDid: string, key: string): Promise<DeleteSkip | undefined>;
    /** The owner's "Start a new chat" for Main (BotManager.newChat). Without it the service has none (404). */
    newChat?(ownerDid: string): Promise<DeleteSkip | "busy" | undefined>;
    /**
     * Account erase for Main and the siblings named by `keys` (BotManager.eraseOwner). Without it, or without the
     * manifest's siblingKeys and erase, the service has no erase route (404).
     */
    eraseOwner?(ownerDid: string, keys: readonly string[]): Promise<EraseSkip | undefined>;
  };
  /** Which siblings the backend has announced. Without it the service has only Main, always active. */
  manifest?: {
    stateOf(ownerDid: string, key: string): BotState | undefined;
    announce(ownerDid: string, key: string, state: AnnouncedState, seq: number): BotState;
    markRemoved(ownerDid: string, key: string): void;
    /** Every sibling key the owner's file names, and removing that file (account erase). */
    siblingKeys?(ownerDid: string): string[];
    erase?(ownerDid: string): void;
  };
  /** Aggregate supervisor telemetry for `GET /v1/internal/telemetry`. Absent: route returns 404. */
  telemetry?: (serverStats: { sseSlowReaderDrops: number; invalidErrors: number }) => Promise<SupervisorTelemetry> | SupervisorTelemetry;
  /** Explicit TCAP v1 runtime descriptor served at signed `GET /v1/tcap/capabilities`. */
  runtimeDescriptor?: TcapRuntimeDescriptor;
  /** Optional handler delegating signed `/v1/bots/:key/state*` routes (Slice 1B seam). */
  stateHandler?: StateHandler;
}

const encoder = new TextEncoder();
/** Bytes an SSE stream may queue for a caller that is not reading; past it the stream is dropped, not buffered. */
export const MAX_QUEUED_BYTES = 1024 * 1024;
// Keeps one tool reply well below the RPC frame limit even when JSON escapes its characters.
const MAX_BOT_REPLY_BYTES = 32 * 1024;
const UNAVAILABLE_REPLY = { text: MESSAGING_STRINGS.unavailable, isError: true } as const;
const HELD_REPLY = { text: MESSAGING_STRINGS.targetHeld, isError: true } as const;

/**
 * Runs a turn in the target and returns its reply. A target whose conversation holds owner data it read, before the
 * turn or after it, sends no reply: what it answers could carry that data to the asking bot.
 */
async function relayMessage(target: BotApi, owner: string, text: string, requireHistory: boolean): Promise<HostToolReply> {
  if (await target.holdsOwnerData?.()) return HELD_REPLY;
  // Relays cannot obtain a grant. Only an owner can set one up, and send checks it again at turn start.
  if (requireHistory && !target.historyReady?.()) return UNAVAILABLE_REPLY;
  let reply = "";
  let bytes = 0;
  let complete = false;
  let errorCode: ErrorCode | undefined;
  // A delivered message always starts a turn with no messenger, even if this bot previously had one.
  await target.send(text, {
    status() {},
    delta(chunk) {
      bytes += Buffer.byteLength(chunk);
      if (bytes <= MAX_BOT_REPLY_BYTES) reply += chunk;
    },
    done: () => { complete = true; },
    error: code => { errorCode = code; },
  }, owner, undefined, "bot", undefined, requireHistory);
  if (errorCode === "busy") return { text: MESSAGING_STRINGS.busy, isError: true };
  if (errorCode || !complete || !reply || bytes > MAX_BOT_REPLY_BYTES) return UNAVAILABLE_REPLY;
  if (await target.holdsOwnerData?.()) return HELD_REPLY;
  return { text: reply };
}

function turnMessenger(options: AppOptions, owner: string, sourceKey: string, value: unknown): BotMessenger | undefined {
  const { admit, manifest } = options;
  if (!admit || !manifest || !Array.isArray(value)
    || !value.every((key): key is string => typeof key === "string" && isBotKey(key))) return undefined;
  const keys = [...new Set(value)].filter(key => key !== sourceKey);
  if (!keys.length) return undefined;
  return {
    keys,
    async dispatch(targetKey, text, signal) {
      if (!keys.includes(targetKey) || signal.aborted) return UNAVAILABLE_REPLY;
      try {
        // The backend checks current ownership, state and environment for every delivery, even if the manifest is stale.
        const decision = await admit(owner, sourceKey, targetKey);
        const requireHistory = decision.admitted === "with_history";
        if (signal.aborted || (decision.admitted !== true && !requireHistory) || manifest.stateOf(owner, sourceKey) !== "active"
          || manifest.stateOf(owner, targetKey) !== "active") return UNAVAILABLE_REPLY;
        const target = targetKey === MAIN_KEY ? options.bots.forOwner(owner) : options.bots.forBot?.(owner, targetKey);
        return target ? await relayMessage(target, owner, text, requireHistory) : UNAVAILABLE_REPLY;
      } catch {
        return UNAVAILABLE_REPLY;
      }
    },
  };
}

function eventStream(run: (sink: TurnSink) => Promise<void>, onSlowReaderDrop?: () => void): Response {
  let open = true;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        const send = (event: string, data: Record<string, unknown>) => {
          if (!open) return;
          try {
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
            // desiredSize goes negative by the bytes waiting beyond the high-water mark.
            if ((controller.desiredSize ?? 0) < -MAX_QUEUED_BYTES) {
              open = false;
              onSlowReaderDrop?.();
              controller.error(new Error("caller is not reading"));
            }
          } catch {
            open = false;
          }
        };
        const sink: TurnSink = {
          status: state => send("status", { state }),
          delta: text => send("delta", { text }),
          activity: record => {
            const { type, id, verb, count, at } = record;
            send("activity", { type, id, verb, count, at, ...(verb === "messaged_bot" ? { targetKey: record.targetKey } : {}) });
          },
          step: ({ step, host }) => send("step", host ? { step, host } : { step }),
          done: (messageId, offers) => send("done", offers?.length ? { messageId, offers } : { messageId }),
          error: (code: ErrorCode) => send("error", { code, message: ERROR_MESSAGES[code] }),
        };
        // The turn keeps running if the caller goes away; its reply still lands in the session.
        void run(sink)
          .catch(() => sink.error("bot_unavailable"))
          .finally(() => {
            if (!open) return;
            open = false;
            controller.close();
          });
      },
      cancel() {
        open = false;
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }),
  );
  return new Response(stream, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" },
  });
}

/** `PUT /v1/bots/<key>`: the backend announces a bot's state. The answer is the state now held, which may be an older or final one. */
async function announce(req: Request, manifest: NonNullable<AppOptions["manifest"]>, owner: string, key: string): Promise<Response> {
  const body: unknown = await req.json().catch(() => null);
  const state = isRecord(body) ? ANNOUNCED_STATES.find(known => known === body.state) : undefined;
  const seq = isRecord(body) ? body.seq : undefined;
  if (!state || typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0 || (key === MAIN_KEY && state === "deleting")) {
    return new Response(null, { status: 400 });
  }
  try {
    return Response.json({ state: manifest.announce(owner, key, state, seq) });
  } catch (error) {
    // This service's own limit on one owner's bots. Anything else is not expected here and is not hidden.
    if (error instanceof OwnerBotLimit) return Response.json({ error: "owner_bot_limit" }, { status: 409 });
    throw error;
  }
}

/** `DELETE /v1/bots/<key>`: gone, waiting (it will go once its history is saved) or failed. Only a bot being deleted may go. */
async function remove(options: AppOptions, owner: string, key: string): Promise<Response> {
  const state = options.manifest!.stateOf(owner, key);
  if (state === "removed") return Response.json({ outcome: "gone" });
  if (state !== "deleting" || !options.bots.deleteBot) return new Response(null, { status: state ? 409 : 404 });
  const cause = await options.bots.deleteBot(owner, key);
  if (cause === undefined) {
    options.manifest!.markRemoved(owner, key);
    return Response.json({ outcome: "gone" });
  }
  const waiting = cause === "archive_pending" || cause === "closing" || cause === "gateway_cleanup_pending";
  return Response.json({ outcome: waiting ? "waiting" : "failed", cause });
}

/** Causes after which an erase is worth asking for again soon; any other cause needs someone to look. */
const ERASE_PENDING: readonly string[] = ["closing", "in_use", "gateway_cleanup_pending", "teardown_failed", "gateway_erase_failed"];
const ERASE_PATH = `/v1/bots/${MAIN_KEY}/erase`;

/**
 * `POST /v1/bots/main/erase` (TC-4416): account erase, for the backend's erase of an address. The owner is the one the
 * call is signed for and nothing else; the body is empty. Everything this service holds for the owner goes (see
 * BotManager.eraseOwner and the gateway's erase), the owner's file last, so that asking again after a failure finds
 * the same bots. Answers `{ outcome: "gone" }` (also for an owner that is already erased), `{ outcome: "pending", cause }`
 * (409) or `{ outcome: "failed", cause }`. A cause is a fixed word; nothing the owner wrote is in an answer or a log.
 */
async function erase(options: AppOptions, req: Request, url: URL, owner: string): Promise<Response> {
  const { manifest } = options;
  if (!options.bots.eraseOwner || (manifest && !(manifest.siblingKeys && manifest.erase))) return new Response(null, { status: 404 });
  if (url.search !== "" || (await req.arrayBuffer()).byteLength > 0) return Response.json({ outcome: "failed", cause: "invalid" }, { status: 400 });
  let cause: string | undefined;
  try {
    cause = await options.bots.eraseOwner(owner, manifest?.siblingKeys?.(owner) ?? []);
    if (cause === undefined) manifest?.erase?.(owner);
  } catch {
    cause = "error";
  }
  if (cause === undefined) {
    console.log(JSON.stringify({ bots: "owner_erased" }));
    return Response.json({ outcome: "gone" });
  }
  console.log(JSON.stringify({ bots: "owner_erase_skipped", cause }));
  return Response.json({ outcome: ERASE_PENDING.includes(cause) ? "pending" : "failed", cause }, { status: ERASE_PENDING.includes(cause) ? 409 : 503 });
}

export function createApp(options: AppOptions): (req: Request) => Promise<Response> {
  const environment = options.environment ?? "private";
  const acceptLegacy = options.acceptLegacyOwnerHeader ?? legacyOwnerHeaderAccepted(process.env);
  const baseDescriptor = options.runtimeDescriptor ?? defaultRuntimeDescriptor(environment);
  const runtimeDescriptor: TcapRuntimeDescriptor = {
    ...baseDescriptor,
    capabilities: {
      ...baseDescriptor.capabilities,
      sovereignState: baseDescriptor.capabilities.sovereignState || Boolean(options.stateHandler),
      cardInvariants: true,
      reportCards: baseDescriptor.capabilities.reportCards || (environment === "private" && Boolean(options.feedTasksControlSocket)),
    },
  };
  const nonces = new NonceGuard();
  let sseSlowReaderDrops = 0;
  let invalidErrors = 0;
  const onSlowReaderDrop = () => { sseSlowReaderDrops++; };
  return async incoming => {
    const url = new URL(incoming.url);
    const path = url.pathname;
    if (incoming.method === "GET" && path === "/healthz") return new Response("ok");
    const mcpWebhookMatch = /^\/v1\/mcp-events\/webhook\/([0-9a-f]{64})\/([0-9a-f]{32})$/.exec(path);
    if (mcpWebhookMatch) {
      if (!options.mcpEventsControlSocket) return new Response(null, { status: 404 });
      if (incoming.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
      const body = await readBody(incoming, 64 * 1024, 10_000).catch(() => null);
      if (body === "too_large") return new Response(null, { status: 413 });
      if (body === "timeout") return new Response(null, { status: 408 });
      if (body === null) return new Response(null, { status: 400 });
      try {
        const headers = new Headers();
        for (const key of ["content-type", "webhook-id", "webhook-timestamp", "webhook-signature", "mcp-subscription-id"]) {
          const val = incoming.headers.get(key);
          if (val !== null) headers.set(key, val);
        }
        return await fetch(`http://gateway/mcp-events-webhook/${mcpWebhookMatch[1]}/${mcpWebhookMatch[2]}`, {
          unix: options.mcpEventsControlSocket,
          method: "POST",
          headers,
          body: Buffer.from(body),
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        } as RequestInit & { unix: string });
      } catch {
        return new Response(null, { status: 503 });
      }
    }
    if (path === TCAP_CAPABILITIES_PATH) {
      if (incoming.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
      const authorization = incoming.headers.get("authorization");
      if (!authorization?.startsWith(SIGNED_SCHEME)) return new Response(null, { status: 401 });
      const body = new Uint8Array(await incoming.arrayBuffer().catch(() => new ArrayBuffer(0)));
      if (body.byteLength > 0) return new Response(null, { status: 401 });
      const claims = verifyCall(
        authorization,
        { method: "GET", path: path + url.search, body },
        { secret: options.secret, direction: "to-service", environment, nonces },
      );
      if (!claims || claims.bot !== MAIN_KEY || (claims.owner !== INTERNAL_SYSTEM_OWNER && !ownerAllowed(claims.owner, options.accounts))) {
        return new Response(null, { status: 401 });
      }
      return Response.json(runtimeDescriptor, { headers: { "cache-control": "no-store" } });
    }
    if (path === INTERNAL_TELEMETRY_PATH) {
      if (!options.telemetry) return new Response(null, { status: 404 });
      if (incoming.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
      const authorization = incoming.headers.get("authorization");
      if (!authorization?.startsWith(SIGNED_SCHEME)) return new Response(null, { status: 401 });
      const body = new Uint8Array(await incoming.arrayBuffer().catch(() => new ArrayBuffer(0)));
      if (body.byteLength > 0) return new Response(null, { status: 401 });
      const claims = verifyCall(
        authorization,
        { method: "GET", path: path + url.search, body },
        { secret: options.secret, direction: "to-service", environment, nonces },
      );
      if (!claims || claims.bot !== MAIN_KEY || claims.owner !== INTERNAL_SYSTEM_OWNER) {
        return new Response(null, { status: 401 });
      }
      try {
        const payload = await options.telemetry({ sseSlowReaderDrops, invalidErrors });
        return Response.json(payload, { headers: { "cache-control": "no-store" } });
      } catch {
        return new Response(null, { status: 503, headers: { "cache-control": "no-store" } });
      }
    }
    const match = BOT_PATH.exec(path);
    const authorization = incoming.headers.get("authorization");
    let owner: string | null = null;
    let req = incoming;
    const signed = authorization?.startsWith(SIGNED_SCHEME) === true;
    // Erase is for an address that may already be off the list of accounts, so it does not check that list.
    const eraseCall = incoming.method === "POST" && path === ERASE_PATH;
    if (signed) {
      // The body is read once to check its hash, then passed on.
      const body = new Uint8Array(await incoming.arrayBuffer().catch(() => new ArrayBuffer(0)));
      const claims = verifyCall(authorization, { method: incoming.method, path: path + url.search, body }, { secret: options.secret, direction: "to-service", environment, nonces });
      if (claims && claims.bot === match?.[1] && (eraseCall || ownerAllowed(claims.owner, options.accounts))) {
        owner = claims.owner;
        req = new Request(incoming.url, { method: incoming.method, headers: incoming.headers, body: body.byteLength > 0 ? body : undefined });
      }
    } else if (acceptLegacy) {
      owner = authorizedOwner(incoming, options.secret, options.accounts);
    }
    if (!owner) return new Response(null, { status: 401 });
    if (!match || !isBotKey(match[1]!)) return new Response(null, { status: 404 });
    const key = match[1]!;
    if (eraseCall) return signed ? await erase(options, req, url, owner) : new Response(null, { status: 401 });
    const rest = match[2] ?? "";
    if (rest === "") {
      if (!options.manifest) return new Response(null, { status: 404 });
      try {
        if (req.method === "PUT") return await announce(req, options.manifest, owner, key);
        if (req.method === "DELETE" && key !== MAIN_KEY) return await remove(options, owner, key);
      } catch { return new Response(null, { status: 503 }); }
      return new Response(null, { status: 405 });
    }
    if ((rest === "/web" || rest === "/asks" || rest === "/reads" || rest === "/requests" || rest === "/new-chat" || ANSWER_PATH.test(rest) || COMMENT_PATH.test(rest) || SNOOZE_PATH.test(rest)) && key !== MAIN_KEY) return new Response(null, { status: 404 });
    const operation = operationOf(rest, req.method, Boolean(options.mcpEventsControlSocket), Boolean(options.stateHandler));
    if (!operation) return new Response(null, { status: 404 });
    // The state is read before a sibling is looked up, so a key nobody announced never creates anything.
    let state: BotState | undefined;
    try { state = options.manifest ? options.manifest.stateOf(owner, key) : key === MAIN_KEY ? "active" : undefined; }
    catch { return new Response(null, { status: 503 }); }
    if (!state || state === "removed") return new Response(null, { status: 404 });
    if (!ALLOWED[operation].includes(state)) return Response.json({ error: "bot_state", state }, { status: 409 });
    if (isFeedControl(rest)) {
      if (!signed) return new Response(null, { status: 401 });
      if (environment !== "private" || key !== MAIN_KEY || !options.feedTasksControlSocket) return new Response(null, { status: 404 });
      if (url.search) return new Response(null, { status: 400 });
      try {
        const body = req.method === "PUT" ? await req.arrayBuffer() : undefined;
        if (body && (!body.byteLength || body.byteLength > 512)) return new Response(null, { status: 400 });
        const answer = await fetch(`http://gateway${rest}/${encodeURIComponent(owner)}`, {
          unix: options.feedTasksControlSocket, method: req.method, redirect: "error",
          ...(body ? { body, headers: { "content-type": "application/json" } } : {}),
          signal: AbortSignal.timeout(10_000),
        } as RequestInit & { unix: string });
        return new Response(answer.body, { status: answer.status, headers: {
          "cache-control": "no-store", "content-type": "application/json",
        } });
      } catch { return new Response(null, { status: 503 }); }
    }
    if (rest.startsWith("/courier/")) {
      // Legacy bearer calls and sibling bots never reach owner Courier credentials.
      if (!signed) return new Response(null, { status: 401 });
      if (key !== MAIN_KEY || !options.courierControlSocket) return new Response(null, { status: 404 });
      const target = `http://gateway/courier/${encodeURIComponent(owner)}${rest.slice("/courier".length)}${url.search}`;
      try {
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
        return await fetch(target, {
          unix: options.courierControlSocket, method: req.method,
          ...(body?.byteLength ? { body, headers: { "content-type": "application/json" } } : {}),
          signal: AbortSignal.timeout(10_000),
        } as RequestInit & { unix: string });
      } catch { return new Response(null, { status: 503 }); }
    }
    if (rest.startsWith("/mcp-events/")) {
      if (!signed) return new Response(null, { status: 401 });
      if (key !== MAIN_KEY || !options.mcpEventsControlSocket) return new Response(null, { status: 404 });
      const target = `http://gateway/mcp-events/${encodeURIComponent(owner)}${rest.slice("/mcp-events".length)}${url.search}`;
      try {
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
        return await fetch(target, {
          unix: options.mcpEventsControlSocket, method: req.method,
          ...(body?.byteLength ? { body, headers: { "content-type": "application/json" } } : {}),
          signal: AbortSignal.timeout(10_000),
        } as RequestInit & { unix: string });
      } catch { return new Response(null, { status: 503 }); }
    }
    const found = key === MAIN_KEY ? options.bots.forOwner(owner) : options.bots.forBot?.(owner, key);
    if (!found) return new Response(null, { status: 404 });
    const bot = found;
    if (isStateRoute(rest)) {
      if (!signed) return new Response(null, { status: 401 });
      if (!options.stateHandler) return new Response(null, { status: 404 });
      return await options.stateHandler({ req, url, owner, key, subpath: rest.slice("/state".length), bot });
    }
    if (rest === "/new-chat") {
      if (!options.bots.newChat) return new Response(null, { status: 404 });
      try {
        const cause = await options.bots.newChat(owner);
        if (cause === undefined) return Response.json({ outcome: "cleared" });
        // A turn in flight, or messages not yet saved to the owner's history: nothing was deleted.
        if (cause === "busy" || cause === "archive_pending") return Response.json({ error: cause }, { status: 409 });
      } catch { /* answered below */ }
      return Response.json({ error: "bot_unavailable", message: ERROR_MESSAGES.bot_unavailable }, { status: 503 });
    }
    if (rest === "/reads") {
      if (req.method !== "PUT" || !bot.setReads) return new Response(null, { status: bot.setReads ? 405 : 404 });
      const input: unknown = await req.json().catch(() => null);
      const areas = isRecord(input) && Object.keys(input).length === 1 ? parseAreas(input.areas) : undefined;
      if (!areas) return Response.json({ error: "invalid" }, { status: 400 });
      try {
        return Response.json(await bot.setReads(owner, areas));
      } catch {
        return Response.json({ error: "bot_unavailable", message: ERROR_MESSAGES.bot_unavailable }, { status: 503 });
      }
    }
    if (rest === "/web") {
      try {
        if (req.method === "GET" && bot.webSettings) return Response.json(await bot.webSettings());
        if (req.method === "PUT" && bot.setWebPolicy) {
          const policy = parseWebPolicy(await req.json().catch(() => null));
          if (!policy) return Response.json({ error: "invalid", message: INVALID_HOSTS }, { status: 400 });
          return Response.json(await bot.setWebPolicy(policy));
        }
      } catch {
        return Response.json({ error: "bot_unavailable", message: ERROR_MESSAGES.bot_unavailable }, { status: 503 });
      }
      return new Response(null, { status: 405 });
    }
    if (rest === "/asks" || rest === "/requests" || ANSWER_PATH.test(rest) || COMMENT_PATH.test(rest) || SNOOZE_PATH.test(rest)) {
      try {
        if (rest === "/asks" && req.method === "GET" && bot.asksSettings) return Response.json(await bot.asksSettings());
        if (rest === "/asks" && req.method === "PUT" && bot.setAsksEnabled) {
          const input: unknown = await req.json().catch(() => null);
          if (!isRecord(input) || Object.keys(input).length !== 1 || typeof input.enabled !== "boolean") return Response.json({ error: "invalid" }, { status: 400 });
          return Response.json(await bot.setAsksEnabled(input.enabled));
        }
        if (rest === "/requests" && req.method === "GET" && bot.requests) return Response.json({ requests: await bot.requests() });
        if (COMMENT_PATH.test(rest)) {
          if (!signed) return new Response(null, { status: 401 });
          if (req.method !== "POST") return new Response(null, { status: bot.commentRequest ? 405 : 404 });
          if (!bot.commentRequest) return new Response(null, { status: 404 });
          const parsed = parseCommentInput(await req.json().catch(() => null));
          if (!parsed) return Response.json({ error: "invalid" }, { status: 400 });
          const requestId = COMMENT_PATH.exec(rest)![1]!;
          const result = await bot.commentRequest(requestId, parsed.text);
          if (result.ok) return Response.json({ request: result.request, comment: result.comment });
          if (result.error === "secret_blocked") return Response.json({ error: "secret_blocked" }, { status: 400 });
          if (result.error === "limit_reached") return Response.json({ error: "limit_reached" }, { status: 409 });
          return result.error === "invalid" ? Response.json({ error: "invalid" }, { status: 400 }) : Response.json({ error: "not_pending" }, { status: 409 });
        }
        if (SNOOZE_PATH.test(rest)) {
          if (!signed) return new Response(null, { status: 401 });
          if (req.method !== "POST") return new Response(null, { status: bot.snoozeRequest ? 405 : 404 });
          if (!bot.snoozeRequest) return new Response(null, { status: 404 });
          const parsed = parseSnoozeInput(await req.json().catch(() => null));
          if (!parsed) return Response.json({ error: "invalid" }, { status: 400 });
          const requestId = SNOOZE_PATH.exec(rest)![1]!;
          const result = await bot.snoozeRequest(requestId, parsed.until);
          if (result.ok) return Response.json(result.request);
          if (result.error === "snooze_blocked") {
            return Response.json({ error: "snooze_blocked", ...(result.reason ? { reason: result.reason } : {}) }, { status: 400 });
          }
          return result.error === "invalid" ? Response.json({ error: "invalid" }, { status: 400 }) : Response.json({ error: "not_pending" }, { status: 409 });
        }
        if (req.method === "POST" && bot.answerRequest && ANSWER_PATH.test(rest)) {
          const input: unknown = await req.json().catch(() => null);
          const requestId = ANSWER_PATH.exec(rest)![1]!;
          const approve = parseApproveInput(input);
          if (approve) {
            // Sending to sibling bots reaches only those the backend admits; secret_call approvals need no messenger.
            const messenger = signed ? turnMessenger(options, owner, key, approve.keys) : undefined;
            if (!bot.approveRequest) return Response.json({ error: "invalid" }, { status: 400 });
            const result = await bot.approveRequest(requestId, approve.binding, messenger);
            if (result.ok) return Response.json(result.request);
            return result.error === "invalid" ? Response.json({ error: "invalid" }, { status: 400 }) : Response.json({ error: "not_pending" }, { status: 409 });
          }
          const decision = parseAnswerInput(input);
          if (!decision) return Response.json({ error: "invalid" }, { status: 400 });
          const result = await bot.answerRequest(requestId, decision);
          if (result.ok) return Response.json(result.request);
          if (result.error === "terms_changed") return Response.json({ error: "terms_changed" }, { status: 409 });
          // One answer for a request that is gone, decided, expired or never existed: no way to tell which.
          return result.error === "invalid" ? Response.json({ error: "invalid" }, { status: 400 }) : Response.json({ error: "not_pending" }, { status: 409 });
        }
      } catch {
        return Response.json({ error: "bot_unavailable", message: ERROR_MESSAGES.bot_unavailable }, { status: 503 });
      }
      // A bot that does not serve questions reads as a service that does not have them.
      return new Response(null, { status: bot.asksSettings ? 405 : 404 });
    }
    if (rest === "/history/stage" && req.method === "POST") {
      try { await bot.historyStage?.(await req.json()); return new Response(null, { status: 204 }); }
      catch { return new Response(null, { status: 503 }); }
    }
    if (rest === "/history/permission" && req.method === "PUT") {
      try {
        const body = await req.json();
        const { searchParams } = url;
        let grant: HistoryGrantUpdate | undefined;
        if (searchParams.has("kind") || searchParams.has("cid") || searchParams.has("revision")) {
          const kind = searchParams.get("kind");
          const cid = searchParams.get("cid");
          const revision = searchParams.get("revision");
          if (!signed || (kind !== "extend" && kind !== "revoke" && kind !== "expire") ||
            !cid || !revision || !/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision)) ||
            (kind === "extend" ? !Number.isFinite(body.validUntil) || body.expiresAt !== undefined
              : !Number.isFinite(body.expiresAt) || body.validUntil !== undefined)) {
            return new Response(null, { status: 400 });
          }
          grant = { kind, cid, revision: Number(revision) };
        }
        await bot.historyPermission?.(owner, body.expiresAt, body.validUntil, grant);
        return new Response(null, { status: 204 });
      } catch { return new Response(null, { status: 503 }); }
    }
    if (rest === "/history/notice") {
      try {
        if (req.method === "GET") return Response.json({ notice: await bot.historyNotice?.() ?? null });
        if (req.method === "POST") {
          const body = await req.json();
          await bot.historyNoticeAck?.(body.id, body.receivedAt);
          return Response.json({ notice: await bot.historyNotice?.() ?? null });
        }
      } catch { return new Response(null, { status: 503 }); }
    }
    if (rest === "/history") {
      try {
        if (req.method === "GET") {
          const batch = await bot.historyPending?.() ?? null;
          const needsGrantTag = signed && key === MAIN_KEY && bot.historyNeedsGrantTag?.();
          return Response.json({ batch, ...(needsGrantTag ? { needsGrantTag: true } : {}) });
        }
        if (req.method === "POST" && bot.historyReceipt) { await bot.historyReceipt(await req.json()); return new Response(null, { status: 204 }); }
      } catch { return Response.json({ error: "history_unavailable" }, { status: 503 }); }
      return new Response(null, { status: 405 });
    }
    // A separate signed path makes older supervisors reject an enrolled bot's turn instead of
    // silently accepting it without history. A 428 is strictly pre-dispatch and safe to retry.
    const requireHistory = rest === "/messages/with-history";
    if (requireHistory) {
      if (!signed || key === MAIN_KEY || environment !== "private") return new Response(null, { status: 404 });
      try {
        if (!bot.historyReady?.()) return new Response(null, { status: 428 });
      } catch { return new Response(null, { status: 503 }); }
    } else if (rest !== "/messages") return new Response(null, { status: 404 });

    if (req.method === "POST") {
      const body: unknown = await req.json().catch(() => null);
      const messenger = signed ? turnMessenger(options, owner, key, isRecord(body) ? body.messageableBotKeys : undefined) : undefined;
      // Only the backend's signed call names the bot. A name that is not one short line is ignored.
      const botName = signed && isRecord(body) ? botNameFrom(body.botName) : undefined;
      if (botName !== undefined) bot.setName?.(botName);
      if (isRecord(body) && body.appReply !== undefined) {
        // The owner's decision reaches Main as a message this service composes from what it stored. Any text or `from`
        // the caller sent is not read; a request that is not decided, not Main's or already delivered sends nothing.
        const requestId = isRecord(body.appReply) ? body.appReply.requestId : undefined;
        if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) {
          invalidErrors++;
          return eventStream(async sink => sink.error("invalid"), onSlowReaderDrop);
        }
        let reply: AskReply | ActionReply | undefined;
        try { reply = bot.appReply?.(requestId); } catch { return new Response(null, { status: 503 }); }
        if (reply === undefined) return Response.json({ error: "no_reply" }, { status: 409 });
        const { text: replyText, decision } = reply;
        const secret = "secret" in reply ? reply.secret : undefined;
        return eventStream(sink => bot.send(replyText, {
          ...sink,
          done: (messageId, offers) => { try { bot.appReplyDelivered?.(requestId); } finally { sink.done(messageId, offers); } },
        }, owner, messenger, { app: decision, ...(secret ? { secret } : {}) }), onSlowReaderDrop);
      }
      if (isRecord(body) && body.continuation === true && key === MAIN_KEY) {
        const continuationText = "The owner allowed the access you asked for. Continue answering their previous request.";
        return eventStream(sink => bot.send(continuationText, sink, owner, messenger, { app: "access_granted" }), onSlowReaderDrop);
      }
      const text = isRecord(body) ? body.text : undefined;
      if (typeof text !== "string" || text.length < 1 || text.length > MAX_TEXT) {
        invalidErrors++;
        return eventStream(async sink => sink.error("invalid"), onSlowReaderDrop);
      }
      // A malformed date or time zone is dropped; the turn runs without it.
      const date = ownerDateFrom(isRecord(body) ? body.clientContext : undefined);
      // Only a signed owner message may name a sibling's current policy. Neither the message text nor a
      // legacy owner header, app reply or message_bot delivery conveys access.
      const revision = signed && environment === "private" && key !== MAIN_KEY && isRecord(body)
        && isMeetingRevision(body.meetingReadRevision) ? body.meetingReadRevision : undefined;
      return eventStream(sink => bot.send(text, sink, owner, messenger, "owner", date, requireHistory, revision), onSlowReaderDrop);
    }
    if (req.method === "GET") {
      try {
        const messages = await bot.list();
        const activity = await bot.listActivities?.();
        return Response.json({ messages, ...(activity?.length ? { activity } : {}) });
      } catch {
        return Response.json({ error: "bot_unavailable", message: ERROR_MESSAGES.bot_unavailable }, { status: 503 });
      }
    }
    return new Response(null, { status: 405 });
  };
}
