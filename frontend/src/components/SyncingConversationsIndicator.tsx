import { Loader2Icon } from "lucide-react";

import { cn } from "@/lib/utils";

export const SYNCING_CONVERSATIONS_COPY = "Getting latest conversations from TinyCloud…";

export function SyncingConversationsIndicator({
  variant = "pill",
  className,
}: {
  variant?: "pill" | "caption";
  className?: string;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="chat-syncing-indicator"
      className={cn(
        variant === "caption" ? "flex items-start gap-2 px-3 py-1.5 text-xs leading-snug text-muted-foreground" : "flex justify-center",
        className,
      )}
    >
      {variant === "caption" ? (
        <>
          <Loader2Icon aria-hidden className="mt-0.5 size-3 shrink-0 motion-safe:animate-spin" />
          <span>{SYNCING_CONVERSATIONS_COPY}</span>
        </>
      ) : (
        <span className="inline-flex items-center gap-2 rounded-full border border-border/60 bg-muted/60 px-3 py-1 text-xs text-muted-foreground">
          <Loader2Icon aria-hidden className="size-3 shrink-0 motion-safe:animate-spin" />
          <span>{SYNCING_CONVERSATIONS_COPY}</span>
        </span>
      )}
    </div>
  );
}
