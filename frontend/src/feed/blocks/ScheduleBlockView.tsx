import { findSecrets } from "@tinyboilerplate/core/feed/sitrep";
import type { ScheduleBlock, ScheduleItem } from "../adaptive/types";
import { safeUrl } from "../feedData";
import { FeedLink } from "../FeedLink";

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function formatClock(value: string): string {
  if (HHMM_RE.test(value)) return value;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return value;
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function itemStartMs(value: string, nowMs: number): number {
  if (HHMM_RE.test(value)) {
    const [h, m] = value.split(":").map(Number);
    const d = new Date(nowMs);
    d.setHours(h ?? 0, m ?? 0, 0, 0);
    return d.getTime();
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : NaN;
}

/** Resolves explicit or clock-inferred status (`past`, `now`, `next`, `upcoming`) for every row. */
export function resolveScheduleStatuses(
  items: readonly ScheduleItem[],
  nowMs: number,
): Array<ScheduleItem["status"]> {
  const initial = items.map((item) => {
    if (item.status) return item.status;
    const startMs = itemStartMs(item.start, nowMs);
    if (!Number.isFinite(startMs)) return "upcoming";
    const endMs = item.end ? itemStartMs(item.end, nowMs) : startMs + 30 * 60_000;
    if (nowMs >= endMs) return "past";
    if (nowMs >= startMs && nowMs < endMs) return "now";
    return "upcoming";
  });

  if (initial.some((s) => s === "now" || s === "next")) return initial;
  const firstUpcoming = initial.findIndex((s) => s === "upcoming");
  if (firstUpcoming >= 0) initial[firstUpcoming] = "next";
  return initial;
}

function ScheduleIcon({ hasJoin }: { hasJoin: boolean }) {
  if (hasJoin) {
    return (
      <svg
        className="size-7 justify-self-end text-[var(--af-stroke-muted)] sm:size-8"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="4" y="5" width="16" height="15" rx="2" />
        <line x1="8" y1="3" x2="8" y2="7" />
        <line x1="16" y1="3" x2="16" y2="7" />
        <line x1="4" y1="10" x2="20" y2="10" />
        <line x1="8" y1="14" x2="16" y2="14" />
      </svg>
    );
  }
  return (
    <svg
      className="size-7 justify-self-end text-[var(--af-stroke-muted)] sm:size-8"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 6h10a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H8l-4 3V8a2 2 0 0 1 2-2z" />
      <path d="M16 10h3a2 2 0 0 1 2 2v5l-3-2h-5" />
    </svg>
  );
}

export function ScheduleBlockView({
  block,
  nowMs,
  metaLabel,
  frameless = false,
}: {
  block: ScheduleBlock;
  nowMs: number;
  metaLabel?: string;
  frameless?: boolean;
}) {
  const statuses = resolveScheduleStatuses(block.items, nowMs);

  return (
    <section
      data-adaptive-block="schedule"
      aria-label={block.title ?? "Schedule"}
      className={frameless ? "py-1" : "af-block-surface"}
    >
      {block.title && <h3 className="af-block-heading">{block.title}</h3>}
      {metaLabel && <p className="af-block-meta">{metaLabel}</p>}

      <div className="mt-7 flex flex-col gap-5 sm:mt-8 sm:gap-6">
        {block.items.map((item, idx) => {
          const status = statuses[idx];
          const isPast = status === "past";
          const safeJoin = item.joinUrl && safeUrl(item.joinUrl) && findSecrets(item.joinUrl).length === 0
            ? item.joinUrl
            : undefined;
          const timeRange = item.end ? `${formatClock(item.start)}` : formatClock(item.start);

          return (
            <div
              key={`${item.start}-${item.title}-${idx}`}
              data-schedule-status={status}
              className={`grid grid-cols-[64px_1fr_28px] items-center gap-3 sm:grid-cols-[84px_1fr_32px] sm:gap-4 ${isPast ? "opacity-45" : ""}`}
            >
              <span className="tnum text-[15px] font-medium leading-[22px] text-[var(--af-ink-time)] sm:text-[16px]">
                {timeRange}
              </span>

              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[16px] font-medium leading-[22px] tracking-[-0.3px] text-[var(--af-ink-primary)] sm:text-[17px]">
                    {item.title}
                  </span>
                  {status === "now" && <span className="af-status-pill af-status-pill--accent">Now</span>}
                  {status === "next" && <span className="af-status-pill af-status-pill--accent">Next</span>}
                </div>

                {(item.meta || safeJoin) && (
                  <p className="mt-1 text-[13px] leading-[18px] text-[var(--af-ink-meta)]">
                    {item.meta}
                    {item.meta && safeJoin ? " · " : ""}
                    {safeJoin && (
                      <FeedLink
                        href={safeJoin}
                        className="text-[var(--af-ink-join)] underline-offset-2 transition-colors hover:text-[var(--af-ink-primary)] hover:underline"
                      >
                        Join
                      </FeedLink>
                    )}
                  </p>
                )}
              </div>

              <ScheduleIcon hasJoin={!!safeJoin} />
            </div>
          );
        })}
      </div>
    </section>
  );
}
