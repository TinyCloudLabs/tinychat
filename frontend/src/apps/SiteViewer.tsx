// Native in-app site viewer for `/chat/apps/sites`: renders a tinycloud.site app inside One using a
// guarded child WebView on desktop (Tauri) and a sandboxed iframe on web/mobile.
import { useEffect, useRef, useState } from "react";
import { ChevronLeftIcon, ExternalLinkIcon, Loader2Icon, LockIcon, RotateCwIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { isTauriDesktop } from "@/feed/inAppLink";
import {
  closeTauriChildWebview,
  listenTauriChildWebviewEvents,
  openTauriChildWebview,
  resizeTauriChildWebview,
  type InAppWebviewBounds,
} from "@/lib/tauriInAppWebview";
import { stripLaunchFragment } from "./siteLaunch";
import {
  YOUR_SITES_BACK,
  YOUR_SITES_COOKIE_BLOCKED,
  YOUR_SITES_OPEN_BROWSER,
  YOUR_SITES_RELOAD,
  YOUR_SITES_RETRY,
  openSiteLink,
} from "./strings";

const SLOW_SITE_MS = 8_000;
const SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads";

export interface SiteViewerProps {
  title: string;
  host: string;
  /** Full address to open initially (may include `#tc-launch=...`). */
  url: string;
  /** Clean site address without `#tc-launch=...` for reloads and display. */
  cleanUrl: string;
  gated?: boolean;
  platform: string;
  onBack: () => void;
  onOpenExternal: () => void | Promise<void>;
  onReload: () => void | Promise<void>;
  reopeningExternal?: boolean;
}

function validContainerBounds(el: HTMLElement | null): InAppWebviewBounds | null {
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height)) return null;
  if (rect.width < 1 || rect.height < 1) return null;
  return {
    x: Math.max(0, Math.round(rect.left)),
    y: Math.max(0, Math.round(rect.top)),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

function displayLabelForUrl(rawUrl: string, fallbackHost: string): string {
  const clean = stripLaunchFragment(rawUrl);
  try {
    const parsed = new URL(clean);
    return parsed.pathname === "/" && parsed.search === ""
      ? parsed.hostname
      : `${parsed.hostname}${parsed.pathname}${parsed.search}`;
  } catch {
    return fallbackHost;
  }
}

export function SiteViewer({
  title,
  host,
  url,
  cleanUrl,
  gated = false,
  platform,
  onBack,
  onOpenExternal,
  onReload,
  reopeningExternal = false,
}: SiteViewerProps) {
  const useTauriChildWebview = platform === "tauri" && isTauriDesktop();
  const containerRef = useRef<HTMLDivElement>(null);
  const [navigatedUrl, setNavigatedUrl] = useState<string | null>(null);
  const [childReadyUrl, setChildReadyUrl] = useState<string | null>(null);
  const [childFailedUrl, setChildFailedUrl] = useState<string | null>(null);
  const [childRetryNonce, setChildRetryNonce] = useState(0);
  const [externalNotice, setExternalNotice] = useState(false);

  const [frameKey, setFrameKey] = useState(0);
  const [frameSrc, setFrameSrc] = useState(url);
  const [frameLoadedKey, setFrameLoadedKey] = useState<string | null>(null);
  const [frameSlowKey, setFrameSlowKey] = useState<string | null>(null);
  const [cookieBlockedUrl, setCookieBlockedUrl] = useState<string | null>(null);

  useEffect(() => {
    setNavigatedUrl(null);
    setChildReadyUrl(null);
    setChildFailedUrl(null);
    setExternalNotice(false);
    setFrameSrc(url);
    setFrameKey((current) => current + 1);
    setCookieBlockedUrl(null);
  }, [url]);

  const activeFrameToken = `${frameKey}:${frameSrc}`;
  const subtitle = displayLabelForUrl(navigatedUrl ?? cleanUrl, host);
  const cookieBlocked = cookieBlockedUrl === url;
  const frameLoaded = frameLoadedKey === activeFrameToken;
  const frameSlow = !frameLoaded && frameSlowKey === activeFrameToken;

  useEffect(() => {
    if (!useTauriChildWebview || childFailedUrl === url) {
      if (useTauriChildWebview) void closeTauriChildWebview();
      return;
    }

    let cancelled = false;
    let opened = false;
    let lastBounds: InAppWebviewBounds | undefined;
    let unlisten: (() => void) | undefined;
    let settleRafId: number | undefined;
    let observer: ResizeObserver | undefined;

    listenTauriChildWebviewEvents({
      onNavigated: (nextUrl) => {
        if (!cancelled) setNavigatedUrl(stripLaunchFragment(nextUrl));
      },
      onOpenedExternal: () => {
        if (!cancelled) setExternalNotice(true);
      },
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });

    const syncChildBounds = () => {
      if (cancelled) return;
      const bounds = validContainerBounds(containerRef.current);
      if (document.hidden || !bounds) {
        if (opened) {
          opened = false;
          lastBounds = undefined;
          void closeTauriChildWebview();
        }
        return;
      }
      if (!opened) {
        opened = true;
        lastBounds = bounds;
        openTauriChildWebview(url, bounds)
          .then((ok) => {
            if (!cancelled && ok) setChildReadyUrl(url);
            else if (!cancelled) setChildFailedUrl(url);
          })
          .catch(() => {
            if (!cancelled) setChildFailedUrl(url);
          });
        return;
      }
      if (
        !lastBounds
        || lastBounds.x !== bounds.x
        || lastBounds.y !== bounds.y
        || lastBounds.width !== bounds.width
        || lastBounds.height !== bounds.height
      ) {
        lastBounds = bounds;
        void resizeTauriChildWebview(bounds);
      }
    };

    syncChildBounds();
    let remainingSettleFrames = 6;
    const settleLoop = () => {
      if (cancelled) return;
      syncChildBounds();
      if (--remainingSettleFrames > 0 && typeof window.requestAnimationFrame === "function") {
        settleRafId = window.requestAnimationFrame(settleLoop);
      }
    };
    if (typeof window.requestAnimationFrame === "function") {
      settleRafId = window.requestAnimationFrame(settleLoop);
    }

    if (typeof ResizeObserver !== "undefined" && containerRef.current) {
      observer = new ResizeObserver(() => syncChildBounds());
      observer.observe(containerRef.current);
    }
    window.addEventListener("resize", syncChildBounds);
    document.addEventListener("visibilitychange", syncChildBounds);

    return () => {
      cancelled = true;
      if (settleRafId !== undefined && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(settleRafId);
      }
      observer?.disconnect();
      window.removeEventListener("resize", syncChildBounds);
      document.removeEventListener("visibilitychange", syncChildBounds);
      unlisten?.();
      void closeTauriChildWebview();
    };
  }, [useTauriChildWebview, url, childFailedUrl, childRetryNonce]);

  useEffect(() => {
    if (useTauriChildWebview) return;
    const expectedOrigin = `https://${host}`;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== expectedOrigin) return;
      const data = event.data as { type?: unknown; site?: unknown } | null;
      if (data?.type === "tinycloud:site:frame-cookie-blocked" && (data.site === undefined || data.site === host)) {
        setCookieBlockedUrl(url);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [useTauriChildWebview, host, url]);

  useEffect(() => {
    if (useTauriChildWebview || cookieBlocked || frameLoaded) return;
    const timer = window.setTimeout(() => setFrameSlowKey(activeFrameToken), SLOW_SITE_MS);
    return () => window.clearTimeout(timer);
  }, [useTauriChildWebview, cookieBlocked, frameLoaded, activeFrameToken]);

  const handleReload = () => {
    if (useTauriChildWebview) {
      setChildFailedUrl(null);
      setChildReadyUrl(null);
      void onReload();
      return;
    }
    if (cookieBlocked) {
      setCookieBlockedUrl(null);
      void onReload();
      return;
    }
    setFrameSrc(cleanUrl);
    setFrameKey((current) => current + 1);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="site-viewer">
      <header className="flex h-12 shrink-0 items-center gap-1.5 border-b border-border/70 px-2 sm:px-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={YOUR_SITES_BACK}
          onClick={onBack}
          className="h-9 shrink-0 gap-1 px-2 text-foreground"
        >
          <ChevronLeftIcon aria-hidden className="size-4" />
          <span className="hidden sm:inline">Sites</span>
        </Button>

        <div className="min-w-0 flex-1 px-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <h1 className="truncate text-body font-semibold text-foreground">{title}</h1>
            {gated ? <LockIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" /> : null}
          </div>
          <p className="truncate text-label text-muted-foreground">{subtitle}</p>
        </div>

        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={YOUR_SITES_RELOAD}
          onClick={handleReload}
          className="size-9 shrink-0 text-muted-foreground hover:text-foreground"
        >
          <RotateCwIcon aria-hidden className="size-4" />
        </Button>

        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={reopeningExternal}
          aria-label={YOUR_SITES_OPEN_BROWSER}
          onClick={() => void onOpenExternal()}
          className="h-9 shrink-0 gap-1.5 px-2.5"
        >
          <ExternalLinkIcon aria-hidden className="size-3.5" />
          <span className="hidden sm:inline">{YOUR_SITES_OPEN_BROWSER}</span>
        </Button>
      </header>

      {useTauriChildWebview ? (
        childFailedUrl === url ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-body font-medium text-foreground">{host} couldn&apos;t open inside the app.</p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                type="button"
                onClick={() => {
                  setChildFailedUrl(null);
                  setChildRetryNonce((current) => current + 1);
                }}
              >
                {YOUR_SITES_RETRY}
              </Button>
              <Button type="button" variant="outline" disabled={reopeningExternal} onClick={() => void onOpenExternal()}>
                {YOUR_SITES_OPEN_BROWSER}
                <ExternalLinkIcon aria-hidden className="size-4" />
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div
              ref={containerRef}
              data-testid="site-viewer-tauri"
              data-tauri-child-webview=""
              className="relative min-h-0 flex-1 bg-background"
            >
              {childReadyUrl !== url ? (
                <div role="status" className="absolute inset-0 flex items-center justify-center gap-2 bg-background px-6 text-body text-muted-foreground">
                  <Loader2Icon aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />
                  <span>Opening {host}…</span>
                </div>
              ) : null}
            </div>
            {externalNotice ? (
              <p role="status" className="shrink-0 border-t border-border/70 px-4 py-1.5 text-meta text-muted-foreground">
                Opened link in your browser.
              </p>
            ) : null}
          </>
        )
      ) : cookieBlocked ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center" data-testid="site-viewer-cookie-blocked">
          <p className="max-w-md text-body text-foreground">{YOUR_SITES_COOKIE_BLOCKED}</p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button type="button" disabled={reopeningExternal} onClick={() => void onOpenExternal()}>
              {openSiteLink(host)}
              <ExternalLinkIcon aria-hidden className="size-4" />
            </Button>
            <Button type="button" variant="outline" onClick={handleReload}>
              {YOUR_SITES_RETRY}
            </Button>
          </div>
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col">
          {!frameLoaded ? (
            <div role="status" className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-background/85 px-6 text-center text-body text-muted-foreground">
              <Loader2Icon aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />
              <span>Opening {host}…</span>
            </div>
          ) : null}
          <iframe
            key={frameKey}
            src={frameSrc}
            title={title}
            sandbox={SANDBOX}
            referrerPolicy="no-referrer"
            allow=""
            onLoad={() => setFrameLoadedKey(activeFrameToken)}
            data-testid="site-viewer-iframe"
            className="block size-full min-h-0 flex-1 border-0 bg-background"
          />
          {frameSlow ? (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-card px-4 py-2 text-meta text-muted-foreground">
              <span>Taking longer than usual to load {host}.</span>
              <Button type="button" variant="outline" size="sm" disabled={reopeningExternal} onClick={() => void onOpenExternal()}>
                {YOUR_SITES_OPEN_BROWSER}
                <ExternalLinkIcon aria-hidden className="size-3.5" />
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
