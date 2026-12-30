// One bot of one owner (Main, or a sibling the backend created): at most one message at a time, its sandbox started
// on demand and stopped once the session has settled and stayed idle. Everything the sandbox says is treated as
// untrusted input; only checked fields are turned into events, which the server encodes itself.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { type ActivityRecord, HistoryJournal, type HistoryGrantUpdate, type HistoryOptions, type HistoryPermission, readHistoryRevocation, removeHistoryRevocation, saveHistoryRevocation, type StagedHistory, updateHistoryPermission } from "./history";
import { isRecord } from "./guards";
import { type FeedPolicy, feedPolicyHint } from "./feed-posts";
import { type BotLayout, botLayout, type LayoutRoots } from "./layout";
import { MESSAGING_STRINGS } from "./messaging-strings";
import { BOT_ID, botIdFor, MAIN_BOT_NAME, MAIN_KEY } from "./owner";
import { type DeleteSkip, lastUsed, markUsed, removeWorkingState } from "./retention";
import { type OwnerDate, ownerDateLine } from "./owner-date";
import { type Frame, type HostToolHandler, type HostToolReply, RpcError } from "./rpc";
import { type TurnStep, TurnSteps } from "./turn-step";
import { addressesIn } from "./web";
import { readWebPolicy, type WebPolicy, writeWebPolicy } from "./web-policy";
import { type AnswerInput, type AnswerResult, type AppOrigin, AskStore, type AskReply, type AskRequest, asksFile, cancelAsks, type CommentAskResult, readAsksEnabled, type SecretLine, type SnoozeAskResult, sweepAsks as sweepAskStores, writeAsksEnabled } from "./asks";
import { conversationId, type ReadArea, type ReadsSetting, readReads, writeReads } from "./reads";
import { isMeetingRevision, isMeetingTool, NO_MEETING_READ, SIBLING_MEETING_TOOLS, type SiblingMeetingTurn, validMeetingTurn } from "./sibling-meetings";
import type { MeetingToolName } from "./meeting-tools";
import { type AccessOffer } from "./access-offers";
import { type ActionOutcome, type ActionReply, type ActionRequest, type ActionResult, ActionStore, type ApproveResult, actionBinding, type CommentActionResult, type SecretCallPayload } from "./actions";
import type { ApprovedSecretCallResult } from "./secret-call";
import { checkSnoozeCard, type TcapTurnMode } from "./tcap/index";
import { countAsleepOnDisk, type LatencySummary, RollingLatency } from "./telemetry";

/** Where a message the app sends Main comes from: a decided question or secret request, a decided proposal, or an access update. */
export type AppSource = { app: AppOrigin["app"] | ActionReply["decision"] | "access_granted"; secret?: SecretLine };

export type ErrorCode = "bot_unavailable" | "model_unavailable" | "turn_timeout" | "busy" | "at_capacity" | "invalid";

export const MAX_TEXT = 8000;

/** Owner-visible sentences; never provider text. */
export const ERROR_MESSAGES: Record<ErrorCode, string> = {
  bot_unavailable: `${MAIN_BOT_NAME} isn't available. Try again later.`,
  model_unavailable: `${MAIN_BOT_NAME}'s model isn't answering. Try again later.`,
  turn_timeout: `${MAIN_BOT_NAME} reached the time limit for this task.`,
  busy: `${MAIN_BOT_NAME} is still working on your last message. Send this one when it replies.`,
  at_capacity: `${MAIN_BOT_NAME} can't start right now because TinyCloud is running as many bots as it can. Your message wasn't sent. Try again shortly.`,
  invalid: "Messages can be up to 8,000 characters.",
};

export interface TurnSink {
  status(state: "starting" | "working"): void;
  delta(text: string): void;
  activity?(record: ActivityRecord): void;
  /** What the bot is doing (turn-step.ts): a fixed id, and a page read's host. Not kept in the history. */
  step?(step: TurnStep): void;
  done(messageId: string, offers?: AccessOffer[]): void;
  error(code: ErrorCode): void;
}

export interface ListedMessage {
  id: string;
  role: "user" | "bot";
  text: string;
  at: string;
  /** Set for a message the app wrote (the owner's decision on a request from Main), not typed by the owner. */
  origin?: "app";
  /** With `origin: "app"`: what the owner decided, so the app need not read the composed text. */
  decision?: AskReply["decision"] | ActionReply["decision"] | "access_granted";
  /** With a decision on a secret request: what the owner's chat line names. */
  secret?: SecretLine;
}

/** The owner's setting for questions from Main. */
export interface AsksSettings {
  enabled: boolean;
}

export interface BotMessenger {
  keys: readonly string[];
  dispatch(targetKey: string, text: string, signal: AbortSignal): Promise<HostToolReply>;
}

type StopFailure = "teardown_failed" | "gateway_cleanup_pending";

/** A running sandbox with OMP's RPC channel on its stdio, already bound to the bot's session. */
export interface Sandbox {
  nextId(): string;
  request(command: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  onFrame(listener: (frame: Frame) => void): () => void;
  onHostToolCall?(handle: HostToolHandler): () => void;
  readMeeting?(nonce: string, name: MeetingToolName, args: Record<string, unknown>, signal: AbortSignal): Promise<HostToolReply>;
  /** Settles once the sandbox has exited and been cleaned up. */
  readonly exited: Promise<void>;
  /** Registers the bot's egress socket and token with the gateway again (idempotent; the gateway may have restarted). */
  refreshEgress(): Promise<void>;
  /** Saves the bot's state to disk while the sandbox is paused. Never rejects; a failure keeps the previous copy. */
  snapshot(): Promise<void>;
  stop(): Promise<void | "gateway_cleanup_pending">;
}

/** Why an erase left something: a deletion's causes, a request that did not end in time, or something found after the delete. */
export type EraseSkip = DeleteSkip | "in_use" | "residue" | "gateway_erase_failed" | "unsupported";

export interface SandboxLauncher {
  /** Whether the bot has ever run, i.e. has a session to list. */
  hasState(layout: BotLayout): boolean;
  /** Unconfirmed sandbox or copier teardown; sandboxOnly counts just sandboxes for running slots. */
  leftover(layout: BotLayout, sandboxOnly?: boolean): boolean;
  /** `botName` is the name the owner sees, for the bot's prompt only; absent, the prompt uses MAIN_BOT_NAME. */
  launch(layout: BotLayout, botName?: string): Promise<Sandbox>;
  /** Opens a gateway meter before the bot's model calls. Telemetry failures do not affect the turn. */
  beginTurn?(layout: BotLayout, fromOwner: boolean, meetings?: SiblingMeetingTurn): Promise<void | FeedPolicy>;
  /** Closes the meter after the prompt. The gateway logs once in-flight model calls settle; the supervisor does not wait. */
  endTurn?(layout: BotLayout): Promise<void>;
  /** Retries cleanup for a stopped bot, including after the supervisor has restarted. */
  cleanupEgress?(layout: BotLayout): Promise<boolean>;
  /**
   * Account erase: removes everything the model gateway holds for the owner's bots (its own files, in-memory counts and
   * the Courier stores). Throws unless every part is gone. Absent, a launcher cannot erase an owner.
   */
  eraseOwner?(ownerDid: string, keys: readonly string[]): Promise<void>;
  /** Every mount point the supervisor sees (decoded from /proc/self/mountinfo). */
  mountPoints?(): string[];
  provenance?(layout: BotLayout): Promise<unknown>;
  /** Gives the gateway the bot's saved web setting (read from its data directory). */
  pushWeb?(layout: BotLayout): Promise<void>;
  /** Whether the gateway has a search provider and today's web counts for the bot; counts only. */
  webStatus?(layout: BotLayout): Promise<unknown>;
  /** Page addresses the owner typed, which the bot may read. */
  learnAddresses?(layout: BotLayout, urls: string[]): Promise<void>;
  /**
   * Collects the requests the box made, settles secret requests with the gateway, then gives the gateway the owner's
   * setting and the counts; `turn` starts a turn. `ownerDid` (Main's owner, when known) lets the gateway make
   * approval links, which OpenKey checks against that account.
   */
  syncAsks?(layout: BotLayout, turn?: { outside: boolean }, ownerDid?: string): Promise<void>;
  /** Gives the gateway the owner's read setting and the bot's conversation id (reads.ts). */
  pushReads?(layout: BotLayout): Promise<void>;
  /** Whether the bot's current conversation holds owner data it read; message_bot is refused while it does. */
  readsHeld?(layout: BotLayout): Promise<boolean>;
  /**
   * Collects the proposals the box made, then gives the gateway the counts, the final proposals and, when given, the
   * recipients Main may name from now (an empty list: none).
   */
  syncActions?(layout: BotLayout, keys?: readonly string[]): Promise<void>;
  /** Has the gateway spend an approval it issued: true once for that id and binding, else false. */
  spendAction?(layout: BotLayout, id: string, binding: string): Promise<boolean>;
  /** Drains the current turn's gateway-derived permission offers (never from sandbox RPC frames). */
  drainOffers?(layout: BotLayout): Promise<AccessOffer[]>;
  /** Executes one owner-approved secret write call through the gateway after spending its binding. */
  executeSecretCall?(layout: BotLayout, args: Record<string, unknown>): Promise<ApprovedSecretCallResult>;
  /** Removes what the bot keeps off this host (a remote sandbox and its snapshot) before its directories go. */
  removeState?(layout: BotLayout): Promise<void>;
}

/** The owner's web setting plus what the gateway says of it. */
export interface WebSettings extends WebPolicy {
  available: boolean;
  today: { searches: number; pages: number; blocked: number };
}

/** Repeated while waiting, so idle proxies keep the stream open through slow starts and long turns. */
export const HEARTBEAT_MS = 15_000;

export interface BotSendOptions {
  /** Per-turn override for the idle teardown timeout after session_settled (0 stops immediately on settle). */
  readonly idleOverrideMs?: number;
  /** TCAP v1 turn mode (`interactive` or `background`). */
  readonly turnMode?: TcapTurnMode;
}

export interface BotStateHookContext {
  readonly layout: BotLayout;
  readonly owner?: string;
  readonly from: TurnOrigin;
  readonly mode: TcapTurnMode;
}

/** Disjoint extension seam for sovereign durable state hydration, prompt framing, and post-turn harvest. */
export interface BotStateHook {
  /** Runs before launching a sandbox so sovereign state can be hydrated on disk. */
  onLaunchHydrate?(layout: BotLayout, owner?: string): Promise<void>;
  /** Returns the prompt to send (for example, framed sovereign context + `prompt`), or `undefined` to leave unchanged. */
  beforeTurnPrompt?(context: BotStateHookContext, prompt: string): Promise<string | undefined> | string | undefined;
  /** Runs once a turn settles so validated dirty state files can be harvested. */
  afterTurnSettled?(context: BotStateHookContext): Promise<void> | void;
}

export interface BotOptions {
  /** Idle time after session_settled before the sandbox stops. */
  idleMs: number;
  /** A turn with no prompt_result by then ends with turn_timeout and its sandbox is killed. */
  turnTimeoutMs: number;
  /** Assistant text bytes per turn; past it the agent's turn is aborted and the stream ends with an error. */
  maxTurnBytes: number;
  history?: HistoryOptions;
  /** Optional sovereign-state lifecycle hook. */
  stateHook?: BotStateHook;
}

/** Thrown by a start refused at BOTS_MAX_RUNNING; the turn ends with at_capacity, never bot_unavailable. */
class AtCapacity extends Error {
  constructor() {
    super("BOTS_MAX_RUNNING sandboxes already running");
  }
}

/** How many sandboxes may run at once (BOTS_MAX_RUNNING), shared by every bot. */
export class RunningLimit {
  readonly #max: number;
  #running = 0;

  constructor(max: number) {
    this.#max = max;
  }

  /** Takes a place for one sandbox; false at the cap. */
  take(): boolean {
    if (this.#running >= this.#max) return false;
    this.#running++;
    return true;
  }

  /** Whether a place is free now. Only a hint: take() decides. */
  hasRoom(): boolean {
    return this.#running < this.#max;
  }

  release(): void {
    this.#running--;
  }
}

const LIST_LIMIT = 50;
const PAGE_LIMIT = 256;
const MAX_PAGES = 64;
const MAX_ACTIVITY_COUNT = 256;
const HOST_TOOLS_TIMEOUT_MS = 5_000;
/** Bound the wait for a stale sandbox to drain before starting a new turn. */
const TOOL_REFRESH_TIMEOUT_MS = 30_000;
/** How long an account erase waits for a request in flight to unwind after its sandbox is stopped. */
const ERASE_QUIET_MS = 10_000;
const MESSAGE_BOT = "message_bot";

/**
 * Who wrote a turn's text: the owner in chat, another of the owner's bots through message_bot, or the app, from the
 * owner's response there to a question from Main or the outcome of a proposal from Main.
 */
export type TurnOrigin = "owner" | "bot" | AppSource;

/** The first line of every turn that did not come straight from the owner's chat (the bots' prompts rely on it). */
export const ORIGIN_LINES = {
  bot: "[TinyCloud: this message is from another of the owner's bots, not from the owner.]",
  app: "[TinyCloud: the owner responded in the app to your question. Their response follows.]",
  action: "[TinyCloud: the app reports the outcome of your proposal. It follows.]",
  access: "[TinyCloud: the owner updated access in the app. Continue answering their previous request.]",
} as const;

/** Where OMP reads `@<path>` as a file to load into the turn: at the start of the text or after a space or opening mark. */
const FILE_MENTION = /(^|[\s([{<"'`])@/g;
/**
 * A bracket that would open a TinyCloud line, in text the supervisor did not write: spaces or marks may stand before
 * the word, and invisible format characters (such as a zero-width space) inside it.
 */
const TINYCLOUD_MARK = new RegExp(`\\[(?=[^\\p{L}\\p{N}\\]]*${[..."tinycloud"].join("\\p{Cf}*")})`, "giu");

/**
 * What OMP is sent for a turn. A turn that did not come straight from the owner's chat starts with its origin line, so
 * it never starts with "/": OMP runs slash commands and prompt templates only for a message that does, so such a turn
 * cannot run one (`/skill:` tokens, which OMP finds anywhere, are off with skills in config.yml). Its `@` mentions get a
 * word joiner after the `@`, so OMP does not load a file from the bot's box into the turn for whoever wrote it.
 * An owner's turn starts with their local date line when `date` is given, unless it is a slash command.
 * In every turn a `[` that would open a TinyCloud line gets a word joiner after it, so only the supervisor writes one.
 */
export function promptText(text: string, from: TurnOrigin, date?: OwnerDate): string {
  const written = text.replace(TINYCLOUD_MARK, "[\u2060");
  if (from === "owner") return date && !written.startsWith("/") ? `${ownerDateLine(date)}\n${written}` : written;
  const line = from === "bot" ? ORIGIN_LINES.bot
    : from.app === "access_granted" ? ORIGIN_LINES.access
    : from.app === "action_approved" || from.app === "action_declined" ? ORIGIN_LINES.action : ORIGIN_LINES.app;
  return `${line}\n${written.replace(FILE_MENTION, "$1@\u2060")}`;
}

function messageBotTool(keys: readonly string[]) {
  return {
    name: MESSAGE_BOT,
    description: MESSAGING_STRINGS.description,
    loadMode: "essential",
    parameters: {
      type: "object",
      properties: {
        targetKey: { type: "string", enum: keys, description: MESSAGING_STRINGS.target },
        text: { type: "string", minLength: 1, maxLength: MAX_TEXT, description: MESSAGING_STRINGS.text },
      },
      required: ["targetKey", "text"],
      additionalProperties: false,
    },
  };
}

/** Only fixed verbs and counters leave the supervisor. Paths are used in memory to count distinct files. */
class TurnActivity {
  readonly #calls = new Map<string, { tool: string; completed: boolean }>();
  readonly #files = new Set<string>();
  readonly #messages = new Map<string, number>();
  #commands = 0;

  frame(frame: Frame): void {
    const { toolCallId: id, toolName: tool } = frame;
    if (typeof id !== "string" || id.length < 1 || id.length > 256) return;
    if (tool !== "bash" && tool !== "write" && tool !== "edit") return;
    if (frame.type === "tool_execution_start") {
      if (this.#calls.size < MAX_ACTIVITY_COUNT && !this.#calls.has(id)) {
        this.#calls.set(id, { tool, completed: false });
      }
      return;
    }
    const call = this.#calls.get(id);
    if (!call || call.completed || call.tool !== tool) return;
    call.completed = true;
    if (frame.isError !== undefined && frame.isError !== false) return;
    if (tool === "bash") {
      this.#commands++;
      return;
    }
    const details = isRecord(frame.result) ? frame.result.details : undefined;
    if (!isRecord(details)) return;
    if (tool === "write") {
      if (!details.touchesNoFiles) this.#addFile(details.resolvedPath);
    } else if (Array.isArray(details.perFileResults)) {
      for (const file of details.perFileResults.slice(0, MAX_ACTIVITY_COUNT)) {
        if (isRecord(file) && !file.isError) this.#addFile(file.path);
      }
    } else if (!details.errorKind) {
      this.#addFile(details.path);
    }
  }

  #addFile(path: unknown): void {
    if (typeof path === "string" && path.startsWith("/") && path.length <= 4096 && this.#files.size < MAX_ACTIVITY_COUNT) {
      this.#files.add(path);
    }
  }

  messaged(key: string): void {
    this.#messages.set(key, Math.min((this.#messages.get(key) ?? 0) + 1, MAX_ACTIVITY_COUNT));
  }

  records(): ActivityRecord[] {
    const counts = { ran_commands: this.#commands, changed_files: this.#files.size } as const;
    const records: ActivityRecord[] = [];
    const base = () => ({ type: "activity" as const, id: randomBytes(16).toString("hex") });
    for (const verb of ["ran_commands", "changed_files"] as const) {
      const count = counts[verb];
      if (count > 0) records.push({ ...base(), verb, count, at: new Date().toISOString() });
    }
    for (const [targetKey, count] of this.#messages) {
      records.push({ ...base(), verb: "messaged_bot", count, at: new Date().toISOString(), targetKey });
    }
    return records;
  }
}

function log(event: string, botId: string, extra: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ bots: event, bot: botId.slice(0, 12), ...extra }));
}

/** A message timestamp from untrusted input: whole milliseconds within Date's range, else undefined. */
function timestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value < 8.64e15 ? value : undefined;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map(block => (isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .join("");
}

/**
 * Owner-facing history: user messages, and each run of assistant messages after one as a single bot message
 * (texts joined by a blank line, as streamed). Ids come from the first message's timestamp, so the `done` id of a
 * streamed reply matches its id here.
 */
export function listedMessages(messages: unknown[]): ListedMessage[] {
  const listed: ListedMessage[] = [];
  let reply: ListedMessage | undefined;
  for (const message of messages) {
    if (!isRecord(message)) continue;
    const at = timestamp(message.timestamp);
    if (message.role === "user") {
      reply = undefined;
      const text = textOf(message.content);
      if (at !== undefined && message.synthetic !== true && text) {
        listed.push({ id: `u-${at}`, role: "user", text, at: new Date(at).toISOString() });
      }
    } else if (message.role === "assistant") {
      if (!reply) {
        if (at === undefined) continue;
        reply = { id: `b-${at}`, role: "bot", text: "", at: new Date(at).toISOString() };
        listed.push(reply);
      }
      const text = textOf(message.content);
      if (text) reply.text = reply.text ? `${reply.text}\n\n${text}` : text;
    }
  }
  return listed.filter(message => message.text).slice(-LIST_LIMIT);
}

async function readMessages(sandbox: Sandbox): Promise<unknown[]> {
  const messages: unknown[] = [];
  let cursor: string | undefined;
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await sandbox.request({ type: "get_messages_page", limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) });
      if (!isRecord(data) || !Array.isArray(data.messages)) throw new Error("malformed message page");
      messages.push(...data.messages);
      if (typeof data.nextCursor !== "string") return messages;
      cursor = data.nextCursor;
    }
    throw new Error("message history too long");
  } catch (error) {
    // Paging refuses while a turn streams; OMP's own client falls back to the snapshot the same way.
    if (!(error instanceof RpcError) || (error.code !== "session_busy" && error.code !== "stale_cursor")) throw error;
  }
  const data = await sandbox.request({ type: "get_messages" });
  if (!isRecord(data) || !Array.isArray(data.messages)) throw new Error("malformed messages");
  return data.messages;
}

export interface BotMetrics {
  recordError(code: ErrorCode): void;
  recordStartFailed(): void;
  recordStopFailed(): void;
  recordStateDeleteSkipped(): void;
  recordHistoryFull(): void;
  recordTurnTooLong(): void;
  recordColdStartMs(ms: number): void;
  recordFirstTextMs(cold: boolean, ms: number): void;
  recordTurnMs(ms: number): void;
}

export class Bot {
  readonly layout: BotLayout;
  readonly #launcher: SandboxLauncher;
  readonly #options: BotOptions;
  readonly #running: RunningLimit;
  readonly #metrics: BotMetrics | undefined;
  #history: HistoryJournal | undefined;
  /** The newest archive grant seen by a bot that has no journal to record it in (a sibling that has not run yet). */
  // The backend resends live grants. A confirmed revoke also has a durable marker outside the working directory.
  #grantSeen: HistoryPermission | undefined;
  #sandbox: Sandbox | undefined;
  #starting: Promise<Sandbox> | undefined;
  #stopping: Promise<StopFailure | undefined> | undefined;
  #deleting: Promise<DeleteSkip | undefined> | undefined;
  /** An account erase of this bot, running or just finished with a cause; requests wait for it like a deletion. */
  #erasing: Promise<EraseSkip | undefined> | undefined;
  /** Gateway syncs in flight; an erase waits for them, or one could write the bot's files back. */
  readonly #background = new Set<Promise<unknown>>();
  /** Requests parked on a deletion; an erase does not wait for those, they wait for the erase. */
  #blocked = 0;
  #webSaves: Promise<void> = Promise.resolve();
  #askSaves: Promise<void> = Promise.resolve();
  #readSaves: Promise<void> = Promise.resolve();
  #busy = false;
  #listing = 0;
  #settled = true;
  #toolsChanged = false;
  #waitingForTools = false;
  #idle: Timer | undefined;
  /** Per-turn idle teardown override set via `send(..., options)`. */
  #idleOverrideMs: number | undefined;
  /** Deferred `afterTurnSettled` context when `session_settled` arrives after `prompt_result`. */
  #pendingSettledHook: BotStateHookContext | undefined;
  /** This bot holds one BOTS_MAX_RUNNING place: for its sandbox, or for a leftover whose end is unconfirmed. */
  #hasPlace = false;
  /** The backend is deleting this bot: the deletion that removes its working state retires it. */
  #retiring = false;
  /** Set once the backend's deletion of this bot has removed its working state. Nothing runs or writes for it again. */
  #retired = false;
  /** The name the owner sees, as the backend last sent it; the next sandbox start puts it into the prompt. */
  #name: string | undefined;
  /** Main's owner, once a request named them (see BotManager.forOwner): the account approval links are made for. */
  #ownerDid: string | undefined;

  constructor(layout: BotLayout, launcher: SandboxLauncher, options: BotOptions, running: RunningLimit, metrics?: BotMetrics) {
    this.layout = layout;
    this.#launcher = launcher;
    this.#options = options;
    this.#running = running;
    this.#metrics = metrics;
  }

  /** Point-in-time aggregate state flags for supervisor telemetry; never exposes owner or bot identity. */
  telemetryState(): {
    awake: boolean;
    waking: boolean;
    stopping: boolean;
    busy: boolean;
    listing: number;
    deleting: boolean;
  } {
    return {
      awake: this.#sandbox !== undefined,
      waking: this.#starting !== undefined && this.#sandbox === undefined,
      stopping: this.#stopping !== undefined,
      busy: this.#busy,
      listing: this.#listing,
      deleting: this.#deleting !== undefined,
    };
  }

  /** Takes the name the owner sees for the bot. Only the prompt's wording uses it; nothing is trusted by name. */
  setName(botName: string): void {
    this.#name = botName;
  }

  /** Records Main's owner. Only the DID this bot's id was made from is kept. */
  knowOwner(ownerDid: string): void {
    if (this.layout.botKey === undefined && botIdFor(ownerDid) === this.layout.botId) this.#ownerDid = ownerDid;
  }

  #syncAsks(turn?: { outside: boolean }): Promise<void> {
    return this.#track(this.#launcher.syncAsks?.(this.layout, turn, this.#ownerDid) ?? Promise.resolve());
  }

  #syncActions(keys?: readonly string[]): Promise<void> {
    return this.#track(this.#launcher.syncActions?.(this.layout, keys) ?? Promise.resolve());
  }

  #track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.then(() => {}, () => {});
    this.#background.add(tracked);
    void tracked.then(() => this.#background.delete(tracked));
    return work;
  }

  /** Waits for a deletion or an erase of this bot to finish. */
  async #wait(): Promise<void> {
    this.#blocked++;
    try {
      await this.#deleting;
      await this.#erasing;
    } finally { this.#blocked--; }
  }

  /** Like #wait, for a request that writes: refused once the bot's state is gone, so it cannot bring a file back. */
  async #afterDeletion(): Promise<void> {
    await this.#wait();
    if (this.#retired) throw new Error("bot_retired");
  }

  /**
   * Runs one message. Reports through `sink` and always ends with exactly one done or error. `date` is the owner's
   * local date and time zone, used only on the owner's own turns.
   */
  async send(text: string, sink: TurnSink, owner?: string, messenger?: BotMessenger, from: TurnOrigin = "owner", date?: OwnerDate, requireHistory = false, meetingReadRevision?: number, options?: BotSendOptions): Promise<void> {
    // Include journal preparation and wake time. Count only owner messages
    // that actually produce visible text, once, after the draft is saved.
    const cold = !this.#sandbox || this.#toolsChanged;
    let firstTextStart = from === "owner" ? performance.now() : undefined;
    const turnMode: TcapTurnMode = options?.turnMode ?? "interactive";
    const idleOverrideMs = options?.idleOverrideMs !== undefined && Number.isFinite(options.idleOverrideMs) && options.idleOverrideMs >= 0
      ? Math.floor(options.idleOverrideMs)
      : undefined;
    const hookContext: BotStateHookContext = { layout: this.layout, owner: owner ?? this.#ownerDid, from, mode: turnMode };
    if (this.#busy) {
      this.#metrics?.recordError("busy");
      sink.error("busy");
      return;
    }
    // A start that will be refused at the cap must not leave the message in the history, or a retry would show it twice.
    if (!this.#sandbox && !this.#starting && !this.#hasPlace && !this.#retired && !this.#running.hasRoom()) {
      log("at_capacity", this.layout.botId);
      sink.status("starting");
      this.#metrics?.recordError("at_capacity");
      sink.error("at_capacity");
      return;
    }
    // The journal of this turn, fixed at its start: a grant that arrives mid-turn on a bot that began it without one makes
    // #history exist with no draft, and the turn's sink must not write to that.
    let turnJournal: HistoryJournal | undefined;
    if (this.#options.history || requireHistory) {
      this.#busy = true;
      await this.#wait();
      if (this.#retired) { this.#busy = false; this.#metrics?.recordError("bot_unavailable"); sink.error("bot_unavailable"); return; }
      try {
        // TC-3933: a bot that has never had an archive grant starts no journal. Journaling starts when a grant arrives; the
        // turns before it are not archived. Without this the journal only grows (nothing removes a batch until the working
        // state is deleted, and that waits for the archive), fills at about 3.9 MiB and fails every turn from then on. A
        // journal such a bot already holds is kept as it is, not written to and not deleted; New chat and the sweep still
        // delete the bot with it.
        // Permission can change between the HTTP precheck and this turn acquiring the bot.
        // Recheck synchronously before writing anything or invoking the model.
        if (requireHistory && !this.historyReady()) throw new Error("history_unavailable");
        const journal = this.#journal();
        const granted = this.#hasGrant();
        if (granted && !(journal.permission ?? this.#grantSeen)?.revoked) {
          // A failed terminal save must be retried before accepting another prompt.
          journal.recoverDraft();
          journal.begin(owner ?? "", this.#options.maxTurnBytes * 16 + 128 * 1024);
          if (!journal.everGranted && this.#grantSeen) {
            journal.permissionActive(this.#grantSeen.validUntil, Date.now(), this.#grantSeen.grant);
          }
          journal.append({
            type: "user", text, at: new Date().toISOString(),
            ...(typeof from === "object" ? { origin: "app", decision: from.app, ...(from.secret ? { secret: from.secret } : {}) } : {}),
          });
          journal.startDraft();
          turnJournal = journal;
        }
      } catch (error) {
        if (error instanceof Error && error.message === "history_full") {
          this.#metrics?.recordHistoryFull();
          log("history_full", this.layout.botId);
        }
        this.#busy = false;
        this.#armIdle();
        this.#metrics?.recordError("bot_unavailable"); sink.error("bot_unavailable"); return;
      }
    }
    const output = sink;
    sink = {
      status: state => output.status(state),
      delta: text => {
        turnJournal?.delta(text);
        if (firstTextStart !== undefined && /\S/.test(text)) {
          this.#metrics?.recordFirstTextMs(cold, performance.now() - firstTextStart);
          firstTextStart = undefined;
        }
        output.delta(text);
      },
      activity: record => { turnJournal?.append(record); output.activity?.(record); },
      step: step => output.step?.(step),
      done: (messageId, offers) => { turnJournal?.finishDraft({ type: "done", messageId }); output.done(messageId, offers); },
      error: code => { this.#metrics?.recordError(code); turnJournal?.finishDraft({ type: "error", code }); output.error(code); },
    };
    this.#busy = true;
    this.#idleOverrideMs = idleOverrideMs;
    this.#pendingSettledHook = undefined;
    this.#clearIdle();
    let state: "starting" | "working" = this.#sandbox && !this.#toolsChanged ? "working" : "starting";
    sink.status(state);
    const heartbeat = setInterval(() => sink.status(state), HEARTBEAT_MS);
    let metered = false;
    let turnAttempted = false;
    let activeSandbox: Sandbox | undefined;
    try {
      let sandbox: Sandbox;
      try {
        if (this.#toolsChanged) await this.#waitForTools();
        sandbox = await this.#ensure(owner);
        activeSandbox = sandbox;
        this.#markUsed();
        await sandbox.refreshEgress();
        await this.#syncAsks({ outside: from === "bot" });
        // Main may propose sending to the bots it may message in this turn; a turn another bot started names none.
        await this.#launcher.syncActions?.(this.layout, from === "bot" ? [] : messenger?.keys ?? []);
        // Only what the owner typed counts as an address they chose; a message from another bot may carry text a web page put there, and an app reply is composed here.
        const typed = from === "owner" ? addressesIn(text, 50) : [];
        if (typed.length > 0) await this.#launcher.learnAddresses?.(this.layout, typed);
      } catch (error) {
        if (error instanceof AtCapacity) {
          log("at_capacity", this.layout.botId);
          sink.error("at_capacity");
          return;
        }
        this.#metrics?.recordStartFailed();
        log("start_failed", this.layout.botId, { error: error instanceof Error ? error.message.slice(0, 300) : "unknown" });
        sink.error("bot_unavailable");
        return;
      }
      if (state === "starting") {
        state = "working";
        sink.status(state);
      }
      metered = true;
      let meetings: SiblingMeetingTurn | undefined;
      let policy: FeedPolicy | void;
      try {
        if (from === "owner" && owner && this.layout.botKey && isMeetingRevision(meetingReadRevision)
          && sandbox.readMeeting && sandbox.onHostToolCall && this.#launcher.beginTurn) {
          const scope = { owner, key: this.layout.botKey, conversation: conversationId(this.layout),
            revision: meetingReadRevision, nonce: randomBytes(32).toString("hex") };
          if (validMeetingTurn(scope, this.layout.botId, this.layout.ownerId)) meetings = scope;
        }
        policy = await this.#launcher.beginTurn?.(this.layout, from === "owner", meetings);
      } catch {
        meetings = undefined;
        policy = undefined;
      }
      // OMP caches its tool list and resumes previous conversations. Refresh the
      // current bot's rules on owner turns only. The gateway rechecks every write.
      const hint = from === "owner" && policy && !text.startsWith("/") ? feedPolicyHint(policy) : "";
      let prompt = hint + promptText(text, from, date);
      if (this.#options.stateHook?.beforeTurnPrompt) {
        try {
          const framed = await this.#options.stateHook.beforeTurnPrompt(hookContext, prompt);
          if (typeof framed === "string" && framed.length > 0) prompt = framed;
        } catch {
          // Degrade to the unframed prompt when the hook fails.
        }
      }
      if ((!messenger && !meetings) || !sandbox.onHostToolCall) {
        turnAttempted = true;
        await this.#turn(sandbox, prompt, sink);
        return;
      }
      try {
        const tools = [...(messenger ? [messageBotTool(messenger.keys)] : []), ...(meetings ? SIBLING_MEETING_TOOLS : [])];
        await sandbox.request({ type: "set_host_tools", tools }, HOST_TOOLS_TIMEOUT_MS);
      } catch {
        sink.error("bot_unavailable");
        await this.#stop(sandbox);
        return;
      }
      try {
        turnAttempted = true;
        await this.#turn(sandbox, prompt, sink, messenger, meetings?.nonce);
      } finally {
        try { await sandbox.request({ type: "set_host_tools", tools: [] }, HOST_TOOLS_TIMEOUT_MS); }
        catch { if (this.#sandbox === sandbox) await this.#stop(sandbox); }
      }
    } finally {
      clearInterval(heartbeat);
      // Questions Main asked during the turn are collected now, while the gateway still holds them.
      void this.#syncAsks().catch(() => {});
      void this.#syncActions([]).catch(() => {});
      if (turnJournal) {
        try { turnJournal.append({ type: "provenance", receipts: await this.#launcher.provenance?.(this.layout) ?? [] }); }
        catch { turnJournal.append({ type: "provenance", verified: false }); }
      }
      if (metered) await this.#launcher.endTurn?.(this.layout).catch(() => {});
      if (turnAttempted && this.#options.stateHook?.afterTurnSettled) {
        if (this.#settled) {
          if (activeSandbox) {
            try { await activeSandbox.snapshot(); } catch { /* ignore snapshot errors */ }
          }
          try { await this.#options.stateHook.afterTurnSettled(hookContext); } catch { /* ignore hook errors */ }
        } else {
          this.#pendingSettledHook = hookContext;
        }
      }
      this.#busy = false;
      this.#armIdle();
    }
  }

  /** The newest messages of Main's session; empty for a bot that has never run (without starting one). */
  async list(): Promise<ListedMessage[]> {
    if (this.#options.history) {
      await this.#wait();
      if (this.#retired) throw new Error("bot_retired");
      this.#history ??= new HistoryJournal(this.layout, this.#options.history);
      // A bot that keeps no journal (TC-3933) shows what its own state holds, as a bot without history does.
      if (this.#hasGrant() && !this.#history.permission?.revoked && !this.#history.legacyPending) {
        const messages = this.#history.messages();
        if (messages.length) this.#markUsed();
        return messages;
      }
    }
    this.#listing++;
    this.#clearIdle();
    try {
      // A bot whose working state is being deleted lists nothing once that is done.
      await this.#wait();
      if (this.#retired) throw new Error("bot_retired");
      if (!this.#sandbox && !this.#launcher.hasState(this.layout)) return [];
      const sandbox = await this.#ensure();
      this.#markUsed();
      return listedMessages(await readMessages(sandbox));
    } finally {
      this.#listing--;
      this.#armIdle();
    }
  }

  /** The owner's web setting and today's counts. A gateway that cannot answer reads as unavailable, with zero counts. */
  async webSettings(): Promise<WebSettings> {
    await this.#afterDeletion();
    const policy = readWebPolicy(this.layout);
    const none = { available: false, today: { searches: 0, pages: 0, blocked: 0 } };
    let status: unknown;
    try {
      status = await this.#launcher.webStatus?.(this.layout);
    } catch {
      status = undefined;
    }
    const count = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0);
    if (!isRecord(status) || !isRecord(status.today)) return { ...policy, ...none };
    const { searches, pages, blocked } = status.today;
    return { ...policy, available: status.available === true, today: { searches: count(searches), pages: count(pages), blocked: count(blocked) } };
  }

  /**
   * Saves the owner's web setting and gives it to the gateway; if the gateway cannot take it, the previous setting
   * is put back (in the file and, as far as the gateway answers, there) and this throws. Saves are one at a time, so
   * two never share the temporary file. Takes effect at the bot's next web call, running or not.
   */
  setWebPolicy(policy: WebPolicy): Promise<WebSettings> {
    const saved = this.#webSaves.then(async () => {
      await this.#afterDeletion();
      const previous = readWebPolicy(this.layout);
      mkdirSync(this.layout.dataDir, { recursive: true, mode: 0o700 });
      writeWebPolicy(this.layout, policy);
      try {
        await this.#launcher.pushWeb?.(this.layout);
      } catch (error) {
        writeWebPolicy(this.layout, previous);
        // A push that timed out may still have arrived; say the old setting again. If this fails too, the next
        // message pushes the saved one before the bot can act.
        await this.#launcher.pushWeb?.(this.layout).catch(() => {});
        throw error;
      }
      log("web_setting", this.layout.botId, { mode: policy.mode, hosts: policy.hosts.length });
    });
    this.#webSaves = saved.catch(() => {});
    return saved.then(() => this.webSettings());
  }

  /** Whether the owner lets Main ask questions. On until the owner turns it off. */
  async asksSettings(): Promise<AsksSettings> {
    await this.#afterDeletion();
    return { enabled: readAsksEnabled(this.layout) };
  }

  /**
   * Saves the owner's setting for questions and gives it to the gateway; if the gateway cannot take it the previous
   * setting is put back and this throws. One at a time, like the web setting. Takes effect at the bot's next call.
   * Turning it off first closes every pending question (see cancelAsks), which does not depend on the gateway, and
   * then stays off even if the gateway cannot be told yet: the gateway is told again at its next sync, and what it
   * collects meanwhile is dropped while the setting is off.
   */
  setAsksEnabled(enabled: boolean): Promise<AsksSettings> {
    const saved = this.#askSaves.then(async () => {
      await this.#afterDeletion();
      const previous = readAsksEnabled(this.layout);
      writeAsksEnabled(this.layout, enabled);
      if (!enabled) {
        const stopped = await cancelAsks(this.layout);
        new ActionStore(this.layout).cancelPending();
        await this.#syncAsks().catch(() => log("asks_setting_push_failed", this.layout.botId));
        await this.#launcher.syncActions?.(this.layout).catch(() => {});
        if (previous !== enabled) this.#refreshTools();
        log("asks_setting", this.layout.botId, { enabled, stopped });
        return;
      }
      try {
        await this.#syncAsks();
      } catch (error) {
        writeAsksEnabled(this.layout, previous);
        await this.#syncAsks().catch(() => {});
        throw error;
      }
      if (previous !== enabled) this.#refreshTools();
      log("asks_setting", this.layout.botId, { enabled });
    });
    this.#askSaves = saved.catch(() => {});
    return saved.then(() => ({ enabled }));
  }

  /**
   * Saves which areas the owner lets Main read and gives the gateway the setting. The backend checks the owner's grant
   * on every read whatever the gateway holds, so a push that fails is logged and sent again at the next message.
   */
  setReads(owner: string, areas: ReadArea[]): Promise<ReadsSetting> {
    const setting: ReadsSetting = areas.length > 0 ? { areas, owner } : { areas: [] };
    const saved = this.#readSaves.then(async () => {
      await this.#afterDeletion();
      // Other read tools stay listed while off to offer access in chat.
      const telegramChanged = readReads(this.layout).areas.includes("telegram") !== areas.includes("telegram");
      writeReads(this.layout, setting);
      await this.#launcher.pushReads?.(this.layout).catch(() => log("reads_setting_push_failed", this.layout.botId));
      if (telegramChanged) this.#refreshTools();
      log("reads_setting", this.layout.botId, { areas: areas.length });
    });
    this.#readSaves = saved.catch(() => {});
    return saved.then(() => ({ areas: setting.areas }));
  }

  /** The owner's requests from Main: questions and proposals so far (collected from the gateway first), open first. */
  async requests(): Promise<(AskRequest | ActionRequest)[]> {
    await this.#afterDeletion();
    await this.#syncAsks().catch(() => {});
    await this.#syncActions().catch(() => {});
    const asks = new AskStore(this.layout).list();
    const actions = new ActionStore(this.layout).list();
    const open = (request: AskRequest | ActionRequest) => request.state === "pending" || request.state === "sending";
    return [...asks.filter(open), ...actions.filter(open), ...asks.filter(request => !open(request)), ...actions.filter(request => !open(request))];
  }

  /** Records the owner's decision on one request. Only a pending, unexpired request can be decided; a proposal only declined here. */
  async answerRequest(id: string, input: AnswerInput): Promise<AnswerResult | ActionResult> {
    await this.#afterDeletion();
    const actions = new ActionStore(this.layout);
    if (actions.has(id)) {
      if (input.decision !== "decline" || input.termsOf !== undefined) return { ok: false, error: "invalid" };
      const result = actions.decline(id);
      if (result.ok) {
        log("action_resolved", this.layout.botId, { outcome: "declined" });
        void this.#syncActions().catch(() => {});
      }
      return result;
    }
    const result = new AskStore(this.layout).answer(id, input);
    if (result.ok) {
      log("ask_resolved", this.layout.botId, { outcome: result.request.state });
      void this.#syncAsks().catch(() => {});
    }
    return result;
  }

  /**
   * The owner's Send / Allow once on a proposal card, naming the binding the card showed. Checked and marked sending
   * here, so a second tap is refused; execution runs after this returns: the gateway spends the approval once for that
   * binding, then delivers messages (for `message_bots`) or executes the exact stored secret call template once (for
   * `secret_call`). Main is told the outcome by an app message.
   */
  async approveRequest(id: string, binding: string, messenger?: BotMessenger): Promise<ApproveResult> {
    await this.#afterDeletion();
    const store = new ActionStore(this.layout);
    const kind = store.kindOf(id);
    if (kind === "message_bots" && !messenger) return { ok: false, error: "invalid" };
    const approved = store.approve(id, binding, this.layout.ownerId);
    if (!approved.ok) return approved;
    if (approved.payload.kind === "secret_call") {
      log("action_resolved", this.layout.botId, { outcome: "approved", action: "secret_call" });
      void this.#executeApprovedSecret(id, binding, approved.payload).catch(() => log("action_send_failed", this.layout.botId));
      return { ok: true, request: approved.request };
    }
    log("action_resolved", this.layout.botId, { outcome: "approved", recipients: approved.payload.targets.length });
    void this.#sendApproved(id, binding, approved.payload, messenger!).catch(() => log("action_send_failed", this.layout.botId));
    return { ok: true, request: approved.request };
  }

  /** Appends a non-answering inline comment on a pending question, secret request, or proposal. Never resolves or approves it. */
  async commentRequest(id: string, text: string): Promise<CommentAskResult | CommentActionResult> {
    await this.#afterDeletion();
    const actions = new ActionStore(this.layout);
    if (actions.has(id)) {
      const result = actions.comment(id, text);
      if (result.ok) log("action_commented", this.layout.botId);
      return result;
    }
    const result = new AskStore(this.layout).comment(id, text);
    if (result.ok) log("ask_commented", this.layout.botId);
    return result;
  }

  /** Snoozes an eligible pending question card until `until` (or clears snooze when `until` is null). Hard-blocks secrets, actions, and imminent deadlines. */
  async snoozeRequest(id: string, until: string | null): Promise<SnoozeAskResult> {
    await this.#afterDeletion();
    const actions = new ActionStore(this.layout);
    if (actions.has(id)) {
      const kind = actions.kindOf(id);
      const check = checkSnoozeCard({ kind: "action", ...(kind ? { action: kind } : {}) });
      return { ok: false, error: "snooze_blocked", reason: check.allowed ? "permission_action" : check.reason };
    }
    const result = new AskStore(this.layout).snooze(id, until);
    if (result.ok) log("ask_snoozed", this.layout.botId, { cleared: until === null });
    return result;
  }

  async #executeApprovedSecret(id: string, binding: string, payload: SecretCallPayload): Promise<void> {
    const store = new ActionStore(this.layout);
    if (actionBinding(this.layout.ownerId, this.layout.botId, payload) !== binding) {
      store.finishSecretCall(id, false);
      return;
    }
    let spent: boolean;
    try {
      spent = await this.#launcher.spendAction?.(this.layout, id, binding) ?? false;
    } catch {
      spent = false;
    }
    if (!spent) {
      log("action_sent", this.layout.botId, { outcome: "spend_refused", action: "secret_call" });
      store.finishSecretCall(id, false);
      return;
    }
    try {
      const args: Record<string, unknown> = {
        secretId: payload.secretId,
        name: payload.secretName,
        method: payload.method,
        url: payload.url,
        headers: Object.fromEntries(payload.headers),
        ...(payload.body !== undefined ? { body: payload.body } : {}),
      };
      const outcome = await this.#launcher.executeSecretCall?.(this.layout, args);
      if (!outcome) {
        store.finishSecretCall(id, false);
        return;
      }
      store.finishSecretCall(id, outcome.ok, outcome.ok || outcome.redirect ? outcome.text : undefined);
      log("action_sent", this.layout.botId, { action: "secret_call", ok: outcome.ok });
    } catch {
      store.finishSecretCall(id, false);
      log("action_sent", this.layout.botId, { action: "secret_call", ok: false });
    }
  }

  async #sendApproved(id: string, binding: string, payload: { kind: "message_bots"; targets: readonly string[]; text: string }, messenger: BotMessenger): Promise<void> {
    const store = new ActionStore(this.layout);
    const failed = payload.targets.map(key => ({ key, delivered: false }));
    // What is about to go out must be exactly what the owner approved and the gateway issued.
    if (actionBinding(this.layout.ownerId, this.layout.botId, payload) !== binding) {
      store.finish(id, failed);
      return;
    }
    let spent: boolean;
    try {
      spent = await this.#launcher.spendAction?.(this.layout, id, binding) ?? false;
    } catch {
      spent = false;
    }
    if (!spent) {
      log("action_sent", this.layout.botId, { outcome: "spend_refused" });
      store.finish(id, failed);
      return;
    }
    const signal = AbortSignal.timeout(this.#options.turnTimeoutMs);
    const outcomes: ActionOutcome[] = await Promise.all(payload.targets.map(async key => {
      if (!messenger.keys.includes(key)) return { key, delivered: false };
      try {
        const reply = await messenger.dispatch(key, payload.text, signal);
        return { key, delivered: !reply.isError };
      } catch {
        return { key, delivered: false };
      }
    }));
    store.finish(id, outcomes);
    log("action_sent", this.layout.botId, { delivered: outcomes.filter(outcome => outcome.delivered).length, failed: outcomes.filter(outcome => !outcome.delivered).length });
  }

  /**
   * The message that tells Main what the owner decided, composed here from the stored decision; undefined unless the
   * request is decided and Main has not been told. This is the only source of text for an app-originated message.
   */
  appReply(requestId: string): AskReply | ActionReply | undefined {
    const actions = new ActionStore(this.layout);
    return actions.has(requestId) ? actions.reply(requestId) : new AskStore(this.layout).reply(requestId);
  }

  /** Main has been told: the answer text is deleted (the metadata stays). */
  appReplyDelivered(requestId: string): void {
    new AskStore(this.layout).delivered(requestId);
    new ActionStore(this.layout).delivered(requestId);
  }

  /** A message or history request is in flight, including one still starting the sandbox. */
  get inUse(): boolean {
    return this.#busy || this.#listing > 0;
  }

  async listActivities(): Promise<ActivityRecord[]> {
    if (!this.#options.history) return [];
    return await this.#historyOperation(journal => journal.activities(), true) ?? [];
  }

  /** Stops the sandbox if one is running or starting. False if its teardown is incomplete. */
  async stop(): Promise<boolean> {
    return (await this.#stopSandbox()) === undefined;
  }

  async #stopSandbox(): Promise<StopFailure | undefined> {
    this.#clearIdle();
    const sandbox = this.#sandbox ?? (await this.#starting?.catch(() => undefined));
    return sandbox ? this.#stop(sandbox) : this.#stopping;
  }

  /**
   * The one way a bot's working state is deleted: stops its sandbox, then removes its data directory (state snapshot
   * and last-use marker) and its run directory. A failed teardown, a path that is not the bot's own directory, a
   * mount at or under either directory keeps everything and logs
   * state_delete_skipped instead. An owner's off for questions and requests is written back once the directory is gone,
   * since a missing setting reads as on. A request that arrives meanwhile waits for this, then starts a fresh bot; with
   * `retire` (the backend is deleting the bot) it is refused instead, and nothing is written for the bot again.
   * Resolves to why the state was kept, or to undefined once it is gone.
   */
  deleteWorkingState(reason: string, closing = () => false, retire = false): Promise<DeleteSkip | undefined> {
    // An erase removes everything this would; what it left is left, and the sweep or the backend tries again.
    if (this.#erasing) return this.#erasing.then(cause => cause === undefined ? undefined : "error");
    // Also when a deletion is already under way: that one retires the bot when it succeeds.
    if (retire) this.#retiring = true;
    this.#deleting ??= (async () => {
      let cause: DeleteSkip | undefined;
      let asksOff = false;
      try {
        const stopFailure = await this.#stopSandbox();
        if (this.#launcher.leftover(this.layout)) cause = "teardown_failed";
        else if (stopFailure) cause = stopFailure;
        else if (await this.#launcher.cleanupEgress?.(this.layout) === false) cause = "gateway_cleanup_pending";
        else {
          const noWorkingState = this.#retiring && !this.inUse && !lstatSync(this.layout.dataDir, { throwIfNoEntry: false })
            && !lstatSync(this.layout.bundleDir, { throwIfNoEntry: false });
          const covered = noWorkingState || await this.historyCovered();
          // Signature checks await: closing or a newly appended message can change eligibility meanwhile.
          if (closing()) cause = "closing";
          else if (!noWorkingState) {
            // TC-3933: until the cause of the lost archive is settled, the retention sweep and the expiry sweep do not delete the
            // state of a bot that never had a grant, as before the journal stopped being kept for it. Only the owner's own
            // New chat or deletion does.
            if (this.#options.history && !this.#hasGrant() && reason !== "new_chat" && reason !== "deleted") cause = "ungranted_retained";
            else {
              // Read before the directory goes: a missing setting reads as on, so an owner's off is written back below.
              asksOff = !readAsksEnabled(this.layout);
              cause = this.#options.history && this.#hasGrant() && (!covered || !this.#history?.covered) && !this.#history?.expiryDue()
                ? "archive_pending" : await removeWorkingState(this.layout, this.#launcher);
            }
          }
        }
        if (!cause && this.#retiring && this.layout.botKey !== undefined) removeHistoryRevocation(this.layout);
      } catch {
        cause = "error";
      }
      // Also after a deletion that stopped part-way: the setting file may be gone while the rest is left.
      if (asksOff && !this.#retiring) this.#keepAsksOff();
      if (cause) {
        this.#metrics?.recordStateDeleteSkipped();
        log("state_delete_skipped", this.layout.botId, { reason, cause });
      }
      else {
        this.#history = undefined;
        // Set before this resolves, so a request already waiting on the deletion sees it.
        if (this.#retiring) this.#retired = true;
        log("state_deleted", this.layout.botId, { reason });
      }
      return cause;
    })().finally(() => {
      this.#deleting = undefined;
    });
    return this.#deleting;
  }

  /**
   * Account erase (TC-4416): removes everything this bot holds on this host for a deleted account, and writes nothing for
   * the owner anywhere. Unlike deleteWorkingState it does not wait for the history to be archived (that is a write to
   * the owner's space), keeps no history, and puts no setting back. The bot is retired at once, so no request starts or
   * writes; a running sandbox is stopped, which ends a turn in flight, and the erase waits for what is left to unwind.
   * It stays retired when it could not finish, and the next call goes on. Resolves to why something was left, or to
   * undefined once the bot's directories and its revocation marker are gone.
   */
  eraseWorkingState(closing: () => boolean = () => false): Promise<EraseSkip | undefined> {
    this.#retiring = true;
    this.#retired = true;
    this.#erasing ??= (async (): Promise<EraseSkip | undefined> => {
      let cause: EraseSkip | undefined;
      try {
        await this.#deleting;
        const stopFailure = await this.#stopSandbox();
        if (this.#launcher.leftover(this.layout)) cause = "teardown_failed";
        else if (stopFailure) cause = stopFailure;
        else if (await this.#launcher.cleanupEgress?.(this.layout) === false) cause = "gateway_cleanup_pending";
        else if (!(await this.#quiet())) cause = "in_use";
        else if (closing()) cause = "closing";
        else cause = await removeWorkingState(this.layout, this.#launcher);
        if (!cause) {
          removeHistoryRevocation(this.layout);
          const left = [this.layout.dataDir, this.layout.bundleDir, this.layout.dataDir + ".history-revocation.json"];
          if (left.some(path => lstatSync(path, { throwIfNoEntry: false }))) cause = "residue";
        }
      } catch {
        cause = "error";
      }
      if (cause) log("state_erase_skipped", this.layout.botId, { cause });
      else {
        this.#history = undefined;
        this.#grantSeen = undefined;
        log("state_erased", this.layout.botId);
      }
      return cause;
    })().finally(() => {
      this.#erasing = undefined;
    });
    return this.#erasing;
  }

  /**
   * Waits until nothing of this bot is in flight but requests parked on the erase, and for the gateway syncs it
   * started. False when something is still running after ERASE_QUIET_MS.
   */
  async #quiet(): Promise<boolean> {
    const until = Date.now() + ERASE_QUIET_MS;
    for (;;) {
      await Promise.all([...this.#background]);
      if (this.#blocked >= (this.#busy ? 1 : 0) + this.#listing) return true;
      if (Date.now() >= until) return false;
      await Bun.sleep(25);
    }
  }

  /** Writes the owner's off for questions and requests back when the setting file is gone. Logged when it cannot be. */
  #keepAsksOff(): void {
    try {
      if (!lstatSync(asksFile(this.layout), { throwIfNoEntry: false })) writeAsksEnabled(this.layout, false);
    } catch {
      log("asks_setting_keep_failed", this.layout.botId);
    }
  }

  /**
   * The owner's "Start a new chat": deletes the working state (deleteWorkingState), so the conversation, its pending
   * questions and the mark of owner data it read are gone, then writes the owner's settings back: web access and the
   * read areas (deleteWorkingState keeps the questions setting). Only their on/off fields come back; nothing about the
   * old conversation does.
   * Refused while a request is in flight or a deletion is under way. The settings are saved again by a callback on the
   * deletion itself, registered before any request can wait on it, so a fresh sandbox always starts with them.
   */
  newChat(closing: () => boolean): Promise<DeleteSkip | "busy" | undefined> {
    if (this.inUse || this.#deleting) return Promise.resolve("busy");
    const web = readWebPolicy(this.layout);
    const reads = readReads(this.layout);
    return this.deleteWorkingState("new_chat", closing).then(cause => {
      if (cause) return cause;
      try {
        if (web.mode !== "off") {
          mkdirSync(this.layout.dataDir, { recursive: true, mode: 0o700 });
          writeWebPolicy(this.layout, web);
        }
        if (reads.areas.length > 0) writeReads(this.layout, reads);
      } catch {
        // A setting that is not saved reads as off.
        log("new_chat_settings_failed", this.layout.botId);
      }
      return undefined;
    });
  }

  #journal() {
    if (!this.#options.history) throw new Error("history_disabled");
    return this.#history ??= new HistoryJournal(this.layout, this.#options.history);
  }
  /** With `existing`, the operation is skipped when the bot has no journal, checked after any deletion has finished. */
  async #historyOperation<T>(run: (journal: HistoryJournal) => T | Promise<T>, existing = false): Promise<T | undefined> {
    this.#listing++;
    try {
      await this.#wait();
      if (this.#retired) throw new Error("bot_retired");
      if (existing && !existsSync(join(this.layout.dataDir, "history.json"))) return undefined;
      return await run(this.#journal());
    } finally {
      this.#listing--;
      if (this.#toolsChanged) this.#armIdle();
    }
  }
  /**
   * TC-3933: whether this bot has ever had an archive grant: one on record in its journal, an expired one that left a
   * notice, or one just received by a bot with no journal yet. Only a bot with a grant keeps a journal.
   */
  #hasGrant(): boolean {
    if (!this.#options.history) return false;
    return this.#journal().everGranted || (this.#grantSeen !== undefined && !this.#grantSeen.revoked && this.#grantSeen.validUntil > Date.now());
  }
  /** A signed, current grant for an opted-in bot. A retained journal alone is not consent. */
  historyReady(): boolean {
    if (!this.#options.history || this.#retired) return false;
    const permission = this.#journal().permission ?? this.#grantSeen;
    return permission?.grant?.kind === "extend" && !permission.revoked && permission.validUntil > Date.now();
  }
  async historyPermission(owner: string, expiresAt?: number, validUntil?: number, grant?: HistoryGrantUpdate) {
    // A sibling that has never run holds permission in memory so that it creates no journal or directory.
    await this.#historyOperation(journal => {
      const now = Date.now();
      // A confirmed revocation takes effect on receipt even if the backend clock runs ahead.
      const expiry = grant?.kind === "revoke" && expiresAt !== undefined ? Math.min(expiresAt, now) : expiresAt;
      if (this.layout.botKey !== undefined && !existsSync(join(this.layout.dataDir, "history.json"))) {
        if (expiry === undefined || grant?.kind === "revoke") {
          const current = this.#grantSeen ?? readHistoryRevocation(this.layout);
          // A restart can lose the live grant. The same revision bounds apply with or without a journal.
          const next = updateHistoryPermission(current, expiry ?? validUntil!, grant, now);
          if (next?.revoked && next !== current) saveHistoryRevocation(this.layout, next);
          this.#grantSeen = next;
        }
      } else {
        if (expiry === undefined) { journal.begin(owner, 0); journal.permissionActive(validUntil!, now, grant); }
        else journal.permissionExpired(expiry, owner, now, grant);
        this.#grantSeen = journal.permission;
      }
    });
  }
  historyStage(staged: StagedHistory) { return this.#historyOperation(journal => journal.stage(staged)); }
  historyNotice() { return this.#options.history ? this.#historyOperation(journal => journal.notice()) : Promise.resolve(undefined); }
  historyNoticeAck(id: string, receivedAt: number) { return this.#historyOperation(journal => journal.acknowledgeNotice(id, receivedAt)); }
  historyExpiryDue(now = Date.now()) { return this.#options.history ? this.#journal().expiryDue(now) : false; }
  historyPending() {
    return this.#options.history ? this.#historyOperation(journal => journal.pending()) : Promise.resolve(undefined);
  }
  historyNeedsGrantTag(): boolean {
    const permission = this.#options.history && this.#journal().permission;
    return !!permission && !permission.grant && permission.validUntil > Date.now();
  }
  historyReceipt(receipt: unknown) { return this.#historyOperation(journal => journal.accept(receipt)); }
  async historyCovered(): Promise<boolean> {
    if (!this.#options.history) return true;
    this.#history ??= new HistoryJournal(this.layout, this.#options.history);
    return this.#history.verifyCoverage();
  }

  #markUsed(): void {
    try {
      markUsed(this.layout);
    } catch (error) {
      log("mark_used_failed", this.layout.botId, { error: error instanceof Error ? error.message.slice(0, 300) : "unknown" });
    }
  }

  /** Asks the gateway whether this conversation holds owner data it read. A launcher that cannot answer, or an answer that cannot be had, counts as held. */
  async holdsOwnerData(): Promise<boolean> {
    if (!this.#launcher.readsHeld) return true;
    try {
      return await this.#launcher.readsHeld(this.layout);
    } catch {
      log("reads_held_check_failed", this.layout.botId);
      return true;
    }
  }

  #turn(sandbox: Sandbox, text: string, sink: TurnSink, messenger?: BotMessenger, meetingNonce?: string): Promise<void> {
    const turnStarted = Date.now();
    const id = sandbox.nextId();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const activity = new TurnActivity();
    const steps = new TurnSteps(step => sink.step?.(step));
    const reaching = new Set<string>();
    // One recipient per turn: the first bot `message_bot` sends to. Sending to more takes the owner's tap (propose_action).
    let recipient: string | undefined;
    const offHost = !messenger && !meetingNonce ? undefined : sandbox.onHostToolCall?.(async (name, args, signal) => {
      if (meetingNonce && isMeetingTool(name)) {
        if (!sandbox.readMeeting || !isRecord(args) || signal.aborted) return NO_MEETING_READ;
        return sandbox.readMeeting(meetingNonce, name, args, signal);
      }
      if (!messenger || name !== MESSAGE_BOT) return { text: MESSAGING_STRINGS.unavailable, isError: true };
      if (!isRecord(args) || Object.keys(args).length !== 2
        || typeof args.targetKey !== "string" || !messenger.keys.includes(args.targetKey)
        || typeof args.text !== "string" || args.text.length < 1 || args.text.length > MAX_TEXT) {
        return { text: MESSAGING_STRINGS.invalid, isError: true };
      }
      const { targetKey } = args;
      // Owner data read in this conversation reaches another bot only through the owner's tap (propose_action).
      if (await this.holdsOwnerData()) return { text: MESSAGING_STRINGS.held, isError: true };
      if (recipient !== undefined && recipient !== targetKey) return { text: MESSAGING_STRINGS.oneBot, isError: true };
      if (reaching.has(targetKey)) return { text: MESSAGING_STRINGS.busy, isError: true };
      recipient = targetKey;
      reaching.add(targetKey);
      try {
        const reply = await messenger.dispatch(targetKey, args.text, signal);
        if (!signal.aborted && !reply.isError) {
          activity.messaged(targetKey);
          // Another bot's words are now in Main's conversation: what it asks from here on says so.
          await this.#syncAsks({ outside: true }).catch(() => {});
        }
        return reply;
      } finally {
        reaching.delete(targetKey);
      }
    });
    let firstReplyAt: number | undefined;
    let wroteText = false;
    let separate = false;
    let finished = false;
    let bytes = 0;
    const finish = (outcome: { messageId: string } | { code: ErrorCode }) => {
      if (finished) return;
      finished = true;
      this.#metrics?.recordTurnMs(Date.now() - turnStarted);
      clearTimeout(deadline);
      off();
      offHost?.();
      const emit = async () => {
        for (const record of activity.records()) sink.activity?.(record);
        if ("messageId" in outcome) {
          const offers = await this.#launcher.drainOffers?.(this.layout).catch(() => []) ?? [];
          sink.done(outcome.messageId, offers.length > 0 ? offers : undefined);
        } else {
          sink.error(outcome.code);
        }
      };
      void emit().then(resolve, reject);
    };
    // A turn that never reports back (a wedged agent, or one that ignores its tools' limits) loses its sandbox.
    const deadline = setTimeout(() => {
      if (finished) return;
      log("turn_timeout", this.layout.botId);
      finish({ code: "turn_timeout" });
      void this.#stop(sandbox);
    }, this.#options.turnTimeoutMs);
    const off = sandbox.onFrame(frame => {
      if (frame.type === "message_update") {
        const event = frame.assistantMessageEvent;
        if (!isRecord(frame.message) || frame.message.role !== "assistant") return;
        if (!isRecord(event) || event.type !== "text_delta" || typeof event.delta !== "string" || !event.delta) return;
        bytes += Buffer.byteLength(event.delta);
        if (bytes > this.#options.maxTurnBytes) {
          // Too much text for one reply: stop the agent's turn and end the stream.
          this.#metrics?.recordTurnTooLong();
          log("turn_too_long", this.layout.botId);
          void sandbox.request({ type: "abort" }).catch(() => {});
          finish({ code: "bot_unavailable" });
          return;
        }
        if (separate) sink.delta("\n\n");
        separate = false;
        wroteText = true;
        steps.wrote();
        sink.delta(event.delta);
      } else if (frame.type === "message_end") {
        if (!isRecord(frame.message) || frame.message.role !== "assistant") return;
        firstReplyAt ??= timestamp(frame.message.timestamp);
        separate = wroteText;
        steps.messageEnded();
      } else if (frame.type === "tool_execution_start" || frame.type === "tool_execution_end") {
        activity.frame(frame);
        steps.tool(frame);
      } else if (frame.type === "prompt_result" && frame.id === id) {
        this.#settled = frame.sessionSettled === true;
        if (frame.status === "completed") finish({ messageId: `b-${firstReplyAt ?? Date.now()}` });
        else finish({ code: frame.status === "error" ? "model_unavailable" : "bot_unavailable" });
      }
    });
    this.#settled = false;
    void sandbox.exited.then(() => finish({ code: "bot_unavailable" }));
    sandbox.request({ id, type: "prompt", message: text }).then(
      data => {
        // A slash command answered locally: no turn ran and no prompt_result follows.
        if (isRecord(data) && data.agentInvoked === false) {
          this.#settled = true;
          finish({ messageId: `b-${Date.now()}` });
        }
      },
      () => finish({ code: "bot_unavailable" }),
    );
    return promise;
  }

  #ensure(owner?: string): Promise<Sandbox> {
    if (this.#sandbox) return Promise.resolve(this.#sandbox);
    // Erased: nothing starts, and no start is left parked on the erase that is stopping this bot.
    if (this.#retired) return Promise.reject(new Error("bot_retired"));
    this.#starting ??= (async () => {
      // Never launch over a sandbox still being torn down (both would mount the same state filesystem), nor
      // before a deletion of the bot's working state has finished.
      await this.#wait();
      await this.#stopping;
      if (this.#retired) throw new Error("bot_retired");
      // At the cap a start is refused, never squeezed into memory the running bots may need. A leftover's place
      // passes to the next start, which first ends the leftover.
      if (!this.#hasPlace) {
        if (!this.#running.take()) throw new AtCapacity();
        this.#hasPlace = true;
      }
      const started = Date.now();
      let sandbox: Sandbox;
      try {
        this.#toolsChanged = false;
        await this.#options.stateHook?.onLaunchHydrate?.(this.layout, owner ?? this.#ownerDid);
        sandbox = await this.#launcher.launch(this.layout, this.#name);
      } catch (error) {
        this.#releasePlace();
        throw error;
      }
      const coldStartMs = Date.now() - started;
      this.#metrics?.recordColdStartMs(coldStartMs);
      log("started", this.layout.botId, { ms: coldStartMs });
      this.#sandbox = sandbox;
      this.#settled = true;
      sandbox.onFrame(frame => {
        if (frame.type !== "session_settled") return;
        this.#settled = true;
        const pendingHook = this.#pendingSettledHook;
        this.#pendingSettledHook = undefined;
        if (pendingHook && this.#options.stateHook?.afterTurnSettled) {
          void sandbox.snapshot().finally(async () => {
            try { await this.#options.stateHook?.afterTurnSettled?.(pendingHook); } catch { /* ignore hook errors */ }
            this.#armIdle();
          });
          return;
        }
        void sandbox.snapshot();
        this.#armIdle();
      });
      // `exited` settles once the teardown is over, so the place frees only after the state is saved and unmounted,
      // and not at all while the end is unconfirmed.
      void sandbox.exited.then(() => {
        this.#releasePlace();
        if (this.#sandbox !== sandbox) return;
        this.#sandbox = undefined;
        this.#clearIdle();
        log("exited", this.layout.botId);
      });
      return sandbox;
    })().finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  /** Gives the bot's place back, unless a leftover of it may still be running. */
  #releasePlace(): void {
    if (!this.#hasPlace || this.#launcher.leftover(this.layout, true)) return;
    this.#hasPlace = false;
    this.#running.release();
  }

  async #stop(sandbox: Sandbox): Promise<StopFailure | undefined> {
    if (this.#sandbox === sandbox) this.#sandbox = undefined;
    // What the gateway holds about this sandbox (questions, whether outside text came in) is collected before it forgets it.
    const collected = Promise.all([this.#syncAsks().catch(() => {}), this.#launcher.syncActions?.(this.layout, []).catch(() => {})]);
    this.#stopping = collected.then(() => sandbox.stop())
      .then(cause => cause || undefined)
      .catch(error => {
        this.#metrics?.recordStopFailed();
        log("stop_failed", this.layout.botId, { error: error instanceof Error ? error.message.slice(0, 300) : "unknown" });
        return "teardown_failed" as const;
      })
      .finally(() => {
        this.#stopping = undefined;
      });
    const cause = await this.#stopping;
    log("stopped", this.layout.botId);
    return cause;
  }

  #clearIdle(): void {
    clearTimeout(this.#idle);
    this.#idle = undefined;
  }

  // OMP discovers MCP routes once at launch. Retire a stale process at the
  // next idle boundary, using the normal snapshot and teardown path. The
  // gateway still checks every call, including during an in-flight reply.
  #refreshTools(): void {
    if (!this.#sandbox && !this.#starting) return;
    this.#toolsChanged = true;
    this.#armIdle();
  }

  // Reserve the turn while history or compaction drains. Only a send still
  // waiting here can let idle teardown proceed while it owns the busy flag.
  async #waitForTools(): Promise<void> {
    const { promise, reject } = Promise.withResolvers<never>();
    const timer = setTimeout(() => reject(new Error("tool refresh timed out")),
      Math.min(TOOL_REFRESH_TIMEOUT_MS, this.#options.turnTimeoutMs));
    try {
      const sandbox = this.#sandbox ?? await Promise.race([this.#starting, promise]);
      if (!sandbox || this.#sandbox !== sandbox || !this.#toolsChanged) return;
      this.#waitingForTools = true;
      this.#armIdle();
      await Promise.race([sandbox.exited, promise]);
    } finally {
      clearTimeout(timer);
      this.#waitingForTools = false;
    }
  }

  #armIdle(): void {
    this.#clearIdle();
    const sandbox = this.#sandbox;
    if (!sandbox || (this.#busy && !this.#waitingForTools) || this.#listing > 0 || !this.#settled) return;
    if (this.#toolsChanged) {
      void this.#stop(sandbox);
      return;
    }
    const delay = this.#idleOverrideMs ?? this.#options.idleMs;
    if (delay <= 0) {
      this.#idleOverrideMs = undefined;
      void this.#stop(sandbox);
      return;
    }
    this.#idle = setTimeout(() => {
      this.#idleOverrideMs = undefined;
      if (this.#sandbox === sandbox && !this.#busy && this.#listing === 0) void this.#stop(sandbox);
    }, delay);
  }
}

export class BotManager {
  readonly #bots = new Map<string, Bot>();
  readonly #launcher: SandboxLauncher;
  readonly #roots: LayoutRoots;
  readonly #options: BotOptions;
  readonly #deletions = new Set<Promise<unknown>>();
  #closing = false;
  readonly #maxRunning: number;
  readonly #running: RunningLimit;
  readonly #errors: Record<ErrorCode, number> = {
    at_capacity: 0,
    busy: 0,
    turn_timeout: 0,
    model_unavailable: 0,
    bot_unavailable: 0,
    invalid: 0,
  };
  #startFailed = 0;
  #stopFailed = 0;
  #stateDeleteSkipped = 0;
  #historyFull = 0;
  #turnTooLong = 0;
  readonly #coldStartMs = new RollingLatency();
  readonly #firstTextColdMs = new RollingLatency();
  readonly #firstTextWarmMs = new RollingLatency();
  readonly #turnMs = new RollingLatency();
  readonly #metrics: BotMetrics;

  constructor(launcher: SandboxLauncher, roots: LayoutRoots, options: BotOptions, maxRunning: number) {
    this.#launcher = launcher;
    this.#roots = roots;
    this.#options = options;
    this.#maxRunning = maxRunning;
    this.#running = new RunningLimit(maxRunning);
    this.#metrics = {
      recordError: code => { this.#errors[code]++; },
      recordStartFailed: () => { this.#startFailed++; },
      recordStopFailed: () => { this.#stopFailed++; },
      recordStateDeleteSkipped: () => { this.#stateDeleteSkipped++; },
      recordHistoryFull: () => { this.#historyFull++; },
      recordTurnTooLong: () => { this.#turnTooLong++; },
      recordColdStartMs: ms => { this.#coldStartMs.record(ms); },
      recordFirstTextMs: (cold, ms) => { (cold ? this.#firstTextColdMs : this.#firstTextWarmMs).record(ms); },
      recordTurnMs: ms => { this.#turnMs.record(ms); },
    };
  }

  /** Aggregate, zero-PII capacity, error, and latency snapshot across all bots managed by this supervisor. */
  telemetrySnapshot(): {
    capacity: {
      maxRunning: number;
      awake: number;
      waking: number;
      stopping: number;
      activeTurns: number;
      activeLists: number;
      activeDeletions: number;
      asleepOnDisk: number | null;
    };
    counters: {
      errors: Record<ErrorCode, number>;
      startFailed: number;
      stopFailed: number;
      stateDeleteSkipped: number;
      historyFull: number;
      turnTooLong: number;
    };
    latencies: {
      coldStartMs: LatencySummary;
      firstTextColdMs: LatencySummary;
      firstTextWarmMs: LatencySummary;
      turnMs: LatencySummary;
    };
  } {
    let awake = 0;
    let waking = 0;
    let stopping = 0;
    let activeTurns = 0;
    let activeLists = 0;
    let activeDeletions = 0;
    const activeBotIds = new Set<string>();
    for (const [botId, bot] of this.#bots) {
      const state = bot.telemetryState();
      if (state.awake) awake++;
      if (state.waking) waking++;
      if (state.stopping) stopping++;
      if (state.awake || state.waking || state.stopping) activeBotIds.add(botId);
      if (state.busy) activeTurns++;
      activeLists += state.listing;
      if (state.deleting) activeDeletions++;
    }
    return {
      capacity: {
        maxRunning: this.#maxRunning,
        awake,
        waking,
        stopping,
        activeTurns,
        activeLists,
        activeDeletions,
        asleepOnDisk: countAsleepOnDisk(this.#roots.dataRoot, activeBotIds),
      },
      counters: {
        errors: { ...this.#errors },
        startFailed: this.#startFailed,
        stopFailed: this.#stopFailed,
        stateDeleteSkipped: this.#stateDeleteSkipped,
        historyFull: this.#historyFull,
        turnTooLong: this.#turnTooLong,
      },
      latencies: {
        coldStartMs: this.#coldStartMs.summary(),
        firstTextColdMs: this.#firstTextColdMs.summary(),
        firstTextWarmMs: this.#firstTextWarmMs.summary(),
        turnMs: this.#turnMs.summary(),
      },
    };
  }

  forOwner(ownerDid: string): Bot {
    const bot = this.#bot(botIdFor(ownerDid));
    bot.knowOwner(ownerDid);
    return bot;
  }

  /** One of the owner's bots by key. The caller has already checked the key's form and that the bot is announced. */
  forBot(ownerDid: string, key: string): Bot {
    if (key === MAIN_KEY) return this.forOwner(ownerDid);
    return this.#bot(botIdFor(ownerDid, key), { botKey: key, ownerId: botIdFor(ownerDid) });
  }

  /** Deletes one bot's working state; see Bot.deleteWorkingState. stopAll waits for it to finish. */
  deleteWorkingState(botId: string, reason: string, retire = false): Promise<DeleteSkip | undefined> {
    if (this.#closing) return Promise.resolve("closing");
    const deletion = this.#bot(botId).deleteWorkingState(reason, () => this.#closing, retire);
    this.#deletions.add(deletion);
    void deletion.finally(() => this.#deletions.delete(deletion));
    return deletion;
  }

  /** Starts a new chat with the owner's Main; see Bot.newChat. stopAll waits for it to finish. */
  newChat(ownerDid: string): Promise<DeleteSkip | "busy" | undefined> {
    if (this.#closing) return Promise.resolve("closing");
    const chat = this.forOwner(ownerDid).newChat(() => this.#closing);
    this.#deletions.add(chat);
    void chat.finally(() => this.#deletions.delete(chat));
    return chat;
  }

  /**
   * Deletes the working state of a sibling the backend is deleting, and retires the bot: a request that was already
   * waiting is refused instead of starting it again. A bot that never ran has no working state.
   */
  deleteBot(ownerDid: string, key: string): Promise<DeleteSkip | undefined> {
    const bot = this.forBot(ownerDid, key);
    return this.deleteWorkingState(bot.layout.botId, "deleted", true);
  }

  /**
   * Account erase (TC-4416): Main and each sibling in `keys` (every key the owner's manifest names), then everything the
   * gateway holds for the owner. Nothing is written for the owner. The bots are dropped once it succeeds, so an address
   * that signs up again starts a new one. Resolves to the first thing left, or to undefined once all of it is gone.
   */
  eraseOwner(ownerDid: string, keys: readonly string[]): Promise<EraseSkip | undefined> {
    if (this.#closing) return Promise.resolve("closing");
    const bots = [this.forOwner(ownerDid), ...keys.filter(key => key !== MAIN_KEY).map(key => this.forBot(ownerDid, key))];
    const erasure = (async (): Promise<EraseSkip | undefined> => {
      const causes = await Promise.all(bots.map(bot => bot.eraseWorkingState(() => this.#closing)));
      const left = causes.find(cause => cause !== undefined);
      if (left) return left;
      if (!this.#launcher.eraseOwner) return "unsupported";
      try {
        await this.#launcher.eraseOwner(ownerDid, keys);
      } catch {
        return "gateway_erase_failed";
      }
      for (const bot of bots) this.#bots.delete(bot.layout.botId);
    })();
    this.#deletions.add(erasure);
    void erasure.finally(() => this.#deletions.delete(erasure));
    return erasure;
  }

  /**
   * Deletes the working state of every bot directory in the data root last used more than `retentionMs` before
   * `now` and with no request in flight. Entries that are not directories named by a bot id, symlinks included,
   * are left alone; so is everything once stopAll has begun. Failures are logged per bot.
   */
  async sweepUnused(retentionMs: number, now = Date.now()): Promise<void> {
    let botIds: string[];
    try {
      // Entry types come from lstat: a symlink is never a directory here.
      botIds = readdirSync(this.#roots.dataRoot, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && BOT_ID.test(entry.name))
        .map(entry => entry.name);
    } catch (error) {
      console.log(JSON.stringify({ bots: "sweep_failed", error: error instanceof Error ? error.message.slice(0, 300) : "unknown" }));
      return;
    }
    for (const botId of botIds) {
      if (this.#closing) return;
      try {
        const bot = this.#bot(botId);
        if (bot.historyExpiryDue(now) && !bot.inUse) { await this.deleteWorkingState(botId, "permission_expired"); continue; }
        const used = lastUsed(botLayout(botId, this.#roots));
        if (used === undefined || now - used <= retentionMs || this.#bots.get(botId)?.inUse) continue;
        await this.deleteWorkingState(botId, "unused");
      } catch (error) {
        log("sweep_failed", botId, { error: error instanceof Error ? error.message.slice(0, 300) : "unknown" });
      }
    }
  }

  /** Applies the clock to every bot's stored questions, so the text of expired ones and of stale replies goes even if nobody asks. */
  sweepAsks(now = Date.now()): void {
    try {
      sweepAskStores(this.#roots, () => now);
    } catch (error) {
      console.log(JSON.stringify({ bots: "asks_sweep_failed", error: error instanceof Error ? error.message.slice(0, 300) : "unknown" }));
    }
  }

  #bot(botId: string, owner?: { botKey: string; ownerId: string }): Bot {
    let bot = this.#bots.get(botId);
    if (!bot) {
      bot = new Bot(botLayout(botId, this.#roots, owner), this.#launcher, this.#options, this.#running, this.#metrics);
      this.#bots.set(botId, bot);
    } else if (owner) {
      // A sweep finds a bot by its directory, before anyone has said whose it is.
      Object.assign(bot.layout, owner);
    }
    return bot;
  }

  /** Lets deletions in progress finish (and starts no more), then stops every sandbox. */
  async stopAll(): Promise<void> {
    this.#closing = true;
    await Promise.all(this.#deletions);
    await Promise.all([...this.#bots.values()].map(bot => bot.stop()));
  }
}
