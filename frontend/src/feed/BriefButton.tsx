import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { ChevronDownIcon, FileTextIcon } from "lucide-react";
import { lazyTab } from "@/shell/lazyTab";
import { BriefMarkdown } from "./BriefMarkdown";
import type { Brief } from "./brief";

/** The brief's sheet and its reader, in a chunk of their own: boot never needs them (TC-2882). */
export const LazyBriefSheet = lazyTab("the brief", () => import("./BriefSheet").then((module) => module.BriefSheet));

type ReadBody = (key: string, signal: AbortSignal) => Promise<string>;
type BriefHost = { show: (brief: Brief, readBody: ReadBody | undefined, trigger: HTMLElement) => void; trigger: HTMLElement | null };

const BriefHostContext = createContext<BriefHost | null>(null);

/** Whether any part of `node` is inside the window, so moving focus back to it needs no scroll. */
function inView(node: HTMLElement): boolean {
  const box = node.getBoundingClientRect();
  return box.bottom > 0 && box.top < window.innerHeight && box.right > 0 && box.left < window.innerWidth;
}

/**
 * One brief sheet for a whole list of cards (TC-4739). The sheet is hosted here, not inside the card that opened it,
 * so a newer revision of that card, a re-sort or a card arriving above it never unmounts the sheet while the owner
 * reads. On close, focus goes back to "Read the brief" without scrolling the list when that button is on screen;
 * when that button is off screen or left the list meanwhile, focus does not jump back to it and the list does not move.
 */
export function BriefSheetHost({ children, onOpenChange }: { children: ReactNode; onOpenChange?: (open: boolean) => void }) {
  const [shown, setShown] = useState<{ brief: Brief; readBody?: ReadBody; trigger: HTMLElement } | null>(null);
  const [open, setOpen] = useState(false);
  const change = useCallback((next: boolean) => { setOpen(next); onOpenChange?.(next); }, [onOpenChange]);
  const show = useCallback((brief: Brief, readBody: ReadBody | undefined, trigger: HTMLElement) => {
    setShown({ brief, ...(readBody ? { readBody } : {}), trigger });
    change(true);
  }, [change]);
  const trigger = open ? shown?.trigger ?? null : null;
  const host = useMemo(() => ({ show, trigger }), [show, trigger]);
  return <BriefHostContext.Provider value={host}>
    {children}
    {shown && <LazyBriefSheet brief={shown.brief} readBody={shown.readBody} open={open} onOpenChange={change}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        const back = shown.trigger;
        if (back.isConnected && inView(back)) back.focus({ preventScroll: true });
      }} />}
  </BriefHostContext.Provider>;
}

/** "Read the brief": a quiet control on an open card that opens its brief in a sheet. */
export function BriefButton({
  brief,
  readBody,
  className = "",
  variant = "default",
}: {
  brief: Brief;
  readBody?: ReadBody;
  className?: string;
  variant?: "default" | "quiet";
}) {
  const host = useContext(BriefHostContext);
  const [open, setOpen] = useState(false);
  const [button, setButton] = useState<HTMLButtonElement | null>(null);
  const expanded = host ? host.trigger !== null && host.trigger === button : open;
  const buttonStyle = variant === "quiet"
    ? "inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:bg-surface-2 fine:min-h-9"
    : "inline-flex min-h-11 items-center gap-2 rounded-lg border border-border px-3 text-sm text-foreground transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:bg-surface-2 fine:min-h-10";
  return <>
    <button
      ref={setButton}
      type="button"
      aria-haspopup="dialog"
      aria-expanded={expanded}
      onClick={(event) => host ? host.show(brief, readBody, event.currentTarget) : setOpen(true)}
      className={`${buttonStyle} ${className}`}
    >
      <FileTextIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      Read the brief
    </button>
    {!host && <LazyBriefSheet brief={brief} readBody={readBody} open={open} onOpenChange={setOpen} />}
  </>;
}

/**
 * Progressive brief disclosure for Pyramid cards: lets markdown briefs unfold
 * inline right above the decision while keeping a sibling "Read the brief" button
 * that opens the wide BriefSheet modal (no nested interactive elements).
 */
export function PyramidBrief({
  brief,
  readBody,
  className = "",
}: {
  brief: Brief;
  readBody?: ReadBody;
  className?: string;
}) {
  const [inlineOpen, setInlineOpen] = useState(false);
  if (!brief.markdown) {
    return <BriefButton brief={brief} readBody={readBody} className={className} />;
  }
  return <div data-pyramid-brief="" className={className}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <button
        type="button"
        data-pyramid-brief-toggle=""
        aria-expanded={inlineOpen}
        onClick={() => setInlineOpen((open) => !open)}
        className="-mx-1.5 inline-flex min-h-11 items-center gap-1.5 rounded-[10px] px-1.5 text-[13px] font-semibold text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9"
      >
        <span>More context</span>
        <ChevronDownIcon aria-hidden className={`size-4 shrink-0 text-muted-foreground transition-transform ${inlineOpen ? "rotate-180" : ""}`} />
      </button>
      <BriefButton brief={brief} readBody={readBody} variant="quiet" />
    </div>
    {inlineOpen && (
      <div
        data-pyramid-brief-body=""
        className="mt-2 rounded-xl border border-border/70 bg-muted/35 px-3.5 py-3 text-sm leading-relaxed"
      >
        <BriefMarkdown markdown={brief.markdown} />
      </div>
    )}
  </div>;
}
