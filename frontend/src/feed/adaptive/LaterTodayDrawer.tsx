import { useId, useState, type ReactNode } from "react";
import { focusRing } from "../cardKit";
import type { UrgentOverrideConfig } from "./types";
import "../blocks/tokens.css";

export interface LaterTodayItem {
  key: string;
  title: string;
  author: string;
  reason: string;
  onOpen: () => void;
  /** Optional trailing control (e.g., toggleable SeenIndicator to restore a seen card to the active stream). */
  trailingControl?: ReactNode;
}

/** The drawer's rows built only when it opens: how many, and the rows (closed, the default, builds none). */
export interface LaterTodayItemsSource {
  count: number;
  build: () => readonly LaterTodayItem[];
}

export function LaterTodayDrawer({
  items: given,
  urgentOverride,
  title = "Later today",
  subtitle,
  variant = "later-today",
  onShowAll,
  showAllLabel = "Show all",
}: {
  items: readonly LaterTodayItem[] | LaterTodayItemsSource;
  urgentOverride?: UrgentOverrideConfig;
  title?: string;
  subtitle?: string;
  variant?: "later-today" | "seen-earlier";
  onShowAll?: () => void;
  showAllLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const count = Array.isArray(given) ? given.length : (given as LaterTodayItemsSource).count;
  if (count === 0) return null;
  const items = !open ? [] : Array.isArray(given) ? given as readonly LaterTodayItem[] : (given as LaterTodayItemsSource).build();

  const defaultNote = !urgentOverride?.enabled
    ? "Held for their windows"
    : urgentOverride.maxPriority === 0
      ? "Held for their windows · Only P0 urgent alerts break through"
      : `Held for their windows · P0–P${urgentOverride.maxPriority} alerts break through`;

  const note = subtitle ?? defaultNote;
  const dataAttr =
    variant === "seen-earlier"
      ? { "data-seen-earlier-drawer": "" }
      : { "data-later-today-drawer": "" };

  return (
    <section
      {...dataAttr}
      aria-labelledby={`${bodyId}-heading`}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-center overflow-hidden rounded-[18px] border border-[var(--af-border-subtle)] bg-[var(--af-bg-drawer)] px-[18px] sm:rounded-[20px] sm:px-6"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((current) => !current)}
        className={`flex min-h-[64px] min-w-0 w-full items-center justify-between gap-3 py-3.5 text-left ${onShowAll ? "pr-3" : "col-span-full"} ${focusRing}`}
      >
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2
              id={`${bodyId}-heading`}
              className="text-[16px] font-medium leading-[22px] tracking-[-0.25px] text-[var(--af-ink-drawer)]"
            >
              {title}
            </h2>
            <span
              aria-label={`(${count})`}
              className="inline-flex items-center rounded-full bg-[var(--af-bg-track)] px-2 py-0.5 text-[12px] font-medium leading-[16px] tabular-nums text-[var(--af-ink-meta)]"
            >
              {count}
            </span>
          </div>
          <p className="mt-[3px] text-[12px] leading-[17px] text-[var(--af-ink-drawer-note)]">
            {note}
          </p>
        </div>

        <svg
          className={`size-[18px] shrink-0 text-[var(--af-ink-meta)] transition-transform duration-200 ${open ? "rotate-90" : ""}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="9 6 15 12 9 18" />
        </svg>
      </button>

      {onShowAll && (
        <button
          type="button"
          data-later-show-all=""
          aria-label="Show all held items in feed"
          onClick={onShowAll}
          className={`inline-flex min-h-9 shrink-0 cursor-pointer items-center rounded-full border border-[var(--af-border-subtle)] bg-[var(--af-bg-surface)] px-3 text-[12.5px] font-medium text-[var(--af-accent)] transition-colors hover:bg-[var(--af-bg-surface-hover)] ${focusRing}`}
        >
          {showAllLabel}
        </button>
      )}

      {open && (
        <div id={bodyId} className="col-span-full border-t border-[var(--af-border-subtle)] pb-4 pt-3.5">
          <ul className="flex flex-col gap-3">
            {items.map((item) => (
              <li key={item.key} className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={item.onOpen}
                  className={`flex min-w-0 flex-1 items-baseline justify-between gap-4 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-[var(--af-bg-surface-hover)] ${focusRing}`}
                >
                  <span className="min-w-0">
                    <span className="block truncate text-[14px] font-medium leading-[20px] text-[var(--af-ink-primary)]">
                      {item.title}
                    </span>
                    <span className="block text-[12px] leading-[16px] text-[var(--af-ink-meta)]">
                      {item.author}
                    </span>
                  </span>
                  <span className="shrink-0 whitespace-nowrap text-[12px] leading-[16px] text-[var(--af-ink-meta)]">
                    {item.reason}
                  </span>
                </button>
                {item.trailingControl}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
