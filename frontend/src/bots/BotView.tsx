// The bot view (TC-3325): one bot's conversation, filling the Chat slot. A pill with the bot's avatar and name at the
// top, the messages (yours on the right, the bot's on the left, as Markdown that never becomes HTML), and Main's
// composer at the foot (8,000 characters, Enter sends, the draft kept per bot). Kept from Main's chat: the line for
// private bots, the history expiry notice with Reconnect, and the retry rows.
import { Fragment, lazy, memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode, type RefObject } from "react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { ChevronLeftIcon, ListEndIcon, PanelRightIcon, PlusIcon, XIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { ResponsiveSheet, ResponsiveSheetBody } from "@/components/ui/responsive-sheet";
import { SyncingConversationsIndicator } from "@/components/SyncingConversationsIndicator";
import { cn } from "@/lib/utils";
import { useSizeClass } from "@/lib/sizeClass";
import { BriefMarkdown } from "@/feed/BriefMarkdown";
import { useOriginMoveDeferral } from "@/shell/OriginMoveNotice";
import { AppLine, AskCards, AsksToggle } from "./AskCards";
import { MAX_MESSAGE_LENGTH, SendButton, sendOnEnter } from "./AskBox";
import { BotAvatar } from "./BotAvatar";
import { BotWorkingStatus } from "./BotWorking";
import { BOT_VIEW_STRINGS, BOTS_STRINGS, HISTORY_RECONNECT_LABEL, HOSTED_RUNTIME, RUNTIME_STRINGS, type BotRuntime } from "./botsStrings";
import { CourierSetup } from "./courier/CourierSetup";
import { ChatFailureRow as Failure } from "./ChatFailureRow";
import { LazyEarlierHistoryAction } from "./LazyEarlierHistoryAction";
import type { EarlierHistoryMove } from "./earlierHistory";
import { historyNoticeDeadline, type HistoryNotice } from "./historyNotice";
import { ConnectAppsSection } from "./ConnectAppsSection";
import { InlineAccessOffer } from "./InlineAccessOffer";
import { FeedChatsAccess, FilesAccess, MeetingsAccess, TelegramAccess, type MeetingsAccessApi } from "./MeetingsAccess";
import { NewChat, type NewChatApi } from "./NewChat";
import { activityText, BotPanel } from "./BotPanel";
import { DeleteBotConfirm, EditBotDialog, type BotManagement } from "./BotManage";
import { SecretCards } from "./SecretCard";
import type { ReadArea } from "./trustbotReadAreas";
import type { ReadSettings } from "./trustbotReadGrant";
import type { Asks } from "./useAsks";
import { useBotActivity, useBotChat, type ActivityItem, type BotChats, type BotTurn } from "./useBotChat";
import { isWorking, type ChatLine } from "./useMainChat";
import type { WebAccessApi } from "./WebAccess";
import type { ModelRuntimeApi } from "./ModelRuntimeSettings";
import { accessOfferKey } from "./webHost";
import { workingStepText } from "./workingStep";

const StandingReadsCard = lazy(() => import("./StandingReadsCard"));
const ModelRuntimeSettings = lazy(() => import("./ModelRuntimeSettings"));
const ACCESS = { meetings: MeetingsAccess, feed_chats: FeedChatsAccess, files: FilesAccess, telegram: TelegramAccess } as const;

export interface MainBotControls {
  /** Whether the Chat slot is on screen (avoids duplicate AskCards while Feed is visible). */
  active: boolean;
  asks?: Asks;
  meetings?: MeetingsAccessApi;
  webAccess?: WebAccessApi;
  courier?: boolean;
  newChat?: NewChatApi;
  /** Model & runtime (TC-4558): where TrustBot's model runs. Given only where a runner can switch providers. */
  runtime?: ModelRuntimeApi;
  onNotNow?: (lineId: string, area: ReadArea) => void;
  onDismissOffer?: (lineId: string, offerKey: string) => void;
  onAskAgain?: (lineId: string) => void;
}

/** The bot on screen, as the view needs it. */
export interface ViewBot {
  key: string;
  name: string;
  /** Runs where Main runs today: the view says so under the pill. */
  private: boolean;
  /** Creation preference only. The stored copy also requires active history access. */
  archiveHistory?: true;
  /** Where a private bot's model runs (TC-4558). Absent: TinyCloud's hosted confidential model. */
  runtime?: BotRuntime;
  face: ComponentProps<typeof BotAvatar>["bot"];
}

const STARTER_CHIPS = [
  { label: "Evening Feed", prompt: "Summarize my Evening Feed" },
  { label: "Meetings", prompt: "Prep notes for my next meetings" },
  { label: "Search web", prompt: "Search web for " },
] as const;

function shortRuntimeLabel(runtime: BotRuntime): string {
  if (runtime.regime === "local") return "Local";
  if (runtime.regime === "byo-cloud") return runtime.provider ?? "API key";
  return "Confidential";
}

/** What the bot did on its computer: a small centred pill between the messages. */
function ActivityLine({ item }: { item: ActivityItem }) {
  return (
    <p
      data-bot-activity={item.id}
      className="self-center rounded-full border border-border/60 bg-chrome px-3 py-1 text-center text-meta text-muted-foreground"
    >
      {activityText(item)}
    </p>
  );
}

// Keep the text column fixed as the one visible face passes to the next turn.
// The working mark lives in this same space, including while text streams.
const replySize = 64;
const replyMark = "absolute left-0 -top-3 origin-left scale-[0.625] sm:scale-100";

function Line({ role, text, face, progress }: Pick<ChatLine, "role" | "text"> & { face?: ViewBot["face"]; progress?: ReactNode }) {
  return role === "user" ? (
    <p className="max-w-[80%] self-end whitespace-pre-wrap break-words rounded-[18px] rounded-br-[4px] bg-surface-2 px-4 py-2.5 text-body text-foreground">
      {text}
    </p>
  ) : (
    <div className="relative min-w-0 pl-12 sm:pl-[76px]">
      {face && !progress ? <BotAvatar bot={face} size={replySize} motion="off" decorative className={replyMark} /> : null}
      {text && <div data-bot-reply=""><BriefMarkdown markdown={text} /></div>}
      {progress && <div className={text ? "mt-3" : undefined}>{progress}</div>}
    </div>
  );
}

// The store keeps lines and activity stable during text deltas. Only the live turn
// needs to render then, even when the conversation has hundreds of past replies.
const CompletedMessages = memo(function CompletedMessages({ lines, activity, name, face }: {
  lines: readonly ChatLine[];
  activity: readonly ActivityItem[];
  name: string;
  face?: ViewBot["face"];
}) {
  let latestReply: ChatLine | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (line.role === "bot" && !line.app && !line.unreadableHistory && line.text) {
      latestReply = line;
      break;
    }
  }
  const after = new Map<string | null, ActivityItem[]>();
  for (const item of activity) {
    if (item.inTurn) continue;
    const group = after.get(item.after);
    if (group) group.push(item);
    else after.set(item.after, [item]);
  }
  const activityAfter = (id: string | null) => after.get(id)?.map((item) => <ActivityLine key={item.id} item={item} />);
  return (
    <>
      {activityAfter(null)}
      {lines.map((line) => (
        <Fragment key={line.id}>
          {line.unreadableHistory
            ? <p className="text-callout text-muted-foreground">{BOT_VIEW_STRINGS.historyUnreadable(name)}</p>
            : line.app
              ? <AppLine decision={line.app} names={line.names} secretCall={line.secretCall} live={line.id.startsWith("local-")} secret={line.secret} />
              : <Line role={line.role} text={line.text} face={line === latestReply ? face : undefined} />}
          {activityAfter(line.id)}
        </Fragment>
      ))}
    </>
  );
});

// Only this row ticks during a wait. The label follows actual handoff and
// service events, never a timer guessing what the agent is doing.
function TurnProgress({ bot, turn, awaitingOwner }: { bot: ViewBot; turn: BotTurn; awaitingOwner: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.floor((now - turn.startedAt) / 1000);
  const phase = turn.phase;
  const label = awaitingOwner || turn.step || phase === "working"
    ? workingStepText(turn.step, awaitingOwner)
    : phase === "access" ? "Checking access…"
    : phase === "history" ? "Opening your chat…"
    : phase === "starting" ? `Waking ${bot.name}…`
    : "Sending…";
  const idle = !awaitingOwner && !turn.reply && (!turn.step || turn.step.step === "thinking");
  const hosted = bot.private && (bot.runtime ?? HOSTED_RUNTIME).regime === "tee";
  const detail = seconds < 4 || !idle ? null
    : phase === "starting" ? "Starting your agent and reopening the session can take a moment."
    : phase === "working" && hosted ? "TinyCloud verifies the model’s response before showing it."
    : phase === "history" ? "Loading recent messages and checking for earlier ones."
    : phase === "access" ? "Checking this session’s permission to use chat history."
    : null;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <BotWorkingStatus bot={bot.face} step={label} size={replySize} markClassName={replyMark} />
        {seconds >= 3 && <span aria-hidden className="shrink-0 text-meta tabular-nums text-muted-foreground">{seconds}s</span>}
      </div>
      {detail && <p className="text-sm text-muted-foreground">{detail}</p>}
    </div>
  );
}

function ExpiryNotice({ bot, notice, acknowledge, onReconnect }: {
  bot: ViewBot;
  notice: HistoryNotice;
  acknowledge: (notice: HistoryNotice, renderedAt: number) => Promise<HistoryNotice>;
  onReconnect: () => void;
}) {
  const [renderedAt] = useState(Date.now);
  const [acknowledged, setAcknowledged] = useState<HistoryNotice | null>(null);
  const deleteAt = historyNoticeDeadline(acknowledged ?? notice, renderedAt);
  const template = BOT_VIEW_STRINGS.historyExpiryNotice(bot.name);
  const text = template.replace("{expiryDate}", new Date(notice.expiresAt).toLocaleDateString(undefined, { dateStyle: "medium" }))
    .replace("{deletionDate}", new Date(deleteAt).toLocaleDateString(undefined, { dateStyle: "medium" }));
  useEffect(() => {
    if (notice.deliveredAt === undefined) void acknowledge(notice, renderedAt).then(setAcknowledged).catch(() => {});
  }, [acknowledge, notice, renderedAt]);
  return (
    <div className="flex flex-col items-start gap-3" data-history-expiry-notice="">
      <p className="max-w-[40rem] whitespace-pre-wrap break-words text-body">{text}</p>
      <Button type="button" variant="outline" onClick={onReconnect}>{HISTORY_RECONNECT_LABEL}</Button>
    </div>
  );
}

/** Main's composer, with the draft held by the conversations so it outlasts a switch to another bot. */
function Composer({
  bot,
  chats,
  queueing,
  onSend,
  onOpenApps,
  prefill,
  inputRef,
}: {
  bot: ViewBot;
  chats: BotChats;
  queueing: boolean;
  onSend: (text: string) => void;
  onOpenApps?: () => void;
  prefill?: { text: string; seq: number } | null;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
}) {
  const draft = useSyncExternalStore(chats.subscribe, () => chats.draft(bot.key));
  const setDraft = useCallback((text: string) => {
    chats.setDraft(bot.key, text);
  }, [chats, bot.key]);
  useEffect(() => {
    if (!prefill) return;
    setDraft(prefill.text);
    inputRef?.current?.focus();
  }, [prefill, setDraft, inputRef]);
  // Typed words live only in this page: a held tinycloud.chat page does not move under them (originMove.ts).
  useOriginMoveDeferral(draft.trim() !== "");
  const ready = draft.trim().length > 0;
  const send = () => {
    if (!ready) return;
    onSend(draft.trim());
    setDraft("");
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
      className={cn(
        "mx-auto flex w-full max-w-2xl items-end gap-2 rounded-3xl border border-border bg-card py-1.5 pr-1.5 shadow-xs focus-within:ring-2 focus-within:ring-ring",
        onOpenApps ? "pl-2" : "pl-5",
      )}
    >
      {onOpenApps ? (
        <button
          type="button"
          onClick={onOpenApps}
          aria-label="Agent access"
          title="Agent access"
          className="tap-transparent flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:size-9"
        >
          <PlusIcon aria-hidden className="size-4" />
        </button>
      ) : null}
      <label className="relative min-w-0 flex-1 self-center">
        <span className="sr-only">{BOT_VIEW_STRINGS.messageBot(bot.name)}</span>
        <textarea
          ref={inputRef}
          data-chat-composer=""
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => sendOnEnter(event, send)}
          placeholder={queueing ? "Add a follow-up…" : BOT_VIEW_STRINGS.messageBot(bot.name)}
          maxLength={MAX_MESSAGE_LENGTH}
          rows={1}
          className="block max-h-40 min-h-11 w-full resize-none bg-transparent py-2.5 text-body text-foreground [field-sizing:content] placeholder:text-muted-foreground focus:outline-none"
        />
      </label>
      <SendButton label={queueing ? `Queue follow-up for ${bot.name}` : BOT_VIEW_STRINGS.sendToBot(bot.name)} disabled={!ready} />
    </form>
  );
}

export interface BotViewProps {
  bot: ViewBot;
  tcw?: TinyCloudWeb;
  chats: BotChats;
  unlocking?: boolean;
  /** Whether the Chat slot is visible on screen; defaults to true for standalone renders. */
  active?: boolean;
  /** This bot's history expiry notice, when its permission to save history has expired. */
  notice?: HistoryNotice | null;
  acknowledgeNotice: (notice: HistoryNotice, renderedAt: number) => Promise<HistoryNotice>;
  onReconnect?: () => void;
  /** Above the conversation: the other bots, on a phone. */
  strip?: ReactNode;
  /** On a phone with multiple bots: switches to the Bot Hub view. */
  onOpenHub?: () => void;
  /** Incremented by parent to open the Inspector panel (e.g. from Hub's Agent access button). */
  openPanelSignal?: number;
  /** Edit and Delete bot in the panel. Absent: the panel offers neither (the roster is not loaded). */
  manage?: BotManagement;
  /** When given, earlier history is held back and the view offers to move it (TC-4225). */
  earlierHistory?: EarlierHistoryMove;
  /** Main (TrustBot) access, settings, questions/proposals and New chat controls. */
  main?: MainBotControls;
  siblingSettings?: ReactNode;
}

export function BotView({ bot, tcw, chats, active = true, unlocking = false, notice, acknowledgeNotice, onReconnect, strip, onOpenHub, openPanelSignal, manage, earlierHistory, main, siblingSettings }: BotViewProps) {
  const { lines, history, turn, followUps } = useBotChat(chats, bot.key);
  useOriginMoveDeferral(followUps.length > 0);
  const activity = useBotActivity(chats, bot.key);
  const working = isWorking(turn);
  const showProgress = working && !unlocking;
  const errors = BOT_VIEW_STRINGS.errors;
  const titleId = useId();
  const composerInput = useRef<HTMLTextAreaElement>(null);

  const [readSettings, setReadSettings] = useState<ReadSettings | null>(null);
  const [revision, setRevision] = useState({ settings: 0, cards: 0 });
  const [webRevision, setWebRevision] = useState(0);
  const changedInSettings = useCallback((stored: ReadSettings) => {
    setReadSettings(stored);
    setRevision((current) => ({ ...current, cards: current.cards + 1 }));
  }, []);

  const meetingsApi = main?.meetings;
  useEffect(() => {
    if (!meetingsApi) { setReadSettings(null); return; }
    let alive = true;
    void meetingsApi.readSettings().then((stored) => {
      if (alive) setReadSettings(stored);
    }, () => {});
    return () => { alive = false; };
  }, [meetingsApi]);

  const last = lines.at(-1);
  const offers = main?.active && !turn && last?.role === "bot" ? (last.offers ?? []) : [];
  const cards = main?.active && meetingsApi && readSettings && !turn && last?.role === "bot" && offers.length === 0
    ? (last.areas ?? []).filter((area) => readSettings.areas[area] === "off" || readSettings.areas[area] === "ended")
    : [];
  const awaitingOwner = !!main?.asks && (
    main.asks.pending.some((request) => request.state === "pending")
    || main.asks.secrets.some((secret) => secret.state === "pending")
  );

  useEffect(() => {
    if (!active) {
      chats.view(null);
      return;
    }
    chats.view(bot.key);
    void chats.ensureHistory(bot.key);
    return () => chats.view(null);
  }, [active, chats, bot.key]);

  // Remember where the reader was before the keyboard shrinks the transcript.
  // Scrolling the end marker into view can also pan the page on iOS.
  const transcript = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const pinLatest = useCallback(() => {
    const el = transcript.current;
    if (active && followLatest.current && el?.clientHeight) el.scrollTop = el.scrollHeight - el.clientHeight;
  }, [active]);
  useLayoutEffect(() => {
    followLatest.current = true;
  }, [chats, bot.key]);
  useLayoutEffect(pinLatest, [pinLatest, chats, bot.key, lines.length, activity.length, turn?.text, turn?.reply, turn?.state, main?.asks?.pending.length, main?.asks?.secrets.length]);
  useLayoutEffect(() => {
    if (!active || !transcript.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(pinLatest);
    observer.observe(transcript.current);
    return () => observer.disconnect();
  }, [active, pinLatest]);

  // From 1024 px the panel is a column beside the conversation; below that, a sheet.
  const column = useSizeClass().size === "expanded";
  const [panelOpen, setPanelOpen] = useState(() => Boolean(openPanelSignal));
  const panelId = useId();
  const [prefill, setPrefill] = useState<{ text: string; seq: number } | null>(null);
  const lastPanelSignal = useRef(openPanelSignal ?? 0);
  useEffect(() => {
    if (openPanelSignal && openPanelSignal !== lastPanelSignal.current) {
      lastPanelSignal.current = openPanelSignal;
      setPanelOpen(true);
    }
  }, [openPanelSignal]);

  // The panel's sheet closes before a dialog opens, so the two never stack.
  const [dialog, setDialog] = useState<"edit" | "delete" | null>(null);
  const ask = (next: "edit" | "delete") => {
    if (!column) setPanelOpen(false);
    setDialog(next);
  };
  const settings = main && (main.webAccess || main.meetings || main.courier || main.asks || main.newChat || main.runtime) ? (
    <>
      {main.meetings || main.webAccess ? (
        <ConnectAppsSection
          meetings={main.meetings}
          webAccess={main.webAccess}
          readSettings={readSettings}
          revision={revision.settings}
          webRevision={webRevision}
          onReadSettings={setReadSettings}
          onReadChanged={changedInSettings}
          onWebChanged={() => main.asks?.noteWeb(true)}
        />
      ) : null}
      {readSettings?.standingAvailable && main.meetings?.stopStandingArea ? (
        <Suspense fallback={null}><StandingReadsCard settings={readSettings} revoke={main.meetings.revokeReadGrant} /></Suspense>
      ) : null}
      {main.runtime ? <Suspense fallback={null}><ModelRuntimeSettings api={main.runtime} /></Suspense> : null}
      {main.courier ? <CourierSetup /> : null}
      {main.asks ? <AsksToggle asks={main.asks} /> : null}
      {main.newChat ? <NewChat api={main.newChat} /> : null}
    </>
  ) : siblingSettings;
  const panel = panelOpen ? (
    <BotPanel
      bot={bot}
      tcw={active && bot.key === "main" && bot.private ? tcw : undefined}
      feedAccess={readSettings?.areas.feed_chats}
      activity={activity}
      awake={working}
      onClose={column ? () => setPanelOpen(false) : undefined}
      onEdit={manage ? () => ask("edit") : undefined}
      onDelete={manage?.remove ? () => ask("delete") : undefined}
      settings={settings}
    />
  ) : null;
  const emptyThread = lines.length === 0 && !turn && history !== "failed" && history !== "signed_out" && history !== "declined" && !notice;
  const waking = emptyThread && history === "loading";
  const heroEmpty = emptyThread && !waking;

  return (
    <>
      <div className="relative flex h-full min-h-0 overflow-hidden">
        <section data-bot-view={bot.key} aria-labelledby={titleId} className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background">
          {strip}
          <header className="grid h-14 shrink-0 grid-cols-[1fr_auto_1fr] items-center border-b border-border/60 bg-background/95 px-3 backdrop-blur sm:px-5">
            <div className="flex items-center gap-1">
              {onOpenHub ? (
                <button
                  type="button"
                  onClick={onOpenHub}
                  aria-label="All bots"
                  className="tap-transparent flex size-11 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:size-9"
                >
                  <ChevronLeftIcon aria-hidden className="size-5" />
                </button>
              ) : null}
            </div>
            <div className="flex min-w-0 justify-center">
              <div className="inline-flex max-w-full items-center gap-2 rounded-full border border-border bg-chrome/90 py-0.5 pl-1.5 pr-3 shadow-xs">
                <h1 id={titleId} className="min-w-0 max-w-full">
                  <button
                    type="button"
                    aria-expanded={panelOpen}
                    aria-controls={panelId}
                    onClick={() => setPanelOpen((open) => !open)}
                    className="tap-transparent flex min-h-11 max-w-full items-center gap-2 rounded-full text-callout font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-8"
                  >
                    <BotAvatar bot={bot.face} size={28} decorative />
                    <span className="truncate">{bot.name}</span>
                  </button>
                </h1>
                <span
                  aria-hidden
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    working || waking ? "bg-amber-500 motion-safe:animate-pulse" : "bg-emerald-500",
                  )}
                />
                {bot.private ? (
                  <span aria-hidden className="hidden truncate text-meta text-muted-foreground sm:inline">
                    · {shortRuntimeLabel(bot.runtime ?? HOSTED_RUNTIME)}
                  </span>
                ) : null}
              </div>
            </div>
            <div className="flex items-center justify-end gap-1.5">
              {bot.key === "main" && main?.courier ? (
                <button
                  type="button"
                  onClick={() => setPanelOpen(true)}
                  className="tap-transparent hidden min-h-9 rounded-full border border-border bg-card px-3 py-1 text-meta font-medium text-foreground transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:inline-flex sm:items-center"
                >
                  Invite
                </button>
              ) : null}
              {settings ? (
                <button
                  type="button"
                  aria-label={bot.key === "main" ? BOTS_STRINGS.mainSettings : `${bot.name} settings`}
                  aria-expanded={panelOpen}
                  aria-controls={panelId}
                  onClick={() => setPanelOpen((open) => !open)}
                  className={cn(
                    "tap-transparent flex size-11 shrink-0 items-center justify-center rounded-xl border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:size-9",
                    panelOpen
                      ? "border-border bg-surface-2 text-foreground"
                      : "border-transparent text-muted-foreground hover:bg-surface-2 hover:text-foreground",
                  )}
                >
                  <PanelRightIcon aria-hidden className="size-4" />
                </button>
              ) : null}
            </div>
          </header>
          <div
            ref={transcript}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4"
            onScroll={({ currentTarget: el }) => {
              if (active && el.clientHeight) followLatest.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 24;
            }}
          >
            <div className="mx-auto flex min-h-full w-full max-w-2xl flex-col gap-5 pb-4 pt-6">
              {bot.private ? (
                <p className="text-center text-meta text-muted-foreground" data-bot-runtime={(bot.runtime ?? HOSTED_RUNTIME).regime}>
                  {RUNTIME_STRINGS.header(bot.runtime ?? HOSTED_RUNTIME)}
                </p>
              ) : null}
              {unlocking ? (
                <div role="status" className="mx-auto max-w-md py-6 text-center">
                  <p className="text-body font-medium">Set up private chat</p>
                  <p className="mt-1 text-callout text-muted-foreground">You’re signed in. Confirm in OpenKey to unlock saved conversations for your current sign-in.</p>
                </div>
              ) : waking ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 py-10 text-center">
                  <div className="-rotate-6">
                    <BotAvatar bot={bot.face} size={88} motion="auto" decorative />
                  </div>
                  <p className="text-callout text-muted-foreground">Loading your conversation…</p>
                </div>
              ) : heroEmpty ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 py-10 text-center">
                  <BotAvatar bot={bot.face} size={112} motion="auto" interactive primary={bot.key === "main"} decorative />
                  <p className="text-title-3 font-medium tracking-tight text-foreground">
                    {bot.key === "main" ? BOTS_STRINGS.ask : BOT_VIEW_STRINGS.messageBot(bot.name)}
                  </p>
                </div>
              ) : null}
              {notice && onReconnect ? (
                <ExpiryNotice
                  key={`${bot.key}:${notice.id}:${notice.deliveredAt ?? notice.renderAttemptAt ?? "initial"}`}
                  bot={bot}
                  notice={notice}
                  acknowledge={acknowledgeNotice}
                  onReconnect={onReconnect}
                />
              ) : null}
              {history === "signed_out" && !working && turn?.error !== "signed_out" ? <Failure text={BOTS_STRINGS.historySignedOut} signedOut onReconnect={onReconnect} /> : null}
              {history === "failed" && !working && turn?.error !== "signed_out" ? <Failure text={BOT_VIEW_STRINGS.historyFailed(bot.name)} onRetry={() => void chats.loadHistory(bot.key)} /> : null}
              {history === "declined" && !turn && !unlocking ? <Failure text={errors.history_declined(bot.name)} onRetry={() => void chats.loadHistory(bot.key)} declined /> : null}
              {earlierHistory ? <LazyEarlierHistoryAction move={earlierHistory} /> : null}
              <CompletedMessages lines={lines} activity={activity} name={bot.name} face={showProgress || turn?.reply ? undefined : bot.face} />
              {last && offers.length > 0 ? offers.map((offer) => {
                const key = accessOfferKey(offer);
                return (
                  <InlineAccessOffer
                    key={`${last.id}:${key}`}
                    offer={offer}
                    meetings={meetingsApi}
                    webAccess={main?.webAccess}
                    onReadChanged={(stored) => {
                      setReadSettings(stored);
                      setRevision((current) => ({ ...current, settings: current.settings + 1 }));
                    }}
                    onWebChanged={() => {
                      setWebRevision((n) => n + 1);
                      main?.asks?.noteWeb(true);
                    }}
                    onGranted={() => main?.onAskAgain?.(last.id)}
                    onDismiss={() => main?.onDismissOffer?.(last.id, key)}
                  />
                );
              }) : null}
              {last && meetingsApi ? cards.map((area) => {
                const Access = ACCESS[area];
                return (
                  <div key={`${last.id}:${area}:${revision.cards}`} className="flex flex-col rounded-2xl border border-border bg-card p-4 empty:hidden" data-bots-access-card={area}>
                    <Access api={meetingsApi} chatList={false} onNotNow={main?.onNotNow ? () => main.onNotNow!(last.id, area) : undefined} onChanged={(stored) => {
                      setReadSettings(stored);
                      setRevision((current) => ({ ...current, settings: current.settings + 1 }));
                      if (stored.areas[area] === "on") main?.onAskAgain?.(last.id);
                    }} />
                  </div>
                );
              }) : null}
              {turn ? (
                <>
                  {turn.appReply
                    ? <AppLine decision={turn.appReply.decision} names={turn.appReply.names} secretCall={turn.appReply.secretCall} live secret={turn.appReply.secret} />
                    : turn.continuation
                      ? <AppLine decision="access_granted" live />
                      : <Line role="user" text={turn.text} />}
                  {activity.filter((item) => item.inTurn).map((item) => <ActivityLine key={item.id} item={item} />)}
                  {turn.reply || showProgress ? (
                    <Line role="bot" text={turn.reply} face={bot.face} progress={showProgress
                      ? <TurnProgress key={turn.startedAt} bot={bot} turn={turn} awaitingOwner={awaitingOwner} />
                      : null} />
                  ) : null}
                  {turn.state === "error" ? <Failure text={errors[turn.error ?? "failed"](bot.name)} onRetry={() => chats.retry(bot.key)} declined={turn.error === "history_declined"} signedOut={turn.error === "signed_out"} onReconnect={onReconnect} /> : null}
                </>
              ) : null}
              {main?.active && main.asks ? <AskCards asks={main.asks} outcomes /> : null}
              {main?.active && main.asks ? <SecretCards asks={main.asks} chat onMessage={() => composerInput.current?.focus()} /> : null}
              {history === "loading" && !waking && !unlocking ? <SyncingConversationsIndicator className="pt-1" /> : null}
              <div data-bots-chat-end="" />
            </div>
          </div>
          {heroEmpty && bot.key === "main" ? (
            <div className="mx-auto flex w-full max-w-2xl flex-wrap justify-center gap-2 px-4 pb-1 pt-2">
              {STARTER_CHIPS.map((chip) => (
                <button
                  key={chip.label}
                  type="button"
                  onClick={() => setPrefill((prev) => ({ text: chip.prompt, seq: (prev?.seq ?? 0) + 1 }))}
                  className="tap-transparent inline-flex min-h-11 items-center rounded-full border border-border/70 bg-chrome px-3.5 text-meta font-medium text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-8"
                >
                  {chip.label}
                </button>
              ))}
            </div>
          ) : null}
          <div className="shrink-0 px-3 pb-[calc(max(0.75rem,env(safe-area-inset-bottom))+var(--tc-prompt-clearance,0px))] pt-2 [html[data-pill]_&]:pb-[var(--tc-bottom-chrome)] [html[data-pill][data-floating-pill]:not([data-keyboard=open])_&]:pb-[calc(var(--tc-bottom-chrome)+0.75rem)] [html[data-keyboard=open]_&]:pb-[calc(0.5rem+var(--tc-prompt-clearance,0px))] [html[data-pill][data-keyboard=open]_&]:pb-[calc(0.5rem+var(--tc-prompt-clearance,0px))]">
            {followUps.length > 0 && (
              <section aria-label="Queued follow-ups" className="mx-auto mb-2 w-full max-w-2xl rounded-2xl border border-border bg-card px-3 py-1.5">
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <ListEndIcon aria-hidden className="size-4 shrink-0" />
                  <span role="status">{working ? "Queued" : "Queue paused"} · {followUps.length}</span>
                  {!working && turn?.error !== "signed_out" && history !== "signed_out" && (
                    <Button type="button" className="ml-auto" size="sm" variant="outline" onClick={() => chats.sendNext(bot.key)}>Send next</Button>
                  )}
                </div>
                <ol className="max-h-28 overflow-y-auto overscroll-contain">
                  {followUps.map((item, index) => (
                    <li key={item.id} className="flex items-center gap-2 text-sm">
                      <span className="min-w-0 flex-1 truncate" title={item.text}>{item.text}</span>
                      <button
                        type="button"
                        aria-label={`Remove queued message ${index + 1}`}
                        onClick={() => chats.cancelFollowUp(bot.key, item.id)}
                        className="flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring fine:size-8"
                      >
                        <XIcon aria-hidden className="size-4" />
                      </button>
                    </li>
                  ))}
                </ol>
              </section>
            )}
            <Composer
              key={bot.key}
              bot={bot}
              chats={chats}
              queueing={working || followUps.length > 0 || turn?.error === "signed_out"}
              onSend={(text) => void chats.send(bot.key, text)}
              onOpenApps={settings ? () => setPanelOpen(true) : undefined}
              prefill={prefill}
              inputRef={composerInput}
            />
          </div>
        </section>
        {column && panel ? (
          <aside id={panelId} aria-label={bot.name} className="w-80 shrink-0 overflow-y-auto overscroll-contain border-l border-border bg-background">
            {panel}
          </aside>
        ) : null}
      </div>
      {!column ? (
        <ResponsiveSheet open={panelOpen} onOpenChange={setPanelOpen} title={bot.name} contentProps={{ "data-bot-panel-sheet": "" }}>
          <ResponsiveSheetBody className="px-0 pb-0 pt-0">
            <div id={panelId}>{panel}</div>
          </ResponsiveSheetBody>
        </ResponsiveSheet>
      ) : null}
      {dialog === "edit" && manage ? <EditBotDialog botKey={bot.key} name={bot.name} manage={manage} onClose={() => setDialog(null)} /> : null}
      {dialog === "delete" && manage?.remove ? <DeleteBotConfirm name={bot.name} remove={manage.remove} onClose={() => setDialog(null)} /> : null}
    </>
  );
}
