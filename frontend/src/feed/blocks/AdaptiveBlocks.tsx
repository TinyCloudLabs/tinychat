import { useMemo } from "react";
import { parseAdaptiveBlocks, parseCardDisplay } from "../adaptive/parse";
import { CarouselBlockView } from "./CarouselBlockView";
import { DigestBlockView } from "./DigestBlockView";
import { ExcerptBlockView } from "./ExcerptBlockView";
import { MetricsBlockView } from "./MetricsBlockView";
import { ScheduleBlockView } from "./ScheduleBlockView";
import { TimerBlockView, type TimerLogEvent } from "./TimerBlockView";
import "./tokens.css";

export type { TimerLogEvent };

const WINDOW_LABELS: Record<string, string> = {
  morning: "Morning",
  workday: "Workday",
  evening: "Evening",
  night: "Night",
};

function windowMetaLabel(payload: unknown): string | undefined {
  const display = parseCardDisplay(payload);
  if (!display?.windows?.length || display.windows.length >= 3) return undefined;
  return display.windows.map((w) => WINDOW_LABELS[w] ?? w).join(" · ");
}

/**
 * Renders validated `payload.blocks` for a feed card.
 * Invalid/unknown blocks are stripped by `parseAdaptiveBlocks`; if none survive, returns `null`
 * so the card renders identically to a plain card.
 *
 * `trusted`: true for the owner's own connected agents (enables one-tap "Log session" response
 * writes and "Discuss with Main" handoff). Third-party / Courier senders pass `trusted={false}`
 * so blocks remain strictly read-only.
 */
export function AdaptiveBlocks({
  payload,
  cardKey,
  nowMs,
  trusted = false,
  onLogSession,
  onDiscussWithMain,
  onOpenCardRef,
}: {
  payload: unknown;
  cardKey: string;
  nowMs: number;
  trusted?: boolean;
  onLogSession?: (event: TimerLogEvent) => Promise<void> | void;
  onDiscussWithMain?: (prompt: string) => void;
  onOpenCardRef?: (ref: { sourceId: string; cardId: string }) => void;
}) {
  const blocks = useMemo(() => parseAdaptiveBlocks(payload), [payload]);
  const metaLabel = useMemo(() => windowMetaLabel(payload), [payload]);
  if (blocks.length === 0) return null;

  return (
    <div data-adaptive-blocks="" className="mt-4 flex flex-col gap-4">
      {blocks.map((block, index) => {
        switch (block.type) {
          case "carousel":
            return (
              <CarouselBlockView
                key={`carousel-${index}`}
                block={block}
                trusted={trusted}
                onDiscussWithMain={onDiscussWithMain}
              />
            );
          case "timer":
            return (
              <TimerBlockView
                key={`timer-${block.id}-${index}`}
                block={block}
                cardKey={cardKey}
                metaLabel={metaLabel}
                trusted={trusted}
                onLogSession={onLogSession}
              />
            );
          case "metrics":
            return (
              <MetricsBlockView
                key={`metrics-${index}`}
                block={block}
                metaLabel={metaLabel}
              />
            );
          case "schedule":
            return (
              <ScheduleBlockView
                key={`schedule-${index}`}
                block={block}
                nowMs={nowMs}
                metaLabel={metaLabel}
              />
            );
          case "excerpt":
            return (
              <ExcerptBlockView
                key={`excerpt-${index}`}
                block={block}
                metaLabel={metaLabel}
                trusted={trusted}
                onDiscussWithMain={onDiscussWithMain}
              />
            );
          case "digest":
            return (
              <DigestBlockView
                key={`digest-${index}`}
                block={block}
                metaLabel={metaLabel}
                onOpenCardRef={onOpenCardRef}
              />
            );
        }
      })}
    </div>
  );
}
