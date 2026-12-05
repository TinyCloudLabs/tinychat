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

export function LaterTodayDrawer({
  items,
  urgentOverride,
  title = "Later today",
  subtitle,
  variant = "later-today",
}: {
  items: readonly LaterTodayItem[];
  urgentOverride?: UrgentOverrideConfig;
  title?: string;
  subtitle?: string;
  variant?: "later-today" | "seen-earlier";
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  if (items.length === 0) return null;

  const defaultNote = !urgentOverride?.enabled
    ? "Held for their windows"
    : urgentOverride.maxPriority === 0
      ? "Held for their windows · Only P0 urgent alerts break through quiet windows"
      : `Held for their windows · P0–P${urgentOverride.maxPriority} alerts break through quiet windows`;

  const note = subtitle ?? defaultNote;
  const dataAttr =
    variant === "seen-earlier"
      ? { "data-seen-earlier-drawer": "" }
      : { "data-later-today-drawer": "" };

  return (
    <section
      {...dataAttr}
      aria-labelledby={`${bodyId}-heading`}
      className="overflow-hidden rounded-[24px] bg-[var(--af-bg-surface)] px-5 py-2 sm:rounded-[28px] sm:px-8 sm:py-3"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((current) => !current)}
        className={`flex min-h-[72px] w-full items-center justify-between gap-4 text-left sm:min-h-[80px] ${focusRing}`}
      >
        <div className="min-w-0">
          <h2
            id={`${bodyId}-heading`}
            className="text-[20px] font-medium leading-[26px] tracking-[-0.5px] text-[var(--af-ink-drawer)] sm:text-[24px] sm:leading-[30px] sm:tracking-[-0.6px]"
          >
            {title} ({items.length})
          </h2>
          <p className="mt-1 text-[13px] leading-[18px] text-[var(--af-ink-drawer-note)]">
            {note}
          </p>
        </div>

        <svg
          className={`size-6 shrink-0 text-[var(--af-ink-drawer)] transition-transform duration-200 ${open ? "rotate-90" : ""}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="9 6 15 12 9 18" />
        </svg>
      </button>

      {open && (
        <div id={bodyId} className="border-t border-[var(--af-border-subtle)] pb-4 pt-4">
          <ul className="flex flex-col gap-3.5">
            {items.map((item) => (
              <li key={item.key} className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={item.onOpen}
                  className={`flex min-w-0 flex-1 items-baseline justify-between gap-4 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-[var(--af-bg-surface-hover)] ${focusRing}`}
                >
                  <span className="min-w-0">
                    <span className="block truncate text-[15px] font-medium leading-[21px] text-[var(--af-ink-primary)]">
                      {item.title}
                    </span>
                    <span className="block text-[12.5px] leading-[17px] text-[var(--af-ink-meta)]">
                      {item.author}
                    </span>
                  </span>
                  <span className="shrink-0 whitespace-nowrap text-[13px] leading-[18px] text-[var(--af-ink-meta)]">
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
