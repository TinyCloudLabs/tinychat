// Bot character icons backed by @winkfold/avatars/blocks (MIT), keeping the 13 shape IDs and 11 colour IDs
// aligned with backend/src/bot-catalog.ts so persisted bot rosters stay 100% compatible.
import { BlocksAvatar, type AvatarMotion, type BlockAvatarId } from "@winkfold/avatars/blocks";
import "@winkfold/avatars/styles/blocks.css";

import { cn } from "@/lib/utils";

export const BOT_SHAPES = [
  "pebble",
  "sprout",
  "drop",
  "clover",
  "bloom",
  "cloud",
  "ghost",
  "bean",
  "comet",
  "petal",
  "squish",
  "moon",
  "star",
] as const;

export type ShapeId = (typeof BOT_SHAPES)[number];

export const BOT_COLOURS = {
  blue: 248,
  teal: 186,
  green: 155,
  lime: 125,
  yellow: 96,
  orange: 63,
  red: 26,
  pink: 352,
  purple: 308,
  indigo: 275,
  slate: 226,
} as const;

export type ColourId = keyof typeof BOT_COLOURS;
export const BOT_COLOUR_IDS = Object.keys(BOT_COLOURS) as ColourId[];

/** Distinct Winkfold block characters mapped 1-to-1 from the backend-persisted shape IDs. */
export const BOT_SHAPE_WINKFOLD: Record<ShapeId, BlockAvatarId> = {
  pebble: "blocks/bright-eyed",
  sprout: "blocks/ecstatic-pop",
  drop: "blocks/shy-glance",
  clover: "blocks/wink-swagger",
  bloom: "blocks/zen-bliss",
  cloud: "blocks/snooze-drift",
  ghost: "blocks/mischievous-plot",
  bean: "blocks/cheeky-bleb",
  comet: "blocks/dizzy-scale",
  petal: "blocks/side-eye-smirk",
  squish: "blocks/manic-glee",
  moon: "blocks/unbothered-lids",
  star: "blocks/tall-deadpan",
};

/** Saturated character fills with crisp contrast against Winkfold's #FAFAFA sclera and #1F1F1F pupils. */
export const BOT_COLOUR_HEX: Record<ColourId, string> = {
  blue: "#5EB8F5",
  teal: "#2BB5B0",
  green: "#34C77B",
  lime: "#8BD435",
  yellow: "#F2C230",
  orange: "#F58A38",
  red: "#F05A5A",
  pink: "#F06595",
  purple: "#9B6BF2",
  indigo: "#5E72EB",
  slate: "#6E8098",
};

export interface BotShapeProps {
  shape: ShapeId;
  size: number;
  colour?: ColourId;
  motion?: AvatarMotion;
  interactive?: boolean;
  className?: string;
}

export function BotShape({ shape, size, colour = "blue", motion = "off", interactive = false, className }: BotShapeProps) {
  return (
    <BlocksAvatar
      avatar={BOT_SHAPE_WINKFOLD[shape]}
      size={size}
      colors={[BOT_COLOUR_HEX[colour]]}
      shape="squircle"
      motion={motion}
      interactive={interactive}
      embedStyles={false}
      aria-hidden="true"
      className={cn("block shrink-0", className)}
    />
  );
}
