// The One Apps icon family ("Swiss Ink & Paper"): tactile neutral keycap tiles with crisp charcoal/bone geometry
// and one restrained semantic accent per app. `AppTileIcon` renders the full keycap tile (launcher, AppBar, Handoff,
// FramedAppScreen); `GLYPH_ICONS` renders dedicated 24×24 monochrome stroke glyphs matched optically to Lucide's
// 1.75px stroke weight for the Sidebar, NavRail and PillTabBar.
import type { ComponentType, CSSProperties, ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

import { cn } from "@/lib/utils";

/** A navigation or launcher icon: a lucide icon or a One Apps glyph. Both take a class and aria-hidden. */
export type AppIcon = LucideIcon | ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" | "false" }>;

export type GlyphId = "recording" | "secrets" | "credentials" | "drive" | "account" | "courier" | "ledger" | "share" | "connectors" | "sites";

/** One restrained accent per app: deep editorial ink in Day, luminous muted tint in Night. */
const ACCENTS: Readonly<Record<GlyphId, { light: string; dark: string }>> = {
  recording: { light: "#dc2626", dark: "#f87171" },
  connectors: { light: "#d97706", dark: "#fbbf24" },
  drive: { light: "#2563eb", dark: "#60a5fa" },
  courier: { light: "#0d9488", dark: "#2dd4bf" },
  secrets: { light: "#b45309", dark: "#f5c26b" },
  credentials: { light: "#059669", dark: "#34d399" },
  ledger: { light: "#4f46e5", dark: "#818cf8" },
  share: { light: "#0284c7", dark: "#38bdf8" },
  account: { light: "#52525b", dark: "#a1a1aa" },
  sites: { light: "#7c3aed", dark: "#a78bfa" },
};

const STROKE = {
  fill: "none",
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

/** Full-colour 48×48 keycap glyphs: currentColor structural ink + var(--tc-glyph-accent) focal mark. */
function tileArtwork(id: GlyphId): ReactNode {
  switch (id) {
    case "recording":
      return (
        <>
          <path d="M11 21v6M17.5 16v16M30.5 16.5v15M37 21v6" {...STROKE} stroke="currentColor" strokeWidth="3.1" />
          <path d="M24 11v26" {...STROKE} stroke="var(--tc-glyph-accent)" strokeWidth="3.5" />
        </>
      );
    case "connectors":
      return (
        <g transform="rotate(-45 24 24)">
          <rect x="8" y="18" width="17.5" height="12" rx="6" {...STROKE} stroke="currentColor" strokeWidth="3" />
          <rect x="22.5" y="18" width="17.5" height="12" rx="6" {...STROKE} stroke="currentColor" strokeWidth="3" />
          <circle cx="24" cy="24" r="3.4" fill="var(--tc-glyph-accent)" />
        </g>
      );
    case "drive":
      return (
        <>
          <path
            d="M9.5 15.5a3 3 0 0 1 3-3h6.4c1 0 1.9.5 2.5 1.3l1.4 1.9H35.5a3 3 0 0 1 3 3V34a3 3 0 0 1-3 3h-23a3 3 0 0 1-3-3Z"
            {...STROKE}
            stroke="currentColor"
            strokeWidth="2.9"
          />
          <path d="M9.5 21.5h29" {...STROKE} stroke="currentColor" strokeWidth="2.4" opacity="0.35" />
          <rect x="19" y="27.2" width="10" height="3.2" rx="1.6" fill="var(--tc-glyph-accent)" />
        </>
      );
    case "courier":
      return (
        <>
          <path
            d="M19 18v-4a3.5 3.5 0 0 1 3.5-3.5h12A3.5 3.5 0 0 1 38 14v8.5a3.5 3.5 0 0 1-3.5 3.5H31"
            {...STROKE}
            stroke="currentColor"
            strokeWidth="2.8"
            opacity="0.45"
          />
          <path
            d="M10 21.5a3.5 3.5 0 0 1 3.5-3.5h14a3.5 3.5 0 0 1 3.5 3.5v9a3.5 3.5 0 0 1-3.5 3.5H17l-5.5 4.2V34H13.5A3.5 3.5 0 0 1 10 30.5Z"
            {...STROKE}
            stroke="currentColor"
            strokeWidth="2.9"
          />
          <circle cx="16.5" cy="26" r="1.9" fill="var(--tc-glyph-accent)" />
          <circle cx="22.5" cy="26" r="1.9" fill="var(--tc-glyph-accent)" />
        </>
      );
    case "secrets":
      return (
        <g transform="rotate(-45 24 24)">
          <circle cx="15" cy="24" r="6.5" {...STROKE} stroke="currentColor" strokeWidth="3.1" />
          <circle cx="15" cy="24" r="2.2" fill="var(--tc-glyph-accent)" />
          <path d="M21.5 24H38" {...STROKE} stroke="currentColor" strokeWidth="3.1" />
          <path d="M31.5 24v5.5M36 24v4" {...STROKE} stroke="currentColor" strokeWidth="3.1" />
        </g>
      );
    case "credentials":
      return (
        <>
          <path
            d="M24 9.5 36 14v9.2c0 7.5-4.9 12.8-12 15.3-7.1-2.5-12-7.8-12-15.3V14Z"
            {...STROKE}
            stroke="currentColor"
            strokeWidth="2.9"
          />
          <path d="m18.5 24.4 3.8 3.8 7.6-8" {...STROKE} stroke="var(--tc-glyph-accent)" strokeWidth="3.3" />
        </>
      );
    case "ledger":
      return (
        <>
          <rect x="11.5" y="9.5" width="25" height="29" rx="4.5" {...STROKE} stroke="currentColor" strokeWidth="2.8" />
          <circle cx="17.5" cy="17.5" r="2" fill="var(--tc-glyph-accent)" />
          <path d="M22.5 17.5h9" {...STROKE} stroke="currentColor" strokeWidth="2.8" />
          <circle cx="17.5" cy="24.5" r="2" fill="var(--tc-glyph-accent)" />
          <path d="M22.5 24.5h9" {...STROKE} stroke="currentColor" strokeWidth="2.8" />
          <circle cx="17.5" cy="31.5" r="1.8" fill="currentColor" opacity="0.32" />
          <path d="M22.5 31.5h6.5" {...STROKE} stroke="currentColor" strokeWidth="2.8" opacity="0.45" />
        </>
      );
    case "share":
      return (
        <>
          <path
            d="M34.5 26.5V34a3 3 0 0 1-3 3H14a3 3 0 0 1-3-3V16.5a3 3 0 0 1 3-3h7.5"
            {...STROKE}
            stroke="currentColor"
            strokeWidth="2.9"
          />
          <path d="M27.5 11.5h9v9" {...STROKE} stroke="var(--tc-glyph-accent)" strokeWidth="3.1" />
          <path d="M21.5 26.5 36 12" {...STROKE} stroke="var(--tc-glyph-accent)" strokeWidth="3.1" />
        </>
      );
    case "account":
      return (
        <>
          <circle cx="24" cy="24" r="14.5" {...STROKE} stroke="currentColor" strokeWidth="2.8" />
          <circle cx="24" cy="19" r="4.3" {...STROKE} stroke="currentColor" strokeWidth="2.8" />
          <path d="M15.4 33.8c1.7-4 4.8-6.1 8.6-6.1s6.9 2.1 8.6 6.1" {...STROKE} stroke="var(--tc-glyph-accent)" strokeWidth="2.9" />
        </>
      );
    case "sites":
      return (
        <>
          <rect x="8.5" y="11" width="31" height="26" rx="3.5" {...STROKE} stroke="currentColor" strokeWidth="2.9" />
          <path d="M8.5 18h31" {...STROKE} stroke="currentColor" strokeWidth="2.4" opacity="0.35" />
          <circle cx="24" cy="27.5" r="5" {...STROKE} stroke="var(--tc-glyph-accent)" strokeWidth="2.9" />
          <path d="M19 27.5h10" {...STROKE} stroke="var(--tc-glyph-accent)" strokeWidth="2.4" />
        </>
      );
  }
}

/** Dedicated 24×24 monochrome stroke glyphs for navigation (Lucide optical grid, 1.75px default stroke). */
function monoArtwork(id: GlyphId): ReactNode {
  switch (id) {
    case "recording":
      return (
        <>
          <path d="M4 10v4" />
          <path d="M8 7v10" />
          <path d="M12 4v16" />
          <path d="M16 7.5v9" />
          <path d="M20 10v4" />
        </>
      );
    case "connectors":
      return (
        <>
          <path d="M9.5 14.5 14.5 9.5" />
          <path d="M10.5 6.5 12.6 4.4a3.5 3.5 0 0 1 5 5l-2.1 2.1" />
          <path d="M13.5 17.5 11.4 19.6a3.5 3.5 0 0 1-5-5l2.1-2.1" />
        </>
      );
    case "drive":
      return (
        <>
          <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.9c.7 0 1.4.35 1.8.95l1 1.45c.4.6 1.1.95 1.8.95h4.5A2.5 2.5 0 0 1 21 10.85V17.5A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5Z" />
          <path d="M3 11.5h18" opacity="0.55" />
        </>
      );
    case "courier":
      return (
        <>
          <path d="M4 11.5A2.5 2.5 0 0 1 6.5 9h7A2.5 2.5 0 0 1 16 11.5v4A2.5 2.5 0 0 1 13.5 18H8.4L5 20.5V18h-.5A.5.5 0 0 1 4 17.5Z" />
          <path d="M9 9V6.5A2.5 2.5 0 0 1 11.5 4h6A2.5 2.5 0 0 1 20 6.5v4a2.5 2.5 0 0 1-2.5 2.5H16" />
        </>
      );
    case "secrets":
      return (
        <>
          <circle cx="8.5" cy="15.5" r="4" />
          <path d="m11.4 12.6 8.1-8.1" />
          <path d="m16.5 7.5 2.2 2.2" />
          <path d="m19 5 2 2" />
        </>
      );
    case "credentials":
      return (
        <>
          <path d="M12 3 19.5 6v5.5c0 4.8-3.1 8.2-7.5 9.5-4.4-1.3-7.5-4.7-7.5-9.5V6Z" />
          <path d="m9 12.2 2.1 2.1 4.2-4.4" />
        </>
      );
    case "ledger":
      return (
        <>
          <rect x="4.5" y="3.5" width="15" height="17" rx="2.5" />
          <path d="M8.5 8.5h7" />
          <path d="M8.5 12.5h7" />
          <path d="M8.5 16.5h4.5" />
        </>
      );
    case "share":
      return (
        <>
          <path d="M19 13.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4.5" />
          <path d="M14 4h6v6" />
          <path d="M11 13 20 4" />
        </>
      );
    case "account":
      return (
        <>
          <circle cx="12" cy="12" r="9" />
          <circle cx="12" cy="9.5" r="2.75" />
          <path d="M7.2 18.6a5.5 5.5 0 0 1 9.6 0" />
        </>
      );
    case "sites":
      return (
        <>
          <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
          <path d="M3.5 8.5h17" opacity="0.55" />
          <circle cx="12" cy="14" r="2.75" />
        </>
      );
  }
}

/** The glyph alone: 24×24 monochrome stroke for navigation (`mono`), or 48×48 duotone ink for tiles. */
export function AppGlyph({ id, mono = false, className }: { id: GlyphId; mono?: boolean; className?: string }) {
  if (mono) {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
        className={cn("lucide", className)}
      >
        {monoArtwork(id)}
      </svg>
    );
  }
  const accent = ACCENTS[id];
  const style = {
    "--tc-glyph-accent-light": accent.light,
    "--tc-glyph-accent-dark": accent.dark,
  } as CSSProperties;
  return (
    <svg
      viewBox="0 0 48 48"
      aria-hidden="true"
      focusable="false"
      style={style}
      className={cn("tc-glyph", className)}
    >
      {tileArtwork(id)}
    </svg>
  );
}

/** The app icon: the duotone ink glyph on a tactile keycap tile. Size it with `size-*`; the glyph fills 74% of it. */
export function AppTileIcon({ id, className }: { id: GlyphId; className?: string }) {
  return (
    <span aria-hidden="true" data-icon={id} className={cn("tc-app-tile", className)}>
      <AppGlyph id={id} className="size-[74%]" />
    </span>
  );
}

function monoGlyph(id: GlyphId): AppIcon {
  function MonoGlyph({ className }: { className?: string }) {
    return <AppGlyph id={id} mono className={className} />;
  }
  MonoGlyph.displayName = `Glyph(${id})`;
  return MonoGlyph;
}

/** Each glyph in one colour, for the navigation. */
export const GLYPH_ICONS: Readonly<Record<GlyphId, AppIcon>> = {
  recording: monoGlyph("recording"),
  secrets: monoGlyph("secrets"),
  credentials: monoGlyph("credentials"),
  drive: monoGlyph("drive"),
  account: monoGlyph("account"),
  courier: monoGlyph("courier"),
  ledger: monoGlyph("ledger"),
  share: monoGlyph("share"),
  connectors: monoGlyph("connectors"),
  sites: monoGlyph("sites"),
};
