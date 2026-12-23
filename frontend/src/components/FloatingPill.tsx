// The app's one floating pill: a frosted, rounded surface just above the bottom chrome. The model download pill, the
// update and install prompts and the short account notices all use it, so they look and sit the same.
import { useLayoutEffect, useRef, type ComponentProps } from "react";
import { XIcon } from "lucide-react";

import { cn } from "@/lib/utils";

const LAYERS = { 40: "z-40", 50: "z-50", 60: "z-[60]" } as const;
type Layer = keyof typeof LAYERS;

/** Every mounted pill the page makes room for, with its measured height: 0 while it is hidden (keyboard open). */
const openPills = new Map<HTMLElement, { layer: Layer; height: number }>();

const roomFor = (heights: number[]) => `calc(${heights.map((height) => `${height}px + 0.875rem`).join(" + ")})`;

/** Stacks the open pills, a higher layer on top, and tells the page how much room they take together (index.css). */
function stackPills(): void {
  const heights: number[] = [];
  // The sort is stable, so on one layer the pill that came first stays at the bottom.
  for (const [element, { height }] of [...openPills].sort(([, a], [, b]) => a.layer - b.layer)) {
    if (heights.length > 0) element.style.setProperty("--tc-pills-below", roomFor(heights));
    else element.style.removeProperty("--tc-pills-below");
    if (height > 0) heights.push(height);
  }
  const root = document.documentElement;
  if (heights.length > 0) root.style.setProperty("--tc-prompt-clearance", roomFor(heights));
  else root.style.removeProperty("--tc-prompt-clearance");
  root.toggleAttribute("data-floating-pill", heights.length > 0);
}

/** The pill's place on screen: bottom right from the md width, centered on phones, hidden while the keyboard is up by default. */
export function FloatingPillHost({
  zIndex = 40,
  centered = false,
  clearsContent = false,
  showsOverKeyboard = false,
  className,
  ...props
}: Omit<ComponentProps<"div">, "ref"> & {
  /** 40 for a page's own pill, 50 for app-level prompts, 60 for a notice above both. */
  zIndex?: Layer;
  /** Stays centered at every width. */
  centered?: boolean;
  /**
   * The pill counts as bottom chrome while it is up (index.css): the chat composer, the recorder buttons, the Feed's
   * Undo and other notices move above it. Pills open at the same time stack, and the page makes room for all of them.
   */
  clearsContent?: boolean;
  /**
   * Stays up while the keyboard is open, at the bottom of the visible page. Only for a pill directly inside
   * .tc-app-viewport, whose height follows the keyboard: Safari's fixed elements sit behind it.
   */
  showsOverKeyboard?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = host.current;
    if (!clearsContent || !element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      openPills.set(element, { layer: zIndex, height: element.offsetHeight });
      stackPills();
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      openPills.delete(element);
      stackPills();
    };
  }, [clearsContent, zIndex]);

  return (
    <div
      ref={host}
      className={cn(
        "pointer-events-none fixed inset-x-0 bottom-[calc(var(--tc-bottom-chrome,0px)+0.875rem)] flex justify-center px-3",
        showsOverKeyboard
          ? "[html[data-keyboard=open]_&]:absolute [html[data-keyboard=open]_&]:bottom-2"
          : "[html[data-keyboard=open]_&]:hidden",
        !centered && "md:justify-end md:px-4",
        LAYERS[zIndex],
        clearsContent && "[--tc-bottom-chrome:calc(var(--tc-nav-chrome)+var(--tc-pills-below,0px))]",
        className,
      )}
      {...props}
    />
  );
}

const VARIANTS = {
  /** A line of text, with at most a dismiss button. */
  status: "min-h-10 w-fit gap-2.5 py-1.5 pl-3 pr-1.5 sm:max-w-md",
  /** Text with buttons, on one row at every width: only for text short enough for a small phone. */
  action: "min-h-11 w-fit gap-2.5 py-1.5 pl-3.5 pr-2 sm:max-w-lg",
  /** Text with buttons. On phones it spans the width, and the buttons wrap under the text when they don't fit. */
  wrappingAction:
    "min-h-11 w-fit gap-2.5 py-1.5 pl-3.5 pr-2 max-sm:w-full max-sm:flex-wrap max-sm:rounded-2xl max-sm:px-3.5 max-sm:py-2.5 sm:max-w-lg",
} as const;

export function FloatingPill({
  variant = "status",
  className,
  ...props
}: ComponentProps<"div"> & { variant?: keyof typeof VARIANTS }) {
  return (
    <div
      className={cn(
        "pointer-events-auto flex max-w-full items-center rounded-full border border-border bg-popover/95 text-[13px] font-medium text-foreground shadow-float backdrop-blur-md",
        VARIANTS[variant],
        className,
      )}
      {...props}
    />
  );
}

const BUTTON =
  "shrink-0 rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-popover";

/** The pill's main button. */
export function FloatingPillAction({ className, ...props }: ComponentProps<"button">) {
  return (
    <button
      type="button"
      className={cn(BUTTON, "min-h-9 bg-foreground px-3 text-xs font-semibold text-background hover:bg-foreground/90 fine:min-h-7", className)}
      {...props}
    />
  );
}

export function FloatingPillSecondaryAction({ className, ...props }: ComponentProps<"button">) {
  return (
    <button
      type="button"
      className={cn(BUTTON, "min-h-9 px-2.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground fine:min-h-7", className)}
      {...props}
    />
  );
}

/** The round close button. `label` is its accessible name, and its tooltip unless `title` says more. */
export function FloatingPillDismissButton({
  label,
  className,
  ...props
}: Omit<ComponentProps<"button">, "children"> & { label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cn(BUTTON, "flex size-9 items-center justify-center text-muted-foreground hover:bg-muted hover:text-foreground fine:size-7", className)}
      {...props}
    >
      <XIcon className="size-3.5" aria-hidden="true" />
    </button>
  );
}
