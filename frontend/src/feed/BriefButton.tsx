import { createContext, useContext, useState } from "react";
import { FileTextIcon } from "lucide-react";
import { lazyTab } from "@/shell/lazyTab";
import type { Brief } from "./brief";

/** The brief's sheet and its reader, in a chunk of their own: boot never needs them (TC-2882). */
export const LazyBriefSheet = lazyTab("the brief", () => import("./BriefSheet").then((module) => module.BriefSheet));

/** What a "Read the brief" asks its host to open: the brief, the card it belongs to (by lineage) and the button. */
export interface BriefRequest {
  brief: Brief;
  readBody?: (key: string, signal: AbortSignal) => Promise<string>;
  anchorKey?: string;
  trigger: HTMLElement;
}

/**
 * The feed hosts one brief sheet of its own, above its list: a live update that redraws the card under the sheet
 * never closes it, and the feed knows a brief is open. Without a host (a card shown on its own), the button keeps
 * its own sheet.
 */
export const BriefHost = createContext<{ open: (request: BriefRequest) => void; openKey: string | null } | null>(null);

/** "Read the brief": a quiet control on an open card that opens its brief in a sheet. */
export function BriefButton({
  brief,
  readBody,
  anchorKey,
  className = "",
}: {
  brief: Brief;
  readBody?: (key: string, signal: AbortSignal) => Promise<string>;
  /** The card's lineage key, so the host keeps that card in place while its brief is open. */
  anchorKey?: string;
  className?: string;
}) {
  const host = useContext(BriefHost);
  const [open, setOpen] = useState(false);
  return <>
    <button
      type="button"
      data-brief-trigger=""
      aria-haspopup="dialog"
      aria-expanded={host ? anchorKey !== undefined && host.openKey === anchorKey : open}
      onClick={(event) => host ? host.open({ brief, readBody, anchorKey, trigger: event.currentTarget }) : setOpen(true)}
      className={`inline-flex min-h-11 items-center gap-2 rounded-lg border border-border px-3 text-sm text-foreground transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:bg-surface-2 fine:min-h-10 ${className}`}
    >
      <FileTextIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      Read the brief
    </button>
    {!host && <LazyBriefSheet brief={brief} readBody={readBody} open={open} onOpenChange={setOpen} />}
  </>;
}
