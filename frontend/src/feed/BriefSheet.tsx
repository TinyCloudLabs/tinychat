// A card's brief (Sam 11-12: "you want all the context you need to make a decision when you're making a
// decision here"): a one-page, fully contextual page an agent attaches to a card as `payload.brief`. It opens inside
// the app, never a new tab, so the card and its options are still there when you close it. On a phone (under 640px)
// it fills the screen and rises from the bottom; from 640px up it is a large centred dialog that scales in. Radix
// gives the focus trap, Escape, scrim close and focus return to "Read the brief". With reduced motion it neither
// slides nor scales: it just appears and disappears.
//
// The brief is Markdown carried on the card, inline or TinyCloud-stored HTML rendered via sanitized srcDoc with
// strict meta CSP, or the address of a .md or .html page on this app's own origin.
import { useEffect, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { XIcon } from "lucide-react";
import { buildSanitizedSrcdoc } from "@tinyboilerplate/core/html-sanitizer";
import { briefPage, isSafeKvKey, MAX_BRIEF_HTML, MAX_MARKDOWN, type Brief } from "./brief";
import { BriefMarkdown } from "./BriefMarkdown";
import { FeedLink } from "./FeedLink";

// A brief page is read only this far, and only for this long; the rest is cancelled unread (Bobbie's review, #680).
const MAX_PAGE_BYTES = 1_000_000;
const PAGE_DEADLINE_MS = 10_000;
const UTF8_ENCODER = new TextEncoder();

async function readBriefPage(href: string, signal: AbortSignal): Promise<string> {
  const deadline = new AbortController();
  const stop = () => deadline.abort();
  const timer = setTimeout(stop, PAGE_DEADLINE_MS);
  signal.addEventListener("abort", stop, { once: true });
  try {
    // No redirects: a page that moves could leave this origin without being checked again.
    const response = await fetch(href, { cache: "no-cache", redirect: "error", signal: deadline.signal });
    const contentType = response.headers.get("content-type") ?? "";
    // A missing file on a single-page host comes back as the app's own index.html, with a 200.
    if (!response.ok || contentType.includes("text/html") || !response.body) {
      throw new Error("Brief unavailable");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PAGE_BYTES) { await reader.cancel(); throw new Error("Brief too long"); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const text = new TextDecoder().decode(bytes);
    if (text.length > MAX_MARKDOWN) throw new Error("Brief too long");
    return text;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

function resolveRawHtml(
  key: string,
  signal: AbortSignal,
  readBody?: (key: string, signal: AbortSignal) => Promise<string>,
): Promise<string> {
  if (!readBody || !isSafeKvKey(key)) {
    return Promise.reject(new Error("Brief unavailable"));
  }
  return readBody(key, signal);
}

function currentTheme(): "light" | "dark" {
  return typeof document !== "undefined" && document.documentElement.classList.contains("dark") ? "dark" : "light";
}

function Unavailable({ href, message, onRetry }: { href?: string; message?: string; onRetry?: () => void }) {
  return <div className="space-y-3 text-callout text-muted-foreground">
    <p>{message ?? "This brief couldn’t be opened."}</p>
    {/* The one way out of the app: only when the page itself could not be read here. A brief page is on this app's
        own origin, so FeedLink leaves it a new-tab link. */}
    <div className="flex flex-wrap items-center gap-2">
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex min-h-11 items-center rounded-lg border border-border px-3 text-foreground transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-10"
        >
          Try again
        </button>
      )}
      {href && <FeedLink href={href} className="inline-flex min-h-11 items-center rounded-lg border border-border px-3 text-foreground transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-10">Open it in a new tab</FeedLink>}
    </div>
  </div>;
}

function BriefHtmlReader({
  title,
  rawHtml,
  htmlKey,
  readBody,
  open,
}: {
  title: string;
  rawHtml?: string;
  htmlKey?: string;
  readBody?: (key: string, signal: AbortSignal) => Promise<string>;
  open: boolean;
}) {
  const [retryNonce, setRetryNonce] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; nonce: number; html?: string; tooLarge?: boolean }>();

  useEffect(() => {
    if (!open) {
      setLoaded(undefined);
      return;
    }
    if (rawHtml !== undefined || !htmlKey) return;
    const stop = new AbortController();
    resolveRawHtml(htmlKey, stop.signal, readBody)
      .then((html) => {
        if (!stop.signal.aborted) {
          const tooLarge = UTF8_ENCODER.encode(html).length > MAX_BRIEF_HTML;
          setLoaded({ key: htmlKey, nonce: retryNonce, ...(tooLarge ? { tooLarge: true } : { html }) });
        }
      })
      .catch((err: unknown) => {
        if (!stop.signal.aborted) {
          const tooLarge = err instanceof Error && err.name === "FeedBodyTooLargeError";
          setLoaded({ key: htmlKey, nonce: retryNonce, tooLarge });
        }
      });
    return () => stop.abort();
  }, [open, rawHtml, htmlKey, readBody, retryNonce]);

  const inlineTooLarge = rawHtml !== undefined && UTF8_ENCODER.encode(rawHtml).length > MAX_BRIEF_HTML;
  const currentLoaded = htmlKey && loaded?.key === htmlKey && loaded.nonce === retryNonce ? loaded : undefined;
  const effectiveHtml = rawHtml !== undefined ? (inlineTooLarge ? undefined : rawHtml) : currentLoaded?.html;
  const srcDoc = useMemo(
    () =>
      effectiveHtml !== undefined
        ? buildSanitizedSrcdoc(effectiveHtml, { allowStyleTags: true, allowInlineStyle: true, title, theme: currentTheme() })
        : undefined,
    [effectiveHtml, title],
  );

  if (rawHtml === undefined && htmlKey && !currentLoaded) {
    return <p role="status" className="p-4 text-callout text-muted-foreground sm:px-6">Loading the brief…</p>;
  }
  if (!srcDoc) {
    const tooLarge = inlineTooLarge || Boolean(currentLoaded?.tooLarge);
    return (
      <div className="px-4 py-4 sm:px-8 sm:py-6">
        <Unavailable
          message={tooLarge ? "This brief is too large to preview here." : undefined}
          onRetry={rawHtml === undefined && htmlKey && !tooLarge && readBody ? () => setRetryNonce((n) => n + 1) : undefined}
        />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col p-2 sm:p-3">
      {/* Sanitized HTML rendered via srcDoc with strict meta CSP and no scripts or same-origin access. */}
      <iframe
        srcDoc={srcDoc}
        title={title}
        sandbox="allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        allow=""
        className="min-h-0 w-full flex-1 rounded-lg border border-border bg-card"
      />
    </div>
  );
}

/** A .md brief page, read when the sheet opens. */
function BriefPage({ href }: { href: string }) {
  const [read, setRead] = useState<{ href: string; text?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    readBriefPage(href, controller.signal).then(
      (text) => { if (!controller.signal.aborted) setRead({ href, text }); },
      () => { if (!controller.signal.aborted) setRead({ href }); },
    );
    return () => controller.abort();
  }, [href]);
  // Keyed by the address, so a sheet that switches briefs never shows the previous one's text.
  if (read?.href !== href) return <p role="status" className="text-callout text-muted-foreground">Loading the brief…</p>;
  if (read.text === undefined) return <Unavailable href={href} />;
  return <BriefMarkdown markdown={read.text} base={href} />;
}

/** A brief in a sheet titled with its title. Controlled: the caller owns `open`. */
export function BriefSheet({ brief, readBody, open, onOpenChange, onCloseAutoFocus }: {
  brief: Brief;
  readBody?: (key: string, signal: AbortSignal) => Promise<string>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where focus goes on close (BriefSheetHost: back to "Read the brief" without scrolling the list). */
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const hasSanitizedHtml = Boolean(brief.html || brief.htmlKey);
  const page = !brief.markdown && !hasSanitizedHtml && brief.url ? briefPage(brief.url) : undefined;
  // An .html page fills the sheet with its frame; Markdown scrolls inside it.
  const frame = page?.format === "html" ? page.href : undefined;
  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 backdrop-blur-[2px] data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:fade-in-0 data-[state=closed]:fade-out-0 data-[state=open]:duration-250 data-[state=closed]:duration-150 motion-reduce:!animate-none" />
      <Dialog.Content
        aria-describedby={undefined}
        {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}
        className={[
          "fixed z-50 flex flex-col bg-card text-card-foreground outline-none",
          // Phone: the whole screen, clear of the status bar, the notch and the home indicator.
          "inset-x-0 top-0 h-[var(--tc-app-height,100dvh)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)]",
          // 640px up: centred with margins rather than a transform, so the keyframes' own transform cannot knock it
          // off centre mid-animation. Always give the sheet a definite 88% viewport height (never h-fit, which
          // collapses flex-1's 0% flex-basis in WebKit) and a wide reading measure over the open card behind it.
          "sm:inset-0 sm:m-auto sm:h-[min(88vh,calc(var(--tc-app-height,100dvh)-2rem))] sm:max-h-[min(88vh,calc(var(--tc-app-height,100dvh)-2rem))] sm:w-[calc(100%-2rem)] sm:max-w-3xl sm:rounded-sheet sm:border sm:border-border sm:p-0 sm:shadow-float",
          // Phone motion: the sheet rises from below the screen and drops back.
          "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:slide-in-from-bottom-full data-[state=closed]:slide-out-to-bottom-full data-[state=open]:duration-350 data-[state=open]:ease-drawer data-[state=closed]:duration-250 data-[state=closed]:ease-exit",
          // 640px up: a small rise, scale and fade instead, quicker on the way out.
          "sm:data-[state=open]:slide-in-from-bottom-2 sm:data-[state=closed]:slide-out-to-bottom-2 sm:data-[state=open]:zoom-in-95 sm:data-[state=closed]:zoom-out-95 sm:data-[state=open]:fade-in-0 sm:data-[state=closed]:fade-out-0 sm:data-[state=open]:duration-250 sm:data-[state=open]:ease-smooth sm:data-[state=closed]:duration-150",
          "motion-reduce:!animate-none",
        ].join(" ")}
      >
        <div className="flex shrink-0 items-start gap-2 border-b border-border py-2.5 pl-4 pr-2 sm:pl-8 sm:pr-4">
          <div className="min-w-0 flex-1 py-1.5">
            <p className="text-meta text-muted-foreground">Brief</p>
            <Dialog.Title className="break-words font-display text-title-2">{brief.title}</Dialog.Title>
          </div>
          <Dialog.Close aria-label="Close" className="tap-transparent flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:bg-surface-2 fine:size-9">
            <XIcon className="size-5" />
          </Dialog.Close>
        </div>
        {hasSanitizedHtml
          ? <BriefHtmlReader title={brief.title} rawHtml={brief.html} htmlKey={brief.htmlKey} readBody={readBody} open={open} />
          : frame
          ? <div className="flex min-h-0 flex-1 flex-col p-2 sm:p-3">
            {/* No scripts, forms or access to the app; its links may open new tabs. White behind it, as a page
                with no background of its own expects. */}
            <iframe src={frame} title={brief.title} sandbox="allow-popups allow-popups-to-escape-sandbox" referrerPolicy="no-referrer" className="min-h-0 w-full flex-1 rounded-lg border border-border bg-white" />
          </div>
          : <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-8 sm:py-6">
            {brief.markdown ? <BriefMarkdown markdown={brief.markdown} /> : page ? <BriefPage href={page.href} /> : <Unavailable />}
          </div>}
        {/* On a phone the X and Escape are enough, as in Details; from 640px a footer Close. */}
        <div className="hidden shrink-0 justify-end border-t border-border px-4 py-3 sm:flex sm:px-8">
          <Dialog.Close className="min-h-11 rounded-lg border border-border px-4 text-sm transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:bg-surface-2 fine:min-h-10">Close</Dialog.Close>
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
