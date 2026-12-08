// The app's frame (TC-761): navigation chrome for the size class, and the
// surfaces it switches between.
//
// The fixed-tree rule. The grid always renders
//     [sidebar slot][rail slot][<main> with the surface slots][island row][tab bar slot]
// with every slot present (null when not shown), so <main> and each surface
// wrapper keep their place in the tree at every size class. Only grid classes
// change; a kept-alive subtree is never re-parented by a resize or rotation.
//
// Mounting. Chat is always mounted and hidden when another surface shows
// (streams, drafts and the open thread survive). Capture mounts at launch on
// Mac so the sidebar can report resumed jobs; elsewhere it mounts on its first
// visit. It is then kept, hidden (its scroll, the Library and a desktop local
// recording survive). Connectors, Feed, Apps, Settings and How it works mount
// only while shown. Feed MUST unmount when another surface shows (and when the
// shell goes on sign-out): its polling and abort live in effects, so unlike Chat
// it is never kept hidden.
import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useLocation } from "react-router-dom";

import { AppBar } from "@/apps/AppBar";
import { APP_NAMES, CONNECTORS_NAME } from "@/apps/strings";
import { cn } from "@/lib/utils";
import type { AppPlatform } from "../lib/platform";
import { useSizeClass, type SizeClassState } from "../lib/sizeClass";
import {
  currentItemId,
  navItems,
  navKindFor,
  pillCurrent,
  pillItems,
  tabBarItems,
  type NavKind,
  type NavPinOptions,
} from "./navItems";
import { NAV_APPS, NAV_APP_IDS } from "./navApps";
import { ONE_APPS_ENABLED, ONE_NAV_ENABLED, useNavPins } from "./navPins";
import { NavRail } from "./NavRail";
import { AppsTabContext, noteLocation, scrollSurfaceToTop } from "./navigation";
import type { Destination, Screen } from "./routes";
import { Sidebar } from "./Sidebar";
import { PillTabBar, TabBar } from "./TabBar";
import { useAndroidBack } from "./useAndroidBack";
import { useKeyboardOpen } from "./useKeyboardOpen";

export interface AppShellProps {
  screen: Screen;
  /** The signed-in account's DID: One Apps keeps each account's pinned apps under it. */
  accountDid?: string | null;
  platform: AppPlatform;
  /** Meetings waiting in Connectors, for its badge. */
  pendingMeetings: number;
  chat: ReactNode;
  /** Null where the surface does not exist (local validation). */
  capture: ReactNode | null;
  connectors: ReactNode | null;
  settings: ReactNode | null;
  /** Feed (/chat/feed); mounted only while shown. Absent where the surface does not exist. */
  feed?: ReactNode | null;
  /** Apps (/chat/apps); mounted only while shown. Absent where the surface does not exist. */
  apps?: ReactNode | null;
  /** How it works (/chat/about); it exists wherever Chat does. */
  about?: ReactNode | null;
  /** The minimised recorder, in its own row above the tab bar (PR4). */
  island?: ReactNode;
  /** The minimised recorder in the rail, above Settings (PR4). */
  railLive?: ReactNode;
  /** The minimised recorder in the sidebar's foot, above Settings (PR4). */
  sidebarLive?: ReactNode;
  /** Receives the element the desktop recorder is drawn into: a layer over the surfaces, inside <main>, so the sidebar or rail stays visible. */
  recorderHost?: (element: HTMLElement | null) => void;
}

type Shown = Destination | "settings" | "about";

/** What fills <main>: the screen's surface, or Chat when that surface does not exist. */
export function shownSurface(
  screen: Screen,
  slots: Pick<AppShellProps, "capture" | "connectors" | "settings" | "about"> & Partial<Pick<AppShellProps, "feed" | "apps">>,
): Shown {
  if (screen.id === "settings") return slots.settings ? "settings" : "chat";
  if (screen.id === "about") return slots.about ? "about" : "chat";
  if (screen.destination === "capture") return slots.capture ? "capture" : "chat";
  if (screen.destination === "connectors") return slots.connectors ? "connectors" : "chat";
  if (screen.destination === "feed") return slots.feed ? "feed" : "chat";
  if (screen.destination === "apps") return slots.apps ? "apps" : "chat";
  return "chat";
}

/** No navigation when Chat is the only surface (local validation). */
export function shellNavKind(sizeClass: SizeClassState, slots: Pick<AppShellProps, "capture" | "connectors">): NavKind | "none" {
  return slots.capture === null && slots.connectors === null ? "none" : navKindFor(sizeClass);
}

/**
 * One's new navigation on a phone held upright: the floating pill replaces the tab bar on every screen but How it works
 * (Settings is You's tab). The page runs under it.
 */
export function showsPill(nav: NavKind | "none", shown: Shown, oneNav: boolean): boolean {
  return oneNav && nav === "tabbar" && shown !== "about";
}

const GRID: Record<NavKind | "none", string> = {
  tabbar: "grid-cols-1 grid-rows-[minmax(0,1fr)_auto_auto]",
  rail: "grid-cols-[auto_minmax(0,1fr)] grid-rows-[minmax(0,1fr)_auto]",
  sidebar: "grid-cols-[auto_minmax(0,1fr)] grid-rows-[minmax(0,1fr)_auto]",
  none: "grid-cols-1 grid-rows-[minmax(0,1fr)_auto]",
};

export interface AppShellViewProps extends AppShellProps {
  sizeClass: SizeClassState;
  /** Capture is mounted after its first visit, or at Mac launch for Activity. */
  captureMounted: boolean;
  mainRef?: RefObject<HTMLElement | null>;
  onReselect?: (destination: Destination) => void;
  /** One Apps: the account's pins. Absent with the flag off, which leaves the navigation as it was. */
  pinOptions?: NavPinOptions;
}

/** The shell frame and its navigation at the current location. */
export function AppShellView({
  screen,
  accountDid = null,
  platform,
  pendingMeetings,
  chat,
  capture,
  connectors,
  settings,
  feed = null,
  apps = null,
  about = null,
  island = null,
  railLive = null,
  sidebarLive = null,
  recorderHost,
  sizeClass,
  captureMounted,
  mainRef,
  onReselect = () => {},
  pinOptions,
}: AppShellViewProps) {
  const nav = shellNavKind(sizeClass, { capture, connectors });
  const shown = shownSurface(screen, { capture, connectors, settings, feed, apps, about });
  // Settings and How it works are global: no navigation item is current.
  const globalScreen = shown === "settings" || shown === "about";
  const items = navItems(pendingMeetings, pinOptions).filter(
    (item) =>
      (item.id !== "capture" || capture !== null) &&
      (item.id !== "connectors" || connectors !== null) &&
      (item.id !== "feed" || feed !== null) &&
      (item.destination !== "apps" || apps !== null),
  );
  const oneNav = pinOptions?.oneNav === true;
  const itemNow = globalScreen ? null : currentItemId(shown, screen, items);
  const current = oneNav && (itemNow === "capture" || itemNow === "connectors") && !items.some((item) => item.id === itemNow)
    ? "apps" : itemNow;
  const navProps = { items, current, replace: platform === "ios" || platform === "android", onReselect };
  const beside = nav === "rail" || nav === "sidebar";
  const surface = (name: Shown) => (shown === name ? "h-full" : "hidden");
  const pill = showsPill(nav, shown, oneNav);
  const pillNav = pill
    ? pillItems(
        pendingMeetings,
        items.filter((item) => item.id !== "feed" && item.id !== "chat" && item.id !== "apps"),
      ).filter((item) => (item.id !== "feed" || feed !== null) && (item.id !== "apps" || apps !== null))
    : [];
  // A pinned item in the pill is current on its own screen; anything else in Apps marks Apps.
  const pillNow = current !== null && pillNav.some((item) => item.id === current) ? current : pillCurrent(shown);
  const appsActive = apps !== null && (pill ? pillNow : current) === "apps";
  const location = useLocation();
  useEffect(() => {
    noteLocation(location.pathname, undefined, { ...location, active: appsActive });
  }, [location, appsActive]);
  useAndroidBack({ screen, platform, appsActive: oneNav && appsActive });

  return (
    <div className={cn("grid h-full min-h-0", GRID[nav])}>
      {nav === "sidebar" ? (
        <div className="row-span-2 min-h-0">
          <Sidebar {...navProps} settings={settings !== null} live={sidebarLive} you={oneNav} />
        </div>
      ) : null}
      {nav === "rail" ? (
        <div className="row-span-2 min-h-0">
          <NavRail {...navProps} settings={settings !== null} live={railLive} you={oneNav} />
        </div>
      ) : null}
      <main
        ref={mainRef}
        className={cn(
          "relative row-start-1 min-h-0 min-w-0 pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)]",
          beside ? "col-start-2" : "col-start-1 pl-[env(safe-area-inset-left)]",
          // Under the pill, <main> runs to the bottom edge: the island and the pill float over it.
          pill && "row-end-4",
        )}
      >
        <AppsTabContext.Provider value={oneNav && appsActive}>
        <div data-surface="chat" className={surface("chat")}>
          {chat}
        </div>
        {/* One's new navigation: Recording and Connectors are apps too, with the open app's bar on top (at their roots). */}
        <div data-surface="capture" className={oneNav && shown === "capture" ? "flex h-full flex-col" : surface("capture")}>
          {oneNav ? (
            <>
              {screen.id === "capture" ? <AppBar name={APP_NAMES.capture} glyph="recording" accountDid={accountDid} pin="capture" /> : null}
              <div className="min-h-0 flex-1">{captureMounted ? capture : null}</div>
            </>
          ) : captureMounted ? (
            capture
          ) : null}
        </div>
        <div data-surface="connectors" className={oneNav && shown === "connectors" ? "flex h-full flex-col" : surface("connectors")}>
          {oneNav && screen.id === "connectors" ? <AppBar name={CONNECTORS_NAME} glyph="connectors" accountDid={accountDid} pin="connectors" /> : null}
          {shown === "connectors" ? oneNav ? <div className="min-h-0 flex-1">{connectors}</div> : connectors : null}
        </div>
        <div data-surface="settings" className={surface("settings")}>
          {shown === "settings" ? settings : null}
        </div>
        <div data-surface="about" className={surface("about")}>
          {shown === "about" ? about : null}
        </div>
        {/* Feed and Apps exist only while shown: Feed's polling lives in effects and must stop when it is not the current surface. */}
        {shown === "feed" ? (
          <div data-surface="feed" className="h-full">
            {feed}
          </div>
        ) : null}
        {shown === "apps" ? (
          <div data-surface="apps" className="h-full">
            {apps}
          </div>
        ) : null}
        </AppsTabContext.Provider>
        {recorderHost ? <div ref={recorderHost} data-recorder-host="" className="absolute inset-0 z-20 empty:hidden" /> : null}
      </main>
      {island ? (
        <div className={cn("row-start-2 [html[data-keyboard=open]_&]:hidden", beside ? "col-start-2" : "col-start-1", pill && "relative z-30")}>{island}</div>
      ) : null}
      {nav === "tabbar" && !globalScreen ? (
        pill ? null : (
          <div className="row-start-3">
            <TabBar {...navProps} items={tabBarItems(items)} />
          </div>
        )
      ) : null}
      {pill ? (
        <div className="pointer-events-none relative z-30 col-start-1 row-start-3">
          <PillTabBar
            items={pillNav}
            current={pillNow}
            replace={navProps.replace}
            onReselect={onReselect}
            settings={settings !== null}
          />
        </div>
      ) : null}
    </div>
  );
}

export const AppShell = memo(function AppShell(props: AppShellProps) {
  const { pins } = useNavPins(props.accountDid ?? null, NAV_APP_IDS);
  const pinOptions = ONE_APPS_ENABLED ? { pins, apps: NAV_APPS, oneNav: ONE_NAV_ENABLED } : undefined;
  const sizeClass = useSizeClass();
  const mainRef = useRef<HTMLElement>(null);
  const shown = shownSurface(props.screen, props);
  const nav = shellNavKind(sizeClass, props);
  const hasIsland = props.island !== undefined && props.island !== null && props.island !== false;
  const pill = showsPill(nav, shown, ONE_NAV_ENABLED);

  // Mac Capture reads background activity at launch; other platforms mount it on first visit.
  // Mac background jobs need their Capture reader even when the app opens on Chat.
  // Its Activity control is drawn by Sidebar, outside the hidden surface.
  const [captureMounted, setCaptureMounted] = useState(shown === "capture" || (props.platform === "tauri" && props.capture !== null));
  if (shown === "capture" && !captureMounted) setCaptureMounted(true);

  // The bottom chrome (--tc-bottom-chrome in index.css) follows the navigation kind.
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (nav === "none") delete root.dataset.nav;
    else root.dataset.nav = nav;
    if (hasIsland) root.dataset.island = "";
    else delete root.dataset.island;
    if (pill) root.dataset.pill = "";
    else delete root.dataset.pill;
  }, [nav, hasIsland, pill]);
  useLayoutEffect(
    () => () => {
      delete document.documentElement.dataset.nav;
      delete document.documentElement.dataset.island;
      delete document.documentElement.dataset.pill;
    },
    [],
  );

  useKeyboardOpen(sizeClass.size);

  // After the user moves to another screen, focus its heading, so assistive
  // tech announces where they are. Never on first mount (the composer may own
  // focus), and StrictMode's second effect run sees the same screen. A surface
  // that already placed focus keeps it (How it works focuses the section a
  // link pointed at; its effect runs before this one).
  const focusedScreen = useRef(props.screen.id);
  useEffect(() => {
    if (focusedScreen.current === props.screen.id) return;
    focusedScreen.current = props.screen.id;
    const surfaceElement = mainRef.current?.querySelector(`[data-surface="${shown}"]`);
    if (surfaceElement?.contains(document.activeElement)) return;
    const headings = mainRef.current?.querySelectorAll<HTMLElement>(`[data-surface="${shown}"] h1`) ?? [];
    for (const heading of headings) {
      if (heading.getClientRects().length === 0) continue;
      heading.focus({ preventScroll: true });
      return;
    }
  }, [props.screen.id, shown]);

  return (
    <AppShellView
      {...props}
      sizeClass={sizeClass}
      captureMounted={captureMounted}
      mainRef={mainRef}
      onReselect={scrollSurfaceToTop}
      pinOptions={pinOptions}
    />
  );
});
