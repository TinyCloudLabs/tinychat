// `/chat/apps/<appId>`: an app's screen inside One. Its bar (AppBar) on top; under it the app framed, running on a
// silent, scoped delegation of One's session, or, for an app One can't frame here, a calm page that opens it on its own.
// Lazy: loads only when the flag is on and an app route is open.

import type { PermissionEntry, TinyCloudWeb } from "@tinycloud/web-sdk";
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ExternalLinkIcon, Loader2Icon } from "lucide-react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { openLinkInApp } from "@/feed/inAppLink";
import { appPinId } from "@/shell/navPins";
import { openKeyFailureOf } from "../lib/authErrors";
import { isNativeOpenKeySession } from "../lib/openkeyNative";
import { PlatformContext } from "../lib/platform";
import { useResolvedTheme } from "../lib/theme";
import { AppBar } from "./AppBar";
import { EmbedHost, parseChildMessage, type EmbedTheme } from "./embedHost";
import { frameGrantDelegate } from "./frameGrant";
import { AppTileIcon, type GlyphId } from "./icons";
import { trackEmbed } from "./liveEmbeds";
import { appUrl, framedApp, framesAppHere, frameUrl, ONE_APPS, oneAppsFor, type FramedOneApp } from "./registry";
import { stepUpForApp, type StepUpConnect } from "./stepUp";
import {
  ASK_CLOSE,
  ASK_CONTINUE,
  askNotInApp,
  askPopupBlocked,
  askTitle,
  COURIER_MISSING,
  courierMissing,
  frameOffline,
  frameSlowHint,
  loadingApp,
  missingSpacesLine,
  openAppInNewTab,
  openSeparately,
  opensSeparatelyTitle,
  stepUpFailedLine,
  type StepUpFailure,
} from "./strings";

const SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads";
export const FRAME_SLOW_MS = 8_000;

interface PopupBlocked {
  /** Space names known not to be set up, shown under the fallback notice when present. */
  missing: string[];
  retry(): void;
  cancel(): void;
}

/** Spaces the app asked for that aren't set up. `none`: nothing it asked for exists (Close only). */
interface Missing {
  spaces: string[];
  none: boolean;
}

/** Courier's own page, where "Open Courier" leads (a new tab, never the framed route). */
function courierPage(): string | undefined {
  const courier = ONE_APPS.find((entry) => entry.id === "xyz.tinycloud.courier");
  return courier && "origin" in courier ? `${courier.origin}${courier.path}` : undefined;
}

export interface FramedAppScreenProps {
  appId: string;
  tcw: TinyCloudWeb | null;
  /** Shown instead for an id with no screen here (unknown, or One's own Recording), and for a framed app with no session. */
  fallback: ReactNode;
  /** OpenKey connect for the step-up; One uses the real one. The dev harness (apps/dev) passes a local key. */
  connect?: StepUpConnect;
}

export function FramedAppScreen({ appId, tcw, fallback, connect }: FramedAppScreenProps) {
  const app = framedApp(appId);
  const session = tcw?.session();
  if (!app || !tcw || !session || !framesAppHere(app, window.location.origin)) return <>{fallback}</>;
  return <FramedApp key={`${app.id}:${session.address}:${session.chainId}:${session.sessionKey}`} app={app} tcw={tcw} address={session.address} chainId={session.chainId} connect={connect} />;
}

export interface OneAppScreenProps extends FramedAppScreenProps {
  /** The signed-in account, whose pins the bar's Pin changes; null hides Pin. */
  accountDid?: string | null;
}

/**
 * One's new navigation (ONE_NAV_ENABLED): every web app's screen in One, the open app's bar on top of the framed app,
 * or, where One can't frame it, of a screen that opens it on its own. Only `framedApp` (the frame allowlist and its
 * ceilings) decides what is framed; an app the new navigation lists that it doesn't know opens on its own.
 */
export function OneAppScreen({ appId, tcw, accountDid = null, fallback, connect }: OneAppScreenProps) {
  const platform = useContext(PlatformContext);
  // Every app the new navigation lists, whatever this build's flag (Share is listed only with it).
  const app = oneAppsFor(platform, true).find((entry) => entry.id === appId);
  if (!app || app.kind === "native") return <>{fallback}</>;
  const frameable = framedApp(app.id);
  const framed = frameable && framesAppHere(frameable, window.location.origin) ? frameable : undefined;
  const session = tcw?.session();
  if (framed && (!tcw || !session)) return <>{fallback}</>;
  const url = appUrl(app);
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="one-app-screen">
      <AppBar name={app.name} glyph={app.glyph} accountDid={accountDid} pin={appPinId(app.id)} url={url} />
      {framed && tcw && session ? (
        <FramedApp key={`${framed.id}:${session.address}:${session.chainId}:${session.sessionKey}`} app={framed} tcw={tcw} address={session.address} chainId={session.chainId} connect={connect} />
      ) : (
        <OpensSeparately
          name={app.name}
          glyph={app.glyph}
          url={url}
          phone={platform === "ios" || platform === "android"}
          desktop={platform === "tauri"}
        />
      )}
    </div>
  );
}

/** An app One can't frame here (it is never framed, or not on this origin or platform): it opens on its own. */
function OpensSeparately({
  name,
  glyph,
  url,
  phone,
  desktop = false,
}: {
  name: string;
  glyph: GlyphId;
  url: string;
  phone: boolean;
  desktop?: boolean;
}) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto" data-scroll-root>
      <div className="mx-auto flex min-h-full max-w-sm flex-col items-center justify-center gap-3 px-6 py-10 text-center">
        <AppTileIcon id={glyph} className="mb-2 size-16" />
        <h2 className="text-title-2 text-foreground">{opensSeparatelyTitle(name, phone, desktop)}</h2>
        <Button asChild className="mt-2">
          <a href={url} target="_blank" rel="noopener noreferrer" onClick={(event) => openLinkInApp(url, event.nativeEvent, { sheet: false })}>
            {openSeparately(name, phone, desktop)}
            <ExternalLinkIcon aria-hidden />
          </a>
        </Button>
      </div>
    </div>
  );
}

interface FramedAppProps {
  app: FramedOneApp;
  tcw: TinyCloudWeb;
  address: string;
  chainId: number;
  connect?: StepUpConnect;
}

// Keyed by app, owner and session key: a different app or One session is a fresh frame, host and grant.
function FramedApp({ app, tcw, address, chainId, connect }: FramedAppProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const theme = useResolvedTheme();
  const themeRef = useRef<EmbedTheme>(theme);
  themeRef.current = theme;
  const [popupBlocked, setPopupBlocked] = useState<PopupBlocked | null>(null);
  const [failedLine, setFailedLine] = useState<string | null>(null);
  const [missing, setMissing] = useState<Missing | null>(null);
  const [frameLoaded, setFrameLoaded] = useState(false);
  const [slowLoad, setSlowLoad] = useState(false);
  const [offline, setOffline] = useState(() => typeof navigator !== "undefined" && navigator.onLine === false);
  const src = useMemo(() => frameUrl(app), [app]);
  const externalUrl = useMemo(() => appUrl(app), [app]);
  const hostRef = useRef<EmbedHost | null>(null);
  const connectRef = useRef(connect);
  connectRef.current = connect;

  useEffect(() => {
    const syncOnline = () => setOffline(typeof navigator !== "undefined" && navigator.onLine === false);
    syncOnline();
    window.addEventListener("online", syncOnline);
    window.addEventListener("offline", syncOnline);
    return () => {
      window.removeEventListener("online", syncOnline);
      window.removeEventListener("offline", syncOnline);
    };
  }, []);

  useEffect(() => {
    if (frameLoaded) {
      setSlowLoad(false);
      return;
    }
    const timer = setTimeout(() => setSlowLoad(true), FRAME_SLOW_MS);
    return () => clearTimeout(timer);
  }, [frameLoaded]);

  // One host per mount: its close ends the frame's grant for good, so a remount (StrictMode included) starts a fresh one.
  useEffect(() => {
    let active = true;
    const host = new EmbedHost({
      app,
      owner: { address, chainId },
      frameWindow: () => frameRef.current?.contentWindow ?? null,
      post: (message) => frameRef.current?.contentWindow?.postMessage(message, app.origin),
      holds: (entries) => tcw.hasPermissions(entries),
      delegate: frameGrantDelegate(tcw),
      stepUp: (_scopes, entries, missingSpaces) => requestStepUp(entries, missingSpaces, () => active),
      missing: (spaces, none) => {
        setPopupBlocked(null);
        setFailedLine(null);
        setMissing({ spaces, none });
      },
      theme: () => themeRef.current,
      onError: (error) => console.warn("[One Apps] embed message failed", app.id, error),
    });
    hostRef.current = host;
    const onMessage = (event: MessageEvent) => {
      if (event.origin === app.origin && event.source === frameRef.current?.contentWindow && parseChildMessage(event.data)) {
        setFrameLoaded(true);
      }
      void host.handle(event);
    };
    window.addEventListener("message", onMessage);
    const untrack = trackEmbed(() => host.close());
    return () => {
      active = false;
      window.removeEventListener("message", onMessage);
      untrack();
      if (hostRef.current === host) hostRef.current = null;
      void host.close();
    };
    // requestStepUp only uses state setters, connectRef and these same props.
  }, [app, address, chainId, tcw]);

  useEffect(() => { hostRef.current?.setTheme(theme); }, [theme]);

  function requestStepUp(entries: PermissionEntry[], missingSpaces: string[], isActive: () => boolean): Promise<boolean> {
    // The phone app's session never signs (OpenKey's canonical key stays out of the app): no OpenKey step-up there.
    if (isNativeOpenKeySession()) {
      setPopupBlocked(null);
      setMissing(null);
      setFailedLine(askNotInApp(app.name));
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (approved: boolean, failure?: StepUpFailure) => {
        if (settled) return;
        settled = true;
        if (isActive()) {
          setPopupBlocked(null);
          if (approved) {
            if (missingSpaces.length > 0) setMissing({ spaces: missingSpaces, none: false });
          } else if (failure) {
            setFailedLine(stepUpFailedLine(app.name, failure));
          }
        }
        resolve(approved);
      };
      const attempt = () => {
        if (settled || !isActive()) {
          finish(false);
          return;
        }
        setFailedLine(null);
        setMissing(null);
        setPopupBlocked(null);
        stepUpForApp(tcw, entries, connectRef.current).then((approved) => {
          finish(approved, approved ? undefined : { kind: "declined" });
        }, (error: unknown) => {
          console.warn("[One Apps] step-up failed", app.id, error);
          const ownerChanged = error instanceof Error && error.message === "one_apps_owner_changed";
          const failure: StepUpFailure = ownerChanged ? { kind: "wrong-account" } : openKeyFailureOf(error);
          if (failure.kind === "popup-blocked") {
            if (settled || !isActive()) {
              finish(false);
              return;
            }
            setPopupBlocked({
              missing: missingSpaces,
              retry: () => attempt(),
              cancel: () => finish(false, { kind: "declined" }),
            });
            return;
          }
          finish(false, failure);
        });
      };
      attempt();
    });
  }

  const missingLine = missing ? missingSpacesLine(app.name, missing.spaces, missing.none) : undefined;
  const courierLine = missing !== null && courierMissing(missing.spaces);
  const popupBlockedMissingLine = popupBlocked ? missingSpacesLine(app.name, popupBlocked.missing, false) : undefined;
  const courierHref = courierPage();
  const courierText = (
    <>
      {COURIER_MISSING.before}
      <a href={courierHref} target="_blank" rel="noopener noreferrer" className="underline">{COURIER_MISSING.link}</a>
      {COURIER_MISSING.after}
    </>
  );

  return (
    <div className="relative flex h-full min-h-0 flex-1 flex-col [html[data-pill]_&]:pb-[var(--tc-bottom-chrome)]" data-testid="one-app-frame">
      {popupBlocked && (
        <div
          role="status"
          data-testid="one-app-popup-blocked"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted px-4 py-2 text-sm"
        >
          <div className="space-y-1">
            <p>{askPopupBlocked(app.name)}</p>
            {popupBlockedMissingLine && <p className="text-muted-foreground">{popupBlockedMissingLine}</p>}
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={popupBlocked.cancel}>{ASK_CLOSE}</Button>
            <Button type="button" size="sm" onClick={popupBlocked.retry}>{ASK_CONTINUE}</Button>
          </div>
        </div>
      )}
      {failedLine && (
        <p role="status" className="border-b border-border bg-muted px-4 py-2 text-sm">{failedLine}</p>
      )}
      {missing && !missing.none && (missingLine || courierLine) && (
        <div role="status" className="border-b border-border bg-muted px-4 py-2 text-sm">
          {missingLine && <p>{missingLine}</p>}
          {courierLine && <p>{courierText}</p>}
        </div>
      )}
      {offline && (
        <p
          role="status"
          data-testid="one-app-offline"
          className="border-b border-border bg-muted px-4 py-2 text-sm text-muted-foreground"
        >
          {frameOffline(app.name)}
        </p>
      )}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <iframe
          ref={frameRef}
          src={src}
          title={app.name}
          onLoad={() => setFrameLoaded(true)}
          sandbox={SANDBOX}
          allow="clipboard-write"
          referrerPolicy="strict-origin"
          className="min-h-0 w-full flex-1 border-0 bg-background"
        />
        {!frameLoaded && (
          <div
            aria-live="polite"
            data-testid="one-app-loading"
            className="pointer-events-none absolute inset-0 flex items-center justify-center bg-background/70 backdrop-blur-[1px]"
          >
            <span className="inline-flex items-center gap-2 rounded-full border border-border/70 bg-card px-3.5 py-1.5 text-sm text-muted-foreground shadow-sm">
              <Loader2Icon aria-hidden className="size-4 shrink-0 motion-safe:animate-spin" />
              {loadingApp(app.name)}
            </span>
          </div>
        )}
      </div>
      {!frameLoaded && slowLoad && (
        <div
          data-testid="one-app-slow-load"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/60 px-4 py-2 text-sm text-muted-foreground"
        >
          <span>{frameSlowHint(app.name)}</span>
          <a
            href={externalUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => openLinkInApp(externalUrl, event.nativeEvent, { sheet: false })}
            className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-4 hover:text-primary"
          >
            {openAppInNewTab(app.name)}
            <ExternalLinkIcon aria-hidden className="size-3.5 shrink-0" />
          </a>
        </div>
      )}
      <AlertDialog open={missing !== null && missing.none && Boolean(missingLine || courierLine)} onOpenChange={(open) => { if (!open) setMissing(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{askTitle(app.name)}</AlertDialogTitle>
            {courierLine ? (
              <AlertDialogDescription>{courierText}</AlertDialogDescription>
            ) : (
              <AlertDialogDescription>{missingLine}</AlertDialogDescription>
            )}
            {courierLine && missingLine && <p className="text-sm text-muted-foreground">{missingLine}</p>}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setMissing(null)}>{ASK_CLOSE}</AlertDialogCancel>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
