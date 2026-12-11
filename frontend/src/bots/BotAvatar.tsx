// A bot's avatar: animated Winkfold character icon in its chosen colour. While working, a ring turns around it.
import type { AvatarMotion } from "@winkfold/avatars/blocks";
import { SparklesIcon, StarIcon, type LucideIcon } from "lucide-react";

import { cn } from "@/lib/utils";
import { BOT_COLOURS, BotShape, type ColourId, type ShapeId } from "./botShapes";
import { BOTS_STRINGS } from "./botsStrings";

export interface BotFace {
  name: string;
  /** oklch hue in degrees. */
  hue: number;
  icon: LucideIcon;
  shape?: ShapeId;
  colour?: ColourId;
}

export const MAIN_BOT: BotFace = {
  name: BOTS_STRINGS.mainName,
  hue: BOT_COLOURS.blue,
  icon: SparklesIcon,
  shape: "pebble",
  colour: "blue",
};

export interface ShapedBotFace {
  name: string;
  shape: ShapeId;
  colour: ColourId;
}

interface BotAvatarProps {
  bot: BotFace | (ShapedBotFace & { key?: string });
  working?: boolean;
  size?: number;
  /** Hidden from screen readers where the bot's name is already said beside it. */
  decorative?: boolean;
  /** Renders the crisp primary-bot star badge in the top-right corner (Juice Hub / sidebar). */
  primary?: boolean;
  /** Winkfold animation mode (defaults to "hover" for calm chrome, "auto" in hero/preview spots). */
  motion?: AvatarMotion;
  /** Cursor eye-tracking on Winkfold blocks avatars. */
  interactive?: boolean;
  className?: string;
}

export function resolveBotShapeColour(bot: BotAvatarProps["bot"]): { shape: ShapeId; colour: ColourId } {
  if ("shape" in bot && bot.shape && bot.colour) {
    return { shape: bot.shape, colour: bot.colour };
  }
  return { shape: "pebble", colour: "blue" };
}

export function BotAvatar({
  bot,
  working = false,
  size = 40,
  decorative = false,
  primary = false,
  motion = "hover",
  interactive = false,
  className,
}: BotAvatarProps) {
  const { shape, colour } = resolveBotShapeColour(bot);
  const badgeSize = Math.max(12, Math.round(size * 0.25));
  const starSize = Math.max(7, Math.round(badgeSize * 0.56));
  return (
    <span
      className={cn("relative inline-flex shrink-0 items-center justify-center", className)}
      style={{ width: size, height: size }}
      {...(decorative
        ? { "aria-hidden": true }
        : { role: "img", "aria-label": working ? BOTS_STRINGS.working(bot.name) : bot.name })}
    >
      <BotShape shape={shape} colour={colour} size={size} motion={motion} interactive={interactive} />
      {primary ? (
        <span
          aria-hidden
          data-bot-primary-badge=""
          className="pointer-events-none absolute -right-0.5 -top-0.5 flex items-center justify-center rounded-full border border-border bg-card text-[#3298ff] shadow-xs"
          style={{ width: badgeSize, height: badgeSize }}
        >
          <StarIcon className="fill-current" style={{ width: starSize, height: starSize }} strokeWidth={1.5} />
        </span>
      ) : null}
      {working ? (
        <span
          aria-hidden
          data-bot-working=""
          className="pointer-events-none absolute -inset-[3px] rounded-[28%] border-[1.5px] border-foreground/10 border-t-foreground/60 motion-safe:animate-[spin_1.6s_linear_infinite]"
        />
      ) : null}
    </span>
  );
}
