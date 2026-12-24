// The account's bots in the navigation (TC-3325): full rows under Chat in the sidebar (from 1024 px), avatars under
// Chat on the 64 px rail, and a strip of avatars above the conversation on a phone. Each ends with New bot, which is
// off at the cap with the reason. Nothing renders while the Chat slot shows the classic chat (botsNav.ts).
import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { LayoutGridIcon, PlusIcon, SearchIcon } from "lucide-react";

import { cn } from "@/lib/utils";
import { BotAvatar } from "./BotAvatar";
import { botPath } from "./botPath";
import { BOT_VIEW_STRINGS as text } from "./botsStrings";
import { useBotsNav, type BotsNavState, type NavBot } from "./botsNav";
import { useBotChat, type BotChats } from "./useBotChat";
import { isWorking } from "./useMainChat";

function LiveFace({ chats, bot, size, primary }: { chats: BotChats; bot: NavBot; size: number; primary?: boolean }) {
  const { unseen } = useBotChat(chats, bot.key);
  return <Face bot={bot} size={size} unseen={unseen} primary={primary} />;
}

function Face({ bot, size, unseen = false, primary }: { bot: NavBot; size: number; unseen?: boolean; primary?: boolean }) {
  return (
    <span className="relative inline-flex shrink-0" data-bot-unseen={unseen || undefined}>
      <BotAvatar bot={bot.face} size={size} primary={primary} decorative />
      {unseen ? <span aria-hidden className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full bg-primary ring-2 ring-chrome" /> : null}
    </span>
  );
}

function BotFace({ nav, bot, size, primary }: { nav: BotsNavState; bot: NavBot; size: number; primary?: boolean }) {
  return nav.chats ? <LiveFace chats={nav.chats} bot={bot} size={size} primary={primary} /> : <Face bot={bot} size={size} primary={primary} />;
}

/** The row's accessible name: the bot's name, and that it has a new reply. */
function UnseenLabel({ nav, bot }: { nav: BotsNavState; bot: NavBot }) {
  return nav.chats ? <LiveLabel chats={nav.chats} bot={bot} /> : <>{bot.name}</>;
}

function LiveLabel({ chats, bot }: { chats: BotChats; bot: NavBot }) {
  const { unseen } = useBotChat(chats, bot.key);
  return <>{unseen ? text.unseen(bot.name) : bot.name}</>;
}

function previewTextOf(lines: readonly { text: string; app?: string }[], turn: { text: string; reply: string; state: string } | null): string {
  if (turn) {
    if (isWorking(turn as Parameters<typeof isWorking>[0])) {
      return turn.reply.trim() || turn.text.trim() || "Working on it…";
    }
    if (turn.reply.trim()) return turn.reply.trim();
    if (turn.text.trim()) return turn.text.trim();
  }
  const last = lines.at(-1);
  return last?.text?.trim() ?? "";
}

function LiveSidebarContent({ chats, bot }: { chats: BotChats; bot: NavBot }) {
  const { unseen, lines, turn } = useBotChat(chats, bot.key);
  const working = isWorking(turn);
  const preview = previewTextOf(lines, turn);
  const label = unseen ? text.unseen(bot.name) : bot.name;

  if (!working && !preview) {
    return <span className="min-w-0 flex-1 truncate">{label}</span>;
  }

  return (
    <span className="min-w-0 flex-1">
      <span className="flex items-center justify-between gap-1.5">
        <span className="flex min-w-0 items-center gap-1.5 truncate">
          {working ? <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-amber-500 motion-safe:animate-pulse" /> : null}
          <span className="truncate">{label}</span>
        </span>
        {working ? <span className="shrink-0 text-meta font-normal text-muted-foreground">Now</span> : null}
      </span>
      {preview ? <span className="block truncate text-meta font-normal text-muted-foreground">{preview}</span> : null}
    </span>
  );
}

const current = (nav: BotsNavState, bot: NavBot) => nav.chatShown && nav.selected === bot.key;

/** Under Chat in the sidebar: one full card row per bot, then New bot and the count. */
export function SidebarBotRows() {
  const nav = useBotsNav();
  const reasonId = useId();
  if (!nav) return null;
  const { newBot } = nav;
  return (
    <ul aria-label={text.botsList} className="mt-1 flex flex-col gap-1 pl-[14px]" data-bot-rows="sidebar">
      {nav.bots.map((bot) => {
        const active = current(nav, bot);
        return (
          <li key={bot.key}>
            <Link
              to={botPath(bot.key)}
              aria-current={active ? "page" : undefined}
              className={cn(
                "tap-transparent flex min-h-10 items-center gap-2.5 rounded-xl border px-2.5 py-2 text-callout transition-colors duration-150 fine:min-h-9",
                active
                  ? "border-border/80 bg-card font-medium text-foreground shadow-xs"
                  : "border-transparent font-medium text-muted-foreground hover:bg-surface-2 hover:text-foreground",
              )}
            >
              <BotFace nav={nav} bot={bot} size={36} primary={bot.key === "main"} />
              {nav.chats ? <LiveSidebarContent chats={nav.chats} bot={bot} /> : <span className="min-w-0 flex-1 truncate">{bot.name}</span>}
            </Link>
          </li>
        );
      })}
      <li>
        <button
          type="button"
          disabled={!newBot.enabled}
          aria-describedby={newBot.reason ? reasonId : undefined}
          onClick={newBot.open}
          className="tap-transparent flex min-h-10 w-full items-center gap-2.5 rounded-xl px-2.5 text-callout font-medium text-muted-foreground transition-colors duration-150 hover:bg-surface-2 hover:text-foreground disabled:pointer-events-none disabled:opacity-50 fine:min-h-9"
        >
          <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-full border border-dashed border-border">
            <PlusIcon className="size-3.5" />
          </span>
          <span className="min-w-0 flex-1 truncate text-left">{text.newBot}</span>
        </button>
        {newBot.reason ? <p id={reasonId} className="px-2.5 pt-1 text-xs text-muted-foreground">{newBot.reason}</p> : null}
        {!newBot.reason && newBot.counter ? <p className="px-2.5 pt-1 text-xs text-muted-foreground">{newBot.counter}</p> : null}
      </li>
    </ul>
  );
}

/** Under Chat on the rail: each bot's avatar, then New bot. Names and the reason are in the accessible names. */
export function RailBotAvatars() {
  const nav = useBotsNav();
  const reasonId = useId();
  if (!nav) return null;
  const { newBot } = nav;
  return (
    <ul aria-label={text.botsList} className="flex w-full flex-col items-center gap-1 pb-1" data-bot-rows="rail">
      {nav.bots.map((bot) => {
        const active = current(nav, bot);
        return (
          <li key={bot.key}>
            <Link
              to={botPath(bot.key)}
              title={bot.name}
              aria-current={active ? "page" : undefined}
              className={cn("tap-transparent flex size-11 items-center justify-center rounded-full transition-colors duration-150",
                active ? "bg-selected" : "hover:bg-surface-2")}
            >
              <span className="sr-only"><UnseenLabel nav={nav} bot={bot} /></span>
              <BotFace nav={nav} bot={bot} size={36} primary={bot.key === "main"} />
            </Link>
          </li>
        );
      })}
      <li>
        <button
          type="button"
          disabled={!newBot.enabled}
          title={newBot.reason ?? newBot.counter ?? text.newBot}
          aria-label={text.newBot}
          aria-describedby={newBot.reason ? reasonId : undefined}
          onClick={newBot.open}
          className="tap-transparent flex size-11 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-surface-2 hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
        >
          <span aria-hidden className="flex size-9 items-center justify-center rounded-full border border-dashed border-border">
            <PlusIcon className="size-4" />
          </span>
        </button>
        {newBot.reason ? <span id={reasonId} className="sr-only">{newBot.reason}</span> : null}
      </li>
    </ul>
  );
}

/** Above the conversation on a phone: every bot's avatar in a row that scrolls, then New bot. */
export function PhoneBotStrip() {
  const nav = useBotsNav();
  const reasonId = useId();
  if (!nav) return null;
  const { newBot } = nav;
  return (
    <nav aria-label={text.botsList} data-bot-rows="phone" className="shrink-0 border-b border-border/70">
      <ul className="flex items-center gap-2 overflow-x-auto px-3 py-2 [scrollbar-width:none]">
        {nav.bots.map((bot) => {
          const active = current(nav, bot);
          return (
            <li key={bot.key} className="shrink-0">
              <Link
                to={botPath(bot.key)}
                aria-current={active ? "page" : undefined}
                className={cn("tap-transparent flex size-11 items-center justify-center rounded-full",
                  active ? "bg-selected" : "active:bg-surface-2")}
              >
                <span className="sr-only"><UnseenLabel nav={nav} bot={bot} /></span>
                <BotFace nav={nav} bot={bot} size={34} />
              </Link>
            </li>
          );
        })}
        <li className="shrink-0">
          <button
            type="button"
            disabled={!newBot.enabled}
            aria-label={text.newBot}
            aria-describedby={newBot.reason ? reasonId : undefined}
            onClick={newBot.open}
            className="tap-transparent flex size-11 items-center justify-center rounded-full text-muted-foreground active:bg-surface-2 disabled:opacity-50"
          >
            <span aria-hidden className="flex size-[34px] items-center justify-center rounded-full border border-dashed border-border">
              <PlusIcon className="size-4" />
            </span>
          </button>
        </li>
      </ul>
      {newBot.reason ? <p id={reasonId} className="px-3 pb-2 text-xs text-muted-foreground">{newBot.reason}</p> : null}
    </nav>
  );
}

function HubSiblingCard({ bot, chats, onSelect }: { bot: NavBot; chats: BotChats | null; onSelect: (key: string) => void }) {
  const live = chats ? chats.get(bot.key) : null;
  const working = live ? isWorking(live.turn) : false;
  const preview = live ? previewTextOf(live.lines, live.turn) : "";
  const unseen = live?.unseen ?? false;

  return (
    <button
      type="button"
      onClick={() => onSelect(bot.key)}
      data-hub-bot={bot.key}
      className="tap-transparent flex w-full items-center gap-3 rounded-2xl border border-border/70 bg-chrome px-3.5 py-3 text-left transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="relative inline-flex shrink-0">
        <BotAvatar bot={bot.face} size={40} decorative />
        {unseen ? <span aria-hidden className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full bg-primary ring-2 ring-chrome" /> : null}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5 text-body font-medium text-foreground">
            {working ? <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-amber-500 motion-safe:animate-pulse" /> : null}
            <span className="truncate">{bot.name}</span>
          </span>
          {working ? <span className="shrink-0 text-meta text-muted-foreground">Now</span> : null}
        </span>
        <span className="mt-0.5 block truncate text-callout text-muted-foreground">
          {preview || text.messageBot(bot.name)}
        </span>
      </span>
    </button>
  );
}

/** Mobile Bot Hub (Juice View 3): Hero TrustBot + searchable sibling bots + Agent access trigger. */
export function PhoneBotHub({ onSelect, onOpenApps }: { onSelect: (key: string) => void; onOpenApps: () => void }) {
  const nav = useBotsNav();
  const reasonId = useId();
  const [query, setQuery] = useState("");
  if (!nav) return null;
  const { newBot } = nav;
  const mainBot = nav.bots.find((bot) => bot.key === "main") ?? nav.bots[0];
  const normalized = query.trim().toLowerCase();
  const siblings = nav.bots
    .filter((bot) => bot.key !== mainBot?.key)
    .filter((bot) => !normalized || bot.name.toLowerCase().includes(normalized));

  return (
    <section aria-label={text.botsList} data-phone-bot-hub="" className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex h-14 shrink-0 items-center justify-between px-4">
        <h1 className="text-headline font-medium text-foreground">{text.botsList}</h1>
        <button
          type="button"
          disabled={!newBot.enabled}
          aria-label={text.newBot}
          aria-describedby={newBot.reason ? reasonId : undefined}
          onClick={newBot.open}
          className="tap-transparent flex size-11 items-center justify-center rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 fine:size-9"
        >
          <PlusIcon aria-hidden className="size-4" />
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-3">
        {mainBot && (!normalized || mainBot.name.toLowerCase().includes(normalized)) ? (
          <div className="flex flex-col items-center pb-5 pt-3">
            <button
              type="button"
              onClick={() => onSelect(mainBot.key)}
              data-hub-bot={mainBot.key}
              className="tap-transparent flex flex-col items-center rounded-3xl px-6 py-3 transition-colors hover:bg-surface-2/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <BotAvatar bot={mainBot.face} size={108} motion="auto" interactive primary decorative />
              <span className="mt-3 text-body font-medium tracking-tight text-foreground">{mainBot.name}</span>
            </button>
          </div>
        ) : null}

        <div className="flex flex-col gap-2">
          {siblings.map((bot) => (
            <HubSiblingCard key={bot.key} bot={bot} chats={nav.chats} onSelect={onSelect} />
          ))}
        </div>

        {newBot.reason ? <p id={reasonId} className="mt-3 px-1 text-center text-meta text-muted-foreground">{newBot.reason}</p> : null}
      </div>

      <div className="flex shrink-0 items-center gap-2 border-t border-border/50 px-3 pb-[calc(max(0.75rem,env(safe-area-inset-bottom))+var(--tc-prompt-clearance,0px))] pt-2.5 [html[data-pill]_&]:border-t-0 [html[data-pill]_&]:pb-[var(--tc-bottom-chrome)] [html[data-pill][data-floating-pill]:not([data-keyboard=open])_&]:pb-[calc(var(--tc-bottom-chrome)+0.75rem)] [html[data-keyboard=open]_&]:pb-[calc(0.5rem+var(--tc-prompt-clearance,0px))] [html[data-pill][data-keyboard=open]_&]:pb-[calc(0.5rem+var(--tc-prompt-clearance,0px))]">
        <button
          type="button"
          onClick={onOpenApps}
          aria-label="Agent access"
          title="Agent access"
          className="tap-transparent flex size-11 shrink-0 items-center justify-center rounded-full bg-surface-2 text-foreground transition-colors hover:bg-surface-2/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:size-9"
        >
          <LayoutGridIcon aria-hidden className="size-4" />
        </button>
        <label className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-full bg-surface-2 px-3.5 text-muted-foreground focus-within:ring-2 focus-within:ring-ring fine:min-h-9">
          <SearchIcon aria-hidden className="size-4 shrink-0" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search"
            aria-label="Search bots"
            className="min-h-11 min-w-0 flex-1 bg-transparent text-base text-foreground placeholder:text-muted-foreground focus:outline-none fine:min-h-9 fine:text-callout"
          />
        </label>
      </div>
    </section>
  );
}
