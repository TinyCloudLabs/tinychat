// The Bots view in the Chat slot (TC-3325), inside the app's navigation, with a fake bots service: Main's earlier
// messages with Markdown, a reply streaming in, a failed reply with Try again, and the history expiry notice.
import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";

import { defaultTrustbotConfig } from "@tinyboilerplate/core";

import { MAIN_BOT } from "@/bots/BotAvatar";
import { PhoneBotHub } from "@/bots/BotNav";
import { botsNavStore } from "@/bots/botsNav";
import { createBotChatApi } from "@/bots/botChatApi";
import { botPath } from "@/bots/botPath";
import { createBotRosterApi } from "@/bots/botRosterApi";
import { createBotsApi, type AskRequest, type BotActivity, type BotMessage, type MainEvent } from "@/bots/botsApi";
import { saveChatView } from "@/bots/chatViewSetting";
import { ChatSlot } from "@/bots/ChatSlot";
import { BotView, type MainBotControls, type ViewBot } from "@/bots/BotView";
import type { BotManagement } from "@/bots/BotManage";
import type { HistoryNotice } from "@/bots/historyNotice";
import type { Asks } from "@/bots/useAsks";
import { createBotChats, type BotChats } from "@/bots/useBotChat";
import { useSizeClass } from "@/lib/sizeClass";
import { cn } from "@/lib/utils";
import { NavRail } from "@/shell/NavRail";
import { navItems, navKindFor, pillItems } from "@/shell/navItems";
import { Sidebar } from "@/shell/Sidebar";
import { PillTabBar } from "@/shell/TabBar";
import { HARNESS_DID, harnessTcw } from "../stubs";
import type { HarnessScreen } from "../screen";

const EARLIER: BotMessage[] = [
  { id: "1", role: "user", text: "What's on my plate this week?", at: "" },
  {
    id: "2",
    role: "bot",
    at: "",
    text: "Three things stand out:\n\n1. **Thursday's review** with the design team. The deck is half done.\n2. **The quarterly report**, due Friday.\n3. A reply to Dana about the venue.\n\nWant me to draft the reply to Dana first?",
  },
  { id: "3", role: "user", text: "Yes, keep it short.", at: "" },
  { id: "4", role: "bot", at: "", text: "Here's a draft:\n\n> Hi Dana, the hall works for us. Can we hold it for the 14th? Thanks!\n\nShall I send it?" },
];

/** The same conversation with times, so the activity lines fall between its messages. */
const TIMED: BotMessage[] = EARLIER.map((message, index) => ({ ...message, at: `2026-11-18T09:0${index * 2}:00.000Z` }));
const ACTIVITY: BotActivity[] = [
  { id: "a".repeat(32), verb: "ran_commands", count: 3, at: "2026-11-18T09:01:00.000Z" },
  { id: "b".repeat(32), verb: "changed_files", count: 1, at: "2026-11-18T09:01:30.000Z" },
  { id: "c".repeat(32), verb: "ran_commands", count: 1, at: "2026-11-18T09:05:00.000Z" },
  { id: "d".repeat(32), verb: "changed_files", count: 2, at: "2026-11-18T09:05:30.000Z" },
];

type Reply = "stream" | "wait" | "step" | "fail" | "expired" | "none";

function fakeChats(reply: Reply, timed = false): BotChats {
  return createBotChats(() => ({
    list: async () => (timed ? TIMED : EARLIER),
    listConversation: async () => ({ messages: timed ? TIMED : EARLIER, activity: timed ? ACTIVITY : [] }),
    send: (_text: string, onEvent: (event: MainEvent) => void) => {
      if (reply === "fail" || reply === "expired") {
        onEvent({ type: "error", code: reply === "expired" ? "signed_out" : "model_unavailable" });
        return Promise.resolve();
      }
      onEvent({ type: "status", state: "working" });
      if (reply === "stream") onEvent({ type: "delta", text: "Sent. I'll let you know when Dana replies, and I've moved the" });
      // One short line, then a search: the row under the line says what the bot is doing.
      if (reply === "step") {
        onEvent({ type: "delta", text: "Checking the tide tables." });
        onEvent({ type: "step", step: "search" });
      }
      // The reply never finishes, so the capture shows it mid-stream.
      return new Promise<void>(() => {});
    },
  }));
}

const GRID = {
  tabbar: "grid-cols-1 grid-rows-[minmax(0,1fr)_auto]",
  rail: "grid-cols-[auto_minmax(0,1fr)] grid-rows-[minmax(0,1fr)]",
  sidebar: "grid-cols-[auto_minmax(0,1fr)] grid-rows-[minmax(0,1fr)]",
} as const;

const MAIN: ViewBot = { key: "main", name: MAIN_BOT.name, private: true, face: MAIN_BOT };
const RESEARCH: ViewBot = { key: "0123456789abcdef0123456789abcdef", name: "Research", private: true, face: { name: "Research", shape: "sprout", colour: "green" } };
/** The main bot with a shape and colour its owner picked. */
const MAIN_PICKED: ViewBot = { key: "main", name: MAIN_BOT.name, private: true, face: { key: "main", name: MAIN_BOT.name, shape: "comet", colour: "purple" } };
/** Edit and Delete bot do nothing here: the harness has no roster. */
const MANAGE: BotManagement = { shape: "sprout", colour: "green", takenNames: ["Main"], update: async () => {}, remove: async () => {} };

function Screen({ reply, send, followUp, notice, timed, panel, manage, bot = manage ? RESEARCH : MAIN }: { reply: Reply; send?: string; followUp?: string; notice?: HistoryNotice; timed?: boolean; panel?: boolean; manage?: boolean; bot?: ViewBot }) {
  const [chats] = useState(() => fakeChats(reply, timed));
  useEffect(() => {
    if (!send) return;
    // StrictMode runs the effect twice. Only the active instance should seed the conversation.
    let active = true;
    void chats.ensureHistory(bot.key).then(() => {
      if (!active) return;
      void chats.send(bot.key, send);
      if (followUp) void chats.send(bot.key, followUp);
    });
    return () => { active = false; };
  }, [chats, send, followUp, bot.key]);
  return (
    <Frame>
      <BotView bot={bot} chats={chats} notice={notice} acknowledgeNotice={async (value) => value} onReconnect={() => {}} openPanelSignal={panel ? 1 : 0} manage={manage ? MANAGE : undefined} />
    </Frame>
  );
}

/** The Chat slot over real HTTP: the real clients read the list, the roster and the reply stream from whatever answers at this origin. */
function WireScreen() {
  const [clients] = useState(() => {
    const options = { baseUrl: window.location.origin, getToken: () => "harness" };
    saveChatView(HARNESS_DID, "bots");
    return { api: createBotsApi(options), chatApi: createBotChatApi(options), rosterApi: createBotRosterApi(options) };
  });
  return (
    <Frame>
      <ChatSlot account={HARNESS_DID} tcw={harnessTcw} active classic={<div />} history={null} {...clients} />
    </Frame>
  );
}

function Frame({ children }: { children: ReactNode }) {
  const nav = navKindFor(useSizeClass());
  const pill = nav === "tabbar";
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.nav = nav;
    if (pill) root.dataset.pill = "";
    else delete root.dataset.pill;
    return () => {
      delete root.dataset.nav;
      delete root.dataset.pill;
    };
  }, [nav, pill]);
  const navProps = {
    items: navItems(0, { pins: [], apps: [], oneNav: true }),
    current: "chat" as const,
    replace: false,
    onReselect: () => {},
  };
  return (
    <div className={cn("grid h-[100dvh] min-h-0 bg-background text-foreground", GRID[nav])}>
      {nav === "sidebar" ? <Sidebar {...navProps} settings you /> : null}
      {nav === "rail" ? <NavRail {...navProps} settings you /> : null}
      <main
        className={cn("relative h-full min-h-0 min-w-0 overflow-hidden", pill && "col-start-1 row-start-1 row-end-3")}
        data-surface="chat"
      >
        {children}
      </main>
      {pill ? (
        <div className="pointer-events-none relative z-30 col-start-1 row-start-2">
          <PillTabBar items={pillItems(0)} current="chat" replace={false} onReselect={() => {}} settings />
        </div>
      ) : null}
    </div>
  );
}

const VIEWPORTS = ["phone", "tablet", "desktop"];
const BASE = { group: "bot-view", layout: "pane", platform: "web", path: "/chat", viewports: VIEWPORTS } as const;
const EXPIRED = Date.UTC(2026, 10, 12);

export const botViewScreens: HarnessScreen[] = [
  { ...BASE, id: "bot-view-main", readyWhen: "[data-bot-reply]", render: () => <Screen reply="none" /> },
  { ...BASE, id: "bot-view-working", readyWhen: "[data-bot-working]", render: () => <Screen reply="stream" send="Send it, and move Thursday's review to 3pm." /> },
  { ...BASE, id: "bot-view-queued", readyWhen: '[aria-label="Remove queued message 1"]', render: () => <Screen reply="stream" send="Send it." followUp="Keep Friday free." /> },
  { ...BASE, id: "bot-view-queue-paused", readyWhen: '[role="alert"]', render: () => <Screen reply="fail" send="Send it." followUp="Keep Friday free." /> },
  // The waiting row before any reply text, with a shape the main bot's owner picked and with another bot's; then the row under a first short line.
  { ...BASE, id: "bot-view-waiting-picked", readyWhen: "[data-bot-working-row]", render: () => <Screen reply="wait" bot={MAIN_PICKED} send="Send it, and move Thursday's review to 3pm." /> },
  { ...BASE, id: "bot-view-waiting-research", readyWhen: "[data-bot-working-row]", render: () => <Screen reply="wait" bot={RESEARCH} send="Find three sources on tidal power." /> },
  { ...BASE, id: "bot-view-step", readyWhen: "[data-bot-working-row]", render: () => <Screen reply="step" bot={MAIN_PICKED} send="When is high tide at Whitby on Saturday?" /> },
  { ...BASE, id: "bot-view-failed", readyWhen: '[role="alert"]', render: () => <Screen reply="fail" send="Send it." /> },
  { ...BASE, id: "bot-view-expired", readyWhen: '[role="alert"]', render: () => <Screen reply="expired" send="What needs my attention today?" /> },
  {
    ...BASE,
    id: "bot-view-expiry",
    readyWhen: "[data-history-expiry-notice]",
    render: () => <Screen reply="none" notice={{ id: "fixture", expiresAt: EXPIRED, firstAttemptAt: EXPIRED, deliveredAt: EXPIRED, deleteAt: Date.UTC(2026, 11, 12) }} />,
  },
  { ...BASE, id: "bot-view-activity", readyWhen: "[data-bot-activity]", render: () => <Screen reply="none" timed /> },
  { ...BASE, id: "bot-view-panel", readyWhen: "[data-bot-panel]", render: () => <Screen reply="none" timed panel /> },
  { ...BASE, id: "bot-view-panel-manage", readyWhen: "[data-bot-panel]", render: () => <Screen reply="none" timed panel manage /> },
  { ...BASE, id: "bot-view-empty-hero", readyWhen: '[data-bot-view="main"]', render: () => <EmptyHeroScreen /> },
  { ...BASE, id: "bot-view-hub", readyWhen: '[data-phone-bot-hub], [data-bot-rows="sidebar"], [data-bot-rows="rail"]', render: () => <MultiBotHubScreen /> },
  { ...BASE, id: "bot-view-decision-inspector", readyWhen: "[data-bots-model-runtime] fieldset", render: () => <DecisionInspectorScreen /> },
  // Driven by hand against a stand-in service (the screenshot run has none): the Chat slot over real HTTP, on Research's address and on the main bot's.
  { ...BASE, id: "bot-view-wire", path: botPath("0123456789abcdef0123456789abcdef"), interactive: true, render: () => <WireScreen /> },
  { ...BASE, id: "bot-view-wire-main", interactive: true, render: () => <WireScreen /> },
];

function EmptyHeroScreen() {
  const [chats] = useState(() => createBotChats(() => ({ list: async () => [], send: async () => {} })));
  return (
    <Frame>
      <BotView bot={MAIN} chats={chats} acknowledgeNotice={async (value) => value} onReconnect={() => {}} />
    </Frame>
  );
}

function MultiBotHubScreen() {
  const nav = navKindFor(useSizeClass());
  const [chats] = useState(() => fakeChats("none", true));
  useEffect(() => {
    botsNavStore.set({
      bots: [
        { key: "main", name: MAIN_BOT.name, face: MAIN_BOT },
        { key: RESEARCH.key, name: "Evening Feed", face: { name: "Evening Feed", shape: "sprout", colour: "orange" } },
        { key: "22222222222222222222222222222222", name: "Meetings Scout", face: { name: "Meetings Scout", shape: "comet", colour: "teal" } },
      ],
      selected: "main",
      chatShown: true,
      chats,
      newBot: { enabled: true, counter: "3 of 4 bots", reason: null, open: () => {} },
    });
    return () => botsNavStore.set(null);
  }, [chats]);
  return (
    <Frame>
      {nav === "tabbar"
        ? <PhoneBotHub onSelect={() => {}} onOpenApps={() => {}} />
        : <BotView bot={MAIN} chats={chats} acknowledgeNotice={async (value) => value} onReconnect={() => {}} />}
    </Frame>
  );
}

const HARNESS_ASK: AskRequest = {
  id: "ask-harness-1",
  kind: "ask",
  state: "pending",
  askedAt: new Date(Date.now() - 180_000).toISOString(),
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  question: "Where should TrustBot run while this Mac is offline?",
  choices: ["Use TinyCloud Confidential", "Wait until this Mac is online", "Ask me each time"],
  outside: false,
  undelivered: false,
};

function DecisionInspectorScreen() {
  const [chats] = useState(() => fakeChats("none", true));
  const [openSignal, setOpenSignal] = useState(0);
  useEffect(() => {
    setOpenSignal(1);
  }, []);
  const asks: Asks = {
    support: "yes",
    enabled: true,
    stopped: false,
    pending: [HARNESS_ASK],
    outcomes: [],
    secrets: [],
    saved: new Set(),
    webOn: true,
    noteWeb: () => {},
    markSaved: () => {},
    dismiss: () => {},
    setEnabled: async () => "ok",
    stop: async () => "ok",
    decide: async () => "ok",
    refresh: () => {},
  };
  const main: MainBotControls = {
    active: true,
    asks,
    webAccess: {
      getMainWeb: async () => ({ mode: "any", hosts: [], available: true, today: { searches: 3, pages: 1, blocked: 0 } }),
      setMainWeb: async (next) => ({ mode: next.mode, hosts: next.hosts, available: true, today: { searches: 3, pages: 1, blocked: 0 } }),
    },
    meetings: {
      readSettings: async () => ({ serviceDid: "did:key:harness", grantCid: "cid-harness", areas: { meetings: "on", feed_chats: "ended", telegram: "off" }, expiresAt: Date.now() + 86_400_000, telegramExpiresAt: null }),
      setReadArea: async () => ({ serviceDid: "did:key:harness", grantCid: "cid-harness", areas: { meetings: "on", feed_chats: "on", telegram: "off" }, expiresAt: Date.now() + 86_400_000, telegramExpiresAt: null }),
      signReadGrant: async () => ({ serialized: "harness", siwe: "harness", signature: "0x" }),
      revokeReadGrant: async () => {},
    },
    runtime: {
      localRunner: true,
      load: async () => defaultTrustbotConfig(),
      save: async (cfg) => cfg,
      test: async () => ({ ok: true }),
    },
  };
  return (
    <Frame>
      <BotView bot={MAIN} chats={chats} acknowledgeNotice={async (value) => value} onReconnect={() => {}} openPanelSignal={openSignal} main={main} />
    </Frame>
  );
}
