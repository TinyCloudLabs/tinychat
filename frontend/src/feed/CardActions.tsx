// An open card's foot: its small actions ("Ask me later", "Comment"), then "Details", which unfolds under the foot, in the
// card (the design agent's details/ mock): what the card does not draw ("Not shown on the card"), the card's facts and
// history (`children`), and the whole card as sent. At the right end of the actions, the card's closing action: "Drop
// this card" on a decision, "Acknowledge" on an information card. Plain cards (HomeFeedEntries.tsx) and typed cards
// (SitrepCard.tsx) share it. What a closing action writes lives in the store (ownerActions.ts); the page owns the tap
// and its undo bar.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ArchiveIcon, ChevronDownIcon } from "lucide-react";
import type { FeedCard, FeedSource } from "@tinycloud/sdk-services/feed";
import type { BoardRecord } from "@tinyboilerplate/core/feed/sitrep";
import { redactSecretsDeep } from "@tinyboilerplate/core/feed/sitrep";
import type * as DetailsPanel from "./cardDetailsPanel";

/** A Details section's heading ("This card", "Not shown on the card"). */
export const detailsSectionTitle = "mb-2 flex items-baseline gap-1.5 text-xs font-semibold uppercase tracking-[.04em] text-muted-foreground";

// The shapes behind "+N" and Details' lists load beside the app, not in its startup chunk (entry-size-check.ts): the
// load starts with this module, so they are there long before anyone opens a card's Details.
type DetailsModule = typeof DetailsPanel;
let detailsModule: DetailsModule | undefined;
const detailsLoad = import("./cardDetailsPanel").then((loaded) => (detailsModule = loaded));
function useDetailsModule(): DetailsModule | undefined {
  const [loaded, setLoaded] = useState(detailsModule);
  useEffect(() => { if (!loaded) void detailsLoad.then(setLoaded); }, [loaded]);
  return loaded;
}

/** The class of a small action on a card: 44px on touch (QA cb784d4), 40px with a mouse. */
export const actionClass = "min-h-11 rounded-lg border border-border px-3 text-sm disabled:opacity-50 fine:min-h-10";
/** The class of a quiet action in the card's foot (Ask me later): text that lights up when touched. */
export const footActionClass = "inline-flex min-h-11 max-w-full items-center rounded-lg px-1.5 text-left text-sm text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground disabled:opacity-50 fine:min-h-9";

/** A card's closing action: which one, and what a tap does (the page takes the card away and shows the undo bar). */
export interface CardClose { kind: "drop" | "acknowledge"; onTap: () => void }

/**
 * The card's foot, with "Details" in the bottom-right corner on every card, and a "+N" when the card holds N parts it
 * does not draw. A decision, one row: its quiet `actions` (Ask me later), then "Drop this card", both taking the card
 * away through the undo bar. An update: "Acknowledge" (its one real action, quiet) on its own row, then
 * one row under it: its quiet `actions` (Show me later), `secondary` ("Comment") and Details. `card` is the card as sent, `typed` its
 * board record when it is a typed card (with no record when the app could not read it), and `agent` who sent it.
 * `publisher` is the registered source the card was read through: only Courier's draws the Courier mark.
 */
export function CardDetails({ children, actions, secondary, close, rating, ratingBelow, card, typed, agent, publisher, compactFooter = false }: {
  children: ReactNode; actions?: ReactNode; secondary?: ReactNode; close?: CardClose;
  rating?: ReactNode; ratingBelow?: ReactNode;
  card: FeedCard; typed?: { record?: BoardRecord }; agent: string; publisher?: Pick<FeedSource, "sourceId" | "output">;
  /** Single quiet text utility row for adaptive update cards where the Seen iris mark carries primary status. */
  compactFooter?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const lists = useDetailsModule();
  // "The card as sent" is shown without what the board's guard would have refused (a one-tap link, a key), however the card came.
  const shown = useMemo(() => redactSecretsDeep(card), [card]);
  const unshown = lists ? lists.cardUnshown(shown, typed, publisher) : [];
  // Only fields meant to be read count; the feed's own bookkeeping is listed in Details but not counted.
  const count = unshown.filter((field) => !field.quiet).length;
  const details = <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
    {...(count ? { "aria-label": `Details, ${count} ${count === 1 ? "field" : "fields"} not shown on the card` } : {})}
    className={compactFooter
      ? `inline-flex min-h-9 max-w-full flex-wrap items-center gap-1 rounded-lg px-1.5 text-left text-[12px] font-medium transition-colors ${open ? "bg-muted text-foreground" : "text-[var(--af-ink-meta)] hover:text-[var(--af-ink-primary)]"}`
      : `inline-flex min-h-11 max-w-full flex-wrap items-center gap-1 rounded-[10px] pl-2 pr-1 text-left text-sm transition-colors fine:min-h-9 ${open ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-surface-2 hover:text-foreground"}`}>
    Details
    {count > 0 && <span aria-hidden className="inline-flex h-5 items-center rounded-full border border-muted-foreground/50 px-[7px] text-[11px] font-semibold tabular-nums text-foreground">+{count}</span>}
    {/* On phones the "+N", the pressed state and aria-expanded carry the disclosure, so the foot keeps one line at 375. */}
    <ChevronDownIcon aria-hidden className={`${compactFooter ? "size-3.5" : "size-4"} transition-transform motion-reduce:transition-none max-sm:hidden ${open ? "rotate-180" : ""}`} />
  </button>;
  // An update's Acknowledge is quiet (the dark pill is the page's undo pill). It stands alone on its row;
  // under it, one line: the card's later action, its comment, and Details. In compactFooter (adaptive updates), it
  // sits inline on one calm text utility row beside Show me later, Comment, and Details.
  const consequence = `Moves to History and tells ${agent} you saw it.`;
  const acknowledge = close?.kind === "acknowledge"
    ? compactFooter
      ? <button type="button" onClick={close.onTap} title={consequence} aria-description={consequence} className="inline-flex min-h-9 max-w-full items-center rounded-lg px-1.5 text-left text-[12px] font-medium text-[var(--af-ink-meta)] transition-colors hover:text-[var(--af-ink-primary)]">Acknowledge</button>
      : <button type="button" onClick={close.onTap} aria-description={consequence} className={`${footActionClass} gap-1.5`}><ArchiveIcon aria-hidden className="size-4 shrink-0" />Acknowledge</button>
    : undefined;
  const leading = <>
    {actions}
    {close?.kind === "drop" && <button type="button" onClick={close.onTap} className={`${footActionClass} hover:text-destructive`}>Drop this card</button>}
  </>;
  const trailing = <div className="ml-auto flex max-w-full flex-wrap items-center gap-0.5">{rating}{details}</div>;
  return <div className="min-w-0 text-sm [container-type:inline-size]">
    <div aria-label="Card actions" className="-mx-1.5 min-w-0">
      {compactFooter
        ? <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">{acknowledge}{actions}{secondary}{trailing}</div>
        : acknowledge
          ? <><div className="flex flex-wrap items-center">{acknowledge}<span className="min-w-0 break-words px-1.5 text-[13px] text-muted-foreground">{consequence}</span></div><div className="mt-1 flex flex-wrap items-center gap-0.5">{actions}{secondary}{trailing}</div></>
          : secondary
            ? <><div className="flex flex-wrap items-center gap-0.5">{leading}</div><div className="mt-1 flex flex-wrap items-center gap-0.5">{secondary}{trailing}</div></>
            : <div className="flex flex-wrap items-center gap-0.5">{leading}{trailing}</div>}
    </div>
    {ratingBelow}
    {/* Not shown on the card (only when there is any), then This card with its history, then the feed's folded
        bookkeeping, then the card as sent. From 900px the list sits right of a 240px rail holding the rest. Long tokens
        (a URL, an ID) wrap anywhere, as on the card, so no value widens a column or runs under its neighbour. */}
    {open && <div aria-label="Details" className={`mt-2 grid grid-cols-[minmax(0,1fr)] gap-[18px] rounded-[14px] bg-muted/60 p-3.5 [overflow-wrap:anywhere] ${count ? "min-[900px]:grid-cols-[240px_minmax(0,1fr)] min-[900px]:gap-x-5" : ""}`}>
      {lists && count > 0 && <div className="min-w-0 min-[900px]:col-start-2 min-[900px]:row-span-3 min-[900px]:row-start-1"><lists.UnshownList fields={unshown.filter((field) => !field.quiet)} agent={agent} /></div>}
      {/* Its own one column is bounded as well: an auto column would grow to its widest fact (a Rocinante agent ID,
          truncated but still counted at full width) and run under the list beside it (Clarissa, #711 at 1280). */}
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-[18px]">
        <section aria-label="This card"><h3 className={detailsSectionTitle}>This card</h3>{children}</section>
        {lists && <lists.FeedUsedList fields={unshown.filter((field) => field.quiet)} />}
        {lists && <lists.CardData card={shown} />}
      </div>
    </div>}
  </div>;
}
