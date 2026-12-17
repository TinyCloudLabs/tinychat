import type { ReactNode } from "react";
import { BotAvatar } from "@/bots/BotAvatar";
import type { NavBot } from "@/bots/botsNav";
import "./feedAuthor.css";

// Only the owner's roster supplies a cloud. A card's text or display name
// must never be enough to give a connected agent a private bot's identity.
export function PrivateFeedByline({ bot, kind, working, children }: {
  bot?: Pick<NavBot, "name" | "face">;
  kind: "For review" | "Suggestion" | "Private post" | "Private brief";
  working?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-3 text-sm">
      {bot && <BotAvatar bot={bot.face} decorative motion="off" size={56} working={working} className="tc-feed-cloud" />}
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3">
        <div className="min-w-0">
          <bdi className="block text-base font-semibold">{bot?.name ?? "One assistant unavailable"}</bdi>
          <span className="text-muted-foreground">TinyCloud One · {kind}</span>
        </div>
        {children}
      </div>
    </div>
  );
}
