import { memo, useMemo } from "react";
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
export const AdaptiveBlocks = memo(function AdaptiveBlocks({
  payload,
  cardKey,
  nowMs,
  trusted = false,
  frameless = false,
  onLogSession,
  onDiscussWithMain,
  onOpenCardRef,
}: {
  payload: unknown;
  cardKey: string;
  nowMs: number;
  trusted?: boolean;
  /** When true, the outer card owns the surface and radius so blocks render directly without nested boxes. */
  frameless?: boolean;
  onLogSession?: (event: TimerLogEvent) => Promise<void> | void;
  onDiscussWithMain?: (prompt: string) => void;
  onOpenCardRef?: (ref: { sourceId: string; cardId: string }) => void;
}) {
  const blocks = useMemo(() => parseAdaptiveBlocks(payload), [payload]);
  const metaLabel = useMemo(() => windowMetaLabel(payload), [payload]);
  if (blocks.length === 0) return null;
  const singleBlock = blocks.length === 1;

  return (
    <div
      data-adaptive-blocks=""
      className={frameless ? "mt-4 flex flex-col divide-y divide-[var(--af-border-subtle)]" : "mt-4 flex flex-col gap-4"}
    >
      {blocks.map((block, index) => {
        const blockClass = frameless && index > 0 ? "pt-6" : "";
        let node: React.ReactNode;
        switch (block.type) {
          case "carousel":
            node = (
              <CarouselBlockView
                block={block}
                frameless={frameless}
                trusted={trusted}
                onDiscussWithMain={onDiscussWithMain}
              />
            );
            break;
          case "timer":
            node = (
              <TimerBlockView
                block={block}
                cardKey={cardKey}
                metaLabel={metaLabel}
                frameless={frameless}
                trusted={trusted}
                onLogSession={onLogSession}
              />
            );
            break;
          case "metrics":
            node = (
              <MetricsBlockView
                block={block}
                metaLabel={metaLabel}
                frameless={frameless}
              />
            );
            break;
          case "schedule":
            node = (
              <ScheduleBlockView
                block={block}
                nowMs={nowMs}
                metaLabel={metaLabel}
                frameless={frameless}
              />
            );
            break;
          case "excerpt":
            node = (
              <ExcerptBlockView
                block={block}
                metaLabel={metaLabel}
                frameless={frameless && singleBlock}
                trusted={trusted}
                onDiscussWithMain={onDiscussWithMain}
              />
            );
            break;
          case "digest":
            node = (
              <DigestBlockView
                block={block}
                metaLabel={metaLabel}
                frameless={frameless}
                onOpenCardRef={onOpenCardRef}
              />
            );
            break;
        }
        return (
          <div key={`${block.type}-${index}`} className={blockClass || undefined}>
            {node}
          </div>
        );
      })}
    </div>
  );
});
