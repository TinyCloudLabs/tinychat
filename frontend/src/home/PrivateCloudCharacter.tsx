import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { motion, useReducedMotion } from "motion/react";

import "./privateCloudCharacter.css";

export type CloudMood =
  | "greeting"
  | "listening"
  | "thinking"
  | "working"
  | "happy"
  | "resting";

export type CloudTint = "white" | "cobalt" | "emerald" | "amber" | "sky" | "rose";

export type CloudAccessory = "none" | "glasses" | "headphones" | "sprout" | "visor" | "halo";

type ReactionState = "happyHop" | "wink" | "shimmer" | null;

const TINT_PALETTE: Record<
  CloudTint,
  {
    mid: string;
    base: string;
    rim: string;
    rimSoft: string;
    spark: string;
    edge: string;
    accent: string;
  }
> = {
  white: {
    mid: "#FCFDFF",
    base: "#E6EBF3",
    rim: "#B5C0D4",
    rimSoft: "#DBE2EE",
    spark: "#6366F1",
    edge: "#38465E",
    accent: "#64748B",
  },
  cobalt: {
    mid: "#D1DAFF",
    base: "#8492FF",
    rim: "#6366F1",
    rimSoft: "#818CF8",
    spark: "#6366F1",
    edge: "#3730A3",
    accent: "#6366F1",
  },
  emerald: {
    mid: "#A2F1CD",
    base: "#24D497",
    rim: "#10B981",
    rimSoft: "#34D399",
    spark: "#10B981",
    edge: "#056249",
    accent: "#10B981",
  },
  amber: {
    mid: "#FFDF94",
    base: "#FFA321",
    rim: "#D97706",
    rimSoft: "#F59E0B",
    spark: "#F59E0B",
    edge: "#98440B",
    accent: "#D97706",
  },
  sky: {
    mid: "#A9E5FF",
    base: "#35B8FF",
    rim: "#0284C7",
    rimSoft: "#38BDF8",
    spark: "#0EA5E9",
    edge: "#075985",
    accent: "#0284C7",
  },
  rose: {
    mid: "#FFBDD6",
    base: "#FF6894",
    rim: "#E11D48",
    rimSoft: "#FB7185",
    spark: "#F43F5E",
    edge: "#A71D50",
    accent: "#E11D48",
  },
};

const SIZE_DIMENSIONS: Record<"sm" | "md" | "lg", { width: number; height: number }> = {
  sm: { width: 44, height: 36 },
  md: { width: 64, height: 52 },
  lg: { width: 108, height: 88 },
};

const REACTION_CYCLE: Exclude<ReactionState, null>[] = ["happyHop", "wink", "shimmer"];

// Smooth continuous volumetric cloud silhouette (centered around 60, 52 before outer offset)
const CLOUD_SILHOUETTE_PATH =
  "M 34 79 C 19 79 11 69 12 56 C 12 45 20 37 31 36 C 34 22 47 13 61 15 C 72 16 80 22 84 31 C 96 30 107 39 108 52 C 109 66 99 79 84 79 Z";

export const PrivateCloudCharacter = memo(function PrivateCloudCharacter({
  mood = "greeting",
  size = "md",
  pixelSize,
  tint = "white",
  accessory = "none",
  interactive = true,
  staticMotion = false,
  className = "",
}: {
  mood?: CloudMood;
  size?: "sm" | "md" | "lg";
  pixelSize?: number;
  tint?: CloudTint;
  accessory?: CloudAccessory;
  interactive?: boolean;
  staticMotion?: boolean;
  className?: string;
}) {
  const palette = TINT_PALETTE[tint];
  const rawId = useId();
  const scope = useMemo(() => `pcc-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`, [rawId]);
  const prefersReducedMotion = Boolean(useReducedMotion());
  const isTestEnv = Boolean((globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT);
  const isStatic = prefersReducedMotion || Boolean(staticMotion) || isTestEnv;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [gaze, setGaze] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [reaction, setReaction] = useState<ReactionState>(null);
  const reactionIndexRef = useRef(0);
  const reactionTimerRef = useRef<number | null>(null);

  const dims = pixelSize ? { width: pixelSize, height: pixelSize } : SIZE_DIMENSIONS[size];
  const svgViewBox = pixelSize ? "7 2 110 88" : "0 0 128 104";
  const svgWidth = pixelSize ? Math.round(pixelSize * 1.16) : dims.width;
  const svgHeight = pixelSize ? Math.round(pixelSize * 0.96) : dims.height;
  const effectiveMood: CloudMood =
    reaction === "happyHop"
      ? "happy"
      : reaction === "shimmer"
        ? "thinking"
        : mood;

  const allowTracking =
    interactive &&
    !isStatic &&
    effectiveMood !== "resting" &&
    effectiveMood !== "happy" &&
    effectiveMood !== "working" &&
    reaction !== "wink";

  useEffect(() => {
    if (!allowTracking || typeof window === "undefined") {
      setGaze({ x: 0, y: 0 });
      return;
    }

    let rafId = 0;
    let pendingEvent: PointerEvent | null = null;

    const updateGaze = () => {
      rafId = 0;
      const ev = pendingEvent;
      const el = containerRef.current;
      if (!ev || !el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dx = ev.clientX - cx;
      const dy = ev.clientY - cy;
      const maxDistance = 260;
      const normX = Math.max(-1, Math.min(1, dx / maxDistance));
      const normY = Math.max(-1, Math.min(1, dy / maxDistance));
      setGaze({
        x: Number((normX * 2.8).toFixed(2)),
        y: Number((normY * 1.8).toFixed(2)),
      });
    };

    const handlePointerMove = (ev: PointerEvent) => {
      pendingEvent = ev;
      if (!rafId) {
        rafId = window.requestAnimationFrame(updateGaze);
      }
    };

    const resetGaze = () => {
      setGaze({ x: 0, y: 0 });
    };

    window.addEventListener("pointermove", handlePointerMove, { passive: true });
    window.addEventListener("blur", resetGaze);

    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("blur", resetGaze);
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [allowTracking]);

  useEffect(() => {
    return () => {
      if (reactionTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(reactionTimerRef.current);
      }
    };
  }, []);

  const triggerReaction = useCallback(() => {
    if (!interactive) return;
    const nextReaction = REACTION_CYCLE[reactionIndexRef.current % REACTION_CYCLE.length];
    reactionIndexRef.current += 1;
    setReaction(nextReaction);

    if (typeof window !== "undefined") {
      if (reactionTimerRef.current !== null) {
        window.clearTimeout(reactionTimerRef.current);
      }
      reactionTimerRef.current = window.setTimeout(() => {
        setReaction(null);
        reactionTimerRef.current = null;
      }, 1650);
    }
  }, [interactive]);

  // Distinct wrapper spring choreography per mood
  const wrapperAnimate = isStatic
    ? undefined
    : reaction === "happyHop"
      ? { y: [0, -7, 0, -3, 0], scale: [1, 1.06, 0.98, 1.02, 1], rotate: [0, -2, 2, 0] }
      : reaction === "wink"
        ? { rotate: [0, -5, 2, 0], scale: [1, 1.03, 1] }
        : reaction === "shimmer"
          ? { y: [0, -4, 0], rotate: [0, -5, -2, 0], scale: [1, 1.04, 1] }
          : effectiveMood === "thinking"
            ? { rotate: [0, -4.5, -2.5, -4.5, 0], y: [0, -2.5, -1, -2.5, 0] }
            : effectiveMood === "working"
              ? {
                  rotate: [1, 2.2, 0.4, 1.8, 1],
                  y: [0, -2.0, 0.4, -1.6, 0],
                  scale: [1, 1.02, 0.995, 1.015, 1],
                }
              : effectiveMood === "listening"
                ? { rotate: [0, 2, 0], y: [0, -1.6, 0] }
                : effectiveMood === "greeting"
                  ? {
                      y: [0, -5, -1, -3.5, 0, -1.8, 0],
                      rotate: [0, -5, 4, -1.5, 0, 0, 0],
                      scale: [1, 1.035, 0.995, 1.015, 1, 1, 1],
                    }
                  : effectiveMood === "happy"
                    ? { y: [0, -3.5, 0], scale: [1, 1.025, 1] }
                    : { y: [0, 1.2, 0], scale: [1, 0.99, 1] };

  const wrapperTransition = isStatic
    ? undefined
    : reaction
      ? { duration: 0.95, ease: [0.22, 1, 0.36, 1] as const }
      : effectiveMood === "working"
        ? { duration: 2.4, repeat: Infinity, ease: "easeInOut" as const }
        : effectiveMood === "thinking"
          ? { duration: 5.4, repeat: Infinity, ease: "easeInOut" as const }
          : effectiveMood === "listening"
            ? { duration: 4.8, repeat: Infinity, ease: "easeInOut" as const }
            : effectiveMood === "greeting"
              ? {
                  duration: 5.4,
                  times: [0, 0.1, 0.22, 0.32, 0.42, 0.72, 1],
                  repeat: Infinity,
                  ease: "easeInOut" as const,
                }
              : {
                  duration: effectiveMood === "resting" ? 6.8 : 3.2,
                  repeat: Infinity,
                  ease: "easeInOut" as const,
                };

  const baseGaze =
    effectiveMood === "thinking"
      ? { x: gaze.x * 0.35 + 5, y: gaze.y * 0.35 - 3.8 }
      : effectiveMood === "working"
        ? { x: 0, y: 0.6 }
        : gaze;

  const isWinking = reaction === "wink";
  const animatedClass = isStatic ? "is-static" : `mood-${effectiveMood}`;
  const reactionClass = reaction && !isStatic ? `react-${reaction}` : "";

  return (
    <motion.div
      ref={containerRef}
      data-private-cloud-character=""
      data-cloud-tint={tint}
      data-cloud-accessory={accessory}
      data-mood={effectiveMood}
      data-reaction={reaction ?? "none"}
      role={interactive ? "button" : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-label={interactive ? `Private cloud assistant (${effectiveMood})` : undefined}
      onClick={interactive ? triggerReaction : undefined}
      onKeyDown={
        interactive
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                triggerReaction();
              }
            }
          : undefined
      }
      animate={wrapperAnimate}
      transition={wrapperTransition}
      whileHover={interactive && !isStatic ? { scale: 1.05 } : undefined}
      whileTap={interactive && !isStatic ? { scale: 0.95 } : undefined}
      style={{ width: dims.width, height: dims.height }}
      className={[
        "relative inline-flex shrink-0 select-none items-center justify-center",
        interactive
          ? "cursor-pointer rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60 focus-visible:ring-offset-2"
          : "",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <svg
        viewBox={svgViewBox}
        width={svgWidth}
        height={svgHeight}
        preserveAspectRatio="xMidYMid meet"
        className={`pcc-root shrink-0 ${animatedClass} ${reactionClass} overflow-visible`}
        aria-hidden="true"
      >
        <defs>
          {/* Main volumetric pearlescent body gradient */}
          <linearGradient id={`${scope}-body`} x1="18%" y1="10%" x2="86%" y2="92%">
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="48%" stopColor={palette.mid} />
            <stop offset="100%" stopColor={palette.base} />
          </linearGradient>

          {/* Upper-left pearl specular glow */}
          <radialGradient id={`${scope}-crown`} cx="36%" cy="28%" r="52%">
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.96" />
            <stop offset="65%" stopColor="#FFFFFF" stopOpacity="0.28" />
            <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
          </radialGradient>

          {/* Violet-indigo contemplative crown glow for thinking */}
          <radialGradient id={`${scope}-think-crown`} cx="62%" cy="24%" r="52%">
            <stop offset="0%" stopColor={palette.rimSoft} stopOpacity="0.42" />
            <stop offset="58%" stopColor={palette.rim} stopOpacity="0.16" />
            <stop offset="100%" stopColor={palette.rim} stopOpacity="0" />
          </radialGradient>

          {/* Volumetric thought-puff fill */}
          <radialGradient id={`${scope}-puff`} cx="35%" cy="30%" r="70%">
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="55%" stopColor={palette.mid} />
            <stop offset="100%" stopColor={palette.base} />
          </radialGradient>

          {/* Subsurface lower-right rim reflection */}
          <radialGradient id={`${scope}-subsurface`} cx="78%" cy="76%" r="58%">
            <stop offset="0%" stopColor={palette.rim} stopOpacity="0.36" />
            <stop offset="55%" stopColor={palette.rimSoft} stopOpacity="0.15" />
            <stop offset="100%" stopColor={palette.rim} stopOpacity="0" />
          </radialGradient>

          {/* Vivid cobalt-emerald rim glow when working */}
          <radialGradient id={`${scope}-work-rim`} cx="74%" cy="74%" r="60%">
            <stop offset="0%" stopColor="#10B981" stopOpacity="0.42" />
            <stop offset="52%" stopColor={palette.rim} stopOpacity="0.28" />
            <stop offset="100%" stopColor={palette.rim} stopOpacity="0" />
          </radialGradient>

          {/* Active orbital arc gradient for working */}
          <linearGradient id={`${scope}-work-arc`} x1="0%" y1="0%" x2="100%" y2="85%">
            <stop offset="0%" stopColor={palette.accent} />
            <stop offset="52%" stopColor={palette.rimSoft} />
            <stop offset="100%" stopColor="#10B981" />
          </linearGradient>

          {/* Inner ambient aura behind eyes */}
          <radialGradient id={`${scope}-core`} cx="50%" cy="54%" r="44%">
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.58" />
            <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
          </radialGradient>

          {/* Iridescent diagonal sheen sweep */}
          <linearGradient id={`${scope}-sheen`} x1="0%" y1="0%" x2="100%" y2="35%">
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0" />
            <stop offset="44%" stopColor={palette.base} stopOpacity="0.68" />
            <stop offset="54%" stopColor="#FFFFFF" stopOpacity="0.86" />
            <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
          </linearGradient>

          {/* Ground ambient shadow gradient */}
          <radialGradient id={`${scope}-ground`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#1E233A" stopOpacity="0.22" />
            <stop offset="65%" stopColor={palette.rim} stopOpacity="0.1" />
            <stop offset="100%" stopColor="#1E233A" stopOpacity="0" />
          </radialGradient>

          {/* Soft volumetric elevation filter */}
          <filter id={`${scope}-shadow`} x="-22%" y="-22%" width="145%" height="148%">
            <feDropShadow
              dx="0"
              dy="4"
              stdDeviation="4.2"
              floodColor="#161925"
              floodOpacity="0.15"
            />
          </filter>

          <clipPath id={`${scope}-clip`}>
            <path d={CLOUD_SILHOUETTE_PATH} />
          </clipPath>
        </defs>

        {/* Offset cloud system slightly so upper-right thought-puffs & working orbit never clip */}
        <g transform="translate(3, 5)">
          {/* Ground contact shadow */}
          <ellipse
            cx="60"
            cy="90"
            rx="34"
            ry="5.5"
            fill={`url(#${scope}-ground)`}
            className="ground-shadow"
          />

          {/* Greeting single soft welcome halo pulse */}
          {effectiveMood === "greeting" && (
            <path
              d={CLOUD_SILHOUETTE_PATH}
              fill="none"
              stroke="#818CF8"
              strokeWidth="1.6"
              className="greeting-halo"
            />
          )}

          {/* Listening concentric acoustic rings */}
          <path
            d={CLOUD_SILHOUETTE_PATH}
            fill="none"
            stroke="#6366F1"
            strokeWidth="1.9"
            className="ripple-ring ripple-1"
          />
          <path
            d={CLOUD_SILHOUETTE_PATH}
            fill="none"
            stroke="#818CF8"
            strokeWidth="1.4"
            className="ripple-ring ripple-2"
          />

          {/* Working perimeter orbital energy track + flowing cobalt-to-emerald arc */}
          {effectiveMood === "working" && (
            <g transform="translate(60, 52) scale(1.075) translate(-60, -52)">
              <path
                d={CLOUD_SILHOUETTE_PATH}
                fill="none"
                stroke="#6366F1"
                strokeOpacity="0.16"
                strokeWidth="1.5"
              />
              <path
                d={CLOUD_SILHOUETTE_PATH}
                pathLength={268}
                fill="none"
                stroke={`url(#${scope}-work-arc)`}
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeDasharray="68 200"
                className="work-orbit-arc"
              />
            </g>
          )}

          {/* Volumetric cloud body with soft drop shadow */}
          <g filter={`url(#${scope}-shadow)`}>
            <path d={CLOUD_SILHOUETTE_PATH} fill={`url(#${scope}-body)`} />

            {/* Clipped internal sculptural depth & mood illumination */}
            <g clipPath={`url(#${scope}-clip)`}>
              <circle
                cx="56"
                cy="32"
                r="28"
                fill={`url(#${scope}-crown)`}
                className="lobe-crown"
              />
              <circle
                cx="30"
                cy="56"
                r="22"
                fill={`url(#${scope}-crown)`}
                className="lobe-left"
                opacity="0.72"
              />
              {effectiveMood === "thinking" && (
                <circle
                  cx="68"
                  cy="31"
                  r="34"
                  fill={`url(#${scope}-think-crown)`}
                  className="think-glow"
                />
              )}
              <ellipse
                cx="88"
                cy="60"
                rx="28"
                ry="24"
                fill={
                  effectiveMood === "working"
                    ? `url(#${scope}-work-rim)`
                    : `url(#${scope}-subsurface)`
                }
                className="lobe-right rim-glow"
              />
              <circle cx="58" cy="54" r="30" fill={`url(#${scope}-core)`} />

              {/* Diagonal iridescent sheen sweep */}
              <polygon
                points="18,0 44,0 18,100 -8,100"
                fill={`url(#${scope}-sheen)`}
                className="sheen-band"
              />

              {/* Delicate inner top-rim highlight */}
              <path
                d="M 35 37 C 38 24 49 17 61 18 C 70 19 77 24 81 32"
                fill="none"
                stroke="#FFFFFF"
                strokeOpacity="0.86"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </g>
          </g>

          {/* Draw the edge outside the shadow filter so it stays sharp even at composer size. */}
          <path
            d={CLOUD_SILHOUETTE_PATH}
            fill="none"
            stroke={palette.edge}
            strokeWidth="1"
            vectorEffect="non-scaling-stroke"
            className={tint === "white" ? "opacity-70 dark:opacity-10" : "opacity-50 dark:opacity-20"}
          />

          {/* Role accessories above / around the body */}
          {accessory === "sprout" && (
            <g className="pcc-sprout">
              <path
                d="M 58 17 Q 58 9 60 4"
                fill="none"
                stroke="#059669"
                strokeWidth="2.1"
                strokeLinecap="round"
              />
              <path
                d="M 58 10 C 51 9 48 4 51 2 C 55 1 58 5 58 10 Z"
                fill="#10B981"
              />
              <path
                d="M 59 9 C 65 7 69 2 66 0 C 62 -1 59 4 59 9 Z"
                fill="#34D399"
              />
            </g>
          )}

          {accessory === "halo" && (
            <g className="pcc-halo-float">
              <ellipse
                cx="58"
                cy="7.5"
                rx="16.5"
                ry="3.6"
                transform="rotate(-5 58 7.5)"
                fill="none"
                stroke={palette.accent}
                strokeWidth="2.2"
              />
            </g>
          )}

          {accessory === "headphones" && (
            <g>
              <path
                d="M 14 48 C 14 10 104 10 104 48"
                fill="none"
                stroke="#1E2438"
                strokeWidth="2.6"
                strokeLinecap="round"
              />
              <rect x="9.5" y="42" width="7.5" height="17" rx="3.75" fill="#1E2438" />
              <line
                x1="12"
                y1="45.5"
                x2="12"
                y2="55.5"
                stroke={palette.accent}
                strokeWidth="1.5"
                strokeLinecap="round"
              />
              <rect x="101" y="42" width="7.5" height="17" rx="3.75" fill="#1E2438" />
              <line
                x1="106"
                y1="45.5"
                x2="106"
                y2="55.5"
                stroke={palette.accent}
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </g>
          )}

          {/* Thinking: 3 ascending volumetric thought-puffs floating up-right */}
          {effectiveMood === "thinking" && (
            <g>
              <g className="thought-puff puff-1">
                <circle
                  cx="90"
                  cy="24"
                  r="2.8"
                  fill={`url(#${scope}-puff)`}
                  stroke="rgba(67, 56, 202, 0.22)"
                  strokeWidth="0.8"
                />
                <circle cx="89" cy="23" r="0.8" fill="#FFFFFF" opacity="0.95" />
              </g>
              <g className="thought-puff puff-2">
                <circle
                  cx="99"
                  cy="15"
                  r="4.2"
                  fill={`url(#${scope}-puff)`}
                  stroke="rgba(67, 56, 202, 0.24)"
                  strokeWidth="0.85"
                />
                <circle cx="97.5" cy="13.5" r="1.2" fill="#FFFFFF" opacity="0.95" />
              </g>
              <g className="thought-puff puff-3">
                <circle
                  cx="111"
                  cy="6"
                  r="5.9"
                  fill={`url(#${scope}-puff)`}
                  stroke="rgba(67, 56, 202, 0.25)"
                  strokeWidth="0.9"
                />
                <circle cx="108.9" cy="3.9" r="1.65" fill="#FFFFFF" opacity="0.96" />
              </g>
            </g>
          )}

          {/* Working: active emerald-cobalt execution pulse dot (replaces static spark) */}
          {effectiveMood === "working" && (
            <g className="work-status-dot">
              <circle cx="99" cy="22" r="4.5" fill="#10B981" opacity="0.24" />
              <circle cx="99" cy="22" r="2.4" fill="#10B981" />
              <circle cx="98.3" cy="21.3" r="0.75" fill="#FFFFFF" />
            </g>
          )}

          {/* Default 4-point accent/gold spark for Greeting, Listening, Happy, Resting */}
          {effectiveMood !== "thinking" && effectiveMood !== "working" && (
            <g className="spark-orb">
              <path
                d="M 99 16 L 101 21.5 L 106.5 23.5 L 101 25.5 L 99 31 L 97 25.5 L 91.5 23.5 L 97 21.5 Z"
                fill={
                  effectiveMood === "happy" || reaction === "happyHop"
                    ? "#F59E0B"
                    : palette.spark
                }
              />
              <circle cx="99" cy="23.5" r="1.4" fill="#FFFFFF" opacity="0.9" />
            </g>
          )}

          {/* Secondary accent spark on happy mood */}
          <path
            d="M 22 25 L 23.2 28.2 L 26.5 29.5 L 23.2 30.8 L 22 34 L 20.8 30.8 L 17.5 29.5 L 20.8 28.2 Z"
            fill="#6366F1"
            className="happy-spark"
          />

          {/* Expressive liquid-ink capsule eyes (distinct per mood, no mouth, no blush) */}
          <g
            className="eye-pair"
            style={{
              transform: `translate(${baseGaze.x}px, ${baseGaze.y}px)`,
              transition: allowTracking ? "transform 180ms ease-out" : "transform 220ms ease-out",
            }}
          >
            <g className={effectiveMood === "working" ? "eye-scan" : "eye-think-drift"}>
              {effectiveMood === "happy" ? (
                <>
                  {/* Joyful sleek upward crescent eyes */}
                  <path
                    d="M 42 54 Q 46.5 47.5 51 54"
                    fill="none"
                    stroke="#161925"
                    strokeWidth="3.1"
                    strokeLinecap="round"
                  />
                  <path
                    d="M 65 54 Q 69.5 47.5 74 54"
                    fill="none"
                    stroke="#161925"
                    strokeWidth="3.1"
                    strokeLinecap="round"
                  />
                </>
              ) : effectiveMood === "resting" ? (
                <>
                  {/* Serene closed resting crescents */}
                  <path
                    d="M 42 52.5 Q 46.5 57.5 51 52.5"
                    fill="none"
                    stroke="#161925"
                    strokeWidth="2.8"
                    strokeLinecap="round"
                    opacity="0.84"
                  />
                  <path
                    d="M 65 52.5 Q 69.5 57.5 74 52.5"
                    fill="none"
                    stroke="#161925"
                    strokeWidth="2.8"
                    strokeLinecap="round"
                    opacity="0.84"
                  />
                </>
              ) : effectiveMood === "thinking" ? (
                <g className="eye-caps">
                  {/* Asymmetric inquisitive eyes: left open, right thoughtfully squinted */}
                  <rect x="42.5" y="45.5" width="7.2" height="11.5" rx="3.6" fill="#161925" />
                  <circle cx="44.9" cy="48.5" r="1.35" fill="#FFFFFF" opacity="0.95" />
                  <circle cx="47.2" cy="53.6" r="0.65" fill="#818CF8" opacity="0.72" />

                  <rect x="65.8" y="49.2" width="7.4" height="7.8" rx="3.7" fill="#161925" />
                  <circle cx="68.3" cy="51.6" r="1.25" fill="#FFFFFF" opacity="0.95" />
                </g>
              ) : effectiveMood === "working" ? (
                <g className="eye-caps">
                  {/* Focused visor-like scanning capsule eyes with cyan-emerald catchlights */}
                  <rect x="41.8" y="48.5" width="8.4" height="7.4" rx="3.7" fill="#161925" />
                  <circle cx="44.4" cy="51.1" r="1.25" fill="#FFFFFF" opacity="0.96" />
                  <circle cx="47.8" cy="53.1" r="1.05" fill="#34D399" opacity="0.92" />

                  <rect x="65.8" y="48.5" width="8.4" height="7.4" rx="3.7" fill="#161925" />
                  <circle cx="68.4" cy="51.1" r="1.25" fill="#FFFFFF" opacity="0.96" />
                  <circle cx="71.8" cy="53.1" r="1.05" fill="#34D399" opacity="0.92" />
                </g>
              ) : (
                <>
                  <g
                    className={
                      effectiveMood === "greeting" && !isWinking
                        ? "eye-caps greeting-open"
                        : "eye-caps"
                    }
                  >
                    {/* Greeting / Listening: open tall liquid-ink capsule eyes */}
                    <rect x="42.5" y="45.5" width="7.2" height="12.5" rx="3.6" fill="#161925" />
                    <circle cx="44.9" cy="48.8" r="1.35" fill="#FFFFFF" opacity="0.95" />
                    <circle cx="47.2" cy="54.5" r="0.65" fill="#818CF8" opacity="0.7" />

                    {isWinking ? (
                      <path
                        d="M 65 53 Q 69.5 48 74 53"
                        fill="none"
                        stroke="#161925"
                        strokeWidth="3"
                        strokeLinecap="round"
                      />
                    ) : (
                      <>
                        <rect
                          x="66.3"
                          y="45.5"
                          width="7.2"
                          height="12.5"
                          rx="3.6"
                          fill="#161925"
                        />
                        <circle cx="68.7" cy="48.8" r="1.35" fill="#FFFFFF" opacity="0.95" />
                        <circle cx="71" cy="54.5" r="0.65" fill="#818CF8" opacity="0.7" />
                      </>
                    )}
                  </g>

                  {/* Warm welcoming eye-crinkle hello synchronized with greeting nod */}
                  {effectiveMood === "greeting" && !isWinking && (
                    <g className="greeting-smile">
                      <path
                        d="M 42 54 Q 46.5 48 51 54"
                        fill="none"
                        stroke="#161925"
                        strokeWidth="3"
                        strokeLinecap="round"
                      />
                      <path
                        d="M 65 54 Q 69.5 48 74 54"
                        fill="none"
                        stroke="#161925"
                        strokeWidth="3"
                        strokeLinecap="round"
                      />
                    </g>
                  )}
                </>
              )}
              {/* Glasses & Visor sit inside eye-pair so they track smoothly with gaze */}
              {accessory === "glasses" && (
                <g>
                  <circle
                    cx="46.1"
                    cy="51.8"
                    r="8.2"
                    fill={palette.rimSoft}
                    fillOpacity="0.12"
                    stroke="#1E2438"
                    strokeWidth="1.8"
                  />
                  <circle
                    cx="69.9"
                    cy="51.8"
                    r="8.2"
                    fill={palette.rimSoft}
                    fillOpacity="0.12"
                    stroke="#1E2438"
                    strokeWidth="1.8"
                  />
                  <path
                    d="M 54.3 51.8 Q 58 49.9 61.7 51.8"
                    fill="none"
                    stroke="#1E2438"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                  />
                  <line
                    x1="41"
                    y1="47.5"
                    x2="43.5"
                    y2="46"
                    stroke="#FFFFFF"
                    strokeOpacity="0.7"
                    strokeWidth="1.1"
                    strokeLinecap="round"
                  />
                  <line
                    x1="64.8"
                    y1="47.5"
                    x2="67.3"
                    y2="46"
                    stroke="#FFFFFF"
                    strokeOpacity="0.7"
                    strokeWidth="1.1"
                    strokeLinecap="round"
                  />
                </g>
              )}

              {accessory === "visor" && (
                <g>
                  <rect
                    x="35.5"
                    y="44"
                    width="45"
                    height="15.5"
                    rx="7.75"
                    fill={palette.accent}
                    fillOpacity="0.14"
                    stroke={palette.accent}
                    strokeWidth="1.8"
                  />
                  <path
                    d="M 41 46.8 L 46.5 46.8 L 42 56.5 L 38 56.5 Z"
                    fill="#FFFFFF"
                    fillOpacity="0.34"
                  />
                </g>
              )}
            </g>
          </g>
        </g>
      </svg>
    </motion.div>
  );
});
