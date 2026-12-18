// The gateway's side of private reads. Each call is signed to the backend, which checks the owner's grant
// again before reading. The gateway holds no grant and no meeting content between calls.
//
// Sibling meetings use an explicit owner-turn scope and a separate backend route, never Main's read setting.
// The hold for outbound messages is saved (bot id to conversation id) before returning a result. A result whose mark
// cannot be saved is not returned. Siblings require a fresh sandbox without a saved snapshot to end the hold.
// Log lines carry the tool, the outcome and counts, never arguments or results.
// Details: TC-3792, TC-3794

import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { backendCallHeaders } from "./backend-call";
import { readBody, type UpstreamFetch } from "./gateway";
import { FEED_CHAT_ERRORS, FEED_CHAT_RECORD_KIND, FEED_CHAT_TOOL_NAMES, FEED_CHAT_TOOLS, type FeedChatTool } from "./feed-chat-tools";
import { FILE_ERRORS, FILE_RECORD_KIND, FILE_TOOL_NAMES, FILE_TOOLS, type FileTool } from "./file-tools";
import { isRecord } from "./guards";
import { FeedAccessEnded } from "./feed-tasks";
import { MEETING_TOOL_NAMES, MEETING_TOOLS, type MeetingToolName } from "./meeting-tools";
import { TELEGRAM_ERRORS, TELEGRAM_TOOL_NAMES, TELEGRAM_TOOLS, type TelegramTool } from "./telegram-tools";
import { botIdFor, BOT_ID } from "./owner";
import type { ReadArea, ReadsPush } from "./reads";
import { isMeetingTool, NO_MEETING_READ, type SiblingMeetingTurn } from "./sibling-meetings";
import { signedCallHeader } from "./signed-call";
import { toolText, untrustedRecord } from "./web";
import type { PrimaryReadArea } from "./access-offers";

/** The daily count and the one-at-a-time rule cover every area together, so their sentences name no area. */
export const READ_LIMIT_ERRORS = {
  budget: "You've used today's reads of the owner's data. Carry on without them.",
  busy: "Another read of the owner's data is already running. Wait for its result before reading again.",
} as const;

export const READ_ERRORS = {
  off: "Reading meetings is off. Ask the owner in one short sentence to allow meetings access so they can tap Allow below your reply.",
  ended: "Your access to the owner's meetings has ended. Ask the owner in one short sentence to renew meetings access so they can tap Allow below your reply.",
  unavailable: "Meetings can't be read right now.",
  ...READ_LIMIT_ERRORS,
} as const;
type ReadError = "off" | "ended" | "unavailable" | "budget" | "busy" | "not_found" | "denied" | "not_ready" | "invalid";
export type ReadToolName = MeetingToolName | FeedChatTool | FileTool | TelegramTool;

/** Each area's tools and the fixed sentences its refusals give; an area without `not_found` says `unavailable`. */
const AREA_TOOLS: Readonly<Record<ReadArea, { tools: ReadonlyArray<{ name: string }>; errors: Record<Exclude<ReadError, "not_found" | "denied" | "not_ready" | "invalid">, string> & Partial<Record<"not_found" | "denied" | "not_ready" | "invalid", string>> }>> = {
  meetings: { tools: MEETING_TOOLS, errors: READ_ERRORS },
  feed_chats: { tools: FEED_CHAT_TOOLS, errors: { ...FEED_CHAT_ERRORS, ...READ_LIMIT_ERRORS } },
  files: { tools: FILE_TOOLS, errors: { ...FILE_ERRORS, ...READ_LIMIT_ERRORS } },
  telegram: { tools: TELEGRAM_TOOLS, errors: { ...TELEGRAM_ERRORS, ...READ_LIMIT_ERRORS } },
};
const isFeedChatTool = (name: ReadToolName): name is FeedChatTool => FEED_CHAT_TOOL_NAMES.some(tool => tool === name);
const isFileTool = (name: ReadToolName): name is FileTool => FILE_TOOL_NAMES.some(tool => tool === name);
const areaOf = (name: ReadToolName): ReadArea => TELEGRAM_TOOL_NAMES.some(tool => tool === name) ? "telegram" : isFeedChatTool(name) ? "feed_chats" : isFileTool(name) ? "files" : "meetings";

/** Reads per bot per UTC day. */
export const READS_PER_DAY = 200;
/** What Courier turns may use of an owner's READS_PER_DAY: a peer cannot spend more than this. */
export const COURIER_READS_PER_DAY = 50;
const CALL_TIMEOUT_MS = 20_000;
const AUDIT_TIMEOUT_MS = 2_000;
/** The backend answers at most 16,000 characters of tool text; JSON escaping can roughly double it. */
const ANSWER_BYTES = 64 * 1024;
const BACKEND_PATH = "/api/internal/bots/main/reads/";
const CONVERSATION_ID = /^[0-9a-f]{32}$/;

/** Where the marks live: bot id to the id of the conversation that holds owner data. */
export interface HeldStore {
  load(): Record<string, string> | undefined;
  save(marks: Record<string, string>): void;
}

/** The marks beside the budget file, saved the same way: temporary file, fsync, rename, fsync of the directory. */
export function fileHeldStore(path: string): HeldStore {
  return {
    load() {
      if (!existsSync(path)) return undefined;
      let value: unknown;
      try {
        value = JSON.parse(readFileSync(path, "utf8"));
      } catch (error) {
        throw new Error(`held file ${path} is unreadable (${error instanceof Error ? error.message : "unknown"})`, { cause: error });
      }
      if (!isRecord(value) || !Object.entries(value).every(([bot, conversation]) => BOT_ID.test(bot) && typeof conversation === "string" && CONVERSATION_ID.test(conversation))) {
        throw new Error(`held file ${path} is malformed`);
      }
      return value as Record<string, string>;
    },
    save(marks) {
      const fresh = `${path}.new`;
      const file = openSync(fresh, "w", 0o600);
      try {
        writeSync(file, JSON.stringify(marks));
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      renameSync(fresh, path);
      const dir = openSync(dirname(path), "r");
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    },
  };
}

export interface MeetingDeskOptions {
  /** The backend's origin and the secret its calls are signed with; without a secret every read is refused. */
  backendOrigin: string;
  backendCallSecret: string | undefined;
  /** Send refusals to the backend that serves the standing-read audit. While standing reads are enabled, the backend
   *  records every read before it happens. These reports of blocked attempts are never retried, and each source has its
   *  own daily count: Main's own up to READS_PER_DAY, Courier turns' up to COURIER_READS_PER_DAY, so a peer cannot use up
   *  Main's reports. The backend keeps the same two buckets per owner. */
  forwardRefusals?: boolean;
  store?: HeldStore;
  fetch?: UpstreamFetch;
  now?: () => number;
}

/** `unanswered`: no response, or a server error, so the backend may not have recorded the attempt. */
type Answer = { ok: true; text: string } | { ok: false; error: ReadError; unanswered?: true };
type CourierRead = { peer: string; setting: ReadsPush };
type ReadSource = {
  courier?: CourierRead;
  scheduledOwner?: string;
  sibling?: { scope: SiblingMeetingTurn; current: () => boolean };
};
/** `source` marks a Courier turn's refusal, which the gateway and the backend count apart from Main's. */
type RefusalReport = {
  owner: string; area: ReadArea; tool: ReadToolName; outcome: "off" | "budget" | "busy" | "unavailable"; source?: "courier";
};

export class MeetingDesk {
  readonly #options: MeetingDeskOptions;
  readonly #fetch: UpstreamFetch;
  readonly #now: () => number;
  /** The supervisor's push per bot: the owner's areas and the current conversation. */
  readonly #settings = new Map<string, ReadsPush>();
  readonly #marks = new Map<string, string>();
  readonly #calling = new Set<string>();
  readonly #today = new Map<string, { day: string; count: number }>();
  readonly #auditToday = new Map<string, { day: string; count: number; capped: boolean }>();
  readonly #courierToday = new Map<string, { day: string; count: number }>();
  /** Bots erased with their account: a read still in flight for one leaves no mark behind (a push clears it). */
  readonly #erased = new Set<string>();
  #onRefusal: ((botId: string, area: PrimaryReadArea, reason: "off" | "ended") => void) | undefined;

  constructor(options: MeetingDeskOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    for (const [botId, conversation] of Object.entries(options.store?.load() ?? {})) this.#marks.set(botId, conversation);
  }

  /** Registers a gateway listener for primary read-area `off`/`ended` refusals (never Telegram or limits). */
  setRefusalListener(listener: (botId: string, area: PrimaryReadArea, reason: "off" | "ended") => void): void {
    this.#onRefusal = listener;
  }

  /** The supervisor's push. Refused (false) unless the owner it names is this Main's owner. */
  push(botId: string, push: ReadsPush): boolean {
    if (push.owner !== undefined && botIdFor(push.owner) !== botId) return false;
    // Drop the old mark durably so it cannot return on the next warm turn or gateway restart.
    if (push.siblingState === "fresh" && this.#marks.has(botId) && !this.#mark(botId, undefined)) return false;
    this.#erased.delete(botId);
    this.#settings.set(botId, push);
    return true;
  }

  drop(botId: string): void {
    this.#settings.delete(botId);
  }

  /**
   * Account erase: the bots' settings, marks and counts go, and the marks file is saved without them (also when nothing
   * changed, so a save that failed before is retried). False when it cannot be saved.
   */
  erase(botIds: ReadonlySet<string>): boolean {
    for (const botId of botIds) {
      this.#erased.add(botId);
      this.#settings.delete(botId);
      this.#marks.delete(botId);
      this.#today.delete(botId);
      this.#courierToday.delete(botId);
      this.#auditToday.delete(botId);
      this.#auditToday.delete(`courier:${botId}`);
    }
    try {
      this.#options.store?.save(Object.fromEntries(this.#marks));
      return true;
    } catch {
      return false;
    }
  }

  /** The tools of each area the owner's setting has on: a Courier turn's list, and any bot's but Main's. */
  tools(botId: string, courierAreas?: readonly ReadArea[]): ReadonlyArray<{ name: string }> {
    return (courierAreas ?? this.#settings.get(botId)?.areas ?? []).flatMap(area => AREA_TOOLS[area].tools);
  }

  /**
   * Main's list: the meeting and feed/chat tools whatever the setting, Telegram's only while it is on. An ask that needs
   * an area that is off still reaches a call, and its `off` refusal is the turn's step that lets the app offer the owner
   * that access at the moment of need. The call is refused as before; listing reads nothing.
   */
  mainTools(botId: string): ReadonlyArray<{ name: string }> {
    const telegram = this.#settings.get(botId)?.areas.includes("telegram") ? AREA_TOOLS.telegram.tools : [];
    return [...AREA_TOOLS.meetings.tools, ...AREA_TOOLS.feed_chats.tools, ...AREA_TOOLS.files.tools, ...telegram];
  }

  handles(name: unknown): name is ReadToolName {
    return MEETING_TOOL_NAMES.some(tool => tool === name)
      || FEED_CHAT_TOOL_NAMES.some(tool => tool === name)
      || FILE_TOOL_NAMES.some(tool => tool === name)
      || TELEGRAM_TOOL_NAMES.some(tool => tool === name);
  }

  /**
   * Whether this bot's conversation holds owner data. With a mark but no conversation pushed since the gateway
   * started, it is held: the gateway cannot tell the conversation was cleared.
   */
  held(botId: string): boolean {
    const mark = this.#marks.get(botId);
    if (mark === undefined) return false;
    const current = this.#settings.get(botId);
    // A missing or damaged id file can rotate the id while the sandbox still has the meeting text.
    return !current || current.siblingState === "retained" || current.conversation === mark;
  }

  /** One fixed tool for scheduled reviews. No chat, body, payload, identifier or action enters the model context. */
  async scheduledFeed(owner: string): Promise<string> {
    const answer = await this.#call(botIdFor(owner), "list_feed_cards", { limit: 20 }, { scheduledOwner: owner });
    if (answer.isError || !answer.content[0]?.text) throw new Error("feed_unavailable");
    return answer.content[0].text;
  }

  /** A separate, signed search with no conversation or interactive selection. */
  async scheduledMeetings(owner: string, query: string): Promise<string | null> {
    const answer = await this.#call(botIdFor(owner), "tinycloud_search_transcripts", { query }, { scheduledOwner: owner });
    if (answer.isError || !answer.content[0]) throw new Error("meetings_unavailable");
    return answer.content[0].text || null;
  }

  async call(botId: string, name: ReadToolName, args: Record<string, unknown>, courier?: CourierRead) {
    return this.#call(botId, name, args, { courier });
  }

  /** Recheck this precise turn and conversation before contacting the backend and before releasing any text. */
  async siblingMeeting(botId: string, name: MeetingToolName, args: Record<string, unknown>, scope: SiblingMeetingTurn, active: () => boolean) {
    const current = () => active() && this.#settings.get(botId)?.conversation === scope.conversation;
    if (!isMeetingTool(name) || !this.#options.store || !current()) return toolText(NO_MEETING_READ.text, true);
    return this.#call(botId, name, args, { sibling: { scope, current } });
  }

  async #call(botId: string, name: ReadToolName, args: Record<string, unknown>, { courier, scheduledOwner, sibling }: ReadSource) {
    const area = areaOf(name);
    const errors = AREA_TOOLS[area].errors;
    const log = (outcome: string) => console.log(JSON.stringify(courier
      ? { gateway: "courier", peer: courier.peer, outcome }
      : { gateway: "reads", bot: botId.slice(0, 12), tool: name, outcome }));
    const refuse = (error: ReadError, outcome: string = error) => {
      log(outcome);
      if (sibling) return toolText(NO_MEETING_READ.text, true);
      if (scheduledOwner && (error === "off" || error === "ended")) throw new FeedAccessEnded();
      if (!courier && (area === "meetings" || area === "feed_chats" || area === "files") && (error === "off" || error === "ended")) {
        this.#onRefusal?.(botId, area, error);
      }
      return toolText(errors[error] ?? errors.unavailable, true);
    };
    const meetingPrep = !!scheduledOwner && name === "tinycloud_search_transcripts";
    const setting: ReadsPush | undefined = sibling
      ? { areas: ["meetings"], owner: sibling.scope.owner, conversation: sibling.scope.conversation }
      : scheduledOwner
        ? { areas: meetingPrep ? ["meetings"] : name === "list_feed_cards" ? ["feed_chats"] : [], owner: scheduledOwner, conversation: "" }
        : courier?.setting ?? this.#settings.get(botId);
    if (courier && (!setting?.owner || botIdFor(setting.owner) !== botId || !CONVERSATION_ID.test(setting.conversation))) return refuse("off");
    // The backend's read audit covers meetings and feed_chats; Telegram reads use their own grant and are not audited.
    const refuseLocally = (outcome: RefusalReport["outcome"]) => {
      const secret = this.#options.backendCallSecret;
      if (!sibling && this.#options.forwardRefusals && area !== "telegram" && setting?.owner && secret) {
        void this.#forwardRefusal(botId, secret, {
          owner: setting.owner, area, tool: name, outcome, ...(courier ? { source: "courier" as const } : {}),
        });
      }
      return refuse(outcome);
    };
    if (!setting?.areas.includes(area) || !setting.owner) return refuseLocally("off");
    if (!this.#options.backendCallSecret) return refuse("unavailable", "no_secret");
    const day = new Date(this.#now()).toISOString().slice(0, 10);
    const today = this.#today.get(botId);
    const used = today?.day === day ? today.count : 0;
    const courierToday = this.#courierToday.get(botId);
    const courierUsed = courierToday?.day === day ? courierToday.count : 0;
    if (used >= READS_PER_DAY || (courier && courierUsed >= COURIER_READS_PER_DAY)) return refuseLocally("budget");
    // Courier reads have their own one-at-a-time lock, so a peer's read never makes Main's read "busy".
    const lock = courier ? `courier:${botId}` : scheduledOwner ? `feed:${botId}` : botId;
    if (this.#calling.has(lock)) return refuseLocally("busy");
    this.#calling.add(lock);
    this.#today.set(botId, { day, count: used + 1 });
    if (courier) this.#courierToday.set(botId, { day, count: courierUsed + 1 });
    try {
      const answer = await this.#ask(setting.owner, name, args, sibling?.scope ?? (meetingPrep ? "scheduled" : undefined));
      // The account was erased while the read ran: its answer reaches no one and leaves no mark.
      if (this.#erased.has(botId) || (sibling && !sibling.current())) return refuseLocally("unavailable");
      if (!answer.ok) return answer.unanswered ? refuseLocally("unavailable") : refuse(answer.error);
      if (scheduledOwner) {
        // This isolated review cannot access web, ask, action or secret tools. It never joins Main's conversation.
        const data: unknown = JSON.parse(answer.text);
        if (meetingPrep) {
          if (!isRecord(data) || !Array.isArray(data.meetingPrep) || data.meetingPrep.length > 4) return refuse("unavailable");
          const meetings = [];
          for (const item of data.meetingPrep) {
            if (!isRecord(item) || typeof item.title !== "string" || item.title.length > 160 ||
              typeof item.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(item.date) ||
              !Array.isArray(item.excerpts) || !item.excerpts.length || item.excerpts.length > 2 ||
              !item.excerpts.every(text => typeof text === "string" && text.length > 0 && text.length <= 420)) return refuse("unavailable");
            meetings.push({ title: item.title, date: item.date, excerpts: item.excerpts });
          }
          log("ok");
          return toolText(meetings.length ? untrustedRecord("meeting", JSON.stringify({ topic: args.query, meetings })) : "");
        }
        if (!isRecord(data) || !Array.isArray(data.cards) || typeof data.partial !== "boolean") return refuse("unavailable");
        const cards = data.cards.slice(0, 20).map(({ agent_label, title, created_at, needs_response, urgency, kind }) =>
          ({ agent_label, title, created_at, needs_response, urgency, kind }));
        log("ok");
        return toolText(untrustedRecord("feed card", JSON.stringify({ partial: data.partial, cards })));
      }
      // The conversation is marked before the result reaches it. A mark that cannot be kept withholds the result.
      // A Courier turn has no action, ask or secret tool, so nothing consults a mark for it: it adds none.
      if (!courier && this.#marks.get(botId) !== setting.conversation && !this.#mark(botId, setting.conversation)) return refuse("unavailable", "held_store");
      log("ok");
      return toolText(untrustedRecord(area === "telegram" ? "chat" : isFeedChatTool(name) ? FEED_CHAT_RECORD_KIND[name] : isFileTool(name) ? FILE_RECORD_KIND[name] : "meeting", answer.text));
    } finally {
      this.#calling.delete(lock);
    }
  }

  #mark(botId: string, conversation: string | undefined): boolean {
    const before = this.#marks.get(botId);
    if (conversation === undefined) this.#marks.delete(botId);
    else this.#marks.set(botId, conversation);
    try {
      this.#options.store?.save(Object.fromEntries(this.#marks));
      return true;
    } catch {
      if (before === undefined) this.#marks.delete(botId);
      else this.#marks.set(botId, before);
      return false;
    }
  }

  async #forwardRefusal(botId: string, secret: string, report: RefusalReport): Promise<void> {
    const courier = report.source === "courier";
    const key = courier ? `courier:${botId}` : botId;
    const day = new Date(this.#now()).toISOString().slice(0, 10);
    const previous = this.#auditToday.get(key);
    const today = previous?.day === day ? previous : { day, count: 0, capped: false };
    if (today.count >= (courier ? COURIER_READS_PER_DAY : READS_PER_DAY)) {
      if (!today.capped) {
        today.capped = true;
        console.log(JSON.stringify({ gateway: courier ? "courier" : "reads", outcome: "audit_forward_capped" }));
      }
      return;
    }
    today.count++;
    this.#auditToday.set(key, today);
    const path = `${BACKEND_PATH}audit/refusal`;
    const body = JSON.stringify(report);
    try {
      const authorization = signedCallHeader(secret, {
        direction: "to-backend", environment: "private", owner: report.owner, bot: "main", method: "POST", path, body,
      });
      const response = await this.#fetch(`${this.#options.backendOrigin}${path}`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(AUDIT_TIMEOUT_MS),
        headers: backendCallHeaders(authorization), body,
      });
      void response.body?.cancel().catch(() => {});
      if (response.status === 204) return;
    } catch {
      // The refusal is already decided, so a lost report cannot change its reply. It is logged below, never retried.
    }
    console.log(JSON.stringify({ gateway: courier ? "courier" : "reads", outcome: "audit_forward_failed" }));
  }

  async #ask(owner: string, name: ReadToolName, args: Record<string, unknown>, source?: SiblingMeetingTurn | "scheduled"): Promise<Answer> {
    const sibling = source === "scheduled" ? undefined : source;
    const path = sibling ? `/api/internal/bots/${sibling.key}/reads/${name}` : `${BACKEND_PATH}${name}`;
    // Older backends reject a scheduled search without args instead of treating it as a Main search.
    const body = JSON.stringify(sibling ? { conversation: sibling.conversation, revision: sibling.revision, args }
      : source === "scheduled" ? { scheduledMeetingQuery: args.query } : { args });
    const authorization = signedCallHeader(this.#options.backendCallSecret!, {
      direction: "to-backend", environment: "private", owner, bot: sibling?.key ?? "main", method: "POST", path, body,
    });
    try {
      const response = await this.#fetch(`${this.#options.backendOrigin}${path}`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        headers: backendCallHeaders(authorization), body,
      });
      if (response.status !== 200 && response.status !== 400) {
        void response.body?.cancel().catch(() => {});
        return { ok: false, error: "unavailable", ...(response.status >= 500 ? { unanswered: true as const } : {}) };
      }
      const bytes = await readBody(response, ANSWER_BYTES, CALL_TIMEOUT_MS);
      if (typeof bytes === "string") return { ok: false, error: "unavailable" };
      const answer: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (!isRecord(answer)) return { ok: false, error: "unavailable" };
      if (response.status === 200 && answer.ok === true && typeof answer.text === "string") return { ok: true, text: answer.text };
      const error = answer.error === "off" || answer.error === "ended" || answer.error === "not_found" || answer.error === "denied" || answer.error === "not_ready" || answer.error === "invalid" ? answer.error : "unavailable";
      return { ok: false, error };
    } catch {
      // No usable answer arrived; the backend may never have seen the call.
      return { ok: false, error: "unavailable", unanswered: true };
    }
  }
}
