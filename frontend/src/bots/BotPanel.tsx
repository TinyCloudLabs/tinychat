// The bot's panel (TC-3325), opened from the pill at the top of the bot view: the bot's avatar and name, what it did
// on its computer (the activity lines, newest first, with times) and where it runs (its runtime, TC-4558). A right-hand column from 1024 px,
// a sheet below that. `ActivityPanel` is the recorder's panel, hence the name.
import { lazy, Suspense, useId, useState, type ReactNode } from "react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { ChevronDownIcon, XIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { BotAvatar } from "./BotAvatar";
import type { BotActivity } from "./botsApi";
import { BOT_ACTIVITY_STRINGS, BOT_MANAGE_STRINGS } from "./botsStrings";
import type { ViewBot } from "./BotView";
import type { ReadAreaState } from "./trustbotReadGrant";
import { CourierThreads } from "./courier/CourierThreads";

const BotAdvanced = lazy(() => import("./BotAdvanced"));

function AdvancedDisclosure({ bot, tcw, feedAccess }: Pick<BotPanelProps, "bot" | "tcw" | "feedAccess">) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <section className="rounded-2xl border border-border/70 bg-card/60">
      <h3>
        <button
          type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(current => !current)}
          className="flex min-h-11 w-full items-center justify-between gap-2 rounded-2xl px-3 text-callout font-medium text-foreground hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          Advanced
          <ChevronDownIcon aria-hidden className={cn("size-4 text-muted-foreground", open && "rotate-180")} />
        </button>
      </h3>
      <div id={id} hidden={!open}>
        {open ? (
          <Suspense fallback={<p role="status" className="px-3 pb-3 text-callout text-muted-foreground">Loading settings…</p>}>
            <BotAdvanced bot={bot} tcw={tcw} feedAccess={feedAccess} />
          </Suspense>
        ) : null}
      </div>
    </section>
  );
}

/** "Ran 3 commands", "Changed 1 file": the line for one activity record. */
export function activityText({ verb, count }: Pick<BotActivity, "verb" | "count">): string {
  return verb === "ran_commands" ? BOT_ACTIVITY_STRINGS.ranCommands(count) : BOT_ACTIVITY_STRINGS.changedFiles(count);
}

const timeOf = (at: string) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export interface BotPanelProps {
  bot: ViewBot;
  tcw?: TinyCloudWeb;
  feedAccess?: ReadAreaState;
  activity: readonly BotActivity[];
  /** The bot's computer is running: a turn is in flight. */
  awake: boolean;
  /** In the column the panel carries its own name and Close; in a sheet the sheet's title is the name. */
  onClose?: () => void;
  /** Edit (name, shape, colour). Absent when the bot cannot be changed from here. */
  onEdit?: () => void;
  /** Delete bot. Absent on Main, and when the bot cannot be changed from here. */
  onDelete?: () => void;
  /** Main bot access, web, asks, Courier and New chat settings. */
  mainSettings?: ReactNode;
}

export function BotPanel({ bot, tcw, feedAccess, activity, awake, onClose, onEdit, onDelete, mainSettings }: BotPanelProps) {
  const newestFirst = [...activity].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return (
    <div data-bot-panel={bot.key} className="flex min-w-0 flex-col">
      {onClose ? (
        <div className="flex h-14 shrink-0 items-center justify-between border-b border-border/60 px-4">
          <span className="text-callout font-medium text-foreground">Inspector</span>
          <button
            type="button"
            onClick={onClose}
            aria-label={BOT_ACTIVITY_STRINGS.closePanel}
            className="tap-transparent -mr-1 flex size-8 items-center justify-center rounded-full text-muted-foreground hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <XIcon className="size-4" />
          </button>
        </div>
      ) : null}
      <div className="flex min-w-0 flex-col gap-5 px-4 pb-6 pt-4">
        <div className="flex items-center gap-3">
          <BotAvatar bot={bot.face} size={68} motion="auto" interactive primary={bot.key === "main"} decorative />
          <div className="min-w-0 flex-1">
            {onClose ? <h2 className="truncate text-body font-medium text-foreground">{bot.name}</h2> : null}
            <p className="text-meta text-muted-foreground">TinyCloud One assistant</p>
            <p className="mt-0.5 flex items-center gap-1.5 text-meta text-muted-foreground" data-bot-environment="">
              <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", awake ? "bg-amber-500 motion-safe:animate-pulse" : "bg-emerald-500")} />
              <span className="truncate">{BOT_ACTIVITY_STRINGS.environmentRow(bot.private ? "private" : "regular", awake, bot.runtime)}</span>
            </p>
          </div>
        </div>
        <AdvancedDisclosure
          key={JSON.stringify([bot.key, bot.private, tcw?.did, tcw?.spaceId])}
          bot={bot} tcw={tcw} feedAccess={feedAccess}
        />
        {mainSettings ? (
          <section className="flex flex-col gap-5 border-t border-border/60 pt-4" data-bots-main-settings="">
            {mainSettings}
          </section>
        ) : null}
        <section className="flex flex-col gap-2 border-t border-border/60 pt-4">
          <h3 className="text-meta font-medium text-muted-foreground">{BOT_ACTIVITY_STRINGS.activity}</h3>
          {newestFirst.length === 0 ? (
            <p className="text-callout text-muted-foreground">{BOT_ACTIVITY_STRINGS.noActivity}</p>
          ) : (
            <ul className="flex flex-col divide-y divide-border/70">
              {newestFirst.map((item) => (
                <li key={item.id} data-bot-activity-row={item.id} className="flex items-baseline justify-between gap-3 py-2 text-callout">
                  <span>{activityText(item)}</span>
                  <time dateTime={item.at} className="shrink-0 text-meta text-muted-foreground">{timeOf(item.at)}</time>
                </li>
              ))}
            </ul>
          )}
        </section>
        {bot.key === "main" && bot.private ? (
          <div className="border-t border-border/60 pt-4">
            <CourierThreads />
          </div>
        ) : null}
        {onEdit || onDelete ? (
          <div className="flex flex-col gap-2 border-t border-border/60 pt-4">
            {onEdit ? <Button type="button" variant="outline" className="rounded-xl" onClick={onEdit}>{BOT_MANAGE_STRINGS.edit}</Button> : null}
            {onDelete ? <Button type="button" variant="outline" className="rounded-xl text-destructive" onClick={onDelete}>{BOT_MANAGE_STRINGS.deleteBot}</Button> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
