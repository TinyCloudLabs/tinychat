// The Bots view in the Chat slot (TC-3325): the account's bots, the bot picked, and New bot. Its own chunk: the Chat
// slot (ChatSlot.tsx) loads it once the account has picked Bots, so an account on Classic never fetches it.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { useSizeClass } from "@/lib/sizeClass";
import { navKindFor } from "@/shell/navItems";
import { MAIN_BOT } from "./BotAvatar";
import { conversationCopy } from "./conversationCopy";
import { PhoneBotHub } from "./BotNav";
import { botChatApi as defaultChatApi, botRosterApi as defaultRosterApi, type BotChatApi } from "./botChatApi";
import { botsApi as defaultBotsApi, type BotsApi } from "./botsApi";
import { botForPath, botPath, saveLastBot } from "./botPath";
import type { BotRosterApi, CreateBotInput, RosterBot } from "./botRosterApi";
import { BotsChat, viewableBots, type BotHistoryAccess, type ControllerBot } from "./BotsChat";
import { botsNavStore, type BotsNavState } from "./botsNav";
import { CREATE_BOT_STRINGS, MAIN_BOT_NAME } from "./botsStrings";
import { CreateBotDialog } from "./CreateBotDialog";
import { historyAccessFor } from "./botHistoryAccess";
import type { ChatReconnect } from "./chatReconnect";
import { trustbotRuntimeApiFor } from "./trustbotRuntimeApi";
import type { BotChats } from "./useBotChat";
import { useBots } from "./useBots";

const faceOf = ({ key, name, shape, colour }: RosterBot | ControllerBot) => (shape && colour ? { key, name, shape, colour } : MAIN_BOT);

export function BotsSurface({ account, active, onReconnect, api = defaultBotsApi, chatApi = defaultChatApi, rosterApi = defaultRosterApi, tcw, history, runnerActive = false }: {
  account: string;
  active: boolean;
  onReconnect?: ChatReconnect;
  api?: BotsApi;
  chatApi?: BotChatApi;
  rosterApi?: BotRosterApi;
  tcw: TinyCloudWeb;
  history?: BotHistoryAccess | null;
  runnerActive?: boolean;
}) {
  const runtimeApi = useMemo(() => trustbotRuntimeApiFor(tcw, undefined, { runnerActive }) ?? undefined, [tcw, runnerActive]);
  const { status, roster, reload, create } = useBots(rosterApi);
  const sessionHistory = useMemo(() => historyAccessFor(tcw), [tcw]);
  // Edit and Delete bot (the bot panel) change the list, which does not update live, so it is read again after each.
  const manage = useMemo(() => ({
    update: async (key: string, input: Partial<CreateBotInput>) => {
      await rosterApi.update(key, input);
      await reload();
    },
    remove: async (key: string) => {
      await rosterApi.remove(key);
      conversationCopy(account, key).write({ messages: [], activity: [] });
      await reload();
    },
  }), [account, rosterApi, reload]);
  const controller = useMemo(() => ({ status, roster, manage }), [status, roster, manage]);
  const viewable = useMemo(() => viewableBots(controller), [controller]);
  const { pathname } = useLocation();
  const navigate = useNavigate();
  // While the list loads every key counts, so an address naming another bot isn't sent to Main before it arrives.
  const selected = botForPath(pathname, account, (key) => status === "loading" || viewable.some((bot) => bot.key === key));
  const listed = viewable.some((bot) => bot.key === selected);
  useEffect(() => {
    if (active && listed) saveLastBot(account, selected);
  }, [account, active, listed, selected]);

  const [chats, setChats] = useState<BotChats | null>(null);
  const [creating, setCreating] = useState(false);
  const [hubOpen, setHubOpen] = useState(false);
  const [openPanelSignal, setOpenPanelSignal] = useState(0);
  const openCreate = useCallback(() => setCreating(true), []);
  const newBot = useMemo((): BotsNavState["newBot"] => {
    const enabled = !!roster && (roster.canCreate.private || roster.canCreate.regular);
    const limit = roster?.limits?.private;
    if (!roster || !limit) return { enabled, counter: null, reason: null, open: openCreate };
    const copy = CREATE_BOT_STRINGS.cap[roster.capMode];
    const mainName = roster.bots.find((bot) => bot.key === "main")?.name ?? MAIN_BOT_NAME;
    const reason = enabled ? null : copy.atLimit(limit.max, roster.bots.some((bot) => bot.key !== "main"), mainName) || null;
    return { enabled, counter: copy.count(limit.used, limit.max), reason, open: openCreate };
  }, [roster, openCreate]);
  const navBots = useMemo(() => viewable.map((bot) => ({ key: bot.key, name: bot.name, face: faceOf(bot), environment: bot.environment })), [viewable]);
  const ownerDid = tcw.did;
  useEffect(() => {
    botsNavStore.set({ ownerDid, bots: navBots, selected, chatShown: active, chats, newBot });
  }, [ownerDid, navBots, selected, active, chats, newBot]);
  useEffect(() => () => botsNavStore.set(null), []);

  const phone = navKindFor(useSizeClass()) === "tabbar";
  const showHubButton = phone && (viewable.length > 1 || newBot.enabled);
  const showHub = phone && hubOpen;

  return (
    <div className="h-full" data-chat-view="bots">
      {showHub ? (
        <PhoneBotHub
          onSelect={(key) => {
            setHubOpen(false);
            navigate(botPath(key));
          }}
          onOpenApps={() => {
            setHubOpen(false);
            navigate(botPath("main"));
            setOpenPanelSignal((n) => n + 1);
          }}
        />
      ) : null}
      <div className={showHub ? "hidden" : "h-full"}>
        <BotsChat
          controller={controller}
          selected={selected}
          faceOf={faceOf}
          history={history === undefined ? sessionHistory : history}
          active={active && !showHub}
          onReconnect={onReconnect}
          chatApi={chatApi}
          onChats={setChats}
          onOpenHub={showHubButton ? () => setHubOpen(true) : undefined}
          openPanelSignal={openPanelSignal}
          account={account}
          tcw={tcw}
          mainApi={api}
          runtimeApi={runtimeApi}
        />
      </div>
      {roster ? (
        <CreateBotDialog open={creating} onOpenChange={setCreating} roster={roster} historyAvailable={roster.canArchiveHistory === true && history !== null} onCreate={create}
          onCreated={(bot) => { setHubOpen(false); navigate(botPath(bot.key)); }} />
      ) : null}
    </div>
  );
}
