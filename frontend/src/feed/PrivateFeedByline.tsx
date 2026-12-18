import type { ReactNode } from "react";
import { BotAvatar } from "@/bots/BotAvatar";
import type { NavBot } from "@/bots/botsNav";
import "./feedAuthor.css";

// Only the owner's roster supplies a cloud. A card's text or display name
// must never be enough to give a connected agent a private bot's identity.
export function PrivateFeedByline({ bot, kind, working, compact, children }: {
  bot?: Pick<NavBot, "name" | "face">;
  kind?: "For review" | "Private brief";
  working?: boolean;
  compact?: boolean;
  children?: ReactNode;
}) {
  return (
    <span className={`flex min-w-0 items-center text-sm ${compact ? "flex-1 gap-2.5" : "gap-3"}`}>
      {bot && <BotAvatar bot={bot.face} decorative motion="off" size={compact ? 40 : 56} working={working} className="tc-feed-cloud" />}
      <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3">
        <span className="min-w-0">
          <bdi className={`block font-semibold ${compact ? "truncate" : "text-base"}`}>{bot?.name ?? "One assistant unavailable"}</bdi>
          {kind && <span className="text-muted-foreground">{kind === "Private brief" ? "TinyCloud One · Private brief" : kind}</span>}
        </span>
        {children}
      </span>
    </span>
  );
}
