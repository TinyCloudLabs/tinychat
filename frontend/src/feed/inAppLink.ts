// Links in the Feed open inside the app (TC-3404). A plain tap or click
// on an http(s) link to another site opens it over the Feed: on the phone app in the system's in-app browser
// (Capacitor Browser: a Safari view on iOS, a Custom Tab on Android), on desktop in an embedded child WebView
// inside LinkSheet (or the system browser on Cmd+click, sheet=false, or passkey, account and TinyCloud Secrets
// domains), and on the web in LinkSheet (live sandboxed frame or authenticated reader preview for frame-blocking
// sites) or, for those same domains, a new tab.
// Everything else keeps the plain link: other modified or middle clicks, mailto: and other schemes, links to this
// app's own origin, and any screen without a sheet mounted.
import { useEffect, useSyncExternalStore } from "react";
import { Browser } from "@capacitor/browser";
import { Capacitor } from "@capacitor/core";
import { isPrivateHost } from "./privateHost";
import { requestBrowserOpen } from "@/lib/browserOpen";

/** The phone app's in-app browser. An object of its own so tests can stand in for it: Capacitor's plugin proxy ignores spies. */
export const nativeBrowser = { open: (url: string): Promise<void> => Browser.open({ url }) };

type TauriInternals = { invoke?: (cmd: string, args?: Record<string, unknown>) => unknown };

/**
 * On: desktop links open in the embedded child WebView inside LinkSheet. The desktop app gives that WebView no device
 * permissions (desktop/src-tauri/src/in_app_media_guard.rs). Off sends every desktop link to the system browser.
 */
export const DESKTOP_CHILD_WEBVIEW_ENABLED = true;

export function isTauriDesktop(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function parseHttpUrl(raw: string): URL | undefined {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Opens an external https: address in the system browser when running in the Tauri desktop app.
 * Restricted strictly to https: to match the desktop capability opener scope (`https://*`).
 */
export function openExternalInTauri(url: string): Promise<boolean> | null {
  if (!isTauriDesktop() || parseHttpUrl(url)?.protocol !== "https:") return null;
  const shell: Window & { __TAURI_INTERNALS__?: TauriInternals } = window;
  const invoke = shell.__TAURI_INTERNALS__?.invoke;
  return requestBrowserOpen(url, () => {
    if (!invoke) throw new Error("Browser opener unavailable");
    return invoke("plugin:opener|open_url", { url });
  });
}

/** The address a link opens inside the app: an absolute http(s) address on another origin, else undefined. */
export function inAppTarget(href: string, here: string = window.location.href): string | undefined {
  const url = parseHttpUrl(href);
  if (!url || url.origin === new URL(here).origin) return undefined;
  return url.href;
}

/**
 * Domains that open in a real browser tab rather than in-app framing or child WebViews: WebAuthn passkey and account
 * flows, and TinyCloud Secrets (TC-4817). Subdomains are included. Kept equal to `PASSKEY_DOMAINS` in
 * desktop/src-tauri/src/in_app_webview.rs.
 */
const PASSKEY_DOMAINS: readonly string[] = ["openkey.so", "account.tinycloud.xyz", "secrets.tinycloud.xyz"];

/** The host a person recognises: the address's host without a leading www. */
export function displayHost(url: string): string {
  return new URL(url).hostname.replace(/^www\./, "");
}

/** True for passkey, account and TinyCloud Secrets domains, which open in a full browser tab. */
export function isPasskeyDomain(url: string): boolean {
  try {
    const host = displayHost(url);
    return PASSKEY_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

/** The part of a click that decides where a link opens. */
export interface LinkClick {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
  preventDefault(): void;
}

/** A primary click with no modifier that nothing else has handled: the only click the app takes over. */
export function plainClick(click: LinkClick): boolean {
  return click.button === 0 && !click.metaKey && !click.ctrlKey && !click.shiftKey && !click.altKey && !click.defaultPrevented;
}

// The in-app sheet's state: either an external URL or sanitized HTML / TinyCloud KV HTML content.
// `url` stays preserved while closing so the sheet does not empty mid-animation.
export interface LinkSheetState {
  url: string | null;
  html?: string;
  htmlKey?: string;
  title?: string;
  baseUrl?: string;
  readBody?: (key: string, signal: AbortSignal) => Promise<string>;
  open: boolean;
  opener?: HTMLElement;
}

let state: LinkSheetState = { url: null, open: false };
let hosts = 0;
const listeners = new Set<() => void>();
function publish(next: LinkSheetState) {
  state = next;
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Opens raw or TinyCloud-stored HTML directly in LinkSheet without hitting an external host. */
export function openHtmlInApp(next: Omit<LinkSheetState, "open" | "url"> & { url?: string }): boolean {
  if (hosts === 0 || (!next.html?.trim() && (!next.htmlKey?.trim() || !next.readBody))) return false;
  publish({ ...next, url: next.url ? (parseHttpUrl(next.url)?.href ?? null) : null, open: true });
  return true;
}

/** Closes the web sheet. */
export function closeLinkSheet(): void {
  if (state.open) publish({ ...state, open: false });
}

/** The page the web sheet shows, whether it is open and the link that opened it. */
export function useLinkSheet(): LinkSheetState {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

/** Registers the caller as the screen's web sheet for as long as it is mounted. */
export function useLinkSheetHost(): void {
  useEffect(() => {
    hosts++;
    return () => {
      hosts--;
      if (hosts === 0) publish({ url: null, open: false });
    };
  }, []);
}

/** Plain click or Cmd+click on macOS desktop: the clicks Tauri can route natively. */
function tauriClick(click: LinkClick): boolean {
  return click.button === 0 && !click.ctrlKey && !click.shiftKey && !click.altKey && !click.defaultPrevented;
}

/**
 * Where a click on a Feed link goes. "browser": left to the browser, as a plain link. "native": the phone app's
 * in-app browser or the desktop app's system browser. "sheet": the in-app sheet (sandboxed frame/reader on web,
 * embedded child WebView on desktop). Only "browser" leaves the click's default action in place.
 */
export function openLinkInApp(href: string, click: LinkClick, { sheet = true, opener }: { sheet?: boolean; opener?: HTMLElement } = {}): "browser" | "native" | "sheet" {
  const url = inAppTarget(href);
  if (!url) return "browser";
  if (isTauriDesktop()) {
    if (!tauriClick(click)) return "browser";
    if (!url.startsWith("https:")) {
      if (sheet && !click.metaKey && hosts > 0 && isPrivateHost(url)) {
        click.preventDefault();
        publish({ url, open: true, opener });
        return "sheet";
      }
      return "browser";
    }
    click.preventDefault();
    if (DESKTOP_CHILD_WEBVIEW_ENABLED && sheet && !click.metaKey && !isPasskeyDomain(url) && hosts > 0) {
      publish({ url, open: true, opener });
      return "sheet";
    }
    openExternalInTauri(url);
    return "native";
  }
  if (!plainClick(click)) return "browser";
  if (Capacitor.isNativePlatform()) {
    click.preventDefault();
    void requestBrowserOpen(url, () => nativeBrowser.open(url));
    return "native";
  }
  if (!sheet || isPasskeyDomain(url) || hosts === 0) return "browser";
  click.preventDefault();
  publish({ url, open: true, opener });
  return "sheet";
}
