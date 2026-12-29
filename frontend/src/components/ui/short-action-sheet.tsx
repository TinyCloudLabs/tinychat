import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDownIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ResponsiveSheet } from "@/components/ui/responsive-sheet";
import { useSizeClass } from "@/lib/sizeClass";
import { cn } from "@/lib/utils";

export type SheetAction = { label: string; run: () => void; warning?: ReactNode; compactWarning?: ReactNode };

const narrowCopy = "max-[480px]:[font-size:max(16px,0.8125rem)] max-[480px]:leading-tight";
const shortCopy = "[@media(max-width:480px)_and_(max-height:360px)]:[font-size:max(16px,0.6875rem)] [@media(max-width:480px)_and_(max-height:360px)]:leading-[1.12]";
const fullOnly = "[@media(max-width:480px)_and_(max-height:360px)]:hidden";
const shortOnly = "hidden [@media(max-width:480px)_and_(max-height:360px)]:block";
const actionSize = cn("h-auto min-h-[44px] w-full whitespace-normal max-[480px]:px-[8px] max-[480px]:py-[4px]", narrowCopy, shortCopy);

function entirelyInView(group: HTMLElement) {
  const box = group.getBoundingClientRect();
  const screen = window.visualViewport;
  let top = screen?.offsetTop ?? 0;
  let bottom = top + (screen?.height ?? window.innerHeight);
  for (let p = group.parentElement; p; p = p.parentElement) {
    if (p.hasAttribute("data-short-scroll") && p.getClientRects().length) {
      const port = p.getBoundingClientRect();
      top = Math.max(top, port.top);
      bottom = Math.min(bottom, port.bottom);
    }
    if (p.getAttribute("role") === "dialog") break;
  }
  return box.top >= top - 0.5 && box.bottom <= bottom + 0.5;
}

function ActionGroup({ action, busy, variant, red, error, compactError, confirmId, errorId }: {
  action: SheetAction; busy: boolean; variant: "default" | "ghost" | "destructive"; red?: boolean;
  error?: string | null; compactError?: string; confirmId?: string; errorId?: string;
}) {
  const group = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ id: number; label: string } | null>(null);
  const armedKey = useRef<" " | "Enter" | null>(null);
  const guarded = Boolean(action.warning || error);
  const [visible, setVisible] = useState(!guarded);
  const warningVisible = () => !guarded || (group.current !== null && entirelyInView(group.current));
  const revealWarning = () => {
    if (guarded && group.current && !entirelyInView(group.current)) {
      group.current.scrollIntoView({ block: "nearest" });
      setVisible(warningVisible());
    }
  };
  useLayoutEffect(() => { pointer.current = null; }, [action.label, busy, guarded]);
  useLayoutEffect(() => { armedKey.current = null; }, [action.label, action.run, busy, guarded]);
  useLayoutEffect(() => {
    if (!guarded || !group.current) return;
    const node = group.current;
    const measure = () => setVisible(entirelyInView(node));
    measure();
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(measure, { threshold: [0, 0.999, 1] });
    observer?.observe(node);
    return () => observer?.disconnect();
  }, [guarded]);
  const blocked = guarded && !visible;
  return <div ref={group} className="flex flex-col gap-[8px] max-[340px]:gap-[4px] [@media(max-height:360px)]:gap-[4px]">
    {guarded && <div className={cn("space-y-1 text-callout leading-snug [overflow-wrap:anywhere] [@media(max-width:480px)_and_(max-height:360px)]:space-y-[3px]", narrowCopy, shortCopy)}>
      {error && <p role="alert" data-testid={errorId} className="text-[var(--red-text)]">
        {compactError ? <><span className={fullOnly}>{error}</span><span className={shortOnly}>{compactError}</span></> : error}
      </p>}
      {action.compactWarning ? <><div className={fullOnly}>{action.warning}</div><div className={shortOnly}>{action.compactWarning}</div></> : action.warning}
    </div>}
    <Button type="button" disabled={busy} aria-disabled={blocked || undefined} data-testid={confirmId}
      onPointerDown={(event) => {
        pointer.current = event.isPrimary && event.button === 0 && !busy && !blocked && warningVisible()
          ? { id: event.pointerId, label: action.label } : null;
      }}
      onPointerCancel={() => { pointer.current = null; }}
      onFocus={revealWarning}
      onBlur={() => { armedKey.current = null; }}
      onKeyDown={(event) => {
        if (event.key !== " " && event.key !== "Enter") return;
        if (event.repeat) { event.preventDefault(); return; }
        const allowed = !event.defaultPrevented && !busy && !blocked && warningVisible();
        armedKey.current = allowed ? event.key : null;
        if (!allowed) {
          event.preventDefault();
          if (!busy) revealWarning();
        }
      }}
      onKeyUp={(event) => {
        if (event.key !== " " && event.key !== "Enter") return;
        // Space's native click is on release. A canceled or handed-off press cannot authorize it.
        if (armedKey.current !== event.key || busy || blocked || !warningVisible()) event.preventDefault();
        armedKey.current = null;
      }}
      onClick={(event) => {
        // Focus may reveal a clipped warning after pointerdown. That gesture must not confirm it.
        const start = pointer.current;
        pointer.current = null;
        const native = event.nativeEvent as PointerEvent;
        if ((event.detail > 0 || native.pointerType) &&
          (start?.label !== action.label || (native.pointerType && start.id !== native.pointerId))) return;
        if (!busy && warningVisible()) action.run();
      }} variant={variant}
      className={cn(actionSize, "aria-disabled:opacity-50", red && "text-[var(--red-text)]")}>{action.label}</Button>
  </div>;
}

export function ShortActionSheet({ title, name, line, details, primary, danger, detailsAction, onClose, error, compactError,
  open = true, busy = false, destructive = false, testId }: {
  title: string; name?: string; line?: ReactNode; details?: ReactNode; primary: SheetAction; danger?: SheetAction;
  detailsAction?: SheetAction; onClose: () => void; error?: string | null; compactError?: string;
  open?: boolean; busy?: boolean; destructive?: boolean; testId?: string;
}) {
  const [more, setMore] = useState(false);
  const [scrollHeader, setScrollHeader] = useState(false);
  const moreId = useId();
  const close = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const frame = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLElement>(null);
  const lead = useRef<HTMLDivElement>(null);
  const [decisions, setDecisions] = useState<HTMLDivElement | null>(null);
  const { size } = useSizeClass();
  const compact = size === "compact";
  const hasMore = Boolean(details || detailsAction);
  const controls = testId?.replace(/-sheet$/, "");

  useLayoutEffect(() => {
    const box = frame.current;
    const heading = header.current;
    const sheet = box?.closest<HTMLElement>("[role=dialog]");
    if (!open || !box || !heading || !decisions || !sheet) return;
    const measure = () => {
      const headerHeight = heading.getBoundingClientRect().height;
      if (!compact && !more) {
        const height = heading.offsetHeight + (lead.current?.offsetHeight ?? 0) + decisions.offsetHeight;
        sheet.style.setProperty("--short-sheet-top", `max(1rem, calc((var(--tc-app-height, 100dvh) - ${height}px) / 2))`);
      }
      // If pinning the heading would strand a warning/action group, pin only Close.
      // The heading keeps its natural size in either position.
      let tallest = 0;
      for (const group of decisions.children) tallest = Math.max(tallest, group.getBoundingClientRect().height);
      setScrollHeader(headerHeight + tallest > box.getBoundingClientRect().height + 0.5);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    observer.observe(heading);
    observer.observe(decisions);
    for (const group of decisions.children) observer.observe(group);
    if (lead.current) observer.observe(lead.current);
    return () => observer.disconnect();
  }, [open, compact, decisions, more]);

  const moreButton = (className: string) => <button type="button" aria-expanded={more} aria-controls={moreId} disabled={busy}
    className={cn("tap-transparent min-h-[44px] shrink-0 items-center gap-1.5 rounded-md font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50", className)}
    onClick={() => setMore((value) => !value)}>
    More <ChevronDownIcon aria-hidden className={cn("size-4 [@media(max-width:480px)_and_(max-height:360px)]:size-[16px]", more && "rotate-180")} />
  </button>;
  return <ResponsiveSheet open={open} bare title={title} dismissible={!busy} draggable={false}
    onOpenChange={(next) => { if (!next && !busy) onClose(); }}
    onOpenAutoFocus={(event) => {
      event.preventDefault();
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (close.current?.disabled) (event.target as HTMLElement).focus(); else close.current?.focus({ preventScroll: true });
    }}
    onCloseAutoFocus={(event) => {
      event.preventDefault();
      if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
    }}
    contentProps={testId ? { "data-testid": testId } : undefined}
    className={cn(!compact && "max-w-sm top-[var(--short-sheet-top,50%)] max-h-[calc(var(--tc-app-height,100dvh)-var(--short-sheet-top,1rem)-1rem)] translate-y-0 [@media(max-height:360px)]:top-[env(safe-area-inset-top)]",
      "[@media(max-height:360px)]:max-h-[calc(var(--tc-app-height,100dvh)-env(safe-area-inset-top))]")}>
    <div ref={frame} className="relative flex min-h-0 flex-col" aria-busy={busy || undefined}>
      <div data-short-scroll={scrollHeader ? "" : undefined}
        className={scrollHeader ? "mt-[44px] min-h-0 overflow-y-auto overscroll-contain" : "contents"}>
        <header ref={header} className={cn("flex shrink-0 items-start gap-[8px] px-[16px] pt-[16px] max-[340px]:px-3 max-[340px]:pt-1 [@media(max-width:480px)_and_(max-height:360px)]:items-center [@media(max-width:480px)_and_(max-height:360px)]:px-[12px] [@media(max-width:480px)_and_(max-height:360px)]:pt-0", scrollHeader && "after:size-[44px] after:shrink-0")}>
          <h2 aria-hidden className="min-w-0 flex-1 font-display text-title-2 [overflow-wrap:anywhere] max-[480px]:[font-size:max(20px,0.9375rem)] max-[480px]:leading-tight [@media(max-width:480px)_and_(max-height:360px)]:truncate [@media(max-width:480px)_and_(max-height:360px)]:[font-size:max(18px,0.625rem)]">{title}</h2>
          {hasMore && moreButton(cn("hidden [@media(max-height:360px)]:inline-flex [@media(max-height:360px)]:gap-[4px]", shortCopy))}
          <button ref={close} type="button" aria-label="Close" disabled={busy} onClick={onClose}
            className={cn("tap-transparent flex size-[44px] shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50", scrollHeader && "absolute right-[16px] top-0")}>
            <XIcon aria-hidden className="size-5" />
          </button>
        </header>
        <div data-short-scroll className={scrollHeader ? "contents" : "min-h-0 overflow-y-auto overscroll-contain"}>
          <div className="px-[16px] max-[340px]:px-3 [@media(max-width:480px)_and_(max-height:360px)]:px-3">
            <div ref={lead} className={cn("text-callout [overflow-wrap:anywhere]", narrowCopy, shortCopy)}>
              {name && <p className={cn("text-muted-foreground", !more && "line-clamp-2 [@media(max-width:480px)_and_(max-height:360px)]:line-clamp-1")}>{name}</p>}
              {line}
              {hasMore && moreButton("inline-flex [@media(max-height:360px)]:hidden")}
            </div>
            {hasMore && <div id={moreId} hidden={!more} className={cn("space-y-2 pb-2 text-callout text-muted-foreground [overflow-wrap:anywhere]", narrowCopy, shortCopy)}>
              {details}
            </div>}
          </div>
          <div ref={setDecisions} className="flex flex-col gap-[16px] px-[16px] pb-[16px] pt-[12px] max-[340px]:gap-[4px] max-[340px]:pb-[8px] max-[340px]:pt-[4px] [@media(max-height:360px)]:gap-[4px] [@media(max-height:360px)]:pb-[8px] [@media(max-height:360px)]:pt-[4px]">
            <ActionGroup action={primary} busy={busy} variant={destructive ? "destructive" : "default"}
              error={error} compactError={compactError} confirmId={controls && `${controls}-confirm`} errorId={controls && `${controls}-error`} />
            {danger && <ActionGroup action={danger} busy={busy} variant="ghost" red />}
            {more && detailsAction && <ActionGroup action={detailsAction} busy={busy} variant="ghost" red />}
          </div>
        </div>
      </div>
    </div>
  </ResponsiveSheet>;
}
