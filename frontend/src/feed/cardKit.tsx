// The parts every Home card shares: one anatomy for typed, untyped and sample
// cards (an edge inside a 20px radius, a 28px header, a 17px title), one-tap
// option buttons, the answered panel, the quiet row and the More sheet.
// Colours are the theme's semantic tokens, so the light values are the app
// family's (#09090b ink, #71717a dim, #f4f4f5 muted, #e4e4e7 hairline) and
// dark mode follows.
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { CheckCheckIcon, ChevronDownIcon, CircleCheckIcon, Clock3Icon, HistoryIcon, TriangleAlertIcon } from "lucide-react";
import { findSecrets, snoozePresets } from "@tinyboilerplate/core/feed/sitrep";
import { BriefMarkdown } from "./BriefMarkdown";
import { safeUrl } from "./feedData";
import { CardWaitContext } from "./cardWait";
import { FeedLink } from "./FeedLink";
import { splitPyramidBody } from "./pyramidCard";

import { ResponsiveSheet, ResponsiveSheetBody } from "@/components/ui/responsive-sheet";
import { APP_NAME } from "@/lib/homeSite";
import { useOriginMoveDeferral } from "@/shell/OriginMoveNotice";

export const focusRing = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground";
const controlEdge = "shadow-[inset_0_0_0_1px_hsl(var(--muted-foreground))]";
/** A card's frame. Long unbroken tokens (hashes, paths, URLs) wrap rather than run past its edge. */
export const cardClass = "relative min-w-0 overflow-hidden rounded-[20px] bg-card py-4 pl-[18px] pr-4 text-card-foreground shadow-[inset_0_0_0_1px_hsl(var(--border))] [overflow-wrap:anywhere]";
export const quietClass = `inline-flex min-h-11 items-center gap-1.5 rounded-md text-[13px] font-medium text-muted-foreground hover:text-foreground disabled:opacity-50 ${focusRing}`;
export const pillClass = `inline-flex h-11 max-w-full items-center justify-center gap-2 rounded-full px-5 text-[13.5px] font-bold ${controlEdge} hover:bg-muted disabled:opacity-50 ${focusRing}`;
export const primaryPillClass = `inline-flex h-[52px] max-w-full items-center justify-center gap-2 rounded-full bg-foreground px-[30px] text-[15px] font-bold text-background hover:bg-foreground/90 disabled:opacity-50 ${focusRing}`;
export const fieldClass = `mt-2 block w-full rounded-xl bg-background p-3 text-[15px] font-normal ${controlEdge} ${focusRing} disabled:opacity-60`;
export const chipClass = "inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-full bg-muted px-2.5 text-[12.5px] font-semibold";
export const fineClass = "text-[13px] tabular-nums text-muted-foreground";

const KIND_WORDS: Record<string, string> = {
  ask: "Question", question: "Question", approval: "Approval", task: "To-do", work: "Status", ship: "Release",
  incident: "Incident", order: "Instruction", claim: "Claim check", hold: "On hold", progress: "Progress",
};
/** The owner's word for a card kind: "Question", not "ask". */
export function kindWord(kind: string): string {
  const known = KIND_WORDS[kind];
  if (known) return known;
  const plain = kind.replace(/[-_]+/g, " ").trim();
  return plain ? plain.charAt(0).toUpperCase() + plain.slice(1) : kind;
}

const WEEKDAY = new Intl.DateTimeFormat("en-GB", { weekday: "short" });
const MONTH = new Intl.DateTimeFormat("en-GB", { month: "short" });
function clockTime(date: Date) { return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`; }
function dayStart(at: number) { const date = new Date(at); date.setHours(0, 0, 0, 0); return date.getTime(); }

/** "12 min ago" under an hour, then "Today, 09:00", "Thu 14:00" within the week, then "6 Nov". */
export function cardTime(at: string, now: number): string {
  const time = Date.parse(at);
  if (!Number.isFinite(time)) return "";
  const date = new Date(time);
  const age = now - time;
  if (age >= 0 && age < 3_600_000) return age < 60_000 ? "Just now" : `${Math.floor(age / 60_000)} min ago`;
  const days = Math.round((dayStart(time) - dayStart(now)) / 86_400_000);
  if (days === 0) return `Today, ${clockTime(date)}`;
  if (days === -1) return `Yesterday, ${clockTime(date)}`;
  if (days === 1) return `Tomorrow, ${clockTime(date)}`;
  if (Math.abs(days) < 7) return `${WEEKDAY.format(date)} ${clockTime(date)}`;
  const year = date.getFullYear() === new Date(now).getFullYear() ? "" : ` ${date.getFullYear()}`;
  return `${date.getDate()} ${MONTH.format(date)}${year}`;
}

/** A future moment for deadlines and snoozes: "15:00", "Thu 14:00", "6 Nov". */
export function dueTime(at: string | number, now: number): string {
  const time = typeof at === "number" ? at : Date.parse(at);
  if (!Number.isFinite(time)) return "";
  const days = Math.round((dayStart(time) - dayStart(now)) / 86_400_000);
  const date = new Date(time);
  if (days === 0) return clockTime(date);
  if (days === 1) return `tomorrow ${clockTime(date)}`;
  return cardTime(new Date(time).toISOString(), now);
}

export interface CardOption { id: string; label: string; detail?: string }

const RECOMMENDED_MARK = /\s*\(recommended\)\s*$/i;
/**
 * Agents sometimes mark their pick inside the label ("Yes, go (Recommended)").
 * For display only, the marker comes off the label and becomes the Suggested
 * tag, unless the card already names its recommendation. Saved payloads keep
 * the option exactly as the agent sent it.
 */
export function displayOptions<T extends CardOption>(options: readonly T[], recommended?: string): { options: T[]; suggested?: string } {
  const marked = options.find((option) => RECOMMENDED_MARK.test(option.label));
  return {
    options: options.map((option) => ({ ...option, label: optionText(option.label) })),
    suggested: recommended ?? marked?.id,
  };
}
/** An option's label as the owner sees it: without a trailing "(Recommended)" marker. */
export function optionText(label: string): string {
  return label.replace(RECOMMENDED_MARK, "") || label;
}

/** True while a card shows its full text (expanded, or "Show more" opened): option details stop clamping too. */
export const CardTextContext = createContext(false);

/** One tap saves: each option is its own button. */
export function OptionButtons({ options: given, suggested: recommended, saving, disabled, onChoose, tag = "Suggested" }: {
  options: readonly CardOption[];
  suggested?: string;
  saving?: string;
  disabled?: boolean;
  onChoose: (id: string) => void;
  tag?: string;
}) {
  const full = useContext(CardTextContext);
  const { options, suggested } = displayOptions(given, recommended);
  return <div role="group" aria-label="Answers" className="mt-3.5 grid gap-2 min-[480px]:grid-cols-2">
    {options.map((option) => <button key={option.id} type="button" disabled={disabled} onClick={() => onChoose(option.id)}
      className={`grid min-h-14 min-w-0 content-center gap-0.5 rounded-2xl border border-black/[0.09] bg-[#FAF9F6] px-4 py-3 text-left transition-colors hover:border-indigo-500/45 hover:bg-indigo-500/[0.04] disabled:cursor-default disabled:hover:bg-transparent dark:border-white/[0.1] dark:bg-[#151820] dark:hover:border-indigo-400/45 ${saving === option.id ? "border-indigo-500/50 bg-indigo-500/[0.08]" : ""} ${focusRing}`}>
      <span className="text-[14.5px] font-semibold text-foreground">{saving === option.id ? "Saving…" : option.label}{option.id === suggested && saving !== option.id && <> <span className="ml-1 inline-flex h-5 items-center whitespace-nowrap rounded-full bg-indigo-500/12 px-2 align-[1px] text-[11px] font-semibold text-indigo-700 dark:text-indigo-200">{tag}</span></>}</span>
      {option.detail && <span className={`break-words text-[12.5px] leading-snug text-muted-foreground ${full ? "" : "line-clamp-2"}`}>{option.detail}</span>}
    </button>)}
  </div>;
}

const INLINE_LINK = new RegExp(
  [
    String.raw`\[(?<mdLabel>[^\]\r\n]+)\]\((?:<(?<mdAngleHref>[^\s<>]+)>|(?<mdHref>[^\s<>()"']+(?:\([^\s<>()"']*\)[^\s<>()"']*)*))(?:\s+"[^"\r\n]*")?\)`,
    String.raw`(?<url>https?:\/\/(?:[^\s<>()"'\]]*\([^\s<>()"'\]]*\))+[^\s<>()"'\].,;:!?]*|https?:\/\/[^\s<>()"'\]]+[^\s<>()"'\].,;:!?])`,
    String.raw`(?<host>(?<![\w@:/.-])(?:(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)*tinycloud\.(?:xyz|one|chat|host)|(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+ts\.net)(?:\/(?:[^\s<>()"'\]]*\([^\s<>()"'\]]*\)|[^\s<>()"'\]]+)*[^\s<>()"'\].,;:!?])?(?![\w-]))`,
  ].join("|"),
  "g",
);

function inline(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE_LINK)) {
    const groups = match.groups ?? {};
    const rawHref = groups.mdAngleHref ?? groups.mdHref ?? groups.url ?? (groups.host ? `https://${groups.host}` : "");
    const label = groups.mdLabel?.trim() || groups.host || rawHref;
    const valid = safeUrl(rawHref) && findSecrets(rawHref).length === 0;
    if (!valid && !groups.mdLabel) continue;
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push(valid
      ? <FeedLink key={match.index} href={rawHref} className="break-words underline underline-offset-[3px]">{label}</FeedLink>
      : label);
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** Inline card prose with safe clickable Markdown, http(s), and TinyCloud/tailnet links.
 * Keeps `**bold**`, `*italic*`, and backticks literal so comments/replies follow the plain-text reply contract.
 */
export function InlineText({ text }: { text: string }) {
  return <>{inline(text)}</>;
}

const PROSE_INLINE_MD = /`([^`]+)`|\*\*(.+?)\*\*|__(.+?)__|\*([^*\s](?:[^*]*[^*\s])?)\*|_([^_\s](?:[^_]*[^_\s])?)_/g;
const PROSE_WORD_CHAR = /[\p{L}\p{N}]/u;

function renderProseFormatting(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  const pattern = new RegExp(PROSE_INLINE_MD.source, "g");
  let last = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const [whole, code, strong, strongUnder, em, emUnder] = match;
    if (
      (strongUnder !== undefined || emUnder !== undefined)
      && (PROSE_WORD_CHAR.test(text[match.index - 1] ?? "") || PROSE_WORD_CHAR.test(text[match.index + whole.length] ?? ""))
    ) {
      pattern.lastIndex = match.index + 1;
      continue;
    }
    if (match.index > last) out.push(text.slice(last, match.index));
    const key = `${keyPrefix}-${match.index}`;
    if (code !== undefined) {
      out.push(<code key={key} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.875em]">{code}</code>);
    } else if (strong !== undefined || strongUnder !== undefined) {
      out.push(<strong key={key} className="font-semibold text-foreground">{(strong ?? strongUnder)!}</strong>);
    } else {
      out.push(<em key={key}>{(em ?? emUnder)!}</em>);
    }
    last = match.index + whole.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Inline card body prose: safe links plus inline **bold**, *italic*, and `code` (never raw HTML). */
function cardProseInline(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE_LINK)) {
    const groups = match.groups ?? {};
    const rawHref = groups.mdAngleHref ?? groups.mdHref ?? groups.url ?? (groups.host ? `https://${groups.host}` : "");
    const label = groups.mdLabel?.trim() || groups.host || rawHref;
    const valid = safeUrl(rawHref) && findSecrets(rawHref).length === 0;
    if (!valid && !groups.mdLabel) continue;
    if (match.index > last) parts.push(...renderProseFormatting(text.slice(last, match.index), `t${last}`));
    parts.push(valid
      ? <FeedLink key={`l${match.index}`} href={rawHref} className="break-words underline underline-offset-[3px]">{label}</FeedLink>
      : label);
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(...renderProseFormatting(text.slice(last), `t${last}`));
  return parts;
}

const LIST_ITEM = /^\s*[-*•]\s+/;
const ORDERED_ITEM = /^\s*\d{1,9}[.)]\s+/;
const SUBHEADING = /^ {0,3}#{2,4}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
/**
 * A card body as React text: subheadings, paragraphs, bullet/ordered lists,
 * inline **bold** / *italic* / `code`, and safe http(s) links. Nothing is
 * parsed as HTML.
 */
export function CardBody({ text, className }: { text: string; className?: string }) {
  const blocks: ReactNode[] = [];
  let paragraph: string[] = [];
  let items: string[] = [];
  let ordered = false;
  const flush = () => {
    if (paragraph.length) blocks.push(<p key={blocks.length} className="whitespace-pre-wrap">{cardProseInline(paragraph.join("\n"))}</p>);
    if (items.length) {
      blocks.push(ordered
        ? <ol key={blocks.length} className="list-decimal space-y-1 pl-5">{items.map((item, index) => <li key={index}>{cardProseInline(item)}</li>)}</ol>
        : <ul key={blocks.length} className="list-disc space-y-1 pl-5">{items.map((item, index) => <li key={index}>{cardProseInline(item)}</li>)}</ul>);
    }
    paragraph = []; items = []; ordered = false;
  };
  for (const line of text.split(/\r?\n/)) {
    const subheading = SUBHEADING.exec(line);
    if (subheading) {
      flush();
      blocks.push(<h3 key={blocks.length} className="text-[14px] font-semibold leading-snug text-foreground">{cardProseInline(subheading[1]!.trim())}</h3>);
    } else if (LIST_ITEM.test(line)) {
      if (paragraph.length || (items.length && ordered)) flush();
      ordered = false;
      items.push(line.replace(LIST_ITEM, ""));
    } else if (ORDERED_ITEM.test(line)) {
      if (paragraph.length || (items.length && !ordered)) flush();
      ordered = true;
      items.push(line.replace(ORDERED_ITEM, ""));
    } else if (!line.trim()) flush();
    else {
      if (items.length) flush();
      paragraph.push(line);
    }
  }
  flush();
  return <div className={`space-y-2 break-words ${className ?? ""}`}>{blocks}</div>;
}

/**
 * Pyramid-structured card body: renders glanceable supporting facts upfront and
 * folds overflow/details sections behind a closed disclosure toggle right above the decision.
 */
export function PyramidBody({ text, title, summary, className }: {
  text: string;
  title?: string;
  summary?: string;
  className?: string;
}) {
  const { visible, more, moreLabel } = splitPyramidBody(text, { title, summary });
  if (!visible && !more) return null;
  return <div className={className}>
    {visible && <CardBody text={visible} />}
    {more && <details data-pyramid-more="" className={`group ${visible ? "mt-2.5" : ""}`}>
      <summary className="-mx-1.5 flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-[10px] px-1.5 text-[13px] font-semibold text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9 [&::-webkit-details-marker]:hidden">
        <span>{moreLabel}</span>
        <ChevronDownIcon aria-hidden className="ml-auto size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
      </summary>
      <div className="mt-1.5 rounded-xl border border-border/70 bg-muted/35 px-3.5 py-2.5 text-sm leading-relaxed">
        <BriefMarkdown markdown={more} />
      </div>
    </details>}
  </div>;
}

/** The answer, where the options were. It takes focus when it replaces them after a tap, so it is announced. */
export function AnsweredPanel({ children, focusOnMount = false, received, outcome, waitingFor }: {
  children: ReactNode; focusOnMount?: boolean; received?: boolean; outcome?: string; waitingFor?: string;
}) {
  // A saved response is no guarantee of delivery. Archived answers may have no transport record at all.
  const stage = outcome === "failed" || outcome === "succeeded" ? outcome : received ? "received" : waitingFor ? "waiting" : "saved";
  const Icon = { failed: TriangleAlertIcon, succeeded: CircleCheckIcon, received: CheckCheckIcon, waiting: Clock3Icon, saved: HistoryIcon }[stage];
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (focusOnMount) ref.current?.focus(); }, [focusOnMount]);
  // Focus moves here for screen readers only: the panel is not operable (tabIndex -1), so it never shows a ring.
  return <div ref={ref} role="status" data-answer-stage={stage} aria-label="Your answer" tabIndex={-1} className="mt-3.5 flex items-start gap-2.5 rounded-xl bg-muted px-3 py-2.5 text-sm leading-[1.45] outline-none">
    <Icon aria-hidden className={`mt-px size-[18px] shrink-0 ${stage === "failed" ? "text-warning" : ""}`} />
    <div className="min-w-0 space-y-1 break-words">
      {children}
      {stage === "waiting" && <p className="text-muted-foreground">Saved. Waiting for {waitingFor} to confirm receipt.</p>}
    </div>
  </div>;
}

/** A card-level failure in plain words, under the control that failed. Never exception text. */
export function ErrorLine({ children }: { children: ReactNode }) {
  return <p role="alert" className="mt-2 flex items-start gap-2 text-sm leading-[1.45]"><TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" /><span>{children}</span></p>;
}

function names(list: readonly string[]): string {
  return list.length <= 2 ? list.join(" and ") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;
}
/** Every string a card's comments use, in one place. */
export const COMMENT_COPY = {
  /** The quiet button that opens the composer. */
  button: "Comment",
  /** The composer's placeholder and accessible name, when someone receives the comment. */
  input: (who: string) => `Tell ${who} something`,
  /** The same, when no recipient is approved yet (never the owner's own name). */
  inputNoRecipient: "Write a comment",
  /** First half of the line under the composer. */
  notAnAnswer: "This doesn't answer the card.",
  /** The comment list's accessible name. */
  list: "Comments",
  /** Collapsed-card count, as read aloud. */
  count: (n: number) => `${n} ${n === 1 ? "comment" : "comments"}. Open comments`,
  earlier: (n: number) => `Show ${n} earlier ${n === 1 ? "comment" : "comments"}`,
  you: "You",
} as const;

/**
 * The comment composer's button, input and helper line: who a comment reaches. `approved` is
 * who actually receives it (the publishing agent, or the owner-approved recipients); `held`
 * recipients aren't connected, keep it privately, and are never counted as seeing it.
 */
export function commentCopy({ approved, held = [] }: { approved: readonly string[]; held?: readonly string[] }): { button: string; input: string; helper: string } {
  const heldLine = held.length ? ` ${names(held)} ${held.length === 1 ? "isn't" : "aren't"} connected, so ${held.length === 1 ? "it doesn't" : "they don't"} get it.` : "";
  const who = approved.length >= 3 ? "the agents on this card" : names(approved);
  const sees = !approved.length ? "Only you see this."
    : approved.length >= 3 ? `Only the ${approved.length} agents on this card see this.`
      : `Only ${names(approved)} ${approved.length === 1 ? "sees" : "see"} this.`;
  return { button: COMMENT_COPY.button, input: approved.length ? COMMENT_COPY.input(who) : COMMENT_COPY.inputNoRecipient, helper: `${COMMENT_COPY.notAnAnswer} ${sees}${heldLine}` };
}

/** Seconds an answer waits, undoable, before it is sent. */
export const UNDO_SECONDS = 5;

/** What a card says about an answer that was waiting to be sent when the page closed. */
export const HELD_ANSWER_COPY = {
  /** It was sent at this launch, later than the owner chose it. */
  sent: "Sent when you opened TinyCloud One again.",
} as const;

/** A failed answer send: the answer is held in the outbox, so it goes at the next launch. */
export const ANSWER_HELD_COPY = `Your answer isn't sent yet. Send it again now, or ${APP_NAME} will send it the next time you open it.`;

/** A failed answer send that isn't held (refused, or it failed before it was held): nothing will send it later. */
export const ANSWER_FAILED_COPY = "Your answer wasn't saved. Try again.";

/** The failed-answer line: the held promise only while the answer really is still in the outbox. */
export function AnswerFailedLine({ held }: { held: boolean }) {
  return <ErrorLine>{held ? ANSWER_HELD_COPY : ANSWER_FAILED_COPY}</ErrorLine>;
}

/** An answer that was never sent: the countdown label of an answer in words, and why the card refused. */
export const NOT_SENT_COPY = {
  yourAnswer: "your answer",
  changed: "This card changed. Answer the newer version.",
  /** An answer whose agent is no longer connected: no card is left to show it on, so a notice says it. */
  disconnected: "Its agent isn't connected any more.",
} as const;

/** How much of an answer in words the "Not sent" line shows; the rest is in the line's title and aria-label. */
export const NOT_SENT_WORDS_MAX = 80;

/** The owner's words as the "Not sent" line quotes them: the first 80 characters with "…" when longer, the full text kept for the title. */
export function quotedWords(text: string): { label: string; full?: string; ends: boolean } {
  const clipped = text.length > NOT_SENT_WORDS_MAX;
  const shown = clipped ? `${text.slice(0, NOT_SENT_WORDS_MAX).trimEnd()}…` : text;
  return { label: `“${shown}”`, ...(clipped ? { full: text } : {}), ends: !clipped && /[.!?]$/.test(text.trimEnd()) };
}

/**
 * A clipped answer in words, as a control: tapping it (or Enter / Space) shows the whole answer in place, and again
 * folds it back, so the full text is readable on a phone where a title never shows. Its accessible name is always the
 * whole answer in quotes.
 */
function ClippedWords({ label, full }: { label: string; full: string }) {
  const [open, setOpen] = useState(false);
  return <button type="button" aria-expanded={open} aria-label={`“${full}”`} title={full} onClick={() => setOpen((current) => !current)}
    className="whitespace-normal break-words text-left font-semibold underline decoration-dotted underline-offset-4">{open ? `“${full}”` : label}</button>;
}

/**
 * "Not sent: {label}." for an answer that was never sent, during its countdown or from the
 * page-close outbox. `changed` adds why, for a card a newer version replaced; a closed card
 * already says it ended. `full` is a clipped answer in words: the quote becomes a control that expands to the whole
 * answer and folds back (and keeps the full text in its title and aria-label);
 * `ends` drops the sentence's own full stop when the owner's words already end in one.
 */
export function NotSent({ label, changed = false, full, ends = false, to }: { label: string; changed?: boolean; full?: string; ends?: boolean; to?: string }) {
  const quoted = label === NOT_SENT_COPY.yourAnswer ? label : full ? <ClippedWords label={label} full={full} /> : <b className="font-semibold">{label}</b>;
  return <span className="text-foreground">Not sent{to ? ` to ${to}` : ""}: {quoted}{ends ? "" : "."}{changed && ` ${NOT_SENT_COPY.changed}`}</span>;
}

/** Why an answer's notice has no card: the agent it was for is gone (named when the card said who it was, else "Its agent"). */
export const disconnectedCopy = (agent?: string): string => agent ? `${agent} isn't connected any more.` : NOT_SENT_COPY.disconnected;

/**
 * The list's "send now" registry: when the owner leaves the view (switches segment),
 * every answer still counting down is sent at once, because the owner chose it.
 */
export const PendingSendContext = createContext<Set<() => void> | null>(null);

/**
 * An answer that waits UNDO_SECONDS before it is sent. `start` shows it at once;
 * `undo` drops it unsent; at 0 (or when the card unmounts, the view changes or the page
 * closes) `send` runs exactly once, unless the card's issuance was replaced meanwhile
 * (`guard.stale` at that moment): then nothing is written and `guard.onRefused` runs.
 */
export function usePendingSend(guard: { stale: boolean; cardWait?: boolean; onRefused: (label: string) => void }) {
  const [pending, setPending] = useState<{ label: string; seconds: number } | null>(null);
  // An answer waiting out its undo window is in memory only, and the page-close flush below would write it to this
  // origin's storage after the move cleared it. A held page does not move while one waits; once it is sent, it is held
  // in the outbox (written before the first await) and the hold keeps the page here until it is written.
  useOriginMoveDeferral(pending !== null);
  const send = useRef<{ label: string; run: () => void } | null>(null);
  const timers = useRef<number[]>([]);
  // Read at commit time, not at tap time: a newer issuance may arrive during the countdown.
  const latest = useRef(guard);
  latest.current = guard;
  const registry = useContext(PendingSendContext);
  const stop = useCallback(() => { for (const timer of timers.current) window.clearTimeout(timer); timers.current = []; }, []);
  const flush = useCallback(() => {
    const armed = send.current;
    if (!armed) return;
    send.current = null; stop(); setPending(null);
    // No write may carry a replaced card's identity.
    if (latest.current.stale) latest.current.onRefused(armed.label);
    else armed.run();
  }, [stop]);
  const undo = useCallback(() => {
    if (!send.current) return;
    send.current = null; stop(); setPending(null);
  }, [stop]);
  const wait = useContext(CardWaitContext);
  const start = useCallback((label: string, run: () => void) => {
    // Flush any prior pending send on this same card before starting a new countdown, then notify the feed.
    flush();
    if (latest.current.cardWait !== false) wait?.begin();
    send.current = { label, run };
    setPending({ label, seconds: UNDO_SECONDS });
    for (let elapsed = 1; elapsed < UNDO_SECONDS; elapsed++) {
      timers.current.push(window.setTimeout(() => setPending((current) => current && { ...current, seconds: UNDO_SECONDS - elapsed }), elapsed * 1000));
    }
    timers.current.push(window.setTimeout(flush, UNDO_SECONDS * 1000));
  }, [flush, wait]);
  useEffect(() => {
    registry?.add(flush);
    // Closing the page mid-countdown sends at once; the write holds the answer until it lands.
    window.addEventListener("pagehide", flush);
    // Switching apps is often the last event a phone gives a page before freezing or discarding it, and nothing is
    // in the outbox until the write starts, so a hidden page sends now (and Undo ends with it).
    const hidden = () => { if (document.visibilityState === "hidden") flush(); };
    document.addEventListener("visibilitychange", hidden);
    // Unmounting mid-countdown sends: the owner chose this answer.
    return () => { registry?.delete(flush); window.removeEventListener("pagehide", flush); document.removeEventListener("visibilitychange", hidden); flush(); };
  }, [registry, flush]);
  return { pending, start, undo, flush };
}

/**
 * The chosen answer during its countdown, with the "Undo · N" pill. Tapping the pill,
 * anywhere else on the card, or Escape inside the card undoes it.
 */
export function PendingAnswer({ label, seconds, children, onUndo }: { label: string; seconds: number; children: ReactNode; onUndo: () => void }) {
  const pill = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    pill.current?.focus();
    const card = pill.current?.closest("article");
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); onUndo(); } };
    card?.addEventListener("keydown", onKey);
    return () => card?.removeEventListener("keydown", onKey);
  }, [onUndo]);
  return <>
    {/* Covers the whole card (the article is the positioned box): a tap anywhere undoes. */}
    <span aria-hidden className="absolute inset-0 z-10 cursor-pointer" onClick={(event) => { event.stopPropagation(); onUndo(); }} />
    <div className="mt-3.5 flex items-center gap-3 rounded-xl bg-muted py-1.5 pl-3 pr-1.5 text-sm leading-[1.45]">
      <div className="min-w-0 flex-1 break-words">{children}</div>
      <button ref={pill} type="button" aria-label={`Undo, ${seconds} ${seconds === 1 ? "second" : "seconds"} left`} onClick={(event) => { event.stopPropagation(); onUndo(); }}
        className={`relative z-20 inline-flex h-11 shrink-0 items-center rounded-full bg-foreground px-4 text-[13.5px] font-bold tabular-nums text-background ${focusRing}`}>Undo · {seconds}</button>
    </div>
    <p role="status" className="sr-only">Sending {label} in {UNDO_SECONDS} seconds. Undo is available until then.</p>
  </>;
}

/**
 * The quiet text buttons under a card. Each keeps a 44px target; when they wrap, the column
 * gap equals the visible gap between wrapped lines (44px target - 18px text = 26px).
 */
export function QuietRow({ children }: { children: ReactNode }) {
  return <div className="-mb-3 mt-0.5 flex flex-wrap gap-x-[26px]">{children}</div>;
}

/** "Ask me later" presets: tonight, tomorrow morning, and so on. */
export function SnoozeChoices({ now, disabled, onPick }: { now: number; disabled?: boolean; onPick: (until: string) => void }) {
  return <div role="group" aria-label="Ask me later" className="flex flex-wrap gap-2 pb-2">
    {snoozePresets(now).map((preset) => <button key={preset.id} type="button" className={pillClass} disabled={disabled} onClick={() => onPick(preset.until)}>{preset.label}</button>)}
  </div>;
}

/** The card's "More" sheet: a bottom sheet on phones, a dialog on wider screens. */
export function MoreSheet({ open, onOpenChange, title, children }: { open: boolean; onOpenChange: (open: boolean) => void; title: string; children: ReactNode }) {
  return <ResponsiveSheet open={open} onOpenChange={onOpenChange} title={<span className="block text-[1.375rem] font-normal leading-[1.2]">{title}</span>}>
    <ResponsiveSheetBody className="space-y-5 pb-6 text-[15px]">{children}</ResponsiveSheetBody>
  </ResponsiveSheet>;
}

/** One titled block inside the More sheet. */
export function SheetSection({ title, children }: { title: string; children: ReactNode }) {
  return <section aria-label={title} className="space-y-2">
    <h3 className="text-[13px] font-semibold">{title}</h3>
    {children}
  </section>;
}

/** Mono reference line, for More → Details only. */
export function Reference({ children, title }: { children: ReactNode; title?: string }) {
  return <div>
    <p className="text-[12.5px] font-semibold text-muted-foreground">Card ID</p>
    <p aria-label="Card reference" className="text-[12.5px] leading-[1.4] text-muted-foreground"><code className="select-all break-all" title={title}>{children}</code></p>
  </div>;
}
