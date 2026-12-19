// TinyCloud Home's addresses, in one pure module (TC-761).
//
//     Capture  /chat/capture → Library /chat/capture/library → a note /chat/capture/library/:id
//     Chat     /chat
//     Connectors /chat/connectors
//     Feed     /chat/feed (the first screen, entered from `/`)
//     Apps     /chat/apps (One Apps: an app at /chat/apps/<appId>, Add an app at /chat/apps/add, Open a site at /chat/apps/site)
//     Settings /chat/settings (global, behind the gear)
//     How it works /chat/about (global, from Settings and the screens' hints)
//
// The App stays mounted at /chat/* and reads which screen to show from the
// pathname, so tab switches toggle visibility instead of swapping routes (the
// chat runtime, drafts and streams survive). Nothing here touches a session or
// storage, which is what makes the whole map directly testable.

import { ABOUT_PATH } from "../lib/about";
import type { SizeClass } from "../lib/sizeClass";
import { ONE_ADD_APP_ENABLED } from "./navPins";

export const PATHS = {
  chat: "/chat",
  capture: "/chat/capture",
  library: "/chat/capture/library",
  connectors: "/chat/connectors",
  feed: "/chat/feed",
  apps: "/chat/apps",
  addApp: "/chat/apps/add",
  openSite: "/chat/apps/site",
  settings: "/chat/settings",
  about: ABOUT_PATH,
} as const;

/** The places the navigation leads to, at every size. Settings is global, not one of them. */
export type Destination = "capture" | "chat" | "connectors" | "feed" | "apps";

export type ScreenId = "chat" | "capture" | "library" | "note" | "connectors" | "feed" | "apps" | "addApp" | "openSite" | "settings" | "about";

export interface Screen {
  id: ScreenId;
  /** Which navigation item is current; null on Settings and How it works. */
  destination: Destination | null;
  /** The `connector_meeting.id` of an open note (decoded), else null. */
  noteId: string | null;
  /** One Apps: the app id an `/chat/apps/<appId>` address names (decoded); absent elsewhere. */
  appId?: string;
  /** Settings sub-screen section in `/chat/settings/<section>` (decoded); absent on root `/chat/settings` and elsewhere. */
  settingsSection?: string;
}

/** Connectors, one page (its address before the shell, kept for the links that name it). */
export const CONNECTORS_SOURCES_PATH = PATHS.connectors;
/** Library's address while it was a Connectors tab; a legacy address that forwards to Capture → Library. */
export const CONNECTORS_LIBRARY_PATH = "/chat/connectors/library";

/** The address of one note in the Library (the id is URL-encoded). */
export function notePath(id: string): string {
  return `${PATHS.library}/${encodeURIComponent(id)}`;
}

/** The address of one Settings sub-screen (the section is URL-encoded). */
export function settingsSectionPath(section: string): string {
  return `${PATHS.settings}/${encodeURIComponent(section)}`;
}

const CARD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cardIdOf = (segment: string | undefined): string | null => (segment !== undefined && CARD_ID.test(segment) ? segment.toLowerCase() : null);

/**
 * The address of one Feed card: /chat/feed/<card id>, always the card's latest revision. It is a path under the Feed,
 * so it needs no screen of its own, survives sign-in in place and keeps Back and reload. There is no return parameter:
 * the id is only ever compared with loaded cards, never navigated to.
 */
export function feedCardPath(cardId: string): string {
  return `${PATHS.feed}/${cardId}`;
}

/** The card id a pathname names: exactly /chat/feed/<one UUID>, else null (the plain Feed). Never throws. */
export function feedCardTarget(pathname: string): string | null {
  const path = trim(pathname);
  return path.startsWith(`${PATHS.feed}/`) ? cardIdOf(path.slice(PATHS.feed.length + 1)) : null;
}

/** The short address, /feed/<card id>, which lands on the same page as feedCardPath. */
export const FEED_ALIAS_PATH = "/feed";

/** Where /feed/<segment> goes: the card's page when the segment is a card id, else the plain Feed. A constant plus a checked id, never the text. */
export function feedAliasTarget(segment: string | undefined): string {
  const cardId = cardIdOf(segment);
  return cardId ? feedCardPath(cardId) : PATHS.feed;
}

/** The Library's query that shows only this account's recordings whose audio is only in this browser. */
export const LOCAL_AUDIO_FILTER = { param: "show", value: "local-audio" } as const;
/** The Library filtered to that list (the tinycloud.chat notice links here). */
export const LOCAL_AUDIO_LIBRARY_PATH = `${PATHS.library}?${LOCAL_AUDIO_FILTER.param}=${LOCAL_AUDIO_FILTER.value}`;

/**
 * Retired addresses and where they live now. Each one holds its address until
 * sign-in settles, then forwards with `replace` (App), so Back never bounces
 * through it.
 */
export const LEGACY_REDIRECTS: ReadonlyArray<{ from: string; to: string }> = [
  // Library was a Connectors tab before Capture existed.
  { from: CONNECTORS_LIBRARY_PATH, to: PATHS.library },
  // The standalone Meetings page, retired before that.
  { from: "/chat/meetings", to: PATHS.library },
];

const trim = (pathname: string) => (pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname);

/** The retired address `pathname` is, if any (trailing slash included). */
export function legacyRedirectFor(pathname: string): { from: string; to: string } | undefined {
  const path = trim(pathname);
  return LEGACY_REDIRECTS.find((legacy) => legacy.from === path);
}

/**
 * The screen a pathname shows. Anything under /chat that is not a known screen
 * is the chat workspace (it was before Capture existed). A legacy address shows
 * the screen it forwards to while it waits for sign-in to settle. `addApp`: the
 * build's Add an app flag (navPins.ts); off, /chat/apps/add is an app id like any other.
 */
export function screenFor(pathname: string, addApp: boolean = ONE_ADD_APP_ENABLED): Screen {
  const legacy = legacyRedirectFor(pathname);
  const path = legacy ? legacy.to : trim(pathname);
  if (path === PATHS.settings) return { id: "settings", destination: null, noteId: null };
  if (path.startsWith(`${PATHS.settings}/`)) {
    const raw = path.slice(PATHS.settings.length + 1);
    let settingsSection: string;
    try {
      settingsSection = decodeURIComponent(raw);
    } catch {
      settingsSection = raw;
    }
    return { id: "settings", destination: null, noteId: null, settingsSection };
  }
  if (path === PATHS.about) return { id: "about", destination: null, noteId: null };
  if (path === PATHS.feed || path.startsWith(`${PATHS.feed}/`)) return { id: "feed", destination: "feed", noteId: null };
  if (addApp && path === PATHS.addApp) return { id: "addApp", destination: "apps", noteId: null };
  if (path === PATHS.openSite) return { id: "openSite", destination: "apps", noteId: null };
  if (path.startsWith(`${PATHS.apps}/`)) {
    const raw = path.slice(PATHS.apps.length + 1);
    let appId: string;
    try {
      appId = decodeURIComponent(raw);
    } catch {
      appId = raw;
    }
    return { id: "apps", destination: "apps", noteId: null, appId };
  }
  if (path === PATHS.apps) return { id: "apps", destination: "apps", noteId: null };
  if (path === PATHS.connectors || path.startsWith(`${PATHS.connectors}/`)) {
    return { id: "connectors", destination: "connectors", noteId: null };
  }
  if (path.startsWith(`${PATHS.library}/`)) {
    const raw = path.slice(PATHS.library.length + 1);
    let noteId: string;
    try {
      noteId = decodeURIComponent(raw);
    } catch {
      noteId = raw;
    }
    return { id: "note", destination: "capture", noteId };
  }
  if (path === PATHS.library) return { id: "library", destination: "capture", noteId: null };
  if (path === PATHS.capture || path.startsWith(`${PATHS.capture}/`)) {
    return { id: "capture", destination: "capture", noteId: null };
  }
  return { id: "chat", destination: "chat", noteId: null };
}

export function destinationOf(screen: Screen): Destination | null {
  return screen.destination;
}

/** Each destination's root address. */
export const DESTINATION_ROOTS: Readonly<Record<Destination, string>> = {
  capture: PATHS.capture,
  chat: PATHS.chat,
  connectors: PATHS.connectors,
  feed: PATHS.feed,
  apps: PATHS.apps,
};

/**
 * Whether a screen is stacked over a root, so Back returns to its parent.
 * Settings and How it works are pushed at every size. So are the Library and a
 * note: on a phone each is a screen of its own, and from medium up, where they
 * are panes beside Capture's home, Back still closes the open note (then
 * leaves the Library) before it minimises the app.
 */
export function isPushed(screen: Screen, _size: SizeClass): boolean {
  return screen.id === "settings" || screen.id === "about" || screen.id === "library" || screen.id === "note";
}

/** Where Back goes from a pushed screen with no history; null means the home path (Settings, How it works). */
export function parentPath(screen: Screen): string | null {
  if (screen.id === "note") return PATHS.library;
  if (screen.id === "library") return PATHS.capture;
  if (screen.id === "settings") return screen.settingsSection ? PATHS.settings : null;
  if (screen.id === "about") return null;
  return screen.destination ? DESTINATION_ROOTS[screen.destination] : null;
}

/** Every platform's home is Feed (TC-2040): where Back and a signed-out redirect go, on web, desktop, iOS and Android. */
export const HOME_DESTINATION: Destination = "feed";
export const HOME_PATH = DESTINATION_ROOTS[HOME_DESTINATION];

/**
 * Whether a screen sends a settled signed-out user home. Settings and
 * Connectors only exist signed in. Capture never redirects: the sign-in surface
 * renders in place, so a recording started signed out stays on Capture after
 * signing in and a note's address survives a cold sign-in. How it works holds no account data,
 * so it keeps its address the same way and shows once the user signs in.
 */
export function redirectsWhenSignedOut(screen: Screen): boolean {
  return screen.id === "settings" || screen.id === "connectors";
}
