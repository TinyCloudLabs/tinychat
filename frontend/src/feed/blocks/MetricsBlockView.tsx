import type { MetricItem, MetricsBlock } from "../adaptive/types";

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
}: {
  block: MetricsBlock;
  metaLabel?: string;
}) {
  return (
    <section
      data-adaptive-block="metrics"
      aria-label={block.title ?? "Metrics"}
      className="af-block-surface"
    >
      {block.title && <h3 className="af-block-heading">{block.title}</h3>}
      {metaLabel && <p className="af-block-meta">{metaLabel}</p>}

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
    </section>
  );
}
