// One's new navigation (ONE_NAV_ENABLED): the TinyCloud apps launcher ("Swiss Ink & Paper + Pinned Dock").
// Pinned apps sit in a calm quick-launch shelf at the top (mirroring navigation), above a categorized directory
// (Workspace, Security & Identity, Agents & Sharing). Add an app lives cleanly in the page header when enabled.
// Pinning: the open app's bar (apps/AppBar.tsx), a long press on any tile on touch screens, and a Pin button on
// cards under a pointer. Presentational; AppsPage feeds it the registry and the account's pins.
import { useRef, type CSSProperties, type MouseEvent, type PointerEvent } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRightIcon, GlobeIcon, PinIcon, PlusIcon } from "lucide-react";

import { AppTileIcon, type GlyphId } from "@/apps/icons";
import { PinToast, usePinToast } from "@/apps/PinToast";
import {
  ADD_APP_TITLE,
  APPS_SECTION_AGENTS,
  APPS_SECTION_MORE,
  APPS_SECTION_PINNED,
  APPS_SECTION_PINNED_NOTE,
  APPS_SECTION_SECURITY,
  APPS_SECTION_WORKSPACE,
  OPEN_SITE_TITLE,
  pinApp,
  unpinApp,
} from "@/apps/strings";
import { connectorsAriaLabel } from "@/chat/useBackgroundDrain";
import { openLinkInApp } from "@/feed/inAppLink";
import { APPS_LAUNCHER_TITLE, APPS_OPENS_NEW_TAB, APPS_PIN_HINT, appPinnedToast, appUnpinnedToast } from "@/lib/homeStrings";
import { cn } from "@/lib/utils";
import { NavBadge } from "@/shell/NavBadge";
import type { PinId } from "@/shell/navPins";
import { PageHeader } from "@/shell/PageHeader";
import { PATHS } from "@/shell/routes";

export interface GridTile {
  /** What pins the app to the navigation. */
  pin: PinId;
  name: string;
  /** The short line under the name. */
  caption: string;
  glyph: GlyphId;
  /** The app's screen in One (the registry's appRoute). */
  path: string;
  /** The app's own page, when the tile opens it in a new tab instead (the web, an app One can't frame here). */
  newTab?: string;
  /** Meetings waiting (Connectors): shown on the tile while the tile is not pinned. */
  pending?: number;
}

/** Wider column on desktop so 3-column category rows never truncate captions. */
const LAUNCHER_COLUMN = "mx-auto w-full max-w-[52rem] px-4 medium:px-6 expanded:px-8";

const HEADER_ACTION = "tap-transparent inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-meta font-medium text-foreground transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** How long a touch rests on a tile before it pins or unpins the app. */
export const LONG_PRESS_MS = 500;
/** A touch that moves further than this is a scroll, not a press. */
const SLOP_PX = 10;
/** How long after a long press's finger lifts its tap may still arrive (and is swallowed). */
const TAP_AFTER_PRESS_MS = 1000;

interface CategorySpec {
  id: string;
  title: string;
  glyphs: readonly GlyphId[];
}

const CATEGORIES: readonly CategorySpec[] = [
  { id: "workspace", title: APPS_SECTION_WORKSPACE, glyphs: ["recording", "connectors", "drive"] },
  { id: "security", title: APPS_SECTION_SECURITY, glyphs: ["secrets", "credentials", "account"] },
  { id: "agents", title: APPS_SECTION_AGENTS, glyphs: ["courier", "ledger", "share"] },
];

function categorizeTiles(tiles: readonly GridTile[]): { id: string; title: string; items: GridTile[] }[] {
  const claimed = new Set<PinId>();
  const groups: { id: string; title: string; items: GridTile[] }[] = [];
  for (const cat of CATEGORIES) {
    const items: GridTile[] = [];
    for (const glyph of cat.glyphs) {
      for (const tile of tiles) {
        if (tile.glyph === glyph && !claimed.has(tile.pin)) {
          items.push(tile);
          claimed.add(tile.pin);
        }
      }
    }
    if (items.length > 0) groups.push({ id: cat.id, title: cat.title, items });
  }
  const rest = tiles.filter((tile) => !claimed.has(tile.pin));
  if (rest.length > 0) groups.push({ id: "more", title: APPS_SECTION_MORE, items: rest });
  return groups;
}

export interface AppsGridProps {
  tiles: readonly GridTile[];
  pins: readonly PinId[];
  /** Pinning needs a signed-in account to keep the pins under. */
  canPin: boolean;
  onPin: (pin: PinId) => void;
  onUnpin: (pin: PinId) => void;
  /** Shows Add an app in the header (ONE_ADD_APP_ENABLED). */
  addApp: boolean;
  /** Shows Open a site in the header. */
  openSite?: boolean;
}

export function AppsGrid({ tiles, pins, canPin, onPin, onUnpin, addApp, openSite = false }: AppsGridProps) {
  const [message, showMessage] = usePinToast();
  // The tap that ends a long press opens nothing, wherever it lands: pinning adds/updates the Pinned shelf above the
  // directory, so the finger is often over another card by then. Infinity while that finger is still down (its release
  // is heard on the window, even off the launcher), then a short deadline.
  const swallowTapUntil = useRef(0);
  const toggle = (tile: GridTile) => {
    const pinned = pins.includes(tile.pin);
    if (pinned) onUnpin(tile.pin);
    else onPin(tile.pin);
    showMessage(pinned ? appUnpinnedToast(tile.name) : appPinnedToast(tile.name));
  };
  const released = () => {
    window.removeEventListener("pointerup", released, true);
    window.removeEventListener("pointercancel", released, true);
    if (swallowTapUntil.current === Infinity) swallowTapUntil.current = performance.now() + TAP_AFTER_PRESS_MS;
  };
  const longPressed = (tile: GridTile) => {
    swallowTapUntil.current = Infinity;
    window.addEventListener("pointerup", released, true);
    window.addEventListener("pointercancel", released, true);
    toggle(tile);
  };

  // Preserve pin order in the Pinned Dock (falls back to tile order for any unknown order).
  const pinnedTiles = pins
    .map((pin) => tiles.find((tile) => tile.pin === pin))
    .filter((tile): tile is GridTile => tile !== undefined);
  const groups = categorizeTiles(tiles);

  const headerActions = addApp || openSite ? (
    <div className="flex shrink-0 items-center gap-2">
      {openSite ? (
        <Link to={PATHS.openSite} className={HEADER_ACTION}>
          <GlobeIcon aria-hidden className="size-3.5 text-muted-foreground" />
          <span>{OPEN_SITE_TITLE}</span>
        </Link>
      ) : null}
      {addApp ? (
        <Link to={PATHS.addApp} className={HEADER_ACTION}>
          <PlusIcon aria-hidden className="size-3.5 text-muted-foreground" />
          <span>{ADD_APP_TITLE}</span>
        </Link>
      ) : null}
    </div>
  ) : undefined;

  let animIndex = 0;

  return (
    <div className="relative h-full overflow-y-auto" data-scroll-root>
      <PageHeader title={APPS_LAUNCHER_TITLE} className={LAUNCHER_COLUMN} trailing={headerActions} />
      <div
        className={`${LAUNCHER_COLUMN} flex flex-col gap-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-2`}
        onPointerDownCapture={() => { swallowTapUntil.current = 0; }}
        onClickCapture={(event: MouseEvent) => {
          if (performance.now() > swallowTapUntil.current) return;
          swallowTapUntil.current = 0;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {/* Pinned Dock shelf */}
        {canPin ? (
          <section aria-label={APPS_SECTION_PINNED} data-testid="apps-pinned-dock" className="border-b border-border/70 pb-6">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <h2 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.09em] text-muted-foreground">
                <PinIcon aria-hidden className="size-3" />
                <span>{APPS_SECTION_PINNED}</span>
              </h2>
              {pinnedTiles.length > 0 ? (
                <span className="text-[11px] text-muted-foreground">{APPS_SECTION_PINNED_NOTE}</span>
              ) : null}
            </div>
            {pinnedTiles.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border px-4 py-3.5 text-meta text-muted-foreground">
                {APPS_PIN_HINT}
              </p>
            ) : (
              <ul aria-label={APPS_SECTION_PINNED} className="tc-launcher-grid grid grid-cols-2 gap-2.5 sm:flex sm:flex-wrap">
                {pinnedTiles.map((tile) => (
                  <PinnedChip
                    key={`pinned-${tile.pin}`}
                    tile={tile}
                    index={animIndex++}
                    onUnpin={() => toggle(tile)}
                    onLongPress={() => longPressed(tile)}
                  />
                ))}
              </ul>
            )}
          </section>
        ) : null}

        {/* Categorized Directory */}
        <div className="flex flex-col gap-6">
          {groups.map((group) => (
            <section key={group.id} aria-label={group.title} data-category={group.id}>
              <h2 className="mb-2.5 text-[11px] font-semibold uppercase tracking-[0.09em] text-muted-foreground">
                {group.title}
              </h2>
              <ul
                aria-label={group.title}
                className="tc-launcher-grid divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-card sm:grid sm:grid-cols-2 sm:gap-2.5 sm:divide-y-0 sm:overflow-visible sm:rounded-none sm:border-0 sm:bg-transparent lg:grid-cols-3 lg:gap-3"
              >
                {group.items.map((tile) => (
                  <DirectoryCard
                    key={tile.pin}
                    tile={tile}
                    index={animIndex++}
                    pinned={pins.includes(tile.pin)}
                    onToggle={canPin ? () => toggle(tile) : null}
                    onLongPress={canPin ? () => longPressed(tile) : null}
                  />
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
      <PinToast message={message} />
    </div>
  );
}

/** A touch resting on a tile pins or unpins it (the launcher swallows the tap that ends it). Mouse and pen never do. */
function useLongPress(onLongPress: (() => void) | null) {
  const timer = useRef<number | undefined>(undefined);
  const start = useRef({ x: 0, y: 0 });
  const cancel = () => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  };
  if (onLongPress === null) return {};
  return {
    onPointerDown: (event: PointerEvent) => {
      if (event.pointerType !== "touch") return;
      start.current = { x: event.clientX, y: event.clientY };
      cancel();
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        onLongPress();
      }, LONG_PRESS_MS);
    },
    onPointerMove: (event: PointerEvent) => {
      if (timer.current !== undefined && Math.hypot(event.clientX - start.current.x, event.clientY - start.current.y) > SLOP_PX) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    // The long press is ours: no link menu or preview.
    onContextMenu: (event: MouseEvent) => event.preventDefault(),
  };
}

function TileAnchor({
  tile,
  pinned,
  className,
  press,
  children,
}: {
  tile: GridTile;
  pinned: boolean;
  className: string;
  press: ReturnType<typeof useLongPress>;
  children: React.ReactNode;
}) {
  const shared = {
    "data-pinned": pinned ? "" : undefined,
    className,
    ...press,
  };
  if (tile.newTab !== undefined) {
    const externalUrl = tile.newTab;
    return (
      <a
        href={externalUrl}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(event) => openLinkInApp(externalUrl, event.nativeEvent, { sheet: false })}
        {...shared}
      >
        {children}
      </a>
    );
  }
  return (
    <Link to={tile.path} aria-label={tile.pending && !pinned ? connectorsAriaLabel(tile.pending) : undefined} {...shared}>
      {children}
    </Link>
  );
}

function PinnedChip({
  tile,
  index,
  onUnpin,
  onLongPress,
}: {
  tile: GridTile;
  index: number;
  onUnpin: () => void;
  onLongPress: () => void;
}) {
  const press = useLongPress(onLongPress);
  return (
    <li style={{ "--i": index } as CSSProperties} className="group relative flex min-w-0">
      <TileAnchor
        tile={tile}
        pinned
        press={press}
        className="tc-launcher-tile tap-transparent flex min-h-12 w-full min-w-0 select-none items-center gap-2.5 rounded-xl border border-border bg-chrome/70 py-2 pl-2.5 pr-3.5 transition-colors [-webkit-touch-callout:none] hover:border-foreground/20 hover:bg-surface-2/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-w-[164px] fine:pr-9"
      >
        <AppTileIcon id={tile.glyph} className="size-9" />
        <span className="flex min-w-0 flex-1 items-center gap-1 text-[13.5px] font-semibold text-foreground">
          <span className="truncate">{tile.name}</span>
          {tile.newTab !== undefined ? <ArrowUpRightIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" /> : null}
        </span>
        {tile.newTab !== undefined ? <span className="sr-only">({APPS_OPENS_NEW_TAB})</span> : null}
      </TileAnchor>
      <button
        type="button"
        aria-pressed
        aria-label={unpinApp(tile.name)}
        onClick={onUnpin}
        className="tap-transparent absolute right-1.5 top-1/2 hidden size-7 -translate-y-1/2 place-items-center rounded-full border border-transparent text-muted-foreground opacity-0 transition-all duration-150 hover:border-border hover:bg-background hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100 fine:grid"
      >
        <PinIcon aria-hidden className="size-3.5 fill-current text-foreground" />
      </button>
    </li>
  );
}

function DirectoryCard({
  tile,
  index,
  pinned,
  onToggle,
  onLongPress,
}: {
  tile: GridTile;
  index: number;
  pinned: boolean;
  onToggle: (() => void) | null;
  onLongPress: (() => void) | null;
}) {
  const press = useLongPress(onLongPress);
  return (
    <li style={{ "--i": index } as CSSProperties} className="group relative flex min-w-0">
      <TileAnchor
        tile={tile}
        pinned={pinned}
        press={press}
        className={cn(
          "tc-launcher-tile tap-transparent relative flex min-h-14 w-full min-w-0 select-none items-center gap-3.5 px-3.5 py-3 text-left transition-colors [-webkit-touch-callout:none] active:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          "sm:rounded-xl sm:border sm:border-border/80 sm:bg-card sm:px-3.5 sm:py-3.5 sm:hover:border-foreground/20 sm:hover:bg-surface-2/40",
          onToggle !== null && "pr-11",
        )}
      >
        <span className="relative shrink-0">
          <AppTileIcon id={tile.glyph} className="size-11" />
          {pinned ? null : <NavBadge count={tile.pending} className="-right-1.5 -top-1.5" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1 text-[14px] font-semibold leading-snug text-foreground">
            <span className="truncate">{tile.name}</span>
            {tile.newTab !== undefined ? <ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" /> : null}
          </span>
          <span className="mt-0.5 block truncate text-meta text-muted-foreground">{tile.caption}</span>
        </span>
        {tile.newTab !== undefined ? <span className="sr-only">({APPS_OPENS_NEW_TAB})</span> : null}
        {/* Touch-only subtle pin mark when pinned (desktop uses the hover/pinned button below). */}
        {pinned ? (
          <span
            aria-hidden="true"
            className="grid size-7 shrink-0 place-items-center rounded-full border border-border/70 bg-surface-2/80 text-foreground fine:hidden"
          >
            <PinIcon className="size-3.5 fill-current" />
          </span>
        ) : null}
      </TileAnchor>
      {onToggle !== null ? (
        <button
          type="button"
          aria-pressed={pinned}
          aria-label={pinned ? unpinApp(tile.name) : pinApp(tile.name)}
          onClick={onToggle}
          className={cn(
            "tap-transparent absolute right-2 top-1/2 hidden size-7 -translate-y-1/2 place-items-center rounded-full border border-transparent text-muted-foreground transition-all duration-150",
            "hover:border-border hover:bg-surface-2 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:grid",
            "sm:top-2.5 sm:translate-y-0",
            pinned ? "border-border/70 bg-surface-2/80 text-foreground opacity-100" : "opacity-0 group-hover:opacity-100",
          )}
        >
          <PinIcon aria-hidden className={cn("size-3.5", pinned && "fill-current")} />
        </button>
      ) : null}
    </li>
  );
}
