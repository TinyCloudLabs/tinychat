// The working indicator (TC-4382): the bot's Cloud Companion character drawn in its working state when motion is
// allowed, and serene greeting state when reduced-motion is active. The step text beside it is announced politely.
import { useSyncExternalStore } from "react";

import { PrivateCloudCharacter } from "@/home/PrivateCloudCharacter";
import { cn } from "@/lib/utils";
import { MAIN_BOT, resolveBotShapeColour, type BotFace, type ShapedBotFace } from "./BotAvatar";
import { colourToCloudTint, shapeToCloudAccessory } from "./botCloudAppearance";
import { BOT_COLOURS } from "./botShapes";
import "./botWorking.css";

/** A bot's icon as the avatar takes it: the main bot's first icon or a shape and colour its owner picked. */
export type WorkingBot = BotFace | (ShapedBotFace & { key?: string });

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";
const watchMotion = (onChange: () => void) => {
  const query = globalThis.matchMedia?.(REDUCED_MOTION);
  query?.addEventListener("change", onChange);
  return () => query?.removeEventListener("change", onChange);
};
/** No motion wherever the reader's setting cannot be read. */
const motionReduced = () => globalThis.matchMedia?.(REDUCED_MOTION).matches ?? true;

/** True where the reader allows motion. The stylesheet checks the same setting itself. */
export function useWorkingMotion(): boolean {
  return !useSyncExternalStore(watchMotion, motionReduced, () => true);
}

interface BotWorkingMarkProps {
  bot: WorkingBot;
  size?: number;
  className?: string;
}

/** The icon with the working indicator. Decorative: the step text beside it or the bot's name says the rest. */
export function BotWorkingMark({ bot, size = 28, className }: BotWorkingMarkProps) {
  const motion = useWorkingMotion();
  const face = !("icon" in bot) && bot.key === "main" && bot.name === MAIN_BOT.name && bot.shape === "pebble" && bot.colour === "blue"
    ? MAIN_BOT : bot;
  const { shape, colour } = resolveBotShapeColour(face);
  const hue = "icon" in face ? face.hue : BOT_COLOURS[colour];
  const tint = colourToCloudTint(colour);
  const accessory = shapeToCloudAccessory(shape);
  return (
    <span
      aria-hidden
      data-bot-working=""
      {...(motion ? { "data-motion": "" } : {})}
      className={cn("tc-bot-working relative inline-flex shrink-0 items-center justify-center", className)}
      style={{ width: size, height: size, fontSize: size, ["--tc-working-hue" as string]: hue }}
    >
      <PrivateCloudCharacter
        mood={motion ? "working" : "greeting"}
        tint={tint}
        accessory={accessory}
        pixelSize={size}
        interactive={false}
        staticMotion={!motion}
      />
    </span>
  );
}

interface BotWorkingStatusProps extends BotWorkingMarkProps {
  /** The step in progress, in the owner's words (workingStep.ts). */
  step: string;
}

/** The waiting row: the mark, then the step text. A screen reader hears the text once each time it changes. */
export function BotWorkingStatus({ bot, size = 28, step, className }: BotWorkingStatusProps) {
  const motion = useWorkingMotion();
  return (
    <div data-bot-working-row="" className={cn("tc-bot-working-row flex min-w-0 items-center gap-3", className)}>
      <BotWorkingMark bot={bot} size={size} />
      <span
        role="status"
        aria-live="polite"
        {...(motion ? { "data-motion": "" } : {})}
        className="tc-bot-working-text min-w-0 text-callout"
      >
        {step}
      </span>
    </div>
  );
}
