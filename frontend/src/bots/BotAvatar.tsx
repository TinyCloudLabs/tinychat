// A bot's avatar: volumetric Cloud Companion character in its chosen tint and accessory.
import { SparklesIcon, StarIcon, type LucideIcon } from "lucide-react";

import { PrivateCloudCharacter } from "@/home/PrivateCloudCharacter";
import { cn } from "@/lib/utils";
import { colourToCloudTint, shapeToCloudAccessory } from "./botCloudAppearance";
import { BOT_COLOURS, type ColourId, type ShapeId } from "./botShapes";
import { BOTS_STRINGS } from "./botsStrings";

export type AvatarMotion = "auto" | "hover" | "off";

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
  hue: 250,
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
  /** Renders the crisp primary-bot star badge in the top-right corner (Hub / sidebar). */
  primary?: boolean;
  /** Animation mode ("off" pauses idle/ambient motion). */
  motion?: AvatarMotion;
  /** Cursor eye-tracking & click reactions on interactive surfaces. */
  interactive?: boolean;
  className?: string;
}

export function resolveBotShapeColour(bot: BotAvatarProps["bot"]): { shape: ShapeId; colour: ColourId } {
  if ("icon" in bot) {
    return { shape: bot.shape ?? "pebble", colour: bot.colour ?? "blue" };
  }
  return { shape: bot.shape, colour: bot.colour };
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
  const face = !("icon" in bot) && bot.key === "main" && bot.name === MAIN_BOT.name && bot.shape === "pebble" && bot.colour === "blue"
    ? MAIN_BOT : bot;
  const { shape, colour } = resolveBotShapeColour(face);
  const tint = colourToCloudTint(colour);
  const accessory = shapeToCloudAccessory(shape);
  const hue = "icon" in face ? face.hue : BOT_COLOURS[colour];
  const badgeSize = Math.max(12, Math.round(size * 0.25));
  const starSize = Math.max(7, Math.round(badgeSize * 0.56));

  return (
    <span
      className={cn("relative inline-flex shrink-0 items-center justify-center", className)}
      style={{ width: size, height: size, ["--tc-avatar-hue" as string]: hue }}
      {...(decorative
        ? { "aria-hidden": true }
        : { role: "img", "aria-label": working ? BOTS_STRINGS.working(bot.name) : bot.name })}
    >
      <PrivateCloudCharacter
        mood={working ? "working" : "greeting"}
        tint={tint}
        accessory={accessory}
        pixelSize={size}
        interactive={interactive}
        staticMotion={motion === "off"}
      />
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
      {working ? <span aria-hidden data-bot-working="" className="sr-only" /> : null}
    </span>
  );
}
