// Answered cards waiting on their agent (or recently finished) gather in a collapsed-by-default "Pending"
// drawer after Updates and before History, keeping the main feed calm. Tapping the header expands the list;
// tapping any row opens its card in place (where Change answer / Acknowledge live), and each row shows a
// small bottom-left timestamp of its last interaction (Posted / Read / Answered / Acknowledged / Done).
import { useEffect, useState, type ReactNode } from "react";
import { ChevronDownIcon, Clock3Icon } from "lucide-react";

import { AgentMark } from "./AgentMark";
import { FOCUS_DIM_CLASS } from "./focusRow";
import { shortTime } from "./ShortTime";

export interface PendingInteraction {
  verb: "Posted" | "Read" | "Answered" | "Acknowledged" | "Done" | "Failed";
  at: string;
}

export interface PendingItem {
  key: string;
  agentKey: string;
  author: string;
  title: string;
  /** "Done", "Failed", "Answered", or "Waiting on <agent>": the card's status word. */
  status: string;
  at: string;
  /** Latest interaction verb and ISO timestamp shown in the bottom-left of the row. */
  lastInteraction?: PendingInteraction;
  /** What the owner answered ("You chose Go"), shown while it waits on the agent. */
  detail?: string;
  /** The card's post, under that line. */
  post?: string;
  /** The card's answer is counting down or being written: its card is out of sight, so is the row. */
  waiting?: boolean;
  /** The card open in place, when the owner opened it from here. */
  open?: ReactNode;
  /** Another card is open (on a phone): this row dims. */
  dimmed?: boolean;
  onOpen: () => void;
}

function formatInteractionTime(at: string, now: number): string {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return at;
  const diffMs = Math.max(0, now - ms);
  const diffMin = Math.round(diffMs / 60_000);
  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return shortTime(at, now);
}

/**
 * Pending's rows, built only when the drawer shows them: how many there are, whether one of their cards is open (the
 * drawer then opens with it), and the rows themselves. Minimized (the default) the Feed builds none of them.
 */
export interface PendingItemsSource {
  count: number;
  anyOpen: boolean;
  build: () => readonly PendingItem[];
}

export function PendingCard({ items: given, now = Date.now(), onExpandedChange }: { items: readonly PendingItem[] | PendingItemsSource; now?: number; onExpandedChange?: (expanded: boolean) => void }) {
  const [expanded, setExpanded] = useState(false);
  const source: PendingItemsSource = Array.isArray(given)
    ? { count: given.length, anyOpen: given.some((item) => Boolean(item.open)), build: () => given }
    : given as PendingItemsSource;
  const isOpen = expanded || source.anyOpen;
  useEffect(() => {
    onExpandedChange?.(isOpen);
    return () => onExpandedChange?.(false);
  }, [isOpen, onExpandedChange]);
  const items = isOpen ? source.build() : [];

  return (
    <section aria-label="Pending">
      <button
        type="button"
        aria-expanded={isOpen}
        aria-controls="home-feed-pending"
        onClick={() => setExpanded((current) => !current)}
        className="mb-2 flex min-h-11 w-full items-center justify-between gap-2 rounded-xl px-1 text-[11.5px] font-medium uppercase tracking-[0.07em] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="inline-flex items-center gap-1.5">
          <ChevronDownIcon
            aria-hidden
            className={`size-3.5 shrink-0 transition-transform ${isOpen ? "rotate-180" : ""}`}
          />
          <span>Pending</span>
        </span>
        <span className="tabular-nums">{source.count}</span>
      </button>
      {isOpen && (
        <ul id="home-feed-pending" className="-mx-3 divide-y divide-border border-y border-border bg-card sm:-mx-6 lg:-mx-8">
          {items.map((item) => {
            const waiting = item.status.startsWith("Waiting");
            const lead = waiting && item.detail ? item.detail : item.title;
            const under = item.post || item.title;
            const interaction = item.lastInteraction ?? { verb: "Answered" as const, at: item.at };
            const whenText = formatInteractionTime(interaction.at, now);
            const fullStamp = Number.isFinite(Date.parse(interaction.at))
              ? new Date(interaction.at).toLocaleString()
              : interaction.at;
            // Hidden (not removed) while its own answer counts: the open card inside keeps its place.
            return (
              <li
                key={item.key}
                data-card-key={item.key}
                hidden={item.waiting}
                {...(item.dimmed ? { "data-dim": "" } : {})}
                className={`min-w-0 ${FOCUS_DIM_CLASS}`}
              >
                {item.open ? (
                  <div hidden={item.waiting} inert={item.waiting}>{item.open}</div>
                ) : (
                  <div className="flex items-start gap-3 px-4 pb-3 pt-3.5 min-[600px]:px-5 min-[600px]:pb-3.5 min-[600px]:pt-4">
                    <button
                      type="button"
                      onClick={item.onOpen}
                      aria-expanded={false}
                      data-card-row
                      className="relative grid min-h-11 min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1 rounded-lg text-left min-[600px]:flex focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="-my-[3px] shrink-0">
                        <AgentMark agentKey={item.agentKey} name={item.author} small />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="line-clamp-2 break-words text-[15px] font-semibold leading-[22px] min-[600px]:text-base min-[600px]:leading-6">
                          {lead}
                        </span>
                        {under && under !== lead && (
                          <span className="mt-0.5 line-clamp-2 break-words text-[15px] leading-[22px] text-muted-foreground min-[600px]:text-base min-[600px]:leading-6">
                            {under}
                          </span>
                        )}
                        <span
                          data-pending-interaction=""
                          className="mt-1.5 block text-[11.5px] leading-4 text-muted-foreground/85 tabular-nums"
                        >
                          {interaction.verb}{" "}
                          <time dateTime={interaction.at} title={fullStamp}>
                            {whenText}
                          </time>
                        </span>
                      </span>
                      <span className="col-start-2 inline-flex min-w-0 items-center gap-1 text-meta text-muted-foreground min-[600px]:max-w-[40%] [overflow-wrap:anywhere]">
                        {waiting && <Clock3Icon aria-hidden className="size-3.5" />}
                        {item.status}
                      </span>
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
