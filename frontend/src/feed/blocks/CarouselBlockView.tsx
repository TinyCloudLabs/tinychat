import { useCallback, useRef, useState, type KeyboardEvent, type TouchEvent } from "react";
import type { CarouselBlock, CarouselSlide } from "../adaptive/types";
import { focusRing, InlineText } from "../cardKit";
import { AdaptiveImageEl } from "./AdaptiveImageEl";

function isLightSlide(slide: CarouselSlide): boolean {
  return slide.kind === "figure" || slide.kind === "points";
}

function aspectClass(aspect?: CarouselBlock["aspect"]): string {
  if (aspect === "1:1") return "aspect-square";
  if (aspect === "16:9") return "aspect-video";
  return "aspect-[4/5]";
}

/**
 * InstaXiv-inspired swipeable 1/N visual carousel built in the Juice Adaptive Feed system.
 * Supports segmented top progress bars, `<`/`>` controls, touch swipe, keyboard arrows,
 * cover art slides, framed figure/photo slides, numbered 1-2-3 takeaway slides, and quotes.
 */
export function CarouselBlockView({
  block,
  frameless = false,
  trusted = false,
  onDiscussWithMain,
}: {
  block: CarouselBlock;
  frameless?: boolean;
  trusted?: boolean;
  onDiscussWithMain?: (prompt: string) => void;
}) {
  const [index, setIndex] = useState(0);
  const [openingChat, setOpeningChat] = useState(false);
  const touchStartX = useRef<number | null>(null);
  const total = block.slides.length;
  const clampedIndex = Math.min(index, Math.max(0, total - 1));
  const current = block.slides[clampedIndex]!;
  const light = isLightSlide(current);

  const go = useCallback(
    (next: number) => {
      setIndex(Math.max(0, Math.min(total - 1, next)));
    },
    [total],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      go(clampedIndex + 1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      go(clampedIndex - 1);
    }
  };

  const onTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    touchStartX.current = event.touches[0]?.clientX ?? null;
  };

  const onTouchEnd = (event: TouchEvent<HTMLDivElement>) => {
    if (touchStartX.current === null) return;
    const endX = event.changedTouches[0]?.clientX ?? touchStartX.current;
    const delta = endX - touchStartX.current;
    touchStartX.current = null;
    if (Math.abs(delta) < 36) return;
    if (delta < 0) go(clampedIndex + 1);
    else go(clampedIndex - 1);
  };

  return (
    <section
      data-adaptive-block="carousel"
      aria-label={block.topic}
      className={frameless ? "-mx-5 cq:-mx-7" : "af-block-surface !p-4 sm:!p-6"}
    >
      <div
        role="region"
        tabIndex={0}
        aria-roledescription="carousel"
        aria-label={`${block.topic} slides`}
        onKeyDown={onKeyDown}
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
        className={`relative flex w-full select-none flex-col overflow-hidden ${
          frameless
            ? `${block.aspect === "16:9" ? "aspect-video" : block.aspect === "1:1" ? "aspect-square max-h-[620px]" : "aspect-[4/5] max-h-[620px]"}`
            : `mx-auto max-w-[460px] rounded-[22px] ${aspectClass(block.aspect)}`
        } ${
          light ? "bg-white text-[var(--af-ink-primary)] dark:bg-[#191920]" : "bg-[var(--af-bg-reflection)] text-[var(--af-ink-reflection-title)]"
        } ${focusRing}`}
      >
        {/* Top segmented progress bar + topic pill + 1/N counter */}
        <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex flex-col gap-2.5 px-4 pb-3 pt-3.5">
          <div
            role="tablist"
            aria-label="Slide progress"
            className="pointer-events-auto grid gap-1.5"
            style={{ gridTemplateColumns: `repeat(${total}, minmax(0, 1fr))` }}
          >
            {block.slides.map((_, slideIdx) => {
              const filled = slideIdx <= clampedIndex;
              return (
                <button
                  key={slideIdx}
                  type="button"
                  role="tab"
                  aria-selected={slideIdx === clampedIndex}
                  aria-label={`Go to slide ${slideIdx + 1}`}
                  onClick={() => go(slideIdx)}
                  className="flex h-3 items-center p-0"
                >
                  <span
                    className={`h-[2.5px] w-full overflow-hidden rounded-full transition-colors ${
                      light ? "bg-[#1d1d1f]/15 dark:bg-white/20" : "bg-white/25"
                    }`}
                  >
                    <span
                      className={`block h-full rounded-full transition-[width] duration-300 ${
                        light ? "bg-[var(--af-accent)]" : "bg-white"
                      }`}
                      style={{ width: filled ? "100%" : "0%" }}
                    />
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center justify-between gap-2">
            <span
              className={`inline-flex max-w-[72%] items-center truncate rounded-full border px-3 py-1 text-[12px] font-medium leading-[16px] backdrop-blur-md transition-colors ${
                light
                  ? "border-[var(--af-border-subtle)] bg-white/85 text-[var(--af-ink-primary)] dark:bg-[#23232c]/90"
                  : "border-[#f5f5ff]/15 bg-[#252355]/65 text-[var(--af-ink-reflection-title)]"
              }`}
            >
              {block.topic}
            </span>
            <span
              data-testid="carousel-counter"
              aria-live="polite"
              className={`tnum shrink-0 rounded-full px-2.5 py-1 text-[12px] font-medium leading-[16px] backdrop-blur-md transition-colors ${
                light
                  ? "bg-[#1d1d1f]/[0.06] text-[var(--af-ink-meta)] dark:bg-white/10"
                  : "bg-[#252355]/65 text-[var(--af-ink-reflection-title)]"
              }`}
            >
              {clampedIndex + 1} / {total}
            </span>
          </div>
        </div>

        {/* Left / Right navigation arrows */}
        <button
          type="button"
          disabled={clampedIndex === 0}
          onClick={() => go(clampedIndex - 1)}
          aria-label="Previous slide"
          className={`absolute left-3 top-1/2 z-20 inline-flex size-9 -translate-y-1/2 items-center justify-center rounded-full border backdrop-blur-md transition-all disabled:pointer-events-none disabled:opacity-25 ${
            light
              ? "border-[var(--af-border-subtle)] bg-white/90 text-[var(--af-ink-primary)] hover:bg-white dark:bg-[#23232c]/90"
              : "border-white/15 bg-[#252355]/60 text-white hover:bg-[#252355]/85"
          } ${focusRing}`}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="15 18 9 12 15 6" />
          </svg>
        </button>

        <button
          type="button"
          disabled={clampedIndex === total - 1}
          onClick={() => go(clampedIndex + 1)}
          aria-label="Next slide"
          className={`absolute right-3 top-1/2 z-20 inline-flex size-9 -translate-y-1/2 items-center justify-center rounded-full border backdrop-blur-md transition-all disabled:pointer-events-none disabled:opacity-25 ${
            light
              ? "border-[var(--af-border-subtle)] bg-white/90 text-[var(--af-ink-primary)] hover:bg-white dark:bg-[#23232c]/90"
              : "border-white/15 bg-[#252355]/60 text-white hover:bg-[#252355]/85"
          } ${focusRing}`}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="9 18 15 12 9 6" />
          </svg>
        </button>

        {/* Active slide content */}
        {current.kind === "cover" && (
          <div data-slide-kind="cover" className="relative flex flex-1 flex-col justify-end px-6 pb-6 pt-20">
            {current.image && (
              <>
                <AdaptiveImageEl
                  image={current.image}
                  className="absolute inset-0 size-full opacity-55 mix-blend-luminosity"
                />
                <div
                  aria-hidden="true"
                  className="absolute inset-0"
                  style={{
                    background:
                      "linear-gradient(180deg, rgba(37,35,85,0.52) 0%, rgba(45,43,102,0.34) 38%, rgba(37,35,85,0.88) 76%, rgba(37,35,85,0.98) 100%)",
                  }}
                />
              </>
            )}

            <div className="relative z-10 flex flex-col gap-3.5">
              <h3 className="text-[26px] font-medium leading-[31px] tracking-[-0.8px] text-[var(--af-ink-reflection-title)] sm:text-[31px] sm:leading-[36px]">
                {current.headline}
              </h3>

              {current.heroStat && (
                <div className="flex items-baseline gap-2.5">
                  <span className="tnum text-[34px] font-semibold leading-none tracking-[-1px] text-[var(--af-ink-reflection-title)]">
                    {current.heroStat}
                  </span>
                  {current.heroStatLabel && (
                    <span className="text-[13px] leading-[18px] text-[var(--af-ink-reflection-body)]">
                      {current.heroStatLabel}
                    </span>
                  )}
                </div>
              )}

              {current.spectrum && (
                <div
                  aria-label={`${current.spectrum.shadow} to ${current.spectrum.gift} to ${current.spectrum.siddhi}`}
                  className="inline-flex flex-wrap items-center gap-2 self-start rounded-[14px] border border-[#f5f5ff]/15 bg-white/[0.08] px-3.5 py-2 text-[13px] leading-[18px] text-[var(--af-ink-reflection-title)]"
                >
                  <span className="text-[var(--af-ink-reflection-body)]">{current.spectrum.shadow}</span>
                  <span aria-hidden="true">→</span>
                  <span>{current.spectrum.gift}</span>
                  <span aria-hidden="true">→</span>
                  <span>{current.spectrum.siddhi}</span>
                </div>
              )}

              {current.subtitle && (
                <p className="text-[14px] leading-[20px] text-[var(--af-ink-reflection-body)]">
                  {current.subtitle}
                </p>
              )}

              <div className="mt-1 flex items-center justify-between border-t border-[#f5f5ff]/15 pt-3 text-[12px] leading-[16px] text-[var(--af-ink-reflection-body)]">
                <span>
                  {current.footer ?? `${total} slides${block.readTime ? ` · ${block.readTime}` : ""}`}
                </span>
                <span>Swipe or tap →</span>
              </div>
            </div>
          </div>
        )}

        {current.kind === "figure" && (
          <div data-slide-kind="figure" className="flex flex-1 flex-col justify-between px-5 pb-5 pt-[74px]">
            <div className="relative min-h-[200px] flex-1 overflow-hidden rounded-[16px] bg-[var(--af-bg-surface)]">
              <AdaptiveImageEl image={current.image} className="size-full" />
              {current.badge && (
                <span className="absolute left-3 top-3 rounded-full bg-[#1d1d1f]/65 px-2.5 py-1 text-[11px] font-medium text-white backdrop-blur-sm">
                  {current.badge}
                </span>
              )}
            </div>
            <div className="mt-4">
              <p className="text-[18px] font-medium leading-[24px] tracking-[-0.35px] text-[var(--af-ink-primary)] sm:text-[20px] sm:leading-[26px]">
                <InlineText text={current.caption} />
              </p>
              {(current.source || current.image.credit) && (
                <p className="mt-1.5 text-[12px] leading-[16px] text-[var(--af-ink-meta)]">
                  {current.source ?? current.image.credit}
                </p>
              )}
            </div>
          </div>
        )}

        {current.kind === "points" && (
          <div data-slide-kind="points" className="flex flex-1 flex-col justify-start overflow-y-auto px-6 pb-6 pt-[76px]">
            {current.kicker && (
              <p className="text-[12px] font-medium leading-[16px] text-[var(--af-accent)]">
                {current.kicker}
              </p>
            )}
            <h3 className="mt-1 text-[20px] font-medium leading-[26px] tracking-[-0.45px] text-[var(--af-ink-primary)] sm:text-[22px] sm:leading-[28px]">
              {current.title}
            </h3>
            <ol className="mt-4 flex flex-col gap-3.5">
              {current.items.map((item, idx) => (
                <li key={idx} className="grid grid-cols-[28px_1fr] items-start gap-3">
                  <span className="tnum text-[26px] font-medium leading-[28px] tracking-[-0.8px] text-[#d0d0d8] dark:text-white/25">
                    {idx + 1}
                  </span>
                  <div className="min-w-0">
                    <p className="text-[14px] font-medium leading-[19px] text-[var(--af-ink-primary)]">
                      {item.heading}
                    </p>
                    <p className="mt-0.5 text-[13px] leading-[18px] text-[var(--af-ink-meta)]">
                      <InlineText text={item.body} />
                    </p>
                  </div>
                </li>
              ))}
            </ol>
          </div>
        )}

        {current.kind === "quote" && (
          <div data-slide-kind="quote" className="flex flex-1 flex-col justify-between px-7 pb-7 pt-20">
            <div>
              <blockquote className="text-[19px] font-normal leading-[28px] tracking-[-0.3px] text-[var(--af-ink-reflection-title)] sm:text-[20px] sm:leading-[29px]">
                “<InlineText text={current.quote} />”
              </blockquote>
              {current.note && (
                <p className="mt-4 text-[14px] leading-[21px] text-[var(--af-ink-reflection-body)]">
                  <InlineText text={current.note} />
                </p>
              )}
            </div>

            {trusted && current.chatPrompt && onDiscussWithMain ? (
              <button
                type="button"
                onClick={() => {
                  setOpeningChat(true);
                  onDiscussWithMain(current.chatPrompt!);
                }}
                className={`inline-flex min-h-11 items-center gap-2.5 self-start rounded-full bg-white/[0.09] py-1.5 pl-1.5 pr-4 text-[13px] leading-[18px] text-[var(--af-ink-reflection-title)] transition-colors hover:bg-white/[0.16] ${focusRing}`}
              >
                <span
                  aria-hidden="true"
                  className="inline-flex size-[30px] items-center justify-center rounded-full bg-[var(--af-bg-avatar)] text-[12px] font-medium text-[var(--af-ink-primary)]"
                >
                  M
                </span>
                <span>{openingChat ? "Opening Main…" : "Discuss with Main"}</span>
              </button>
            ) : current.footer ? (
              <div className="border-t border-[#f5f5ff]/15 pt-3 text-[12px] leading-[16px] text-[var(--af-ink-reflection-body)]">
                {current.footer}
              </div>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}
