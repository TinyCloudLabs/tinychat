import type { MetricItem, MetricsBlock } from "../adaptive/types";
import { AdaptiveImageEl } from "./AdaptiveImageEl";

function sparklinePath(values: readonly number[], width = 128, height = 32, pad = 4): string {
  if (values.length < 2) return "";
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const usableW = width - pad * 2;
  const usableH = height - pad * 2;
  return values
    .map((val, i) => {
      const x = pad + (i / (values.length - 1)) * usableW;
      const y = height - pad - ((val - min) / span) * usableH;
      return `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(" ");
}

function deltaToneClass(tone?: MetricItem["tone"]): string {
  if (tone === "warn") return "text-[var(--af-status-warn-ink)]";
  if (tone === "neutral") return "text-[var(--af-ink-meta)]";
  return "text-[var(--af-status-ok-ink)]";
}

export function MetricsBlockView({
  block,
  metaLabel,
  frameless = false,
}: {
  block: MetricsBlock;
  metaLabel?: string;
  frameless?: boolean;
}) {
  const hasBanner = !!block.image;
  return (
    <section
      data-adaptive-block="metrics"
      aria-label={block.title ?? "Metrics"}
      className={frameless ? "" : hasBanner ? "af-block-surface overflow-hidden !p-0" : "af-block-surface"}
    >
      {block.image && (
        <div
          className={`relative h-[196px] overflow-hidden bg-[var(--af-bg-surface-hover)] sm:h-[236px] ${
            frameless ? "-mx-5 mb-6 cq:-mx-7" : "w-full"
          }`}
        >
          <AdaptiveImageEl image={block.image} className="size-full" />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0"
            style={{ background: "linear-gradient(180deg, rgba(29,29,31,0.04) 0%, rgba(29,29,31,0.34) 100%)" }}
          />
          {block.image.caption && (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between px-5 pb-4 cq:px-7 sm:pb-5">
              <span className="inline-flex items-center rounded-full bg-[#1d1d1f]/40 px-3 py-1 text-[12px] font-medium leading-[16px] text-white backdrop-blur-md">
                {block.image.caption}
              </span>
            </div>
          )}
        </div>
      )}

      <div className={!frameless && hasBanner ? "p-6 sm:p-8" : ""}>
        {block.title && <h3 className="af-block-heading">{block.title}</h3>}
        {metaLabel && <p className="af-block-meta">{metaLabel}</p>}
        {block.summary && (
          <p className="mt-3.5 max-w-[60ch] text-[15px] leading-[22px] text-[var(--af-ink-meta)]">
            {block.summary}
          </p>
        )}

        <div className="mt-7 grid grid-cols-2 gap-x-6 gap-y-7 sm:mt-8 sm:grid-cols-3 sm:gap-x-9 sm:gap-y-8">
          {block.items.map((item, idx) => (
            <div key={`${item.label}-${idx}`} className="min-w-0">
              <p className="text-[13px] leading-[18px] text-[var(--af-ink-meta)]">{item.label}</p>
              <div className="mt-2.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className="tnum inline-flex items-center gap-1.5 text-[24px] font-semibold leading-[30px] tracking-[-0.5px] text-[var(--af-ink-primary)] sm:text-[26px] sm:leading-[32px]">
                  {item.value}
                </span>
                {item.delta && (
                  <span className={`text-[12px] font-medium leading-[16px] ${deltaToneClass(item.tone)}`}>
                    {item.delta}
                  </span>
                )}
              </div>
              {item.sparkline && item.sparkline.length >= 3 && (
                <svg
                  className="mt-3 block h-8 w-full max-w-[128px] overflow-visible"
                  viewBox="0 0 128 32"
                  aria-hidden="true"
                >
                  <path
                    d={sparklinePath(item.sparkline)}
                    fill="none"
                    stroke="var(--af-stroke-sparkline)"
                    strokeWidth="1.35"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              )}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
