// The bot view's conversations (TC-3325), one per bot, held above the view: each keeps its earlier messages, its
// turn in flight and its draft while another bot is on screen, so switching bots never stops a turn. The turn logic
// is Main's chat's (useMainChat.ts): one turn at a time per bot, as the bots service allows.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { isDeclinedReply } from "./askText";
import type { BotConversation } from "./botChatApi";
import { BotsNoReply, type AccessOffer, type BotActivity, type BotMessage, type BotStep, type MainEvent, type SendOptions } from "./botsApi";
import { chatFailure, historyFailure } from "./chatFailure";
import { turnMessageId, withRecent, type ConversationCopy } from "./conversationCopy";
import { measureReply } from "./replyTiming";
import type { ReadArea } from "./trustbotReadAreas";
import type { AppReply, ChatLine, MainChatState, MainTurn } from "./useMainChat";
import { accessOfferKey } from "./webHost";

/** The read area behind each step that reads the owner's data. */
const STEP_AREAS: Partial<Record<BotStep, ReadArea>> = { meetings: "meetings", feed: "feed_chats", chats: "feed_chats", telegram: "telegram" };

const withoutAreas = (line: ChatLine, keep: (area: ReadArea) => boolean = () => false): ChatLine => {
  const areas = line.areas?.filter(keep) ?? [];
  const { areas: _, ...rest } = line;
  return areas.length ? { ...rest, areas } : rest;
};

const withoutOffers = (line: ChatLine, keep: (offer: AccessOffer) => boolean = () => false): ChatLine => {
  const offers = line.offers?.filter(keep) ?? [];
  const { offers: _, ...rest } = line;
  return offers.length ? { ...rest, offers } : rest;
};

/** What a line the app sent for this decision carries. */
const appMark = (reply: AppReply | undefined, continuation?: true) => reply
  ? { app: reply.decision, ...(reply.secret ? { secret: reply.secret } : {}), ...(reply.names ? { names: reply.names } : {}) }
  : continuation ? { app: "access_granted" as const } : {};

/** How the view reaches one bot. */
export interface BotChatSource {
  list(signal?: AbortSignal): Promise<BotMessage[]>;
  /**
   * May release the recent conversation once both its messages and all archive keys are fixed.
   * `onRecent` shows the recent conversation while the archive is still opening; `onSnapshot` marks the point
   * where the archive's keys are fixed, so a new send can no longer appear partway through the read.
   */
  listConversation?(signal?: AbortSignal, onSnapshot?: (recent: BotConversation) => void, onRecent?: (recent: BotConversation) => void): Promise<BotConversation>;
  send(text: string, onEvent: (event: MainEvent) => void, signal?: AbortSignal, options?: SendOptions): Promise<void>;
  /** Runs before each send, ahead of the earlier messages (the history permission, for instance). */
  prepare?(): Promise<void>;
  /** This device's sealed copy of the conversation, shown until the first read answers. Absent: none is kept. */
  copy?: ConversationCopy;
  /** Called when an app-originated reply got 409 no_reply (already delivered elsewhere). */
  onNoReply?(): void;
}

export interface BotTurn extends MainTurn {
  startedAt: number;
  phase: "access" | "history" | "sending" | "starting" | "working";
}

export interface BotChatState extends MainChatState {
  turn: BotTurn | null;
  /** A reply arrived while another bot was on screen. */
  unseen: boolean;
  /** Unsent messages live only in this account's mounted chat, never in the archive. */
  followUps: readonly { id: number; text: string }[];
}

/** An activity line, and where it sits among the messages. */
export interface ActivityItem extends BotActivity {
  /** The id of the message line it follows; null: before the first. */
  after: string | null;
  /** Came during the turn in flight: it shows after that turn's message, and is placed when the turn ends. */
  inTurn: boolean;
}

export interface BotChats {
  get(key: string): BotChatState;
  subscribe(listener: () => void): () => void;
  /** Loads the earlier messages once; later calls wait for that load. */
  ensureHistory(key: string): Promise<void>;
  /** Loads the earlier messages again, unless a turn is in flight (its reply is not in them yet). */
  loadHistory(key: string): Promise<void>;
  send(key: string, text: string): Promise<void>;
  /** Sign-in can restore text but never authorizes sending it. */
  restoreUnsent(key: string, draft: string, paused: string[]): void;
  cancelFollowUp(key: string, id: number): void;
  sendNext(key: string): void;
  /** Tells a bot what the owner decided on a request/proposal card; queued behind an in-flight turn. */
  sendAppReply(key: string, reply: AppReply): void;
  /** Clears a bot's conversation in view after "Start a new chat". */
  clear(key: string): void;
  /** Dismisses one contextual access card under `lineId` for this page session. */
  notNow(key: string, lineId: string, area: ReadArea): void;
  /** Dismisses one inline access offer card under `lineId` for this page session. */
  dismissOffer(key: string, lineId: string, offerKey: string): void;
  /** Continues once after the owner grants access from an inline card under `lineId`. */
  askAgain(key: string, lineId: string): void;
  /** Sends a failed turn's message again. */
  retry(key: string): void;
  /** The bot on screen, or null; its `unseen` clears. */
  view(key: string | null): void;
  draft(key: string): string;
  setDraft(key: string, text: string): void;
  /** The bot's activity lines, as a stable list: it changes only when a line comes or the history is read again. */
  activity(key: string): readonly ActivityItem[];
  /** Stops every turn and load; nothing changes after it. */
  dispose(): void;
}

interface Entry {
  awaitingResume?: boolean;
  state: BotChatState;
  history: Promise<void> | null;
  /** Resolves when this history read cannot include the next user message. */
  snapshot?: Promise<void>;
  turn: AbortController | null;
  draft: string;
  activity: ActivityItem[];
  appReplies: AppReply[];
  cleared: number;
  /** The conversation as last loaded, with the turns finished since: what this device's copy holds. */
  kept?: BotConversation;
  /** Turns finished here that no load has brought yet: the owner's message, then the bot's. */
  finished: [BotMessage, BotMessage][];
}

interface TurnOptions {
  retry?: boolean;
  appReply?: AppReply;
  continuation?: true;
  followUp?: boolean;
}

// The server sends done before it finishes housekeeping. Only a first-event busy
// is an explicit refusal before it accepted the prompt. Never replay a partial
// stream or an ambiguous network failure.
const BUSY_DELAYS_MS = [150, 450, 900];

const EMPTY: BotChatState = { lines: [], history: "idle", turn: null, unseen: false, followUps: [] };
const NO_ACTIVITY: ActivityItem[] = [];

/**
 * The activity lines of a loaded conversation, each placed after the last message sent at or before it. A message with
 * no usable time is not a place; a record with none before it comes first. The same record twice is one line.
 */
export function anchorActivity(messages: readonly BotMessage[], records: readonly BotActivity[]): ActivityItem[] {
  const stamps = messages.map((message) => Date.parse(message.at));
  const seen = new Set<string>();
  return records
    .filter((record) => !seen.has(record.id) && seen.add(record.id))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .map((record) => {
      const time = Date.parse(record.at);
      let after: string | null = null;
      let latest = -Infinity;
      messages.forEach((message, index) => {
        const stamp = stamps[index]!;
        if (Number.isFinite(stamp) && stamp <= time && stamp >= latest) {
          latest = stamp;
          after = message.id;
        }
      });
      return { ...record, after, inTurn: false };
    });
}

export function createBotChats(sourceFor: (key: string) => BotChatSource): BotChats {
  const entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  const lifetime = new AbortController();
  let viewing: string | null = null;
  let localId = 0;

  const entry = (key: string): Entry => {
    let found = entries.get(key);
    if (!found) {
      found = { state: EMPTY, history: null, turn: null, draft: "", activity: NO_ACTIVITY, appReplies: [], cleared: 0, finished: [] };
      entries.set(key, found);
    }
    return found;
  };
  const update = (key: string, change: (state: BotChatState) => BotChatState) => {
    if (lifetime.signal.aborted) return;
    const target = entry(key);
    const next = change(target.state);
    if (next === target.state) return;
    target.state = next;
    for (const listener of listeners) listener();
  };
  const setTurn = (key: string, change: (turn: BotTurn) => BotTurn) =>
    update(key, (state) => (state.turn ? { ...state, turn: change(state.turn) } : state));
  const setActivity = (key: string, next: ActivityItem[]) => {
    if (lifetime.signal.aborted) return;
    entry(key).activity = next;
    for (const listener of listeners) listener();
  };
  /** The lines of the turn that just ended (or failed and was sent on) belong after its message. */
  const settleActivity = (key: string, userId: string) => {
    const known = entry(key).activity;
    if (known.some((item) => item.inTurn)) setActivity(key, known.map((item) => (item.inTurn ? { ...item, after: userId, inTurn: false } : item)));
  };

  const loadHistory = (key: string, prepared?: BotChatSource): Promise<void> => {
    const target = entry(key);
    if (target.history && target.state.history === "loading") return target.history;
    const signal = lifetime.signal;
    const generation = target.cleared;
    let release!: () => void;
    target.snapshot = new Promise<void>((resolve) => { release = resolve; });
    const run = (async () => {
      update(key, (state) => ({ ...state, history: "loading" }));
      try {
        const source = prepared ?? sourceFor(key);
        const install = ({ messages, activity }: BotConversation, history: "loading" | "loaded") => {
          if (signal.aborted || generation !== target.cleared) return;
          const listed = messages.map(({ id, role, text, origin, decision, secret, unreadableHistory }): ChatLine => ({
            id, role, text,
            ...(unreadableHistory ? { unreadableHistory } : {}),
            ...(origin === "app" ? { app: decision ?? (isDeclinedReply(text) ? "declined" as const : "answered" as const), ...(secret ? { secret } : {}) } : {}),
          }));
          const ids = new Set(listed.map((line) => line.id));
          const pending: ChatLine[] = [];
          const state = target.state;
          for (let i = 0; i < state.lines.length; i++) {
            const line = state.lines[i]!;
            if (!line.id.startsWith("local-")) continue;
            const reply = state.lines[i + 1]?.role === "bot" ? state.lines[++i] : undefined;
            if (reply && ids.has(reply.id)) continue;
            pending.push(line);
            if (reply) pending.push(reply);
          }
          // A live tool event may already belong to a completed local turn by the time the archive opens.
          const anchored = anchorActivity(messages, activity);
          const seen = new Set(anchored.map((item) => item.id));
          const pendingIds = new Set(pending.map((line) => line.id));
          const live = target.activity.filter((item) =>
            (item.inTurn || (item.after && pendingIds.has(item.after))) && !seen.has(item.id));
          target.activity = [...anchored, ...live];
          update(key, (current) => ({ ...current, history, lines: [...listed, ...pending] }));
        };
        // Shown only: a send still waits for the snapshot of the service's own copy.
        let copied: BotConversation | null = null;
        let answered = false;
        if (source.copy && !target.kept) {
          void source.copy.read().then((copy) => {
            if (!copy || answered || generation !== target.cleared) return;
            copied = copy;
            install(copy, "loading");
          }, () => {});
        }
        const showRecent = (recent: BotConversation) => {
          if (!recent.messages.length && !recent.activity.length) return;
          answered = true;
          install(copied && recent.messages.length ? withRecent(copied, recent) : recent, "loading");
        };
        const result = source.listConversation
          ? await source.listConversation(signal, (recent) => {
              showRecent(recent);
              release();
            }, showRecent)
          : { messages: await source.list(signal), activity: [] };
        answered = true;
        install(result, "loaded");
        if (signal.aborted || generation !== target.cleared) return;
        // A turn that finished during the read may not be in it.
        const ids = new Set(result.messages.map((message) => message.id));
        target.finished = target.finished.filter(([, reply]) => !ids.has(reply.id));
        target.kept = { ...result, messages: [...result.messages, ...target.finished.flat()] };
        source.copy?.write(target.kept);
      } catch (cause) {
        if (signal.aborted) return;
        const history = historyFailure(cause);
        update(key, (state) => (generation !== target.cleared ? state : { ...state, history }));
      } finally {
        release();
      }
    })();
    target.history = run;
    return run;
  };
  const ensureHistory = (key: string) => entry(key).history ?? loadHistory(key);

  const sendNext = (key: string) => {
    const target = entry(key);
    const next = target.state.followUps[0];
    if (next && !target.turn) {
      target.awaitingResume = false;
      void run(key, next.text, { followUp: true });
    }
  };

  const run = async (key: string, text: string, { retry, appReply, continuation, followUp }: TurnOptions = {}) => {
    const target = entry(key);
    if (target.turn || lifetime.signal.aborted) return;
    let started = appReply || continuation ? undefined : performance.now();
    const controller = new AbortController();
    target.turn = controller;
    const stop = () => controller.abort();
    lifetime.signal.addEventListener("abort", stop, { once: true });
    const failed = !retry && target.state.turn?.state === "error"
      ? { id: `local-${++localId}`, role: "user" as const, text: target.state.turn.text, ...appMark(target.state.turn.appReply, target.state.turn.continuation) }
      : null;
    update(key, (state) => ({
      ...state,
      followUps: followUp ? state.followUps.slice(1) : state.followUps,
      lines: failed ? [...state.lines, failed] : state.lines,
      turn: { text, reply: "", state: "starting", startedAt: Date.now(), phase: "access", ...(appReply ? { appReply } : {}), ...(continuation ? { continuation: true } : {}) },
    }));
    if (failed) settleActivity(key, failed.id);
    const source = sourceFor(key);
    try {
      await source.prepare?.();
      if (controller.signal.aborted) return;
      const ready = performance.now();
      // Wait for the snapshot, not decryption of every archived record. Sources
      // that cannot signal an earlier snapshot release only when the list settles.
      if (!target.history || target.state.history === "declined" || target.state.history === "signed_out") {
        void loadHistory(key, source);
      }
      if (target.state.history === "loading") setTurn(key, (turn) => ({ ...turn, phase: "history" }));
      await target.snapshot;
      if (controller.signal.aborted) return;
      if (target.state.history === "signed_out") {
        setTurn(key, (turn) => ({ ...turn, state: "error", error: "signed_out" }));
        return;
      }
      setTurn(key, (turn) => ({ ...turn, phase: "sending" }));
      const sent = performance.now();
      let reply = "";
      const areas: ReadArea[] = [];
      const sendOptions = appReply ? { appReply: { requestId: appReply.requestId } } : continuation ? { continuation: true as const } : undefined;
      const onEvent = (event: MainEvent) => {
        if (controller.signal.aborted || target.turn !== controller) return;
        if (event.type === "status") setTurn(key, (turn) => ({ ...turn, state: event.state, phase: event.state }));
        else if (event.type === "delta") {
          if (started !== undefined && /\S/.test(event.text)) {
            measureReply(started, ready, sent);
            started = undefined;
          }
          reply += event.text;
          setTurn(key, (turn) => ({ ...turn, state: "working", phase: "working", reply, step: { step: "writing" } }));
        } else if (event.type === "step") {
          const area = STEP_AREAS[event.step];
          if (area && !areas.includes(area)) areas.push(area);
          setTurn(key, (turn) => ({ ...turn, step: { step: event.step, ...(event.host ? { host: event.host } : {}) } }));
        } else if (event.type === "activity") {
          const known = entry(key).activity;
          if (!known.some((item) => item.id === event.activity.id)) setActivity(key, [...known, { ...event.activity, after: null, inTurn: true }]);
        } else if (event.type === "done") {
          const userId = `local-${++localId}`;
          const offers = event.offers?.length ? [...event.offers] : undefined;
          update(key, (state) => ({
            ...state,
            lines: state.lines.some((line) => line.id === event.messageId)
              ? state.lines
              : [
                ...state.lines,
                { id: userId, role: "user", text, ...appMark(appReply, continuation) },
                { id: event.messageId, role: "bot", text: reply, ...(areas.length ? { areas: [...areas] } : {}), ...(offers ? { offers } : {}) },
              ],
            turn: null,
            unseen: state.unseen || viewing !== key,
          }));
          settleActivity(key, userId);
          const at = new Date().toISOString();
          const turn: [BotMessage, BotMessage] = [
            {
              id: turnMessageId(event.messageId), role: "user", text, at,
              ...(appReply ? { origin: "app" as const, decision: appReply.decision, ...(appReply.secret ? { secret: appReply.secret } : {}) }
                : continuation ? { origin: "app" as const, decision: "access_granted" as const } : {}),
            },
            { id: event.messageId, role: "bot", text: reply, at },
          ];
          target.finished.push(turn);
          if (target.kept) {
            target.kept = { ...target.kept, messages: [...target.kept.messages, ...turn] };
            source.copy?.write(target.kept);
          }
        } else setTurn(key, (turn) => ({ ...turn, state: "error", error: event.code }));
      };
      for (let attempt = 0; ; attempt++) {
        const delay = followUp ? BUSY_DELAYS_MS[attempt] : undefined;
        let received = false;
        let refused = false;
        await source.send(text, (event) => {
          if (!received && delay !== undefined && event.type === "error" && event.code === "busy") refused = true;
          else onEvent(event);
          received = true;
        }, controller.signal, sendOptions);
        if (!refused) break;
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
        if (controller.signal.aborted) return;
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof BotsNoReply) {
        update(key, (state) => ({ ...state, turn: null }));
        source.onNoReply?.();
      } else {
        setTurn(key, (turn) => ({ ...turn, state: "error", error: chatFailure(cause) }));
      }
    } finally {
      lifetime.signal.removeEventListener("abort", stop);
      if (target.turn === controller) target.turn = null;
      if (!controller.signal.aborted) {
        // A decision may unblock the bot. Keep its existing priority and request ID.
        const decision = target.appReplies.shift();
        if (decision) void run(key, "", { appReply: decision });
        else if (!target.state.turn && !target.awaitingResume) sendNext(key);
      }
    }
  };

  return {
    get: (key) => entries.get(key)?.state ?? EMPTY,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ensureHistory,
    loadHistory: (key) => (entry(key).turn ? ensureHistory(key) : loadHistory(key)),
    async send(key, text) {
      const target = entry(key);
      if (!target.turn && !target.state.followUps.length && target.state.turn?.error !== "signed_out") return run(key, text);
      update(key, (state) => ({ ...state, followUps: [...state.followUps, { id: ++localId, text }] }));
    },
    restoreUnsent(key, draft, paused) {
      const target = entry(key);
      if (target.turn || target.draft || target.state.followUps.length) return;
      target.draft = draft;
      target.awaitingResume = paused.length > 0;
      update(key, state => ({ ...state, followUps: paused.map(text => ({ id: ++localId, text })) }));
    },
    cancelFollowUp(key, id) {
      update(key, (state) => ({ ...state, followUps: state.followUps.filter((item) => item.id !== id) }));
      if (!entry(key).state.followUps.length) entry(key).awaitingResume = false;
    },
    sendNext,
    sendAppReply(key, reply) {
      const target = entry(key);
      if (target.turn) target.appReplies.push(reply);
      else void run(key, "", { appReply: reply });
    },
    clear(key) {
      const target = entry(key);
      target.cleared += 1;
      target.turn?.abort();
      target.turn = null;
      target.appReplies = [];
      target.awaitingResume = false;
      target.history = Promise.resolve();
      target.snapshot = undefined;
      target.finished = [];
      target.kept = { messages: [], activity: [] };
      sourceFor(key).copy?.write(target.kept);
      update(key, (state) => ({ ...state, lines: [], turn: null, history: "loaded", followUps: [] }));
      setActivity(key, NO_ACTIVITY);
    },
    notNow(key, lineId, area) {
      update(key, (state) => state.lines.some((line) => line.id === lineId && line.areas?.includes(area))
        ? { ...state, lines: state.lines.map((line) => (line.id === lineId ? withoutAreas(line, (other) => other !== area) : line)) }
        : state);
    },
    dismissOffer(key, lineId, offerKey) {
      update(key, (state) => state.lines.some((line) => line.id === lineId && line.offers?.some((offer) => accessOfferKey(offer) === offerKey))
        ? { ...state, lines: state.lines.map((line) => (line.id === lineId ? withoutOffers(line, (offer) => accessOfferKey(offer) !== offerKey) : line)) }
        : state);
    },
    askAgain(key, lineId) {
      const target = entry(key);
      const { lines, turn } = target.state;
      const line = lines.at(-1);
      if (lifetime.signal.aborted || target.turn || turn || line?.id !== lineId || line.role !== "bot" || (!line.areas?.length && !line.offers?.length)) return;
      update(key, (state) => ({ ...state, lines: state.lines.map((other) => (other.id === lineId ? withoutOffers(withoutAreas(other)) : other)) }));
      void run(key, "", { continuation: true });
    },
    activity: (key) => entries.get(key)?.activity ?? NO_ACTIVITY,
    retry(key) {
      const turn = entries.get(key)?.state.turn;
      if (turn?.state === "error") void run(key, turn.text, { retry: true, appReply: turn.appReply, continuation: turn.continuation });
    },
    view(key) {
      viewing = key;
      if (key !== null) update(key, (state) => (state.unseen ? { ...state, unseen: false } : state));
    },
    draft: (key) => entries.get(key)?.draft ?? "",
    setDraft(key, text) {
      if (entry(key).draft === text) return;
      entry(key).draft = text;
      for (const listener of listeners) listener();
    },
    dispose() {
      lifetime.abort();
      entries.clear();
      listeners.clear();
    },
  };
}

/**
 * One set of conversations for as long as the caller is mounted (null for the first render). It is made in an
 * effect, so StrictMode's second mount gets a live one. `sourceFor` is read at call time.
 */
export function useBotChats(sourceFor: (key: string) => BotChatSource): BotChats | null {
  const latest = useRef(sourceFor);
  latest.current = sourceFor;
  const [chats, setChats] = useState<BotChats | null>(null);
  useEffect(() => {
    const created = createBotChats((key) => latest.current(key));
    setChats(created);
    return () => created.dispose();
  }, []);
  return chats;
}

export function useBotChat(chats: BotChats, key: string): BotChatState {
  return useSyncExternalStore(chats.subscribe, () => chats.get(key), () => chats.get(key));
}

export function useBotActivity(chats: BotChats, key: string): readonly ActivityItem[] {
  return useSyncExternalStore(chats.subscribe, () => chats.activity(key), () => chats.activity(key));
}
