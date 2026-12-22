// The sheet a Feed link or HTML report opens in (TC-3404, inAppLink.ts): it rises from the bottom over the Feed.
// Three rendering paths:
//   1. Inline/TinyCloud HTML -> sanitized via @tinyboilerplate/core/html-sanitizer and rendered inside <iframe srcDoc>
//      with strict meta CSP and no allow-scripts or allow-same-origin.
//   2. Desktop Tauri external HTTPS link -> rendered in an isolated child WebView inside the "main" window positioned
//      over the sheet container, avoiding X-Frame-Options/frame-ancestors while keeping zero IPC privileges.
//   3. Web external HTTPS/HTTP link -> framed directly when allowed, or fetched via POST /api/link-preview into
//      sanitized reader HTML for sites in REFUSES_FRAMING_DOMAINS (or on demand).
// A link to a host on a private network (privateHost.ts) takes none of paths 2 and 3: the sheet shows a note with
// Open in browser.
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRightIcon, XIcon } from "lucide-react";
import { Link, useInRouterContext } from "react-router-dom";
import type { SessionStore } from "@tinyboilerplate/client";
import { buildSanitizedSrcdoc } from "@tinyboilerplate/core/html-sanitizer";
import { openSitePath, siteTargetOf } from "@/apps/siteAddress";
import { OPEN_SITE_WITH_ONE } from "@/apps/strings";
import { BottomSheet } from "@/components/ui/bottom-sheet";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { fetchLinkPreview, type LinkPreviewResult } from "@/lib/linkPreviewApi";
import {
  closeTauriChildWebview,
  listenTauriChildWebviewEvents,
  openTauriChildWebview,
  resizeTauriChildWebview,
  type InAppWebviewBounds,
} from "@/lib/tauriInAppWebview";
import { DESKTOP_CHILD_WEBVIEW_ENABLED, displayHost, isPasskeyDomain, isTauriDesktop, openExternalInTauri } from "./inAppLink";
import { isPrivateHost } from "./privateHost";
import { isSafeKvKey } from "./brief";
import { safeUrl } from "./feedData";
import { refusesFraming } from "./refusesFraming";

const SLOW_FRAME_MS = 8_000;
const MAX_INLINE_HTML_BYTES = 524_288;
const UTF8_ENCODER = new TextEncoder();
const buttonClass = "inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg border border-border px-3 text-sm text-foreground transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:bg-surface-2 fine:min-h-10";
const subtleButtonClass = "inline-flex min-h-9 items-center rounded-md px-2 text-meta font-medium text-foreground underline underline-offset-[3px] transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function currentTheme(): "light" | "dark" {
  return typeof document !== "undefined" && document.documentElement.classList.contains("dark") ? "dark" : "light";
}

function OpenInBrowser({ url }: { url: string }) {
  const clipboard = useCopyFeedback(url);
  if (isTauriDesktop() && !url.startsWith("https:")) {
    return (
      <div>
        <button type="button" disabled={clipboard.pending} onClick={() => void clipboard.copy(url)} className={buttonClass}>
          {clipboard.label ?? "Copy link"}
        </button>
        {clipboard.failed && <p role="alert" className="break-all text-meta">Copy manually: <span className="select-all">{url}</span></p>}
      </div>
    );
  }
  return <a href={url} target="_blank" rel="noopener noreferrer" onClick={(event) => {
    if (isTauriDesktop()) {
      if (!openExternalInTauri(url)) return;
      event.preventDefault();
    }
  }} className={buttonClass}>
    Open in browser<ArrowUpRightIcon aria-hidden className="size-4" />
  </a>;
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

/** A page or HTML document in a sheet over the Feed. Controlled: the caller owns `open`; `opener` gets focus back on close. */
export function LinkSheet({
  url,
  html,
  htmlKey,
  title,
  baseUrl,
  readBody,
  backendUrl,
  sessionStore,
  open,
  opener,
  onOpenChange,
}: {
  url: string | null;
  html?: string;
  htmlKey?: string;
  title?: string;
  baseUrl?: string;
  readBody?: (key: string, signal: AbortSignal) => Promise<string>;
  backendUrl?: string;
  sessionStore?: SessionStore;
  open: boolean;
  opener?: HTMLElement;
  onOpenChange: (open: boolean) => void;
}) {
  const isHtmlMode = Boolean(html || htmlKey);
  const [navigatedUrl, setNavigatedUrl] = useState<string | null>(null);
  const activeUrl = navigatedUrl ?? url;
  const host = activeUrl ? displayHost(activeUrl) : title || "Document";
  const headerSubtitle = activeUrl || "In-app view";
  // A tinycloud.site site opens from One with the person's TinyCloud, with no sign-in of its own.
  const site = useInRouterContext() && activeUrl ? siteTargetOf(activeUrl) : null;
  const tauri = isTauriDesktop();
  const privateHost = Boolean(!isHtmlMode && activeUrl && isPrivateHost(activeUrl));
  const useTauriChildWebview = Boolean(
    DESKTOP_CHILD_WEBVIEW_ENABLED && !isHtmlMode && !privateHost && activeUrl && activeUrl.startsWith("https:") && tauri && !isPasskeyDomain(activeUrl),
  );

  // Part 1: load KV HTML content when htmlKey is supplied instead of inline html.
  const [kvHtmlState, setKvHtmlState] = useState<{
    key: string;
    nonce: number;
    html?: string;
    failed?: boolean;
    tooLarge?: boolean;
  }>();
  const [kvRetryNonce, setKvRetryNonce] = useState(0);
  useEffect(() => {
    if (!open || html !== undefined || !htmlKey || !readBody || !isSafeKvKey(htmlKey.trim())) return;
    const stop = new AbortController();
    readBody(htmlKey.trim(), stop.signal)
      .then((text) => {
        if (!stop.signal.aborted) {
          const tooLarge = UTF8_ENCODER.encode(text).length > MAX_INLINE_HTML_BYTES;
          setKvHtmlState({
            key: htmlKey,
            nonce: kvRetryNonce,
            ...(tooLarge ? { tooLarge: true } : { html: text }),
          });
        }
      })
      .catch((err: unknown) => {
        if (!stop.signal.aborted) {
          const tooLarge = err instanceof Error && err.name === "FeedBodyTooLargeError";
          setKvHtmlState({ key: htmlKey, nonce: kvRetryNonce, ...(tooLarge ? { tooLarge: true } : { failed: true }) });
        }
      });
    return () => stop.abort();
  }, [open, html, htmlKey, readBody, kvRetryNonce]);

  const currentKvState =
    htmlKey && kvHtmlState?.key === htmlKey && kvHtmlState.nonce === kvRetryNonce ? kvHtmlState : undefined;
  const rawHtml = html !== undefined ? html : currentKvState?.html;
  const inlineTooLarge = html !== undefined && UTF8_ENCODER.encode(html).length > MAX_INLINE_HTML_BYTES;
  const htmlTooLarge = inlineTooLarge || Boolean(currentKvState?.tooLarge);
  const boundedHtml = rawHtml !== undefined && !htmlTooLarge ? rawHtml : undefined;
  const sanitizedBaseUrl = baseUrl && safeUrl(baseUrl) ? baseUrl : url ?? undefined;
  const theme = currentTheme();
  const sanitizedHtmlDoc = useMemo(
    () =>
      isHtmlMode && boundedHtml !== undefined
        ? buildSanitizedSrcdoc(boundedHtml, {
            allowStyleTags: true,
            allowInlineStyle: true,
            baseUrl: sanitizedBaseUrl,
            title: title || host,
            theme,
          })
        : undefined,
    [isHtmlMode, boundedHtml, sanitizedBaseUrl, title, host, theme],
  );

  // Part 2: Tauri native child WebView lifecycle + ResizeObserver & visibility synchronization.
  const childContainerRef = useRef<HTMLDivElement>(null);
  const [childReadyUrl, setChildReadyUrl] = useState<string>();
  const [childFailedUrl, setChildFailedUrl] = useState<string>();
  const [childRetryNonce, setChildRetryNonce] = useState(0);
  const [externalHandoffNotice, setExternalHandoffNotice] = useState(false);

  // Part 3: Web iframe & authenticated reader preview fallback for frame-blocked domains.
  const blocked = Boolean(!isHtmlMode && !privateHost && url && refusesFraming(url));
  const [readerOverrideUrl, setReaderOverrideUrl] = useState<string>();
  const [readerRetryNonce, setReaderRetryNonce] = useState(0);
  const [loaded, setLoaded] = useState<string>();
  const [slow, setSlow] = useState<string>();

  const prevOpenRef = useRef(open);
  useEffect(() => {
    const opening = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!opening) return;
    setNavigatedUrl(null);
    setChildReadyUrl(undefined);
    setChildFailedUrl(undefined);
    setChildRetryNonce(0);
    setExternalHandoffNotice(false);
    setReaderOverrideUrl(undefined);
    setReaderRetryNonce((n) => n + 1);
    setKvRetryNonce((n) => n + 1);
    setLoaded(undefined);
    setSlow(undefined);
    setKvHtmlState((s) => (s?.failed || s?.tooLarge ? undefined : s));
  }, [open]);

  useEffect(() => {
    setNavigatedUrl(null);
    setChildReadyUrl(undefined);
    setChildFailedUrl(undefined);
    setExternalHandoffNotice(false);
    setReaderOverrideUrl(undefined);
    setLoaded(undefined);
    setSlow(undefined);
  }, [url]);

  useEffect(() => {
    if (!useTauriChildWebview) return;
    if (!open || !url || childFailedUrl === url) {
      void closeTauriChildWebview();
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
        if (!cancelled) setNavigatedUrl(nextUrl);
      },
      onOpenedExternal: () => {
        if (!cancelled) setExternalHandoffNotice(true);
      },
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });

    const syncChildBounds = () => {
      if (cancelled) return;
      const bounds = validContainerBounds(childContainerRef.current);
      if (document.hidden || !bounds) {
        // A hidden remote page keeps running, so it is closed rather than hidden. It opens fresh once the
        // sheet is visible again.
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
        !lastBounds ||
        lastBounds.x !== bounds.x ||
        lastBounds.y !== bounds.y ||
        lastBounds.width !== bounds.width ||
        lastBounds.height !== bounds.height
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

    if (typeof ResizeObserver !== "undefined" && childContainerRef.current) {
      observer = new ResizeObserver(() => syncChildBounds());
      observer.observe(childContainerRef.current);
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
  }, [open, useTauriChildWebview, url, childFailedUrl, childRetryNonce]);

  const canFetchPreview = Boolean(backendUrl && sessionStore);
  const wantsReader = Boolean(
    !isHtmlMode &&
      !useTauriChildWebview &&
      !privateHost &&
      url &&
      canFetchPreview &&
      (blocked || readerOverrideUrl === url),
  );
  const [previewState, setPreviewState] = useState<{
    url: string;
    nonce: number;
    result?: LinkPreviewResult;
    error?: string;
  }>();

  useEffect(() => {
    if (!open || !wantsReader || !url || !backendUrl || !sessionStore) return;
    const stop = new AbortController();
    fetchLinkPreview({ backendUrl, sessionStore, url, signal: stop.signal })
      .then((result) => {
        if (!stop.signal.aborted) {
          setPreviewState({ url, nonce: readerRetryNonce, result });
        }
      })
      .catch((err: unknown) => {
        if (!stop.signal.aborted) {
          const message = err instanceof Error ? err.message : "Reader preview unavailable.";
          setPreviewState({ url, nonce: readerRetryNonce, error: message });
        }
      });
    return () => stop.abort();
  }, [open, wantsReader, url, backendUrl, sessionStore, readerRetryNonce]);

  const currentPreview =
    previewState?.url === url && previewState.nonce === readerRetryNonce ? previewState : undefined;
  const headerTitle = title || currentPreview?.result?.title || host;
  const readerSrcdoc = useMemo(
    () =>
      currentPreview?.result
        ? buildSanitizedSrcdoc(currentPreview.result.html, {
            allowStyleTags: false,
            allowInlineStyle: false,
            title: currentPreview.result.title || host,
            theme,
          })
        : undefined,
    [currentPreview?.result, host, theme],
  );

  // Web direct-iframe slow-load hint.
  const directIframeActive = Boolean(
    !isHtmlMode && !useTauriChildWebview && !privateHost && url && !blocked && !wantsReader,
  );
  useEffect(() => {
    if (!open || !directIframeActive || !url || loaded === url) return;
    const timer = window.setTimeout(() => setSlow(url), SLOW_FRAME_MS);
    return () => window.clearTimeout(timer);
  }, [open, directIframeActive, loaded, url]);

  const closeRef = useRef<HTMLButtonElement>(null);

  const renderBody = () => {
    // 1. Inline / TinyCloud sanitized HTML view (srcDoc)
    if (isHtmlMode) {
      if (html === undefined && htmlKey && readBody && isSafeKvKey(htmlKey.trim()) && !currentKvState) {
        return (
          <div role="status" className="flex min-h-0 flex-1 items-center justify-center p-6 text-callout text-muted-foreground">
            Loading document…
          </div>
        );
      }
      if (!sanitizedHtmlDoc) {
        return (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-callout font-medium">
              {htmlTooLarge ? "This document is too large to preview here." : "This document isn’t available right now."}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {html === undefined && htmlKey && readBody && isSafeKvKey(htmlKey.trim()) && !htmlTooLarge && (
                <button type="button" onClick={() => setKvRetryNonce((n) => n + 1)} className={buttonClass}>
                  Try again
                </button>
              )}
              {url && <OpenInBrowser url={url} />}
            </div>
          </div>
        );
      }
      return (
        <div data-vaul-no-drag="" className="relative m-2 min-h-0 flex-1 overflow-hidden rounded-lg border border-border bg-card">
          <iframe
            key={htmlKey ?? title ?? "inline-html"}
            srcDoc={sanitizedHtmlDoc}
            title={headerTitle}
            sandbox="allow-popups allow-popups-to-escape-sandbox"
            referrerPolicy="no-referrer"
            allow=""
            className="block size-full"
          />
        </div>
      );
    }

    if (!url) return null;

    // A private-network page: no frame, child WebView or reader preview can reach it from here.
    if (privateHost) {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="text-callout font-medium">This page is on a private network.</p>
          <OpenInBrowser url={activeUrl ?? url} />
        </div>
      );
    }

    // 2. Desktop Tauri child WebView
    if (useTauriChildWebview) {
      if (childFailedUrl === url) {
        return (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-callout font-medium">{host} couldn’t open inside the app.</p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setChildFailedUrl(undefined);
                  setChildRetryNonce((n) => n + 1);
                }}
                className={buttonClass}
              >
                Try again
              </button>
              <OpenInBrowser url={activeUrl ?? url} />
            </div>
          </div>
        );
      }
      return (
        <>
          <div
            ref={childContainerRef}
            data-vaul-no-drag=""
            data-tauri-child-webview=""
            className="relative m-2 min-h-0 flex-1 overflow-hidden rounded-lg border border-border bg-card"
          >
            {childReadyUrl !== url && (
              <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-card px-6 text-center text-callout text-muted-foreground">
                <p>Loading {host}…</p>
              </div>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 pb-2 text-meta text-muted-foreground">
            <p>Private view · Separate from your TinyCloud sign-in.</p>
            {externalHandoffNotice && <p role="status">Opened in your browser.</p>}
          </div>
        </>
      );
    }

    // 3. Web reader preview (for REFUSES_FRAMING_DOMAINS or manual switch)
    if (wantsReader) {
      if (!currentPreview) {
        return (
          <div role="status" className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-callout text-muted-foreground">
            <p>Loading {host} preview…</p>
          </div>
        );
      }
      if (currentPreview.error || !readerSrcdoc || !currentPreview.result) {
        return (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-callout font-medium">
              {blocked ? `${host} only opens in a browser.` : `Couldn’t load a reader preview for ${host}.`}
            </p>
            {currentPreview.error && (
              <p className="max-w-md text-meta text-muted-foreground">{currentPreview.error}</p>
            )}
            <div className="flex flex-wrap items-center justify-center gap-2">
              {!blocked && (
                <button
                  type="button"
                  onClick={() => setReaderOverrideUrl(undefined)}
                  className={buttonClass}
                >
                  Try live view
                </button>
              )}
              <button
                type="button"
                onClick={() => setReaderRetryNonce((n) => n + 1)}
                className={buttonClass}
              >
                Try again
              </button>
              <OpenInBrowser url={activeUrl ?? url} />
            </div>
          </div>
        );
      }
      const { partial } = currentPreview.result;
      return (
        <>
          <div data-vaul-no-drag="" className="relative m-2 min-h-0 flex-1 overflow-hidden rounded-lg border border-border bg-card">
            <iframe
              key={`preview:${currentPreview.result.url}`}
              srcDoc={readerSrcdoc}
              title={currentPreview.result.title || `Preview of ${host}`}
              sandbox="allow-popups allow-popups-to-escape-sandbox"
              referrerPolicy="no-referrer"
              allow=""
              className="block size-full"
            />
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 pb-2 text-meta text-muted-foreground">
            <p>{partial ? "Summary preview · Open in browser for the full page." : "Reader preview · Simplified for in-app reading."}</p>
            {!blocked && (
              <button type="button" onClick={() => setReaderOverrideUrl(undefined)} className={subtleButtonClass}>
                Try live view
              </button>
            )}
          </div>
        </>
      );
    }

    // 4. Web fallback note when framing is refused and no reader preview auth/backend is available
    if (blocked) {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="text-callout font-medium">{host} only opens in a browser.</p>
          <OpenInBrowser url={activeUrl ?? url} />
        </div>
      );
    }

    // 5. Web direct iframe for frameable external URLs
    return (
      <>
        <div data-vaul-no-drag="" className="relative m-2 min-h-0 flex-1 overflow-hidden rounded-lg border border-border bg-card">
          <iframe
            key={url}
            src={url}
            title={`Page from ${host}`}
            onLoad={() => setLoaded(url)}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
            referrerPolicy="no-referrer"
            allow=""
            className="block size-full"
          />
          {loaded !== url && (
            <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-card px-6 text-center text-callout text-muted-foreground">
              <p>Loading {host}…</p>
              {slow === url && (
                <>
                  <p className="text-meta">Taking longer than expected. If this site blocks previews, use Open in browser above.</p>
                  {canFetchPreview && (
                    <button type="button" onClick={() => setReaderOverrideUrl(url)} className={buttonClass}>
                      Try reader preview
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
        {loaded === url && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 pb-2 text-meta text-muted-foreground">
            <p>Page not showing? Some sites only open in a browser.</p>
            {canFetchPreview && (
              <button type="button" onClick={() => setReaderOverrideUrl(url)} className={subtleButtonClass}>
                Try reader preview
              </button>
            )}
          </div>
        )}
      </>
    );
  };

  return <BottomSheet open={open} onOpenChange={onOpenChange} draggable={!useTauriChildWebview} height="full" bare title={headerTitle}
    onOpenAutoFocus={(event) => { event.preventDefault(); closeRef.current?.focus({ preventScroll: true }); }}
    onCloseAutoFocus={(event) => { if (opener?.isConnected) { event.preventDefault(); opener.focus({ preventScroll: true }); } }}
    overlayClassName="z-[60]"
    className={`z-[60] sm:mx-auto sm:w-[calc(100%-2rem)] sm:max-w-4xl${useTauriChildWebview ? " !animate-none !transition-none" : ""}`} contentProps={{ "data-link-sheet": "" }}>
    <div className="flex shrink-0 items-center gap-2 border-b border-border py-1.5 pl-4 pr-2">
      <div className="min-w-0 flex-1">
        <p aria-hidden className="truncate font-display text-headline">{headerTitle}</p>
        <p className="truncate text-meta text-muted-foreground">{headerSubtitle}</p>
      </div>
      {site
        ? <Link to={openSitePath(site)} onClick={() => onOpenChange(false)} className={buttonClass}>{OPEN_SITE_WITH_ONE}</Link>
        : activeUrl && <OpenInBrowser url={activeUrl} />}
      <button ref={closeRef} type="button" aria-label="Close" onClick={() => onOpenChange(false)}
        className="tap-transparent flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:bg-surface-2">
        <XIcon aria-hidden className="size-5" />
      </button>
    </div>
    {renderBody()}
  </BottomSheet>;
}
