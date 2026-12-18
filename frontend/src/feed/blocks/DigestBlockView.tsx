import { useId, useState } from "react";
import type { DigestBlock, DigestItem } from "../adaptive/types";
import { focusRing, InlineText } from "../cardKit";

export type ResolveCardRef = (ref: NonNullable<DigestItem["cardRef"]>) => (() => void) | undefined;

function statusMeta(status?: DigestItem["status"]): { label: string; className: string } | null {
  if (status === "ok") return { label: "OK", className: "af-status-pill af-status-pill--ok" };
  if (status === "needs_you") return { label: "Needs you", className: "af-status-pill af-status-pill--warn" };
  if (status === "warn") return { label: "Watch", className: "af-status-pill af-status-pill--warn" };
  return null;
}

export function DigestBlockView({
  block,
  metaLabel,
  frameless = false,
  resolveCardRef,
}: {
  block: DigestBlock;
  metaLabel?: string;
  frameless?: boolean;
  resolveCardRef?: ResolveCardRef;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [openDetails, setOpenDetails] = useState<ReadonlySet<number>>(() => new Set());
  const listId = useId();

  const toggleDetail = (index: number) => {
    setOpenDetails((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  return (
    <section
      data-adaptive-block="digest"
      aria-label={block.title ?? "Agent digest"}
      className={frameless ? "py-1" : "af-block-surface"}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          {block.title && <h3 className="af-block-heading">{block.title}</h3>}
          {metaLabel && <p className="af-block-meta">{metaLabel}</p>}
        </div>

        <button
          type="button"
          aria-expanded={!collapsed}
          aria-controls={listId}
          onClick={() => setCollapsed((c) => !c)}
          className={`af-pill-btn af-pill-btn--quiet shrink-0 ${focusRing}`}
        >
          {collapsed ? "Expand" : "Collapse"}
        </button>
      </div>

      {!collapsed && (
        <div id={listId} className="mt-7 flex flex-col gap-7 sm:mt-8">
          {block.items.map((item, idx) => {
            const pill = statusMeta(item.status);
            const detailOpen = openDetails.has(idx);
            const open = item.cardRef && resolveCardRef?.(item.cardRef);
            return (
              <div key={`${item.agent}-${idx}`} className="min-w-0">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="text-[15px] font-medium leading-[21px] text-[var(--af-ink-primary)]">
                      {item.agent}
                    </span>
                    {pill && <span className={pill.className}>{pill.label}</span>}
                  </div>
                  {open ? (
                    <button
                      type="button"
                      onClick={open}
                      className={`shrink-0 text-[13px] font-medium text-[var(--af-ink-meta)] underline-offset-2 transition-colors hover:text-[var(--af-ink-primary)] hover:underline ${focusRing}`}
                    >
                      Open
                    </button>
                  ) : item.cardRef && resolveCardRef && (
                    <span className="text-[13px] text-[var(--af-ink-meta)]">Card unavailable</span>
                  )}
                </div>

                <p className="mt-2.5 text-[15px] leading-[22.5px] text-[var(--af-ink-meta)]">
                  <InlineText text={item.summary} />
                </p>

                {item.detail && (
                  <div className="mt-2">
                    <button
                      type="button"
                      aria-expanded={detailOpen}
                      onClick={() => toggleDetail(idx)}
                      className={`text-[13px] text-[var(--af-ink-meta)] underline-offset-2 transition-colors hover:text-[var(--af-ink-primary)] hover:underline ${focusRing}`}
                    >
                      {detailOpen ? "Hide details" : "Details"}
                    </button>
                    {detailOpen && (
                      <p className="mt-2 rounded-2xl border border-[var(--af-border-subtle)] px-3.5 py-2.5 text-[14px] leading-[21px] text-[var(--af-ink-primary)]">
                        <InlineText text={item.detail} />
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
