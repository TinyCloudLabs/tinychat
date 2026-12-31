// The ask box on Home, for accounts the backend has turned tiny bots on for, and only once Main's chat works: the
// status says the account has bots, and a read of Main's messages comes back (Sam, 11-13: "hide this bar until chat
// is working"). The Feed can reserve the space while this check runs. A failed read is tried again each minute.
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { useInRouterContext, useNavigate } from "react-router-dom";
import { ensureBotHistoryGrant, botHistoryEnabled } from "./historyGrant";
import { ensureBotStateGrant } from "./botStateGrant";
import { BOT_HISTORY_KEY_MAX_MS } from "./botHistoryKey";
import { authorizeBotHistory, botHistoryOwnerPermissions } from "./historyAuthorization";
import { readBotHistory } from "./historyRead";
import { isNativeOpenKeySession } from "@/lib/openkeyNative";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { subscribeStorageScopeRetired } from "@/lib/storageStatus";
import { startVisiblePoll } from "@/lib/visiblePoll";

import { listThreads } from "../lib/threadStore";
import { readHistoryNotice, type HistoryNotice } from "./historyNotice";
import { AskBox, type AskAgentOption } from "./AskBox";
import { BotAvatar, MAIN_BOT } from "./BotAvatar";
import { PersonalRequests } from "@/feed/PersonalRequests";
import { botPath } from "./botPath";
import { botsApi, BotsError, type BotsApi } from "./botsApi";
import { BOTS_STRINGS, botsErrorText } from "./botsStrings";
import { botRosterApi } from "./botChatApi";
import type { BotRosterApi } from "./botRosterApi";
import { useBotsNav } from "./botsNav";
import type { WorkingBot } from "./BotWorking";
import type { RegisteredFeedAgent } from "@/feed/adaptive/operatorStore";
import { useSavedChatView } from "./chatViewSetting";
import { enqueueMainSend, readPendingMainDraft, setPendingMainDraft, useMainBotBridge } from "./mainBotBridge";
import { MainChat } from "./MainChat";
import { isWorking, useMainChat } from "./useMainChat";
import { AskCards } from "./AskCards";
import { ACTION_STRINGS } from "./actionStrings";
import { ASK_STRINGS } from "./askStrings";
import { ensureDefaultTrustBotReads, ensureTrustBotReadGrant, readSettings, revokeReadGrant, setReadArea, setReadAreas, signReadGrant } from "./trustbotReadGrant";
import { readDeniedChatIds, setChatDenied } from "./chatReadAccessApi";
import { listTelegramChats } from "./telegramChatReadAccess";
import { newMainChat } from "./mainNewChat";
import { SecretCards } from "./SecretCard";
import { useAsks, type Asks } from "./useAsks";
import { markBoot } from "@/lib/bootMarks";

const RETRY_MS = 60_000;

type RosterRead = Pick<BotRosterApi, "list">;

/**
 * The main bot's icon as its owner picked it: the Chat slot's list when that is loaded, else one read of the roster.
 * Until either answers, and where neither does, there is none and the chat shows the first icon.
 */
function useMainFace(roster: RosterRead | null): WorkingBot | undefined {
  const listed = useBotsNav()?.bots.find((bot) => bot.key === "main")?.face;
  const [read, setRead] = useState<WorkingBot>();
  useEffect(() => {
    if (!roster) return;
    const controller = new AbortController();
    void roster.list(controller.signal).then(({ bots }) => {
      const main = bots.find((bot) => bot.key === "main");
      if (main && !controller.signal.aborted) setRead({ key: main.key, name: main.name, shape: main.shape, colour: main.colour });
    }, () => {});
    return () => controller.abort();
  }, [roster]);
  return listed ?? read;
}

const ASK_AGENT_STORAGE_PREFIX = "tinychat:home-ask-agent:v1:";

function readSelectedAskAgent(account: string | null): string | null {
  if (!account) return null;
  try {
    return window.localStorage.getItem(`${ASK_AGENT_STORAGE_PREFIX}${account.toLowerCase()}`);
  } catch {
    return null;
  }
}

function saveSelectedAskAgent(account: string | null, agentId: string): void {
  if (!account) return;
  try {
    window.localStorage.setItem(`${ASK_AGENT_STORAGE_PREFIX}${account.toLowerCase()}`, agentId);
  } catch {
    /* ignore storage quota */
  }
}

function formatHandle(label: string): string {
  const clean = label.trim().replace(/^@+/, "");
  return `@${clean}`;
}

function buildAskAgentOptions(
  navBots: ReturnType<typeof useBotsNav>,
  feedAgents: readonly RegisteredFeedAgent[] | undefined,
  activeFeedAgentId: string | null | undefined,
  activeFeedAgentLabel: string | null | undefined,
): AskAgentOption[] {
  const botOptions: AskAgentOption[] = [];
  if (navBots?.bots.length) {
    for (const bot of navBots.bots) {
      botOptions.push({
        id: `bot:${bot.key}`,
        kind: "bot",
        label: bot.name,
        handle: bot.key === "main" ? BOTS_STRINGS.mainHandle : formatHandle(bot.name),
        bot: bot.face,
      });
    }
  }
  if (!botOptions.some((option) => option.id === "bot:main")) {
    botOptions.unshift({
      id: "bot:main",
      kind: "bot",
      label: "TrustBot",
      handle: BOTS_STRINGS.mainHandle,
      bot: MAIN_BOT,
    });
  }

  const activeIdLower = activeFeedAgentId?.trim().toLowerCase() ?? "";
  const activeLabelLower = activeFeedAgentLabel?.trim().toLowerCase() ?? "";
  const isActiveFeedAgent = (agent: RegisteredFeedAgent) =>
    Boolean(
      (activeIdLower && agent.agentId.toLowerCase() === activeIdLower) ||
      (activeLabelLower && agent.label.toLowerCase() === activeLabelLower),
    );

  const feedList = [...(feedAgents ?? [])].sort((a, b) => {
    const aActive = isActiveFeedAgent(a) ? 0 : 1;
    const bActive = isActiveFeedAgent(b) ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    return a.label.localeCompare(b.label);
  });

  const feedOptions: AskAgentOption[] = feedList.map((agent) => ({
    id: `feed:${agent.agentId}`,
    kind: "feed",
    label: agent.label,
    handle: formatHandle(agent.label),
    agentKey: agent.agentId,
    ...(isActiveFeedAgent(agent) ? { badge: "Feed agent" } : {}),
  }));

  return [...botOptions, ...feedOptions];
}

// Leaving Home for Chat unmounts the composer. Keep other recipients' drafts in this tab only.
type AskDraft = { text: string; sending?: symbol };
const homeDrafts = new Map<string, AskDraft>();
const draftListeners = new Set<() => void>();
function subscribeDrafts(listener: () => void) {
  draftListeners.add(listener);
  return () => { draftListeners.delete(listener); };
}
function notifyDrafts() {
  for (const listener of draftListeners) listener();
}
subscribeStorageScopeRetired(() => {
  homeDrafts.clear();
  notifyDrafts();
});

function useAskTarget({
  account,
  spaceId,
  feedAgents,
  activeFeedAgentId,
  activeFeedAgentLabel,
  onSendToFeedAgent,
}: {
  account: string | null;
  spaceId?: string;
  feedAgents?: readonly RegisteredFeedAgent[];
  activeFeedAgentId?: string | null;
  activeFeedAgentLabel?: string | null;
  onSendToFeedAgent?: (agent: RegisteredFeedAgent, text: string) => Promise<void>;
}) {
  const nav = useBotsNav();
  const botsNav = nav?.ownerDid && nav.ownerDid.toLowerCase() !== account?.toLowerCase() ? null : nav;
  const options = useMemo(
    () => buildAskAgentOptions(botsNav, feedAgents, activeFeedAgentId, activeFeedAgentLabel),
    [botsNav, feedAgents, activeFeedAgentId, activeFeedAgentLabel],
  );
  const [selectedId, setSelectedId] = useState<string>(() => readSelectedAskAgent(account) ?? "bot:main");
  const [statusNotice, setStatusNotice] = useState<{ recipient: string; tone: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    setSelectedId(readSelectedAskAgent(account) ?? "bot:main");
  }, [account]);

  useEffect(() => {
    if (statusNotice?.tone !== "ok") return;
    const timer = setTimeout(() => setStatusNotice(null), 4_000);
    return () => clearTimeout(timer);
  }, [statusNotice]);

  const effectiveId = options.some((opt) => opt.id === selectedId) ? selectedId : "bot:main";
  const selectedOption = options.find((opt) => opt.id === effectiveId) ?? options[0]!;
  const [localDrafts] = useState(() => new Map<string, AskDraft>());
  const drafts = account ? homeDrafts : localDrafts;
  const key = JSON.stringify([account, spaceId, effectiveId]);
  const readDraft = () => drafts.get(key);
  const currentDraft = useSyncExternalStore(subscribeDrafts, readDraft, readDraft);
  const writeDraft = (next: AskDraft) => {
    if (next.text || next.sending) drafts.set(key, next);
    else drafts.delete(key);
    notifyDrafts();
  };
  const composer = (draft: string, onDraftChange: (text: string) => void) =>
    effectiveId === "bot:main" ? { draft, onDraftChange } : {
      draft: currentDraft?.text ?? "",
      onDraftChange: (text: string) => writeDraft({ text, sending: readDraft()?.sending }),
      clearOnSend: selectedOption.kind !== "feed",
    };
  const unavailable = selectedOption.kind === "feed"
    ? !!currentDraft?.sending || !onSendToFeedAgent
    : effectiveId !== "bot:main" && !botsNav?.chats;

  const selectAgent = useCallback((nextId: string) => {
    setSelectedId(nextId);
    saveSelectedAskAgent(account, nextId);
    setStatusNotice(null);
  }, [account]);

  const sendToFeed = async (agentId: string, text: string) => {
    const target = feedAgents?.find((candidate) => candidate.agentId === agentId);
    if (!target || !onSendToFeedAgent || !currentDraft || currentDraft.sending || currentDraft !== readDraft()) return;
    const sent = { text: currentDraft.text, sending: Symbol() };
    writeDraft(sent);
    setStatusNotice(null);
    let delivered = false;
    try {
      await onSendToFeedAgent(target, text);
      delivered = true;
      setStatusNotice({ recipient: effectiveId, tone: "ok", text: `Sent to ${formatHandle(target.label)}.` });
    } catch {
      setStatusNotice({ recipient: effectiveId, tone: "error", text: `Could not reach ${formatHandle(target.label)}. Try again.` });
    } finally {
      // An edit keeps the send token but replaces the object. A retired session keeps neither.
      const current = readDraft();
      if (current?.sending === sent.sending) writeDraft({ text: delivered && current === sent ? "" : current.text });
    }
  };

  return {
    options,
    effectiveId,
    selectedOption,
    selectAgent,
    composer,
    unavailable,
    statusNotice: statusNotice?.recipient === effectiveId ? statusNotice : null,
    sendToFeed,
    botsNav,
  };
}

// Show only the latest decision made here. Chat owns the longer-lived outcomes and delivery details.
function HomeRequests({ asks, openChat, main }: { asks: Asks; openChat: () => void; main?: AskAgentOption }) {
  const [receipt, setReceipt] = useState<{ controller: Asks["decide"]; id: string; text: string }>();
  const latest = useRef(0);
  useEffect(() => {
    setReceipt(undefined);
    return () => { latest.current++; };
  }, [asks.decide]);
  const decide: Asks["decide"] = (request, decision) => {
    if (request.kind === "secret" || (request.kind === "action" && request.action === "secret_call")) {
      return asks.decide(request, decision);
    }
    const attempt = ++latest.current;
    setReceipt(undefined);
    return asks.decide(request, decision, state => {
      if (latest.current !== attempt) return;
      const text = state === "answered" ? "Answer saved."
        : state === "declined" ? (request.kind === "ask" ? ASK_STRINGS.declined : ACTION_STRINGS.declined)
        : state === "expired" ? (request.kind === "ask" ? ASK_STRINGS.expired : ACTION_STRINGS.expired)
        : state === "sending" ? "Approval saved. Sending…"
        : state === "done" ? "Approval saved. Check Chat for delivery."
        : "";
      if (text) setReceipt({ controller: asks.decide, id: request.id, text });
    });
  };
  let text = receipt?.controller === asks.decide ? receipt.text : "";
  const outcome = receipt && asks.outcomes.find(item => item.id === receipt.id);
  if (text && outcome?.kind === "action" && outcome.request.state === "done") {
    const { targets, outcomes = [] } = outcome.request;
    const sent = targets.map(target => outcomes.find(item => item.key === target.key)?.delivered);
    text = sent.length && sent.every(Boolean) ? "Message sent."
      : sent.length && sent.every(delivered => delivered === false) ? ACTION_STRINGS.notSent
      : sent.includes(false) ? "Some messages failed. Check Chat for details."
      : "Approval saved. Check Chat for delivery.";
  }
  useEffect(() => {
    if (!receipt) return;
    const timer = setTimeout(() => setReceipt(undefined), 6_000);
    return () => clearTimeout(timer);
  }, [receipt, text]);
  if (!(text || asks.pending.length || asks.stopped || asks.secrets.length || (asks.snoozed?.length ?? 0))) return null;
  const count = asks.pending.length + asks.secrets.filter(request => request.state === "pending").length;
  return (
    <PersonalRequests count={count}>
      <div className="mb-6 flex flex-col gap-3" data-home-asks="" data-personal-feed="">
        {count > 0 && <div className="flex items-center gap-2 font-semibold">
          <BotAvatar bot={main?.bot ?? MAIN_BOT} decorative size={48} motion="off" className="tc-feed-cloud" />
          <bdi>{main?.label ?? MAIN_BOT.name}</bdi>
        </div>}
        {text && <p role="status" data-home-receipt="" className="text-sm text-muted-foreground">{text}</p>}
        <AskCards asks={{ ...asks, decide }} />
        <SecretCards asks={asks} onMessage={openChat} />
      </div>
    </PersonalRequests>
  );
}

/**
 * Unified Feed entry point (Option A): keeps the quick AskBox and pending approval/question cards on Feed,
 * and hands off straight into /chat/bot/<key> (or sends directly to a connected Feed agent via TinyCloud).
 */
function MainAskHandoff({
  account,
  spaceId,
  feedAgents,
  activeFeedAgentId,
  activeFeedAgentLabel,
  onSendToFeedAgent,
}: {
  account: string;
  spaceId?: string;
  feedAgents?: readonly RegisteredFeedAgent[];
  activeFeedAgentId?: string | null;
  activeFeedAgentLabel?: string | null;
  onSendToFeedAgent?: (agent: RegisteredFeedAgent, text: string) => Promise<void>;
}) {
  const navigate = useNavigate();
  const bridge = useMainBotBridge(account);
  const target = useAskTarget({ account, spaceId, feedAgents, activeFeedAgentId, activeFeedAgentLabel, onSendToFeedAgent });
  const [draft, setDraftState] = useState(() => bridge?.getDraft?.() ?? readPendingMainDraft(account));
  const setDraft = useCallback((text: string) => {
    setDraftState(text);
    if (bridge?.setDraft) bridge.setDraft(text);
    else setPendingMainDraft(account, text);
  }, [account, bridge]);
  const openChat = useCallback(() => {
    void navigate(botPath("main"));
  }, [navigate]);
  const send = useCallback((text: string) => {
    if (target.selectedOption.kind === "feed") {
      const feedId = target.selectedOption.id.slice("feed:".length);
      void target.sendToFeed(feedId, text);
      return;
    }
    const botKey = target.selectedOption.id.slice("bot:".length);
    if (botKey !== "main") {
      if (!target.botsNav?.chats) return;
      void target.botsNav.chats.send(botKey, text);
      void navigate(botPath(botKey));
      return;
    }
    setPendingMainDraft(account, "");
    bridge?.setDraft?.("");
    if (bridge) bridge.sendMain(text);
    else enqueueMainSend(account, text);
    void navigate(botPath("main"));
  }, [account, bridge, navigate, target]);
  const asks = bridge?.asks;
  // Mounted bot chats can queue follow-ups. External Feed agents still require a single send.
  return (
    <>
      <AskBox
        working={target.unavailable}
        {...target.composer(bridge?.getDraft?.() ?? draft, setDraft)}
        onSend={send}
        onOpenMain={openChat}
        agents={target.options}
        selectedAgentId={target.effectiveId}
        onSelectAgent={target.selectAgent}
        statusNotice={target.statusNotice}
      />
      {asks?.support === "yes" && <HomeRequests asks={asks} openChat={openChat} main={target.options.find(agent => agent.id === "bot:main")} />}
    </>
  );
}

/** `roster` reads the main bot's icon. Without it only the real client reads one, so a stand-in `api` makes no other call. */
export function HomeAskBox({
  api = botsApi,
  roster = api === botsApi ? botRosterApi : null,
  tcw,
  onReconnect,
  loading = null,
  feedAgents,
  activeFeedAgentId,
  activeFeedAgentLabel,
  onSendToFeedAgent,
}: {
  api?: BotsApi;
  roster?: RosterRead | null;
  tcw?: TinyCloudWeb;
  onReconnect?: () => void;
  loading?: ReactNode;
  feedAgents?: readonly RegisteredFeedAgent[];
  activeFeedAgentId?: string | null;
  activeFeedAgentLabel?: string | null;
  onSendToFeedAgent?: (agent: RegisteredFeedAgent, text: string) => Promise<void>;
}) {
  const [working, setWorking] = useState<boolean | null>(null);
  const [erasing, setErasing] = useState(false);
  const inRouter = useInRouterContext();
  const account = tcw?.did ?? null;
  const [savedView] = useSavedChatView(account);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      // Main's first read starts beside the status check instead of after it: each is gated on its own by the server
      // (a disabled account's read is refused there, a signed-out one never leaves the page), so the box waits for the
      // slower of the two rather than their sum. It still shows only once both have answered.
      const firstRead = api.listMainMessages(controller.signal);
      firstRead.catch(() => {});
      try {
        if (!(await api.getBotsStatus(controller.signal)).enabled) {
          if (!controller.signal.aborted) setWorking(false);
          return;
        }
        await firstRead;
        if (!controller.signal.aborted) setWorking(true);
      } catch (error) {
        if (!controller.signal.aborted) {
          setErasing(error instanceof BotsError && error.code === "account_erasing");
          setWorking(false);
          timer = setTimeout(() => void check(), RETRY_MS);
        }
      }
    };
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [api]);
  useEffect(() => { if (working) markBoot("tc:ask_box"); }, [working]);
  // Silently renew Main's sovereign state UCAN grant in both unified (MainAskHandoff) and classic (MainAsk) views.
  useEffect(() => {
    if (!tcw || !working) return;
    const stop = startVisiblePoll({
      intervalMs: 30_000,
      task: () => ensureBotStateGrant(tcw).catch(() => {}),
    });
    return () => stop();
  }, [tcw, working]);
  if (working === null) return loading;
  if (!working) return erasing ? <p role="status" className="text-sm text-muted-foreground">{botsErrorText("account_erasing")}</p> : null;
  if (inRouter && account !== null && savedView !== "classic") {
    return (
      <MainAskHandoff
        key={JSON.stringify([account, tcw?.spaceId])}
        account={account}
        spaceId={tcw?.spaceId}
        feedAgents={feedAgents}
        activeFeedAgentId={activeFeedAgentId}
        activeFeedAgentLabel={activeFeedAgentLabel}
        onSendToFeedAgent={onSendToFeedAgent}
      />
    );
  }
  return (
    <MainAsk
      key={JSON.stringify([account, tcw?.spaceId])}
      api={api}
      roster={roster}
      tcw={tcw}
      onReconnect={onReconnect}
      feedAgents={feedAgents}
      activeFeedAgentId={activeFeedAgentId}
      activeFeedAgentLabel={activeFeedAgentLabel}
      onSendToFeedAgent={onSendToFeedAgent}
    />
  );
}

function MainAsk({
  api,
  roster,
  tcw,
  onReconnect,
  feedAgents,
  activeFeedAgentId,
  activeFeedAgentLabel,
  onSendToFeedAgent,
}: {
  api: BotsApi;
  roster: RosterRead | null;
  tcw?: TinyCloudWeb;
  onReconnect?: () => void;
  feedAgents?: readonly RegisteredFeedAgent[];
  activeFeedAgentId?: string | null;
  activeFeedAgentLabel?: string | null;
  onSendToFeedAgent?: (agent: RegisteredFeedAgent, text: string) => Promise<void>;
}) {
  const target = useAskTarget({
    account: tcw?.did ?? null,
    spaceId: tcw?.spaceId,
    feedAgents,
    activeFeedAgentId,
    activeFeedAgentLabel,
    onSendToFeedAgent,
  });
  const face = useMainFace(roster);
  const client = useMemo(() => !tcw ? api : { ...api, listMainMessages: async (signal?: AbortSignal) => {
    const canReadArchive = await botHistoryEnabled();
    const session = tcw.session?.();
    const canDecryptArchive = canReadArchive && (
      !isNativeOpenKeySession()
      || Boolean(session && tcw.hasPermissions?.(botHistoryOwnerPermissions(session.address, session.chainId ?? 1)))
    );
    if (canDecryptArchive) {
      await authorizeBotHistory(tcw, undefined, undefined, { expiryMs: BOT_HISTORY_KEY_MAX_MS });
      await ensureBotHistoryGrant(tcw);
    } else if (canReadArchive) {
      await ensureBotHistoryGrant(tcw);
    }
    signal?.throwIfAborted();
    const local = await api.listMainMessages(signal);
    if (!canDecryptArchive) return local;
    const archived = await readBotHistory(tcw, signal, { reseal: true });
    return [...new Map([...archived, ...local].map(message => [message.id, message])).values()];
  } }, [api, tcw]);
  const refreshRequests = useRef<() => void>(() => {});
  // The chat is the signed-in account's for this page session, so leaving the Feed keeps its lines and its running turn.
  const chat = useMainChat(client, undefined, () => refreshRequests.current(), true, { owner: api, account: tcw ? `${tcw.did}:${tcw.spaceId}` : "" });
  const [open, setOpen] = useState(false);
  const asks = useAsks(client, { open, onDecided: chat.sendAppReply, owner: tcw?.did });
  const refreshAsks = asks.refresh;
  refreshRequests.current = refreshAsks;
  // Saving a Web access change tells the cards at once, so their note is never stale.
  const noteWeb = asks.noteWeb;
  const webAccess = useMemo(() => ({
    getMainWeb: client.getMainWeb,
    setMainWeb: async (...args: Parameters<BotsApi["setMainWeb"]>) => {
      const stored = await client.setMainWeb(...args);
      noteWeb(stored.mode !== "off");
      return stored;
    },
  }), [client, noteWeb]);
  const [readRevision, setReadRevision] = useState(0);
  const revokeOwnerRead = useCallback((cid: string) => {
    if (!tcw) return Promise.reject(new Error("read_signed_out"));
    return revokeReadGrant(tcw, cid);
  }, [tcw]);
  const meetings = useMemo(() => tcw ? {
    readSettings,
    setReadArea,
    setReadAreas,
    signReadGrant: (serviceDid: string, areas: Parameters<typeof signReadGrant>[2]) => signReadGrant(tcw, serviceDid, areas),
    revokeReadGrant: revokeOwnerRead,
    stopStandingArea: async (area: Parameters<typeof setReadArea>[0]) => {
      const { stopStandingArea } = await import("./trustbotStandingReads");
      await stopStandingArea(area, revokeOwnerRead);
    },
    chatReadAccess: {
      listChats: () => listThreads(tcw),
      readDeniedChatIds,
      setChatDenied,
    },
    telegramChatReadAccess: {
      listChats: () => listTelegramChats(tcw),
      readDeniedChatIds,
      setChatDenied,
    },
  } : undefined, [tcw, readRevision, revokeOwnerRead]);
  const clearChat = chat.clear;
  const newChat = useMemo(() => ({ start: () => newMainChat(), onStarted: () => { clearChat(); refreshAsks(); } }), [clearChat, refreshAsks]);
  // A turn is when Main asks: read the requests as it ends.
  const working = isWorking(chat.state.turn);
  const wasWorking = useRef(false);
  useEffect(() => {
    if (wasWorking.current && !working) refreshAsks();
    wasWorking.current = working;
  }, [working, refreshAsks]);
  const loadChatHistory = chat.loadHistory;
  const requestEarlier = useCallback(async () => (await import("./earlierHistoryRequest")).requestEarlierHistoryAccess(tcw!), [tcw]);
  const earlierHistory = useMemo(() => tcw ? { bot: "main", request: requestEarlier, reload: loadChatHistory } : undefined, [tcw, requestEarlier, loadChatHistory]);
  const [notice, setNotice] = useState<HistoryNotice | null>(null);
  useEffect(() => {
    if (!tcw) return;
    let current = true;
    const renew = () => {
      const historyTask = ensureBotHistoryGrant(tcw)
        .then(() => readHistoryNotice())
        .then(value => { if (current) setNotice(value); }, () => {});
      const trustBotTask = ensureDefaultTrustBotReads(tcw).then((provisioned) => {
        if (current && provisioned) setReadRevision(revision => revision + 1);
        return ensureTrustBotReadGrant(tcw);
      }).then(renewed => {
        if (current && renewed) setReadRevision(revision => revision + 1);
      });
      return Promise.all([historyTask, trustBotTask]).then(() => {});
    };
    const stop = startVisiblePoll({ intervalMs: 30_000, task: renew });
    return () => { current = false; stop(); };
  }, [tcw]);
  useEffect(() => {
    if (!open || !tcw) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    let current = true;
    void readHistoryNotice().then(value => { if (current) setNotice(value); }, () => {});
    return () => { current = false; };
  }, [open, tcw]);
  const openChat = () => {
    setOpen(true);
    void chat.ensureHistory();
  };
  const send = (text: string) => {
    if (target.selectedOption.kind === "feed") {
      const feedId = target.selectedOption.id.slice("feed:".length);
      void target.sendToFeed(feedId, text);
      return;
    }
    if (target.effectiveId === "bot:main") {
      setOpen(true);
      void chat.send(text);
    } else {
      void target.botsNav?.chats?.send(target.effectiveId.slice("bot:".length), text);
    }
  };
  return (
    <>
      <AskBox
        working={target.unavailable || (target.effectiveId === "bot:main" && isWorking(chat.state.turn))}
        {...target.composer(chat.draft, chat.setDraft)}
        onSend={send}
        onOpenMain={openChat}
        agents={target.options}
        selectedAgentId={target.effectiveId}
        onSelectAgent={target.selectAgent}
        statusNotice={target.statusNotice}
      />
      {/* The same requests as in Main's chat: they are shown here only while the chat is closed. */}
      {!open && asks.support === "yes" && <HomeRequests asks={asks} openChat={openChat} main={target.options.find(agent => agent.id === "bot:main")} />}
      <MainChat
        open={open}
        onOpenChange={setOpen}
        state={chat.state}
        draft={chat.draft}
        onDraftChange={chat.setDraft}
        onSend={chat.send}
        onRetry={chat.retry}
        onRetryHistory={() => void chat.loadHistory()}
        onShowHistory={() => void chat.requestHistory()}
        notice={notice}
        onReconnect={onReconnect}
        webAccess={webAccess}
        meetings={meetings}
        courier={Boolean(tcw)}
        asks={asks}
        newChat={newChat}
        earlierHistory={earlierHistory}
        face={face}
        onNotNow={chat.notNow}
        onDismissOffer={chat.dismissOffer}
        onAskAgain={chat.askAgain}
      />
    </>
  );
}
