// The Bots chat view in the Chat slot (TC-3325): the bot view for the bot picked, with each bot's conversation kept
// while another is on screen. Main is always there, so an account whose list of bots has not loaded (or a backend
// without that list) still has Main's chat. Saving history into the owner's space and the expiry notice work per bot,
// as they do for Main's chat over Home.
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { startVisiblePoll } from "@/lib/visiblePoll";

import { listThreads } from "../lib/threadStore";
import { BotAvatar, MAIN_BOT } from "./BotAvatar";
import { botChatApi as defaultChatApi, type BotChatApi } from "./botChatApi";
import type { BotMessage, BotsApi } from "./botsApi";
import type { CreateBotInput } from "./botRosterApi";
import { conversationCopy } from "./conversationCopy";
import type { ColourId, ShapeId } from "./botShapes";
import { BotView, type MainBotControls, type ViewBot } from "./BotView";
import { SIBLING_BOT_KEY } from "./botHistoryPath";
import { ensureBotStateGrant, ensureSiblingStateGrant } from "./botStateGrant";
import { SiblingMeetingsAccess } from "./SiblingMeetingsAccess";
import type { BotManagement } from "./BotManage";
import { runtimeFromConfig } from "./botRuntime";
import { BOT_VIEW_STRINGS, MAIN_BOT_OLD_NAME, type BotRuntime } from "./botsStrings";
import { takeSignedOutTrustBotDraft } from "./signedOutDraft";
import { reconnectChat, restoreChatDrafts, type ChatReconnect } from "./chatReconnect";
import type { ModelRuntimeApi } from "./ModelRuntimeSettings";
import { readDeniedChatIds, setChatDenied } from "./chatReadAccessApi";
import type { HistoryNotice } from "./historyNotice";
import type { EarlierHistoryMove } from "./earlierHistory";
import { mainBotBridgeStore, takePendingMainDraft, takePendingMainSend } from "./mainBotBridge";
import { newMainChat } from "./mainNewChat";
import { listTelegramChats } from "./telegramChatReadAccess";
import { ensureDefaultTrustBotReads, ensureTrustBotReadGrant, readSettings, revokeReadGrant, setReadArea, setReadAreas, signReadGrant } from "./trustbotReadGrant";
import { useAsks, type AsksApi } from "./useAsks";
import { useBotChat, useBotChats, type BotChatSource, type BotChats } from "./useBotChat";
import { isWorking } from "./useMainChat";

/** One bot as the roster lists it: the part of it this view reads. */
export interface ControllerBot {
  key: string;
  name: string;
  environment: "regular" | "private";
  state: "active" | "suspended" | "deleting";
  /** The look the roster holds; Edit starts from it. */
  shape?: ShapeId;
  colour?: ColourId;
  archiveHistory?: true;
}

/** The account's bots, from the roster (useBots.ts): Main first. */
export interface BotsController<Bot extends ControllerBot = ControllerBot> {
  status: "loading" | "ready" | "failed";
  roster: { bots: readonly Bot[] } | null;
  /** Changing a bot (botRosterApi.ts), after which the roster is read again. Absent: the panel offers no Edit or Delete bot. */
  manage?: {
    update(key: string, input: Partial<CreateBotInput>): Promise<unknown>;
    remove(key: string): Promise<unknown>;
  };
}

/** Saving a bot's history into the owner's space, and reading it back. */
export interface BotHistoryAccess {
  /** False where the backend's history routes are off. */
  enabled(): Promise<boolean>;
  /** Foreground only: may ask the owner to approve, as Main's chat does on first use. */
  authorize(onApproval?: (waiting: boolean) => void): Promise<void>;
  /** Hands the backend this bot's permission to save into its own directory; never asks the owner. */
  grant(key: string, bot?: ControllerBot): Promise<void>;
  /** True when this session already granted the bot, so its conversation can be listed while the grant is checked. */
  granted?(key: string, bot?: ControllerBot): Promise<boolean>;
  /** Whether this bot's history is saved at all; omitted means every bot's is. A bot that saves none is never authorised, granted, read or asked for a notice. */
  saves?(key: string, bot?: ControllerBot): boolean;
  /** False when this session cannot decrypt encrypted history (e.g. native mobile OpenKey sessions). */
  canDecrypt?(key: string, bot?: ControllerBot): boolean;
  read(key: string, signal?: AbortSignal, onListed?: () => void, bot?: ControllerBot): Promise<BotMessage[]>;
  /** Asks the owner for the network-wide decrypt that opens earlier (v1) history; true when approved. Only the "Move earlier history" action calls it. Omitted: earlier history cannot be moved from here. */
  requestEarlierHistory?(): Promise<boolean>;
}

type Face = ComponentProps<typeof BotAvatar>["bot"];

const MAIN: ControllerBot = { key: "main", name: MAIN_BOT.name, environment: "private", state: "active" };
const NOTICE_MS = 30_000;

/** The bots the view can show: the roster's, less those being deleted, with Main first even before it loads. */
export function viewableBots<Bot extends ControllerBot>(controller: BotsController<Bot>): readonly (Bot | ControllerBot)[] {
  const listed = controller.roster?.bots.filter((bot) => bot.state !== "deleting") ?? [];
  return listed.some((bot) => bot.key === "main") ? listed : [MAIN, ...listed];
}

export interface BotsChatProps<Bot extends ControllerBot> {
  controller: BotsController<Bot>;
  /** The key of the bot to show; Main when the roster does not list it. */
  selected: string;
  /** The avatar for a bot of the roster. */
  faceOf: (bot: Bot | ControllerBot) => Face;
  /** Null: nothing is saved into the owner's space (signed out, local validation). */
  history: BotHistoryAccess | null;
  /** The Chat slot is on screen. */
  active: boolean;
  onReconnect?: ChatReconnect;
  chatApi?: BotChatApi;
  /** Receives the conversations, for the navigation's rings and dots. */
  onChats?: (chats: BotChats | null) => void;
  /** Above the conversation: the other bots, on a phone. */
  strip?: ReactNode;
  /** On a phone with multiple bots: switches to the Bot Hub view. */
  onOpenHub?: () => void;
  /** Incremented by parent to open the Inspector panel (e.g. from Hub's Agent access button). */
  openPanelSignal?: number;
  /** Signed-in account DID (for publishing Main's live controls to Feed's AskBox). */
  account?: string;
  /** Owner's TinyCloud session (enables Main's read grants, chat read access, and Courier setup). */
  tcw?: TinyCloudWeb;
  /** Main bot asks/web API; when present, BotView renders TrustBot's full controls and publishes to Feed. */
  mainApi?: BotsApi;
  /** Where Main's model runs (TC-4558). Absent: TinyCloud's hosted confidential model. */
  mainRuntime?: BotRuntime;
  /** Main's Model & runtime settings, from a runner that can switch providers. Saving applies the new provider. */
  runtimeApi?: ModelRuntimeApi;
}

const NOOP_ASKS_API: AsksApi = {
  getAsks: () => Promise.reject(new Error("disabled")),
  setAsks: () => Promise.reject(new Error("disabled")),
  listRequests: () => Promise.reject(new Error("disabled")),
  answerRequest: () => Promise.reject(new Error("disabled")),
  getMainWeb: () => Promise.reject(new Error("disabled")),
};

function MainBridgeSync({ account, chats, asks, onTurnFinished }: { account: string; chats: BotChats; asks: ReturnType<typeof useAsks>; onTurnFinished: () => void }) {
  const mainState = useBotChat(chats, "main");
  const working = isWorking(mainState.turn);
  const wasWorking = useRef(false);
  useEffect(() => {
    if (wasWorking.current && !working) onTurnFinished();
    wasWorking.current = working;
  }, [working, onTurnFinished]);
  useEffect(() => {
    mainBotBridgeStore.set({
      account,
      working,
      asks,
      sendMain: (text: string) => void chats.send("main", text),
      getDraft: () => chats.draft("main"),
      setDraft: (text: string) => chats.setDraft("main", text),
    });
  }, [account, working, asks, chats]);
  useEffect(() => () => {
    if (mainBotBridgeStore.snapshot()?.account === account) mainBotBridgeStore.set(null);
  }, [account]);
  return null;
}

export function BotsChat<Bot extends ControllerBot>({
  controller, selected, faceOf, history, active, onReconnect, chatApi = defaultChatApi, onChats, strip, onOpenHub, openPanelSignal, account, tcw, mainApi,
  mainRuntime, runtimeApi,
}: BotsChatProps<Bot>) {
  // Main's header and panel follow the provider the settings last loaded or applied, so they change with a switch.
  const [appliedRuntime, setAppliedRuntime] = useState<BotRuntime | undefined>();
  const runtimeControls = useMemo<ModelRuntimeApi | undefined>(() => {
    if (!runtimeApi) return undefined;
    const runner = runtimeApi.localRunner ? "device" : "cloud";
    return {
      ...runtimeApi,
      load: async () => {
        const config = await runtimeApi.load();
        setAppliedRuntime(runtimeFromConfig(config, runner));
        return config;
      },
      save: async (next) => {
        const config = await runtimeApi.save(next);
        setAppliedRuntime(runtimeFromConfig(config, runner));
        return config;
      },
    };
  }, [runtimeApi]);
  const refreshRequests = useRef<() => void>(() => {});
  const [unlocking, setUnlocking] = useState<string | null>(null);
  const sourceFor = useCallback((key: string): BotChatSource => {
    // A source is created for one send or one history load. When a send starts
    // its own load the exact same source has just completed the grant checks.
    const bot = controller.roster?.bots.find((entry) => entry.key === key);
    let prepared: boolean | undefined;
    const authorize = async () => {
      if (!history || history.saves?.(key, bot) === false) return false;
      if (!(await history.enabled())) {
        // Never start a new local-only conversation for a bot created with an archive.
        if (key !== "main" && bot?.archiveHistory) throw new Error("history_unavailable");
        return false;
      }
      await history.authorize((waiting) => setUnlocking(waiting ? key : null));
      await history.grant(key, bot);
      return history.canDecrypt ? history.canDecrypt(key, bot) : true;
    };
    const listRecent = (signal?: AbortSignal) => chatApi.listConversation
      ? chatApi.listConversation(key, signal)
      : chatApi.listMessages(key, signal).then((messages) => ({ messages, activity: [] }));
    const listConversation: NonNullable<BotChatSource["listConversation"]> = async (signal, onSnapshot, onRecent) => {
      // A bot granted before reads its journal without waking the sandbox, so its recent conversation
      // shows while the grant is checked and the archive opens. A first grant still comes before the list.
      const early = !history || history.saves?.(key, bot) === false || await history.granted?.(key, bot).catch(() => false)
        ? listRecent(signal)
        : undefined;
      early?.then((local) => { if (!signal?.aborted) onRecent?.(local); }, () => {});
      const canReadArchive = prepared ?? await authorize();
      signal?.throwIfAborted();
      const local = await (early?.catch(() => listRecent(signal)) ?? listRecent(signal));
      if (!canReadArchive || (history!.canDecrypt && !history!.canDecrypt(key, bot))) return local;
      const archived = await history!.read(key, signal, () => onSnapshot?.(local), bot);
      return { ...local, messages: [...new Map([...archived, ...local.messages].map((message) => [message.id, message])).values()] };
    };
    return {
      list: async (signal) => (await listConversation(signal)).messages,
      listConversation,
      // A bot that saves no history keeps none on this device either.
      copy: account && history && history.saves?.(key, bot) !== false ? conversationCopy(account, key) : undefined,
      send: (text, onEvent, signal, options) => chatApi.send(key, text, onEvent, signal, options),
      prepare: async () => { prepared = await authorize(); },
      onNoReply: key === "main" ? () => refreshRequests.current() : undefined,
    };
  }, [account, chatApi, history, controller.roster]);
  const chats = useBotChats(sourceFor);
  useEffect(() => { onChats?.(chats); }, [chats, onChats]);
  useEffect(() => () => onChats?.(null), [onChats]);

  // Flush any draft from the signed-out TrustBot hero or message/draft from Feed's AskBox while BotsSurface loaded.
  useEffect(() => {
    if (!chats) return;
    if (tcw) restoreChatDrafts(tcw, chats);
    const signedOutDraft = takeSignedOutTrustBotDraft();
    if (signedOutDraft !== null && !chats.draft("main")) chats.setDraft("main", signedOutDraft);
    if (!account) return;
    const queuedDraft = takePendingMainDraft(account);
    if (queuedDraft !== null && !chats.draft("main")) chats.setDraft("main", queuedDraft);
    const queued = takePendingMainSend(account);
    if (queued) {
      chats.setDraft("main", "");
      void chats.send("main", queued);
    }
  }, [chats, account, tcw]);

  const bots = viewableBots(controller);
  const listed = bots.find((bot) => bot.key === selected);
  const waiting = !listed && selected !== "main" && controller.status === "loading";
  const shown = listed ?? MAIN;

  const sendMainAppReply = useCallback((reply: Parameters<BotChats["sendAppReply"]>[1]) => {
    chats?.sendAppReply("main", reply);
  }, [chats]);
  const asks = useAsks(mainApi ?? NOOP_ASKS_API, {
    open: active && shown.key === "main",
    onDecided: sendMainAppReply,
    owner: tcw?.did ?? account,
  });
  refreshRequests.current = asks.refresh;

  const noteWeb = asks.noteWeb;
  const webAccess = useMemo(() => mainApi && typeof mainApi.getMainWeb === "function" && typeof mainApi.setMainWeb === "function" ? {
    getMainWeb: mainApi.getMainWeb,
    setMainWeb: async (...args: Parameters<BotsApi["setMainWeb"]>) => {
      const stored = await mainApi.setMainWeb(...args);
      noteWeb(stored.mode !== "off");
      return stored;
    },
  } : undefined, [mainApi, noteWeb]);

  const [readRevision, setReadRevision] = useState(0);
  const revokeOwnerRead = useCallback((cid: string) => {
    if (!tcw) return Promise.reject(new Error("read_signed_out"));
    return revokeReadGrant(tcw, cid);
  }, [tcw]);
  const meetings = useMemo(() => tcw && typeof tcw.did === "string" ? {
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

  useEffect(() => {
    if (!tcw || typeof tcw.did !== "string") return;
    let current = true;
    const syncReads = async () => {
      const stateTask = ensureBotStateGrant(tcw).catch(() => {});
      const provisioned = await ensureDefaultTrustBotReads(tcw);
      if (current && provisioned) setReadRevision((rev) => rev + 1);
      const renewed = await ensureTrustBotReadGrant(tcw);
      if (current && renewed) setReadRevision((rev) => rev + 1);
      await stateTask;
    };
    const stop = startVisiblePoll({ intervalMs: NOTICE_MS, task: syncReads });
    return () => { current = false; stop(); };
  }, [tcw]);

  // Silently attenuate each active sibling bot's sovereign state UCAN grant without prompting OpenKey.
  useEffect(() => {
    if (!tcw || typeof tcw.did !== "string" || waiting || shown.state !== "active" || !SIBLING_BOT_KEY.test(shown.key)) return;
    const key = shown.key;
    const stop = startVisiblePoll({
      intervalMs: NOTICE_MS,
      task: () => ensureSiblingStateGrant(tcw, key).catch(() => {}),
    });
    return () => stop();
  }, [tcw, shown.key, shown.state, waiting]);

  const newChat = useMemo(() => mainApi && chats ? {
    start: () => newMainChat(),
    onStarted: () => { chats.clear("main"); asks.refresh(); },
  } : undefined, [mainApi, chats, asks.refresh]);

  const onNotNow = useCallback((lineId: string, area: Parameters<BotChats["notNow"]>[2]) => {
    chats?.notNow("main", lineId, area);
  }, [chats]);
  const onDismissOffer = useCallback((lineId: string, offerKey: string) => {
    chats?.dismissOffer("main", lineId, offerKey);
  }, [chats]);
  const onAskAgain = useCallback((lineId: string) => {
    chats?.askAgain("main", lineId);
  }, [chats]);

  const mainControls: MainBotControls | undefined = shown.key === "main" && (mainApi || meetings || runtimeControls)
    ? {
      runtime: runtimeControls,
      active,
      asks: mainApi ? asks : undefined,
      meetings,
      webAccess,
      courier: Boolean(tcw && typeof tcw.did === "string"),
      newChat,
      onNotNow,
      onDismissOffer,
      onAskAgain,
    }
    : undefined;

  // Only Main renews during polling. An additional bot gets its first grant after foreground authorization.
  const [notice, setNotice] = useState<{ key: string; notice: HistoryNotice | null } | null>(null);
  useEffect(() => {
    if (!active || !history || waiting || history.saves?.(shown.key, shown) === false) return;
    let current = true;
    const key = shown.key;
    const load = async () => {
      if (key === "main") await history.grant(key).catch(() => {});
      const value = await chatApi.readNotice(key).catch(() => undefined);
      if (current && value !== undefined) setNotice({ key, notice: value });
    };
    const stop = startVisiblePoll({ intervalMs: NOTICE_MS, task: load });
    return () => {
      current = false;
      stop();
    };
  }, [active, chatApi, history, shown, waiting]);

  // Main's chat over Home talks to the same Main: coming back to the Chat slot reads the conversation on screen again.
  const wasActive = useRef(active);
  useEffect(() => {
    const returned = active && !wasActive.current;
    wasActive.current = active;
    if (!returned || !chats) return;
    const historyState = chats.get(shown.key).history;
    if (historyState !== "idle" && historyState !== "loading") void chats.loadHistory(shown.key);
  }, [active, chats, shown.key]);

  const acknowledgeNotice = useCallback(
    (value: HistoryNotice, renderedAt: number) => chatApi.acknowledgeNotice(shown.key, value, renderedAt),
    [chatApi, shown.key],
  );

  const requestEarlier = history?.saves?.(shown.key, shown) === false ? undefined : history?.requestEarlierHistory;
  const reloadShown = useCallback(() => chats?.loadHistory(shown.key), [chats, shown.key]);
  const earlierHistory = useMemo<EarlierHistoryMove | undefined>(
    () => requestEarlier ? { bot: shown.key, request: requestEarlier, reload: reloadShown } : undefined,
    [requestEarlier, shown.key, reloadShown],
  );

  if (!chats || waiting) {
    return (
      <div className="flex h-full flex-col bg-background" data-bot-view-loading="">
        <header className="grid h-14 shrink-0 grid-cols-[1fr_auto_1fr] items-center border-b border-border/60 px-4">
          <div />
          <div className="inline-flex items-center gap-2 rounded-full border border-border/70 bg-chrome px-3 py-1 text-meta font-medium text-muted-foreground">
            <span aria-hidden className="size-2 rounded-full bg-amber-500 motion-safe:animate-pulse" />
            <span>Waking up</span>
          </div>
          <div />
        </header>
        <div className="flex flex-1 flex-col items-center justify-end gap-3 px-4 pb-6">
          <div className="-rotate-6">
            <BotAvatar bot={faceOf(shown)} size={64} motion="auto" decorative />
          </div>
          <p className="text-callout text-muted-foreground">Putting it together…</p>
        </div>
        <div className="shrink-0 px-3 pb-[calc(max(0.75rem,env(safe-area-inset-bottom))+var(--tc-prompt-clearance,0px))] pt-2 [html[data-pill]_&]:pb-[var(--tc-bottom-chrome)] [html[data-pill][data-floating-pill]:not([data-keyboard=open])_&]:pb-[calc(var(--tc-bottom-chrome)+0.75rem)]">
          <div className="mx-auto flex h-12 w-full max-w-2xl items-center rounded-3xl border border-border bg-card/60 px-5 text-body text-muted-foreground/70">
            {BOT_VIEW_STRINGS.messageBot(shown.name)}
          </div>
        </div>
      </div>
    );
  }
  const view: ViewBot = {
    key: shown.key,
    name: shown.name,
    private: shown.environment === "private",
    archiveHistory: shown.archiveHistory,
    runtime: shown.key === "main" ? appliedRuntime ?? mainRuntime : undefined,
    face: faceOf(shown),
  };
  const siblingSettings = active && account && controller.status === "ready" && shown.state === "active" &&
    view.private && SIBLING_BOT_KEY.test(shown.key) && (!tcw || tcw.did?.toLowerCase() === account.toLowerCase())
    ? <SiblingMeetingsAccess key={JSON.stringify([account, tcw?.spaceId, shown.key])} owner={account}
        botKey={shown.key} name={shown.name} primary={bots.find(bot => bot.key === "main")?.name ?? MAIN.name} />
    : null;
  const { manage: actions } = controller;
  const manage: BotManagement | undefined = actions && shown.shape && shown.colour
    ? {
      shape: shown.shape,
      colour: shown.colour,
      // The main bot's old name is taken for every other bot (TC-3790).
      takenNames: [...bots.filter((bot) => bot.key !== shown.key).map((bot) => bot.name), ...(shown.key === "main" ? [] : [MAIN_BOT_OLD_NAME])],
      update: (input) => actions.update(shown.key, input),
      remove: shown.key === "main" ? undefined : () => actions.remove(shown.key),
    }
    : undefined;
  return (
    <>
      {account && mainApi ? <MainBridgeSync account={account} chats={chats} asks={asks} onTurnFinished={asks.refresh} /> : null}
      <BotView
        bot={view}
        tcw={tcw}
        unlocking={unlocking === shown.key}
        chats={chats}
        active={active}
        notice={notice?.key === shown.key ? notice.notice : null}
        acknowledgeNotice={acknowledgeNotice}
        onReconnect={onReconnect && (() => reconnectChat(onReconnect, tcw, chats, shown.key))}
        strip={strip}
        onOpenHub={onOpenHub}
        openPanelSignal={openPanelSignal}
        manage={manage}
        earlierHistory={earlierHistory}
        main={mainControls}
        siblingSettings={siblingSettings}
      />
    </>
  );
}
