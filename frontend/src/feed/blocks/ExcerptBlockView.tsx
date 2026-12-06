import { useEffect, useId, useRef, useState } from "react";
import type { ExcerptBlock } from "../adaptive/types";
import { CardBody, focusRing, InlineText } from "../cardKit";
import { AdaptiveImageEl } from "./AdaptiveImageEl";

/** Serene floating lilac & periwinkle pebble sculpture from the Juice reflection card. */
function SculptureWell() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      return;
    }
    if (!ctx) return;

    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const count = typeof window !== "undefined" && window.innerWidth < 640 ? 20 : 28;
    const pebbles = Array.from({ length: count }, (_, i) => {
      const t = i / Math.max(1, count - 1);
      const angle = i * 2.39996;
      const spreadX = Math.sin(angle) * (0.12 + 0.16 * Math.sin(t * Math.PI));
      const spreadY = (t - 0.5) * 0.68;
      return {
        nx: 0.5 + spreadX,
        ny: 0.5 + spreadY,
        rx: 18 + (i % 5) * 6,
        ry: 14 + ((i * 3) % 5) * 5,
        rot: (i * 0.7) % (Math.PI * 2),
        phase: i * 0.65,
        speed: 0.4 + (i % 4) * 0.12,
        depth: t,
      };
    });

    let w = 0;
    let h = 0;
    let dpr = 1;
    const draw = (time: number) => {
      if (!ctx || w <= 0 || h <= 0) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = "#252355";
      ctx.fillRect(0, 0, w, h);

      const bgGlow = ctx.createRadialGradient(w * 0.5, h * 0.22, 10, w * 0.5, h * 0.5, w * 0.55);
      bgGlow.addColorStop(0, "rgba(164, 158, 245, 0.16)");
      bgGlow.addColorStop(1, "rgba(37, 35, 85, 0)");
      ctx.fillStyle = bgGlow;
      ctx.fillRect(0, 0, w, h);

      const scale = Math.min(w / 560, h / 340);
      for (let i = pebbles.length - 1; i >= 0; i -= 1) {
        const p = pebbles[i]!;
        const driftY = reducedMotion ? 0 : Math.sin(time * 0.0008 * p.speed + p.phase) * 4.5 * scale;
        const driftX = reducedMotion ? 0 : Math.cos(time * 0.0006 * p.speed + p.phase) * 2.5 * scale;
        const cx = p.nx * w + driftX;
        const cy = p.ny * h + driftY;
        const rx = p.rx * scale;
        const ry = p.ry * scale;

        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(p.rot + (reducedMotion ? 0 : Math.sin(time * 0.0004 + p.phase) * 0.05));

        const light = 1 - p.depth;
        const r1 = Math.round(170 + light * 55);
        const g1 = Math.round(162 + light * 58);
        const b1 = Math.round(240 + light * 15);
        const r2 = Math.round(78 + light * 40);
        const g2 = Math.round(72 + light * 38);
        const b2 = Math.round(168 + light * 42);

        const grad = ctx.createRadialGradient(-rx * 0.3, -ry * 0.35, rx * 0.1, 0, 0, Math.max(rx, ry) * 1.15);
        grad.addColorStop(0, `rgba(${r1}, ${g1}, ${b1}, 0.88)`);
        grad.addColorStop(0.65, `rgba(${r2}, ${g2}, ${b2}, 0.72)`);
        grad.addColorStop(1, "rgba(42, 38, 102, 0.55)");

        ctx.beginPath();
        ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
        ctx.fillStyle = grad;
        ctx.fill();

        ctx.beginPath();
        ctx.ellipse(-rx * 0.24, -ry * 0.28, rx * 0.34, ry * 0.2, -0.35, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(245, 245, 255, ${0.14 + light * 0.18})`;
        ctx.fill();
        ctx.restore();
      }
    };

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = Math.max(1, rect.width);
      h = Math.max(1, rect.height);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      draw(0);
    };

    resize();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
    ro?.observe(canvas);

    let raf = 0;
    let visible = true;
    const io = typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver((entries) => { visible = entries[0]?.isIntersecting ?? true; }, { threshold: 0.05 })
      : null;
    io?.observe(canvas);

    if (!reducedMotion && typeof requestAnimationFrame !== "undefined") {
      const loop = (now: number) => {
        if (visible && !document.hidden) draw(now);
        raf = requestAnimationFrame(loop);
      };
      raf = requestAnimationFrame(loop);
    }

    return () => {
      ro?.disconnect();
      io?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  return (
    <div className="mx-auto h-[210px] w-full max-w-[520px] overflow-hidden rounded-[20px] bg-[var(--af-bg-art-well)] sm:h-[260px]">
      <canvas
        ref={canvasRef}
        role="img"
        aria-label="Translucent lilac and periwinkle pebble forms"
        className="block size-full"
      />
    </div>
  );
}

export function ExcerptBlockView({
  block,
  metaLabel,
  frameless = false,
  trusted = false,
  onDiscussWithMain,
}: {
  block: ExcerptBlock;
  metaLabel?: string;
  frameless?: boolean;
  /** Only trusted owner agents expose the "Discuss with Main" handoff action. */
  trusted?: boolean;
  onDiscussWithMain?: (prompt: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [openingChat, setOpeningChat] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const passageId = useId();

  const handleDiscuss = () => {
    if (!trusted || !block.chatPrompt || !onDiscussWithMain) return;
    setOpeningChat(true);
    onDiscussWithMain(block.chatPrompt);
  };

  const norm = (s: string) => s.replace(/[\u2018\u2019]/g, "'").trim().toLowerCase();
  const showSource = norm(block.source) !== norm(block.heading);
  const subline = [showSource ? block.source : undefined, metaLabel].filter(Boolean).join(" · ");
  const hasImageWell = !!block.image && !imageFailed;
  const hasVisualHeader = hasImageWell || !!block.spectrum;

  return (
    <section
      data-adaptive-block="excerpt"
      aria-label={block.heading}
      className={
        frameless
          ? "py-2 text-center"
          : "rounded-[24px] bg-[var(--af-bg-reflection)] px-5 py-7 text-center sm:rounded-[28px] sm:px-9 sm:py-9"
      }
    >
      {hasImageWell ? (
        <div className="mx-auto h-[210px] w-full max-w-[520px] overflow-hidden rounded-[20px] bg-[var(--af-bg-art-well)] sm:h-[260px]">
          <AdaptiveImageEl image={block.image!} className="size-full" onFailed={() => setImageFailed(true)} />
        </div>
      ) : (
        block.spectrum && <SculptureWell />
      )}

      <h3 className={`${hasVisualHeader ? "mt-6" : ""} text-[24px] font-medium leading-[30px] tracking-[-0.7px] text-[var(--af-ink-reflection-title)] sm:text-[32px] sm:leading-[38px] sm:tracking-[-1px]`}>
        {block.heading}
      </h3>

      {subline && (
        <p className="mt-2.5 text-[13px] leading-[18px] text-[var(--af-ink-meta)]">
          {subline}
        </p>
      )}

      {block.spectrum && (
        <div
          aria-label="Shadow to Gift to Siddhi spectrum"
          className="mt-8 grid grid-cols-1 items-center gap-2.5 text-left text-[14px] leading-[21px] text-[var(--af-ink-reflection-body)] sm:mt-10 sm:grid-cols-[1fr_auto_1fr_auto_1fr] sm:gap-4 sm:text-[15px]"
        >
          <span className="sm:text-left">Shadow · {block.spectrum.shadow}</span>
          <span aria-hidden="true" className="inline-flex w-4 rotate-90 items-center justify-start opacity-70 sm:w-auto sm:rotate-0 sm:justify-center">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <line x1="5" y1="12" x2="19" y2="12" />
              <polyline points="13 6 19 12 13 18" />
            </svg>
          </span>
          <span className="sm:text-center">Gift · {block.spectrum.gift}</span>
          <span aria-hidden="true" className="inline-flex w-4 rotate-90 items-center justify-start opacity-70 sm:w-auto sm:rotate-0 sm:justify-center">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <line x1="5" y1="12" x2="19" y2="12" />
              <polyline points="13 6 19 12 13 18" />
            </svg>
          </span>
          <span className="sm:text-right">Siddhi · {block.spectrum.siddhi}</span>
        </div>
      )}

      <blockquote className="mx-auto mt-7 max-w-[56ch] text-[15px] leading-[23px] text-[var(--af-ink-reflection-body)] sm:mt-8">
        “<InlineText text={block.quote} />”
      </blockquote>

      {block.relevance && (
        <div className="mx-auto mt-6 max-w-[60ch]">
          <p className="text-left text-[13px] leading-[18px] text-[var(--af-ink-meta)]">Why today</p>
          <p className="mt-2 text-center text-[15px] leading-[22.5px] text-[var(--af-ink-reflection-body)]">
            <InlineText text={block.relevance} />
          </p>
        </div>
      )}

      {block.expandableBody && (
        <>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={passageId}
            onClick={() => setExpanded((open) => !open)}
            className={`mt-6 inline-flex min-h-9 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[13px] leading-[18px] text-[var(--af-ink-meta)] transition-colors hover:bg-white/[0.06] hover:text-[var(--af-ink-reflection-title)] ${focusRing}`}
          >
            {expanded ? "Hide passage" : "Read passage"}
          </button>

          {expanded && (
            <div
              id={passageId}
              className="mx-auto mt-4 max-w-[56ch] text-left text-[14.5px] leading-[22.5px] text-[var(--af-ink-reflection-body)]"
            >
              <CardBody text={block.expandableBody} />
            </div>
          )}
        </>
      )}

      {trusted && block.chatPrompt && onDiscussWithMain && (
        <div className="mt-5">
          <button
            type="button"
            onClick={handleDiscuss}
            className={`inline-flex min-h-11 items-center gap-2.5 rounded-full py-1 pl-1 pr-3.5 text-[13px] leading-[18px] text-[var(--af-ink-meta)] transition-colors hover:bg-white/[0.06] hover:text-[var(--af-ink-reflection-title)] ${focusRing}`}
          >
            <span
              aria-hidden="true"
              className="inline-flex size-[34px] items-center justify-center rounded-full bg-[var(--af-bg-avatar)] text-[13px] font-medium text-[var(--af-ink-primary)]"
            >
              M
            </span>
            <span>{openingChat ? "Opening Main…" : "Discuss with Main"}</span>
          </button>
        </div>
      )}
    </section>
  );
}
