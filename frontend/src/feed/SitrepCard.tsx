import { useContext, useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Capacitor } from "@capacitor/core";
import { ArrowUpRightIcon, CheckIcon, ChevronDownIcon, ExternalLinkIcon, XIcon } from "lucide-react";
import type { FeedResponse, FeedResponsePayload, NewFeedMessage, NewFeedResponse } from "@tinycloud/sdk-services/feed";
import { availableSnoozePresets, cardPriority, claimDecisionHistory, compactStamp, depGraph, depTitle, expiryHint, jsonValue, linkCaption, linkify, nextClaimDecisionAt, ownerThreadResponseKey, parseSitrepCardPayload, partSteps, projectSitrepCard, safeSitrepActionSummary, snoozePresets, steerState, stepState, threadClosed, threadOwner, validateSitrepAction, validateState, type Answer, type Approval, type BoardRecord, type SamState, type SitrepMessageDelivery, type SitrepOwnerData, type SitrepProjection, type StepState, type ThreadMessage, type SitrepHeldNote } from "@tinyboilerplate/core/feed/sitrep";
import { AnsweredPanel, ANSWER_FAILED_COPY, AnswerFailedLine, displayOptions, ErrorLine, fieldClass as inputClass, NOT_SENT_COPY, PendingAnswer, UNDO_SECONDS, usePendingSend, fineClass, focusRing, kindWord, optionText, pillClass as buttonClass, quietClass } from "./cardKit";
import { splitPyramidBody } from "./pyramidCard";
import { retryAfterHide } from "./retryAfterHide";
import { CardWaitContext, useAnnounceWait } from "./cardWait";
import { AnswerOptions, OWN_OPTION, OwnAnswerBox, type AnswerOption } from "./AnswerOptions";
import { actionClass, CardDetails, footActionClass, type CardClose } from "./CardActions";
import { isCourierPublisher, safeUrl } from "./feedData";
import { homeFeedKey } from "./feedIdentity";
import type { HomeFeedEntry, HomeFeedOwnerEvent, HomeFeedSource } from "./feedStoreTypes";
import { HomeCardThread } from "./HomeCardThread";
import { useHistoryEntry } from "./visitReads";
import { HistoryTimeline, cardRatingHistoryItems, historyFromEntry, joinHistory, type HistoryItem } from "./HistoryTimeline";
import { useCardRatingSlots } from "./CardRatingBar";
import { isOwnerAction } from "./ownerActions";
import { HISTORY, POSTED_TO_BOARD, SHIP_RECORD, SHOW_ME_AGAIN, SHOW_ME_LATER, WENT_LIVE } from "./updatesStrings";
import { shortTime } from "./ShortTime";
import { FeedLink } from "./FeedLink";
import { plainClick } from "./inAppLink";
import { isEmbeddableOpenKeyApprovalUrl, isValidApprovalCode } from "./openKeyApprovalEmbed";
import { OpenKeyApprovalModal } from "./OpenKeyApprovalModal";
import { latestOpenKeyUpdate, openKeyUpdateText, type OpenKeyResult } from "./openKeyUpdate";
import { useOriginMoveDeferral } from "@/shell/OriginMoveNotice";

/** Text with its links: URLs and GitHub refs underlined; a Linear ticket (TC-1234) in the link colour with a dotted underline, as the design mock's inline references. */
function prose(text: string, repo?: string) {
  return linkify(text, repo).map((part, index) => "href" in part
    ? <FeedLink key={index} href={part.href} className={part.kind === "linear" ? "whitespace-nowrap font-mono text-[0.9em] text-blue-700 underline decoration-dotted decoration-1 underline-offset-[3px] hover:decoration-solid dark:text-blue-400" : "break-words underline underline-offset-[3px]"}>{part.label}</FeedLink>
    : part.text);
}
const MEDIUM_MONTH = new Intl.DateTimeFormat("en-GB", { month: "short" });
/** A typed card's times, in the feed's medium style: "13 Nov, 09:00", with the year when it isn't this one. */
function stamp(at: string) {
  const time = Date.parse(at);
  if (!Number.isFinite(time)) return "";
  const date = new Date(time);
  const year = date.getFullYear() === new Date().getFullYear() ? "" : ` ${date.getFullYear()}`;
  return `${date.getDate()} ${MEDIUM_MONTH.format(date)}${year}, ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
const UTC_MONTH = new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" });
/** A deadline or expiry in UTC, so the line reads the same on every device: "20 Nov, 02:33 UTC", with the year when it isn't this one. */
function utcStamp(at: string) {
  const time = Date.parse(at);
  if (!Number.isFinite(time)) return "";
  const date = new Date(time);
  const year = date.getUTCFullYear() === new Date().getUTCFullYear() ? "" : ` ${date.getUTCFullYear()}`;
  return `${date.getUTCDate()} ${UTC_MONTH.format(date)}${year}, ${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")} UTC`;
}
// An approval's kind in an owner's words (Monica, 11-13); a value with no plain word is left out, never shown raw.
const GO_WORDS: Record<string, string> = { release: "Go-ahead to release", deploy: "Go-ahead to deploy", spend: "Go-ahead to spend", publish: "Go-ahead to publish" };
const APPROVAL_WORDS: Record<string, string> = { go: "Go-ahead", openkey: "Approval in OpenKey", claude: "Access for Claude", secret: "Access to a secret" };
function approvalWords(type: string, kind?: string): string | undefined {
  return type === "go" && kind && GO_WORDS[kind] ? GO_WORDS[kind] : APPROVAL_WORDS[type];
}
/** "1h" → "1 hour", "12h" → "12 hours", "7d" → "7 days": the access length an approval states, in plain words. */
function lifetimeWords(value: string): string {
  const count = Number.parseInt(value, 10);
  const unit = value.endsWith("d") ? "day" : "hour";
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}
function id() { return crypto.randomUUID().replace(/-/g, ""); }
/** The countdown label of an ask's "Drop this card": the feed's pill says "Dropped", and a refusal names the button. */
export const DROP_LABEL = "Drop this card";
/** Approval action buttons and grouped interaction panel. */
const approvePrimaryClass = `inline-flex min-h-11 items-center justify-center gap-1.5 rounded-full bg-foreground px-5 text-sm font-semibold text-background transition-opacity hover:opacity-90 disabled:opacity-45 ${focusRing}`;
const approveSecondaryClass = `inline-flex min-h-11 items-center justify-center gap-1.5 rounded-full border border-black/[0.14] bg-background px-4 text-sm font-semibold text-foreground transition-colors hover:bg-muted disabled:opacity-45 dark:border-white/[0.16] ${focusRing}`;
const approvalBoxClass = "space-y-3 rounded-2xl border border-black/[0.09] bg-[#FAF9F6] p-3.5 dark:border-white/[0.1] dark:bg-[#151820]";
const approvalStepBadgeClass = "inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-foreground/10 text-[11px] font-bold text-foreground";
const approvalCodeInputClass = `block min-h-11 w-full flex-1 rounded-xl bg-background px-3 py-2.5 font-mono text-[14px] font-normal shadow-[inset_0_0_0_1px_hsl(var(--muted-foreground))] disabled:opacity-60 ${focusRing}`;
const STEP_WORDS: Record<StepState, string> = { pending: "Waiting for you", done: "Done", "not needed": "Not needed", expired: "Ended", closed: "Closed" };
/** "A", "A and B", "A, B and C". */
function names(list: readonly string[]): string {
  return list.length <= 2 ? list.join(" and ") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;
}

/**
 * A card's folded section (design mock): a title, a count, a chevron, and the section's content under it. The
 * same style holds "Known so far" (folded at every width: the answers stay on the first screen) and an approval's
 * "Steps" (`open`). After it first shows, it is the owner's to open or fold.
 */
function Fold({ title, count, open = false, children }: { title: string; count: string; open?: boolean; children: ReactNode }) {
  return <details open={open} className="group mt-1.5">
    <summary className="-mx-1.5 flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-[10px] px-1.5 text-[13px] font-semibold hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9 [&::-webkit-details-marker]:hidden">
      {title}<span className="font-normal text-muted-foreground">{count}</span>
      <ChevronDownIcon aria-hidden className="ml-auto size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
    </summary>
    {children}
  </details>;
}
function hostOf(url: string): string { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; } }
/**
 * A card's links under its brief (design mock, 11-17): compact one-line chips, "label · host ↗", small mono in the link
 * colour with a thin edge and a small radius, side by side and wrapping onto new lines. A long label or host is cut
 * off inside its chip (the full address is its tooltip), so a chip never runs past the card's column.
 */
function LinkChips({ links, tight = false }: { links: readonly { url: string; label?: string }[]; tight?: boolean }) {
  return <nav aria-label="Card reports and sources" className={`${tight ? "mt-1.5" : "mt-3"} flex min-w-0 flex-wrap gap-x-1.5 gap-y-2.5`}>{links.map((link, index) => {
    const host = hostOf(link.url);
    return <FeedLink key={`${index}:${link.url}`} href={link.url} title={link.url} className={`relative inline-flex h-[26px] min-w-0 max-w-full items-center gap-[5px] whitespace-nowrap rounded border border-blue-700/35 px-[7px] font-mono text-xs leading-none text-blue-700 transition-colors after:absolute after:-inset-x-0.5 after:-inset-y-[5px] after:content-[''] hover:border-blue-700 hover:bg-blue-700/[0.06] dark:border-blue-400/40 dark:text-blue-400 dark:hover:border-blue-400 dark:hover:bg-blue-400/10 ${focusRing}`}>
      <span className="min-w-0 shrink overflow-hidden text-ellipsis font-semibold">{linkCaption(link as Parameters<typeof linkCaption>[0]).split(" · ")[0]}</span>
      {host && <><span aria-hidden className="shrink-0 opacity-50">·</span><span className="min-w-0 shrink-[2] overflow-hidden text-ellipsis">{host}</span></>}
      <ArrowUpRightIcon aria-hidden className="size-3 shrink-0" />
    </FeedLink>;
  })}</nav>;
}

interface Props {
  entry: HomeFeedEntry;
  record: BoardRecord;
  records: BoardRecord[];
  entries: HomeFeedEntry[];
  owner: SitrepOwnerData;
  projection: SitrepProjection;
  source: HomeFeedSource;
  now: number;
  /** Expanded in place: context, links, details and history show. */
  expanded?: boolean;
  /** A newer issuance replaced this card: drafts stay, but nothing more is sent for it. */
  stale?: boolean;
  /** The card has expired: details and conversation stay readable, but actions are disabled. */
  expired?: boolean;
  /** An answer whose countdown ended after the card was replaced: nothing was written. */
  onRefused: (label: string) => void;
  /** The card reference, shown under Details. */
  reference?: ReactNode;
  /** At the right end of the card's foot: "Drop this card", while the card still needs you. The page owns the tap. */
  close?: CardClose;
  canSnoozeUpdate?: boolean;
  /** In place of Ask me later: "Bring back now" on a snoozed card. */
  extra?: ReactNode;
  ratingResponses?: readonly FeedResponse[];
  onSaved: (entry: HomeFeedEntry, response: FeedResponse) => void;
  onRated?: (entry: HomeFeedEntry, response: FeedResponse) => void;
  onOwnerSaved: () => void;
  /** After Ask me later: the card has gone until `until`; the page says when it comes back, with Undo. */
  onSnoozed?: (until: string) => void;
  onNavigate: (entry: HomeFeedEntry) => void;
}

function OpenFoldedApproval({ approval, source, sourceId, onNavigate }: { approval: Approval; source: HomeFeedSource; sourceId: string; onNavigate: Props["onNavigate"] }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function open() {
    setBusy(true); setError(undefined);
    try {
      const snapshot = await source.load();
      const matches = snapshot.entries.filter((candidate) => {
        const typed = parseSitrepCardPayload(candidate.state.card.payload?.sitrep, { courier: isCourierPublisher(candidate.source) });
        return candidate.source.sourceId === sourceId && typed?.record.kind === "approval" && typed.record.id === approval.id;
      });
      if (matches.length !== 1 || matches[0]!.currentIssuance === false) throw new Error("Current approval is not available");
      onNavigate(matches[0]!);
    } catch { setError("The new request couldn't be opened. Try again."); }
    finally { setBusy(false); }
  }
  return <div className="space-y-1">
    <button type="button" disabled={busy} onClick={() => void open()} className="text-sm underline underline-offset-[3px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Open this step's own card.</button>
    {error && <ErrorLine>{error}</ErrorLine>}
  </div>;
}

/** Whether this answer has its saved transport record here, or is history restored from the owner archive. */
function answerReceipt(entry: HomeFeedEntry, owner: SitrepOwnerData, answer: Answer) {
  const original = owner.answers.find((row) => row.value === answer);
  const responseIds = original ? Object.entries(entry.owner?.responseOrigins ?? owner.responseOrigins ?? {}).flatMap(([responseId, origin]) => origin.sourceKey === original.sourceKey ? [responseId] : []) : [];
  const header = responseIds.length === 1 ? entry.responses?.find((response) => response.kind !== "message" && response.responseId === responseIds[0]) : undefined;
  const receipt = header ? entry.responseHandling?.[header.responseId] : undefined;
  const acknowledgement = receipt?.acknowledgement ?? (header && entry.state.acknowledgement?.responseId === header.responseId ? entry.state.acknowledgement : null);
  const outcome = receipt?.outcome ?? (header && entry.state.outcome?.responseId === header.responseId ? entry.state.outcome : null);
  return { header, acknowledgement, outcome };
}

/** The saved answer in words: the option's label (never its id); "got it" only once the agent acknowledged. */
function TypedAnswerStatus({ entry, owner, answer, record, focusOnMount = false }: { entry: HomeFeedEntry; owner: SitrepOwnerData; answer?: Answer; record: BoardRecord; focusOnMount?: boolean }) {
  if (!answer) return null;
  const { header, acknowledgement, outcome } = answerReceipt(entry, owner, answer);
  const agent = entry.source.label;
  const choice = answer.choice && record.kind === "ask" ? record.options.find((option) => option.id === answer.choice) : undefined;
  const label = choice && optionText(choice.label);
  const lead = answer.action === "code" ? "Approval code sent."
    : answer.action === "drop" ? "You skipped this question."
      : answer.action === "decline" ? "You declined this request."
        : answer.action === "reissue" ? `Fresh link requested · ${stamp(answer.at)}. Waiting on ${agent}.`
          : answer.action === "done" ? record.kind === "approval" && record.approvalType === "go" ? "You gave the go." : record.kind === "approval" && record.approvalType === "openkey" ? "You confirmed approval in OpenKey." : "You marked this step done."
            : label ? <>You chose <b className="font-semibold">{label}</b>.</>
              : answer.choice ? "You chose an option that is no longer listed." : "You answered.";
  return <AnsweredPanel focusOnMount={focusOnMount} received={!!acknowledgement} outcome={outcome?.phase}
    waitingFor={header && answer.action !== "reissue" ? agent : undefined}>
    <p>{lead}{acknowledgement && ` ${agent} got it.`}{outcome && (outcome.phase === "succeeded" ? ` ${agent} finished it.` : ` ${agent} couldn't finish it.`)}</p>
    {answer.action !== "code" && answer.text && <p className="whitespace-pre-wrap">{answer.text}</p>}
    {typeof outcome?.detail?.message === "string" && <p className="whitespace-pre-wrap">{outcome.detail.message}</p>}
  </AnsweredPanel>;
}

/** Owns its draft for one complete canonical identity, not a changing list index. */
export function SitrepCard(props: Props) {
  const { entry, record, records, entries, owner, projection, source, now, expanded = false, stale = false, expired = false, reference, onRefused, onSaved, onOwnerSaved, onSnoozed } = props;
  const isExpired = Boolean(expired || projection.attention === "expired" || ("status" in record && record.status === "expired"));
  // An expired ask still takes a late answer and a comment, and an expired task can still be marked done: their agent
  // may no longer be waiting for them. Every other expired card (an approval above all) stays locked.
  const lateOk = isExpired && (record.kind === "ask" || record.kind === "task");
  const locked = stale || (isExpired && !lateOk);
  const state = projection.state;
  const [text, setText] = useState("");
  const [ownOpen, setOwnOpen] = useState(false);
  // The option (or OWN_OPTION.id for a written answer) whose countdown or save is running, or whose save failed.
  const [chosen, setChosen] = useState<string>();
  const [justSaved, setJustSaved] = useState(false);
  const countdown = usePendingSend({ stale: locked, onRefused });
  // Once the undo window ends the card stays out of sight until the write settles; an answer then says it was sent.
  const wait = useContext(CardWaitContext);
  const [sending, setSending] = useState(false);
  const ran = (work: Promise<boolean>, announce: boolean) => { setSending(true); void work.then((ok) => { setSending(false); if (ok && announce) wait?.sent(); }); };
  useAnnounceWait(countdown.pending, () => { countdown.undo(); setChosen(undefined); }, sending, countdown.flush);
  const [reason, setReason] = useState("");
  const [claimNote, setClaimNote] = useState("");
  const [followup, setFollowup] = useState(false);
  const [later, setLater] = useState(false);
  const [commenting, setCommenting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // The answer whose send failed: whether it is still held is read when the line renders.
  const [failedAnswer, setFailedAnswer] = useState<string | null>(null);
  const answerId = useRef<string | undefined>(undefined);
  const [notice, setNotice] = useState<string>();
  const pending = useRef<{ key: string; header: NewFeedResponse | NewFeedMessage; payload: FeedResponsePayload } | undefined>(undefined);
  const privatePending = useRef<{ key: string; event: HomeFeedOwnerEvent } | undefined>(undefined);
  const heldPending = useRef<{ key: string; note: SitrepHeldNote } | undefined>(undefined);
  const busyRef = useRef(false);
  const closed = threadClosed(record);
  const answers = owner.answers.filter((answer) => answer.card.kind === record.kind && answer.card.id === record.id).map((answer) => answer.value);
  const claims = claimDecisionHistory(owner, record.id);

  async function perform(work: () => Promise<unknown>, failure = "That wasn't saved. Try again.", answer = false): Promise<boolean> {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true); setError(undefined); setFailedAnswer(null); setNotice(undefined);
    if (answer) answerId.current = undefined;
    try { await work(); return true; }
    catch { setError(failure); if (answer) setFailedAnswer(answerId.current ?? ""); return false; }
    finally { busyRef.current = false; setBusy(false); }
  }
  async function send(type: string, data: unknown, operationKey: string, message = false, responseId?: string, hold = false) {
    // A replaced issuance, or an expired card other than an ask or task, is never answered.
    if (locked) throw new Error(isExpired ? "This card expired." : "This card was replaced by a newer one.");
    const action = validateSitrepAction(record, type, data, new Date().toISOString());
    let draft = pending.current?.key === operationKey ? pending.current : undefined;
    if (!draft) {
      const card = entry.state.card;
      const common = { responseId: responseId ?? crypto.randomUUID(), cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId, createdAt: "at" in action.value ? action.value.at : action.value.updatedAt, text: safeSitrepActionSummary(action) };
      const saved = entry.state.response;
      const selected = action.type === "sitrep.answer" ? action.value.choice : undefined;
      const header: NewFeedResponse | NewFeedMessage = message ? { ...common, kind: "message" } : { ...common, kind: saved ? "followup" : "answer", ...(saved ? { supersedesResponseId: saved.responseId } : {}), ...(selected && card.choices?.some((option) => option.id === selected) ? { choiceId: selected } : {}) };
      const data = action.type === "sitrep.thread" && action.delivery ? { ...action.value, delivery: action.delivery } : action.value;
      draft = { key: operationKey, header, payload: { type, version: 1, data: jsonValue(data) } };
      pending.current = draft;
    }
    let result: FeedResponse;
    if (draft.header.kind === "message") {
      if (!source.sendMessage) throw new Error("This feed source does not provide durable card messaging");
      result = await source.sendMessage(entry, draft.header, draft.payload);
    } else {
      const { header, payload } = draft;
      answerId.current = header.responseId;
      result = await retryAfterHide(() => source.saveResponse(entry, header, payload, { hold }), () => !!source.holdsAnswer?.(entry, header.responseId));
    }
    pending.current = undefined;
    onSaved(entry, result);
    onOwnerSaved();
  }
  async function savePrivate(patch: Partial<SamState>, operationKey: string) {
    if (!source.saveOwnerState) throw new Error("This feed source does not provide private owner storage");
    let draft = privatePending.current?.key === operationKey ? privatePending.current : undefined;
    if (!draft) {
      const parsed = validateState({ kind: record.kind, id: record.id, steps: {}, updatedAt: new Date().toISOString(), ...patch });
      if (!parsed.ok) throw new Error("Invalid private owner update");
      // Check aggregate limits before appending a delta, without copying private
      // data into the agent-readable response database.
      const aggregate = validateState({ ...state, ...parsed.value, steps: { ...state?.steps, ...parsed.value.steps }, ...(parsed.value.notes ? { notes: [...(state?.notes ?? []), ...parsed.value.notes] } : {}) });
      if (!aggregate.ok) throw new Error("Private owner history exceeds a supported limit");
      draft = { key: operationKey, event: { eventId: crypto.randomUUID(), state: parsed.value } };
      privatePending.current = draft;
    }
    await source.saveOwnerState(entry, draft.event); privatePending.current = undefined; onOwnerSaved();
    return draft.event;
  }
  /** `hold`: an answer from the undo countdown, held in the page-close outbox until its write is confirmed. */
  async function askAnswer(action: "answer" | "drop" | "accept-default" = "answer", selected?: string, hold = false) {
    if (record.kind !== "ask") return;
    await send("sitrep.answer", { askId: record.id, action, ...(selected ? { choice: selected } : {}), text, at: new Date().toISOString() }, `ask:${action}:${selected ?? ""}:${text}`, false, undefined, hold);
    setText(""); setOwnOpen(false); setChosen(undefined); setFollowup(false); setJustSaved(true);
  }
  /** One tap (or Send under "Your own answer") chooses: the answer waits out the undo window, or flushes immediately when requested. */
  function choose(choice: string, label: string, immediate = false) {
    if (locked || busyRef.current || countdown.pending) return;
    setChosen(choice);
    const own = choice === OWN_OPTION.id;
    const run = () => ran(perform(() => askAnswer("answer", own ? undefined : choice, true), ANSWER_FAILED_COPY, true), true);
    if (immediate) {
      wait?.begin();
      run();
      return;
    }
    countdown.start(own ? NOT_SENT_COPY.yourAnswer : label, run);
  }
  const keyboardPickRef = useRef<(index: number, immediate: boolean) => boolean>(() => false);
  useEffect(() => {
    if (!wait?.registerOptions) return;
    wait.registerOptions((index, immediate) => keyboardPickRef.current(index, immediate));
    return () => wait.registerOptions?.(null);
  }, [wait]);
  async function command(patch: Partial<SamState>, key: string) {
    const matching = owner.commands?.filter((event) => patch.doneAt ? !!event.state.doneAt : patch.lift ? !!event.state.lift : patch.clears?.some((request) => event.state.clears?.some((prior) => prior.ref === request.ref))).at(-1);
    const event = matching ?? await savePrivate(patch, key);
    const value = event.state;
    const selectedClear = patch.clears?.[0]?.ref;
    const data = { kind: record.kind, id: record.id, steps: {}, updatedAt: value.updatedAt, ...(patch.doneAt && value.doneAt ? { doneAt: value.doneAt } : {}), ...(patch.lift && value.lift ? { lift: value.lift } : {}), ...(selectedClear ? { clears: value.clears?.filter((request) => request.ref === selectedClear) } : {}) };
    await send("sitrep.state", data, `command:${event.eventId}`, true, event.eventId);
    setNotice(`Saved. ${entry.source.label} confirms when it's done.`);
  }
  /**
   * An agent-bound action that is not an option (accepting the default, dropping the question, task done, a claim
   * decision, a blocker clear, a hold lift) waits out the same undo window under PendingAnswer, then writes; `run`
   * makes its timestamps when it is written, not at the tap. `answer`: a decision held in the page-close outbox,
   * whose failure says whether it is still held.
   */
  function afterUndo(label: string, run: () => Promise<unknown>, answer = false) {
    if (locked || busyRef.current || countdown.pending) return;
    setChosen(undefined);
    countdown.start(label, () => ran(perform(run, answer ? ANSWER_FAILED_COPY : undefined, answer), answer && label !== DROP_LABEL));
  }
  function threadMessage(value: string, resendOf?: string): ThreadMessage {
    const at = new Date().toISOString();
    return { side: "sam", kind: record.kind, id: record.id, at, text: value, messageId: `${compactStamp(at)}-${id()}`, ...(resendOf ? { resendOf } : {}) };
  }
  async function sendThread(value: string, resendOf?: string, toOwner = false) {
    if (toOwner && !destinations.length) throw new Error("The intended owner has no approved destination");
    let delivery: SitrepMessageDelivery | undefined = toOwner ? { version: 1, targets: destinations.map((recipient) => ({ recipientKey: recipient.recipientKey, agentId: recipient.runtimeTarget.agentId, ...(recipient.runtimeTarget.provider ? { provider: recipient.runtimeTarget.provider } : {}) })) } : undefined;
    if (resendOf) {
      const original = owner.threads.find((message) => message.side === "sam" && message.kind === record.kind && message.id === record.id && message.messageId === resendOf);
      const originalRoute = original && entry.threadRoutes?.[ownerThreadResponseKey(original)];
      if (!originalRoute || originalRoute.kind === "held") throw new Error("The original logical destination is not approved; the message remains held");
      delivery = originalRoute.kind === "recipients" ? originalRoute.delivery : undefined;
    }
    await send("sitrep.thread", { ...threadMessage(value, resendOf), ...(delivery ? { delivery } : {}) }, `thread:${resendOf ?? ""}:${JSON.stringify(delivery)}:${value}`, true);
  }
  async function holdNote(value: string) {
    if (!source.saveHeldNote) throw new Error("This feed source does not provide private held-note storage");
    const intendedRecipient = unresolved.join(" / ") || ownerLabel;
    const key = `${intendedRecipient}:${value}`;
    const pending = heldPending.current?.key === key ? heldPending.current : { key, note: { eventId: crypto.randomUUID(), at: new Date().toISOString(), text: value, intendedRecipient } };
    heldPending.current = pending;
    await source.saveHeldNote(entry, pending.note);
    onOwnerSaved();
  }
  /**
   * A message from the card's thread composer. With an owner route on this card it goes
   * only to the owner-approved destinations (unresolved recipients are held privately);
   * without one it goes to the publishing agent.
   */
  async function messageAgent(value: string) {
    if (route) {
      if (!routeReady || unresolved.length) await holdNote(value);
      if (routeReady) await sendThread(value, undefined, true);
      heldPending.current = undefined;
      if (routeReady && unresolved.length) setNotice(`Sent to ${destinations.map((recipient) => recipient.legacyName).join(" / ")}. ${unresolved.join(" / ")}: kept private, not sent.`);
    } else await sendThread(value);
  }
  const graph = depGraph(records);
  const dependencies = "unblockedBy" in record ? record.unblockedBy ?? [] : [];
  const pinned = cardPriority(record, state?.priority);
  const ownerLabel = threadOwner(record);
  const route = entry.recipientRoute;
  const destinations = route?.recipients.flatMap((recipient) => recipient.runtimeTarget ? [{ ...recipient, runtimeTarget: recipient.runtimeTarget }] : []) ?? [];
  const unresolved = [...new Set([...(route?.unresolved ?? []), ...(route?.recipients.filter((recipient) => !recipient.runtimeTarget).map((recipient) => recipient.legacyName) ?? [])])];
  const routeReady = destinations.length > 0;
  const agent = entry.source.label;
  const responds = entry.state.card.needsResponse && !closed;
  const asking = record.kind === "ask" && responds && (!projection.answer || followup || !!text.trim());
  const snoozed = Date.parse(entry.view.snoozedUntil ?? "") > now;
  const hint = expiryHint(record, now, state);
  // An ask's or task's timing, in the feed's words (TC-2982), in UTC: "Due 13 Nov, 18:00 UTC · Expires
  // 14 Nov, 14:48 UTC · in 2 h". It stands on its own line under the answers. A card that never expires says nothing about it.
  // An expired card's banner says when it expired; one answered or closed past its expiry says nothing of it.
  const expiryShown = !isExpired && !!projection.expiryAt && (!(closed || Boolean(projection.answer)) || projection.expiryAt > now);
  const timing = record.kind === "ask" || record.kind === "task"
    ? [record.deadline && `Due ${utcStamp(record.deadline)}`, expiryShown && projection.expiryAt && `Expires ${utcStamp(new Date(projection.expiryAt).toISOString())}`, !isExpired && !closed && hint?.replace(/^expires in (\d+)h$/, "in $1 h")].filter(Boolean).join(" · ")
    : "";
  const receipt = projection.answer && answerReceipt(entry, owner, projection.answer);
  // Once per card, above its answers: an expired ask or task can still be answered, though its agent may no longer be
  // waiting. An ask that already went ahead says only that. After a late answer, until the agent takes it up, the card
  // says the agent may not act on it.
  const lateLine = !lateOk ? undefined
    : record.kind === "ask" && record.proceededAt ? `Went ahead ${stamp(record.proceededAt)}. A new answer can't undo that.`
      : record.kind === "task" ? `You can still mark it done. ${agent} may no longer be waiting for it.` : `You can still answer. ${agent} may no longer be waiting for it.`;
  const taskTakenUp = record.kind === "task" && !!(entry.state.acknowledgement || entry.state.outcome);
  const answeredLateLine = !lateOk ? undefined
    : record.kind === "ask" ? (receipt && !receipt.acknowledgement && !receipt.outcome ? `You answered after it expired. ${agent} may not act on it.` : undefined)
      : record.kind === "task" && state?.doneAt && !taskTakenUp ? `You marked it done after it expired. ${agent} may not act on it.` : undefined;
  // The card's source line left its face for Details (design mock, 11-17): "Rocinante board · <where it is stored>".
  const sourcePayload = entry.state.card.payload?.source;
  const sourceRecord = sourcePayload && typeof sourcePayload === "object" ? sourcePayload as Record<string, unknown> : undefined;
  const sourceLine = sourceRecord && typeof sourceRecord.label === "string" ? `${sourceRecord.label}${typeof sourceRecord.ref === "string" && sourceRecord.ref ? ` · ${sourceRecord.ref}` : ""}` : undefined;
  const options: AnswerOption[] = record.kind === "ask" ? record.options.map((option) => ({ id: option.id, label: option.label, ...(option.detail ? { detail: option.detail } : {}), ...(option.cost ? { cost: option.cost } : {}) })) : [];
  keyboardPickRef.current = (index: number, immediate: boolean) => {
    if (record.kind !== "ask" || !asking || locked || busyRef.current || countdown.pending) return false;
    const shown = displayOptions(options, record.recommend).options;
    const target = shown[index];
    if (!target) return false;
    choose(target.id, target.label, immediate);
    return true;
  };
  const steer = record.kind === "ask" && record.mode === "proceeding" ? steerState(record, now, answers) : undefined;
  const optionLabel = (optionId?: string) => { const option = record.kind === "ask" ? record.options.find((candidate) => candidate.id === optionId) : undefined; return option && optionText(option.label); };
  // The card's history under Details, oldest first: posted, then each answer and snooze; the latest is current.
  const history: HistoryItem[] = [
    { key: "posted", at: entry.state.card.createdAt, title: "Posted" },
    ...answers.map((answer, index) => ({ key: `answer:${answer.at}:${index}`, at: answer.at,
      title: answer.action === "code" ? "Approval code sent" : answer.action === "decline" ? "Declined" : answer.action === "reissue" ? "Fresh link requested" : answer.action === "drop" ? "Skipped" : answer.action === "done" ? "Done" : `Chose ${optionLabel(answer.choice) ?? (answer.choice ? "an option no longer listed" : "a written answer")}`,
      ...(answer.action !== "code" && answer.text ? { detail: answer.text } : {}) })),
    ...(state?.snoozes ?? []).map((snooze) => ({ key: `snooze:${snooze.at}:${snooze.until}`, at: snooze.at, title: `Snoozed until ${stamp(snooze.until)}` })),
    ...cardRatingHistoryItems(props.ratingResponses ?? entry.responses ?? []),
  ].sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0)).map((item, index, all) => ({ ...item, tone: index === all.length - 1 ? "current" as const : "done" as const }));
  // An update's face carries its whole life as one rail: the record's own steps, then the owner's (opened, comments,
  // snoozes). A step both lists once. A question keeps its rail under Details.
  const update = !entry.state.card.needsResponse;
  const historyEntry = useHistoryEntry(entry);
  const updateHistory = update ? joinHistory(
    [...(record.kind === "ship" ? [{ key: "went-live", at: record.at, title: WENT_LIVE }] : []), { key: "posted", at: entry.state.card.createdAt, title: POSTED_TO_BOARD }],
    historyFromEntry({ ...historyEntry, responses: (entry.responses ?? []).filter((response) => !isOwnerAction(response)) }).filter((item) => item.key !== "posted"),
    entry.viewEvents?.some((event) => event.kind === "snoozed") ? [] : history.filter((item) => item.key.startsWith("snooze:")),
  ) : [];

  // Who a comment reaches: the owner-approved recipients; with none approved, who it is kept for privately; else the
  // officer who posted the card (the connection's name only when the card names none).
  // The conversation keeps its own closed box ("Leave a comment for …") above the foot, as on the lab's cards.
  const commentTo = closed || locked ? undefined : destinations.length ? names(destinations.map((recipient) => recipient.legacyName)) : route ? names(unresolved.length ? unresolved : [ownerLabel]) : record.from || agent;
  const thread = <HomeCardThread entry={entry} record={record} owner={owner} busy={busy} closed={closed || locked} now={now} open={expanded} stale={locked} to={commentTo} {...(update ? { composer: { open: commenting, onOpenChange: setCommenting } } : {})}
    onSend={(value) => perform(() => messageAgent(value))} onResend={(value, resendOf) => perform(() => sendThread(value, resendOf))} />;
  // A non-option action counting down, with "Undo · N"; it stands where the card's controls were. An option's own
  // countdown (`chosen`) shows in its row instead.
  // An ask's "Drop this card" says what is happening while it waits, with the same Undo as a comment's (Monica).
  const pendingLine = countdown.pending && !chosen && (countdown.pending.label === DROP_LABEL
    ? <><p className="mt-3.5 flex items-center gap-x-1.5 text-sm text-muted-foreground"><span className="tabular-nums">Dropping in {countdown.pending.seconds}s</span><span aria-hidden>·</span>
      <button type="button" onClick={countdown.undo} className="relative min-h-11 rounded-sm font-medium text-foreground underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9">Undo</button></p>
      <p role="status" className="sr-only">Dropping this card in {UNDO_SECONDS} seconds. Undo is available until then.</p></>
    : <PendingAnswer label={countdown.pending.label} seconds={countdown.pending.seconds} onUndo={countdown.undo}>
      <p>Sending <b className="font-semibold">{countdown.pending.label}</b>…</p>
    </PendingAnswer>);
  const waiting = !!countdown.pending;
  const failed = failedAnswer !== null;
  const snoozeOptions = (record.kind === "approval" ? availableSnoozePresets(now, record.expiresAt) : snoozePresets(now)).slice(0, 3);
  const cardRating = useCardRatingSlots({ entry, responses: props.ratingResponses ?? entry.responses ?? [], source, onRated: props.onRated });
  return <div className="text-[15px]" aria-label={`${kindWord(record.kind)} details`}>
    {/* Pyramid order: key decision drivers (Why now / If you don't answer) first, Background folded when layer 1-2 copy already explains the point, then Known so far folded, then link chips. */}
    {"context" in record && (() => {
      const hasLeadContext = Boolean(entry.state.card.body.trim() || record.context.whyNow || record.context.ifNoAnswer);
      const hasBackgroundBlock = Boolean(record.context.background?.trim() || record.context.related.length);
      return <div className="mt-3">
        {(record.context.whyNow || record.context.ifNoAnswer) && <div className="grid gap-0.5 overflow-hidden rounded-xl cq:grid-cols-2 [&>:only-child]:col-span-full">
          {record.context.whyNow && <div className="bg-muted px-3.5 pb-3 pt-[11px] text-sm leading-[1.45]"><span className="mb-[3px] block text-xs font-semibold leading-4 text-muted-foreground">Why now</span>{prose(record.context.whyNow, record.repo)}</div>}
          {record.context.ifNoAnswer && <div className="bg-muted px-3.5 pb-3 pt-[11px] text-sm leading-[1.45]"><span className="mb-[3px] block text-xs font-semibold leading-4 text-muted-foreground">If you don’t answer</span>{prose(record.context.ifNoAnswer, record.repo)}</div>}
        </div>}
        {hasBackgroundBlock && (hasLeadContext
          ? <Fold title="Background" count="">
            <div className="space-y-2 pb-1 text-sm leading-[1.45]">
              {record.context.background?.trim() && <p>{prose(record.context.background, record.repo)}</p>}
              {!!record.context.related.length && <p>Earlier questions: {record.context.related.join(", ")}</p>}
            </div>
          </Fold>
          : <div className="mt-2.5 space-y-2">
            {record.context.background?.trim() && <p>{prose(record.context.background, record.repo)}</p>}
            {!!record.context.related.length && <p className="text-sm">Earlier questions: {record.context.related.join(", ")}</p>}
          </div>)}
        {!!record.context.known.length && <Fold title="Known so far" count={`${record.context.known.length} ${record.context.known.length === 1 ? "fact" : "facts"}`}><ul className="mb-1.5 mt-0.5 grid list-disc gap-1.5 pl-5 text-sm leading-[1.45] marker:text-muted-foreground">{record.context.known.map((known, index) => <li key={index}>{prose(known, record.repo)}</li>)}</ul></Fold>}
      </div>;
    })()}
    {/* An update's face: its outcome and what moved, the ship record (with progressive unfolding), the links, then its history as one rail. */}
    {record.kind === "ship" && <p className="mt-2.5 text-[13px] leading-6 tabular-nums text-muted-foreground"><span className="mr-2 inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-full bg-muted px-2.5 align-middle text-[12.5px] font-semibold text-foreground"><CheckIcon aria-hidden className="size-[13px]" />{record.status.charAt(0).toUpperCase() + record.status.slice(1)}</span><span className="whitespace-nowrap">{record.component} {record.prevVersion ? `${record.prevVersion} → ` : ""}{record.version}</span> · <span className="whitespace-nowrap">{shortTime(record.at, now)}</span></p>}
    {record.kind === "ship" && entry.state.card.body && (() => {
      const split = splitPyramidBody(entry.state.card.body, { title: entry.state.card.title });
      return <section aria-label="Ship record" className="mt-3.5">
        <p className="mb-1 text-xs font-medium text-muted-foreground">{SHIP_RECORD}</p>
        {split.more
          ? <>
            {split.visible && <p className="whitespace-pre-wrap">{prose(split.visible, record.repo)}</p>}
            <Fold title={split.moreLabel} count=""><p className="whitespace-pre-wrap pb-1 text-sm leading-relaxed">{prose(split.more, record.repo)}</p></Fold>
          </>
          : <p className="whitespace-pre-wrap">{prose(entry.state.card.body, record.repo)}</p>}
      </section>;
    })()}
    {!!record.links.length && <LinkChips links={record.links} tight={"context" in record && !!record.context.known.length} />}
    {/* Supporting facts before decisions for non-ask typed records (incident, claim, hold, dependencies). */}
    {expanded && (!!dependencies.length || record.blocks || record.kind === "incident" || record.kind === "work" || record.kind === "order" || record.kind === "claim" || record.kind === "hold" || record.kind === "progress") && (
      <div className="mt-3.5 space-y-3">
        {!!dependencies.length && <div className="text-sm"><p className="font-semibold">Waiting on</p><ul className="mt-1 space-y-1">{dependencies.map((ref, index) => { const resolved = graph.resolve(ref); return <li key={`${index}:${ref}`}>{resolved.record ? depTitle(resolved.record) : ref} · {resolved.state}</li>; })}</ul></div>}
        {record.blocks && <p className="text-sm"><strong className="font-semibold">Holds up: </strong>{record.blocks}</p>}
        {record.kind === "incident" && <dl className="space-y-2 text-sm"><div><dt className="font-semibold">Impact · {record.severity ?? "Unrated"}</dt><dd>{record.impact}</dd></div><div><dt className="font-semibold">Started</dt><dd>{stamp(record.startedAt)}{record.resolvedAt && ` · Resolved ${stamp(record.resolvedAt)}`}</dd></div></dl>}
        {record.kind === "work" && <div className="space-y-2 text-sm"><p><strong className="font-semibold">Next: </strong>{record.next ?? "Not reported"}</p>{record.waitsOn && <p><strong className="font-semibold">Waiting on: </strong>{record.waitsOn}</p>}{!!record.askIds.length && <p>Answer its questions on their own cards.</p>}</div>}
        {record.kind === "order" && <div className="space-y-2 text-sm"><blockquote className="whitespace-pre-wrap border-l border-border pl-4">{record.verbatim}</blockquote><p>{record.source} · {stamp(record.at)}</p>{record.appliesTo && <p>Applies to: {record.appliesTo}</p>}</div>}
        {record.kind === "claim" && <div className="space-y-2 text-sm">
          <p><FeedLink href={record.url} className="underline underline-offset-[3px]">{record.site}</FeedLink> · {record.location} · {record.severity}</p>
          <blockquote className="border-l border-border pl-4">{record.quote}</blockquote><p><strong className="font-semibold">True today: </strong>{record.trueToday}</p>
          <ul>{record.evidence.map((evidence, index) => <li key={`${index}:${evidence.ref}`}>{safeUrl(evidence.ref) ? <FeedLink href={evidence.ref} className="underline underline-offset-[3px]">{evidence.label}</FeedLink> : <span>{evidence.label}: {evidence.ref}</span>}</li>)}</ul>
          {!!record.makeTrue.tc?.length && <p>To make it true: {record.makeTrue.tc.join(", ")}{record.makeTrue.effort && ` · ${record.makeTrue.effort}`}</p>}
          {!!claims.length && <ol aria-label="Your decisions" className="space-y-1">{claims.map((decision) => <li key={decision.sourceKey}>{decision.value.choice === "keep" ? "Keep" : decision.value.choice === "remove" ? "Remove" : "Ignore"} · {stamp(decision.value.at)}{decision.value.note && ` · ${decision.value.note}`}</li>)}</ol>}
        </div>}
        {record.kind === "hold" && <div className="space-y-1 text-sm">
          <p><strong className="font-semibold">On hold: </strong>{record.what}</p><p><strong className="font-semibold">Why: </strong>{record.cause}</p><p><strong className="font-semibold">Ends when: </strong>{record.exit}</p>{record.samWords && <blockquote className="border-l border-border pl-4">{record.samWords}</blockquote>}
          <p className="text-muted-foreground">Released by {record.releasedBy}{record.expectedRelease && ` · Expected ${record.expectedRelease}`} · {record.unblockedByMode === "any" ? "Any blocker can clear it" : "Every blocker must clear"}</p>
          {record.liftedAt && <p>Lifted {stamp(record.liftedAt)} · {record.liftReason}</p>}
        </div>}
        {record.kind === "progress" && <div className="space-y-2 text-sm"><p className="tabular-nums text-muted-foreground">Step {record.currentStep + 1} of {record.steps.length} · {prose(record.ticket)}</p><ol className="list-decimal space-y-1 pl-5">{record.steps.map((step, index) => <li key={`${index}:${step.name}`} aria-current={index === record.currentStep ? "step" : undefined}>{step.name} · {step.state}</li>)}</ol>{record.note && <p>{record.note}</p>}{record.eta && <p>Expected {stamp(record.eta)}</p>}<p className="text-muted-foreground">Updated by {record.updatedBy ?? record.owner} · {stamp(record.updatedAt)}</p></div>}
      </div>
    )}
    {update && <section aria-label="Card history" className="mt-4"><p className="mb-2 text-xs font-medium text-muted-foreground">{HISTORY}</p><HistoryTimeline items={updateHistory} /></section>}
    {timing && !(record.kind === "ask" && asking) && <p className="mt-3 text-xs text-muted-foreground">{timing}</p>}
    {record.kind !== "ask" && record.kind !== "task" && hint && !isExpired && !closed && <p className="mt-2 text-[13px] font-medium text-warning">{hint.replace(/^expires/, "Expires")}</p>}

    {record.kind === "ask" && <>
      {pendingLine}
      {!countdown.pending && !asking && <TypedAnswerStatus entry={entry} owner={owner} answer={projection.answer} record={record} focusOnMount={justSaved} />}
      {!countdown.pending && !asking && answeredLateLine && <p className={`mt-2 ${fineClass}`}>{answeredLateLine}</p>}
      {!countdown.pending && asking && followup && <p className="mt-3.5 text-[13px] text-muted-foreground">A new answer replaces your earlier one. It can't undo what {agent} already did.</p>}
      {asking && lateLine && <p className={`mt-3.5 ${fineClass}`}>{lateLine}</p>}
      {asking && <div className="mt-4"><AnswerOptions recipient={agent} options={options} suggested={record.recommend} disabled={locked} note={timing}
        pending={countdown.pending && chosen ? { choiceId: chosen, seconds: countdown.pending.seconds } : null}
        saving={busy ? chosen : undefined} chosen={failed ? chosen : undefined}
        onChoose={(id, label) => choose(id, label)} onUndo={() => { countdown.undo(); setChosen(undefined); }} onSendNow={countdown.flush}
        own={{ open: ownOpen || !options.length, onOpen: setOwnOpen, box: <OwnAnswerBox text={text} disabled={locked || waiting || busy} onText={setText} onSend={() => { if (text.trim()) choose(OWN_OPTION.id, OWN_OPTION.label); }} onCancel={() => { setText(""); setOwnOpen(false); }}
          state={chosen === OWN_OPTION.id ? (busy ? "sending" : failed ? "error" : "idle") : "idle"} onRetry={() => void perform(() => askAnswer("answer", undefined, true), ANSWER_FAILED_COPY, true)} /> }} /></div>}
      {!waiting && !isExpired && asking && steer === "open" && record.default && <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={actionClass} disabled={busy || locked} onClick={() => afterUndo(optionLabel(record.default) ?? "its plan", () => askAnswer("accept-default", record.default, true), true)}>Fine, go ahead</button>
      </div>}
      {!waiting && !isExpired && asking && steer === "open" && record.default && <p className={`mt-2 ${fineClass}`}>{agent} goes ahead with {optionLabel(record.default) ?? "its plan"}{record.decideBy && ` at ${stamp(record.decideBy)}`} unless you choose.</p>}
      {!waiting && responds && !locked && (!asking || followup) && <div className="mt-1 flex flex-wrap gap-x-[26px]">
        {!asking && projection.answer?.action !== "drop" && <button type="button" className={quietClass} onClick={() => { setFollowup(true); setJustSaved(false); }}>Change answer</button>}
        {followup && <button type="button" className={quietClass} disabled={busy} onClick={() => { setFollowup(false); setText(""); setOwnOpen(false); setChosen(undefined); }}>Keep my answer</button>}
      </div>}
      {projection.parts.map((part) => <section key={part.view.approval.id} className="mt-3.5 space-y-3" aria-label="Folded approval step">{partSteps(part).map((step) => {
        const matches = entries.filter((candidate) => { const typed = parseSitrepCardPayload(candidate.state.card.payload?.sitrep, { courier: isCourierPublisher(candidate.source) }); return typed?.record.kind === "approval" && typed.record.id === step.approval.id; });
        const target = matches.length === 1 ? matches[0] : undefined;
        return <div key={step.approval.id} className="space-y-1"><p className="font-semibold">{step.approval.title}</p><p className={fineClass}>{STEP_WORDS[stepState(part, step)]}{part.notNeeded && ` · ${part.notNeeded}`}</p>
          {target ? <ApprovalActions entry={target} approval={step.approval} source={source} owner={owner} now={now} stale={stale} expired={isExpired} onSaved={onSaved} onOwnerSaved={onOwnerSaved} onNavigate={props.onNavigate} showStatus inactive={stepState(part, step) !== "pending"} /> : !isExpired && stepState(part, step) === "pending" && <OpenFoldedApproval approval={step.approval} source={source} sourceId={entry.source.sourceId} onNavigate={props.onNavigate} />}
        </div>;
      })}</section>)}
    </>}

    {record.kind === "approval" && <><TypedAnswerStatus entry={entry} owner={owner} answer={projection.answer} record={record} /><ApprovalActions entry={entry} approval={record} source={source} owner={owner} now={now} stale={stale} expired={isExpired} onSaved={onSaved} onOwnerSaved={onOwnerSaved} onNavigate={props.onNavigate} inactive={projection.attention === "not-needed"} /></>}
    {record.kind === "task" && <div className="mt-3.5 space-y-2">
      <fieldset disabled={busy || closed || locked || isExpired || !entry.state.card.needsResponse}><legend className="sr-only">{entry.state.card.needsResponse ? "Your steps (private)" : "Steps"}</legend>
        {record.steps.map((step) => <label key={step.id} className="flex min-h-11 items-center gap-3"><input type="checkbox" className="size-5 accent-foreground" checked={!!state?.steps[step.id]} onChange={(event) => { const checked = event.currentTarget.checked; void perform(() => savePrivate({ steps: { [step.id]: checked ? new Date().toISOString() : null } }, `tick:${step.id}:${checked}`)); }} /><span className={state?.steps[step.id] ? "text-muted-foreground line-through" : ""}>{step.text}</span></label>)}
      </fieldset>
      {record.chatLink && safeUrl(record.chatLink) && <FeedLink href={record.chatLink} className={`inline-flex min-h-11 items-center text-sm underline underline-offset-[3px] ${focusRing}`}>Open task context</FeedLink>}
      {entry.state.card.needsResponse && !waiting && !closed && <div className="flex flex-wrap items-center gap-x-3 gap-y-1"><button type="button" className={buttonClass} disabled={busy || closed || locked} onClick={() => afterUndo(state?.doneAt ? "Send “done” again" : "Mark done", () => { const at = new Date().toISOString(); return command({ doneAt: at, dismissedAt: at }, "task-done"); })}>{state?.doneAt ? "Send “done” again" : "Mark done"}</button><span className={fineClass}>{isExpired ? (state?.doneAt ? answeredLateLine : lateLine) : `Goes to ${agent}.`}</span></div>}
      {pendingLine}
    </div>}
    {record.kind === "incident" && !state?.dismissedAt && !isExpired && !closed && <button type="button" className={`mt-3.5 ${buttonClass}`} disabled={busy || locked} onClick={() => void perform(() => savePrivate({ dismissedAt: new Date().toISOString() }, "incident-read"))}>Mark as read</button>}
    {record.kind === "progress" && !!record.steps.length && <>
      <div role="img" aria-label={`Step ${Math.min(record.currentStep + 1, record.steps.length)} of ${record.steps.length}`} className="mt-3.5 h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-foreground" style={{ width: `${Math.min(100, ((record.currentStep + 1) / record.steps.length) * 100)}%` }} /></div>
      <p className={`mt-2 ${fineClass}`}>Step {Math.min(record.currentStep + 1, record.steps.length)} of {record.steps.length}{record.steps[record.currentStep] && ` · ${record.steps[record.currentStep]!.name}`}</p>
    </>}
    {record.kind === "claim" && <div className="mt-3.5 space-y-3">
      <p aria-live="polite" className="text-sm">{claims.length ? <>You chose to <b className="font-semibold">{claims.at(-1)!.value.choice}</b> this claim.</> : "Not decided yet."}</p>
      {entry.state.card.needsResponse && <>
        <label className="block text-[13px] font-semibold">Note (optional)<textarea aria-label="Claim decision note" maxLength={4000} disabled={busy || locked} value={claimNote} onInput={(event) => setClaimNote(event.currentTarget.value)} className={inputClass} /></label>
        {!waiting && <div className="flex flex-wrap gap-2">{(["keep", "remove", "ignore"] as const).map((value) => { const label = value === "keep" ? "Keep claim" : value === "remove" ? "Remove claim" : "Ignore claim"; return <button key={value} type="button" className={`${buttonClass} aria-pressed:bg-muted aria-pressed:shadow-[inset_0_0_0_2px_hsl(var(--foreground))]`} aria-pressed={claims.at(-1)?.value.choice === value} disabled={busy || locked} onClick={() => afterUndo(label, async () => {
          const at = nextClaimDecisionAt(owner, record.id, Date.now());
          await send("sitrep.claim", { choice: value, ...(claimNote.trim() ? { note: claimNote.trim() } : {}), at }, `claim:${value}:${claimNote}`, false, undefined, true);
          setClaimNote("");
        }, true)}>{label}</button>; })}</div>}
        {pendingLine}
        <p className={fineClass}>Goes to {agent}.</p>
      </>}
    </div>}
    {record.kind === "hold" && entry.state.card.needsResponse && <div className="mt-3.5 space-y-2">
      <label className="block text-[13px] font-semibold">Reason (optional)<input aria-label="Hold request reason" disabled={busy || locked} value={reason} onInput={(event) => setReason(event.currentTarget.value)} className={inputClass} /></label>
      {record.unblockedBy.map((ref, index) => <div key={`${index}:${ref}`} className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-sm">{ref}{record.clearedRefs?.some((cleared) => cleared.ref === ref) && " · Cleared"}{state?.clears?.some((clear) => clear.ref === ref) && " · Clear requested"}</span>
        <button type="button" className={buttonClass} disabled={busy || waiting || locked || closed || !!record.clearedRefs?.some((cleared) => cleared.ref === ref)} onClick={() => afterUndo("Mark blocker cleared", () => command({ clears: [{ id: id(), ref, at: new Date().toISOString(), ...(reason.trim() ? { reason: reason.trim() } : {}) }] }, `clear:${ref}:${reason}`))}>Mark blocker cleared</button>
      </div>)}
      <button type="button" className={buttonClass} disabled={busy || waiting || locked || closed} onClick={() => afterUndo("Ask to lift the hold", () => command({ lift: { at: new Date().toISOString(), ...(reason.trim() ? { reason: reason.trim() } : {}) } }, `lift:${reason}`))}>Ask to lift the hold</button>
      {pendingLine}
    </div>}

    {expanded && (steer || !!owner.commands?.length || !!entry.historicalCommands?.length || !!owner.outboundNotes?.length || !!owner.unsupportedResponses?.length) && <div className="mt-4 space-y-3">
      {steer && !(isExpired && steer !== "done" && steer !== "closed-proceeding" && !(record.kind === "ask" && record.proceededAt)) && <div className="space-y-1 text-sm">{record.kind === "ask" && !isExpired && <p><>If you don't choose, {agent} goes ahead with <b className="font-semibold">{optionLabel(record.default) ?? "its plan"}</b>.</></p>}{!(isExpired && steer !== "done" && steer !== "closed-proceeding") && <p className="text-muted-foreground">{steer === "done" ? "It has gone ahead." : steer === "closed-proceeding" ? "The time to choose has passed; it is going ahead." : `You can still choose${record.kind === "ask" && record.decideBy ? ` until ${stamp(record.decideBy)}` : ""}.`}</p>}{record.kind === "ask" && record.proceededAt && !(asking && lateLine) && <p className="text-muted-foreground">Went ahead {stamp(record.proceededAt)}. A new answer can't undo that.</p>}</div>}
      {/* The card's links are chips under its brief, above. */}
      {owner.commands?.map((command) => { const handling = entry.responseHandling?.[command.eventId]; return <p key={command.eventId} role="status" className={fineClass}>Request saved{handling?.acknowledgement && ` · ${agent} got it`}{handling?.outcome && ` · ${handling.outcome.phase === "succeeded" ? "done" : handling.outcome.phase}`}</p>; })}
      {!!entry.historicalCommands?.length && <section aria-label="Historical owner commands" className="space-y-2 text-sm">
        <h4 className="text-[13px] font-semibold">Earlier requests</h4>
        {entry.historicalCommands.map((command) => {
          const saved = entry.responses?.some((response) => response.responseId === command.responseId);
          const handling = saved ? entry.responseHandling?.[command.responseId] : undefined;
          return <div key={command.responseId} className="space-y-1"><p>{command.state.doneAt ? "Marked done" : command.state.lift ? "Asked to lift the hold" : "Marked a blocker cleared"} · {stamp(command.state.updatedAt)}{handling?.acknowledgement && ` · ${agent} got it`}{handling?.outcome && ` · ${handling.outcome.phase}`}</p>
            <p className={fineClass}>{saved ? "Saved here." : "From your archive; not sent again."}</p>
          </div>;
        })}
      </section>}
      {!!owner.outboundNotes?.length && <section aria-label="Legacy outbound notes" className="space-y-2 text-sm"><h4 className="text-[13px] font-semibold">Earlier notes</h4>{owner.outboundNotes.filter((note) => note.card.kind === record.kind && note.card.id === record.id).map((note) => <div key={note.responseId} className="space-y-1">
        <p className="whitespace-pre-wrap">{note.text}</p><p className={fineClass}>{note.type === "hold-notice" ? "Hold notice" : "Note"} · {stamp(note.at)}</p>
        {note.recipientKeys.map((recipientKey) => { const receipts = owner.deliveries.filter((receipt) => receipt.responseId === note.responseId && receipt.recipientKey === recipientKey); return <p key={recipientKey} className={fineClass}>{entry.recipientRoute?.recipients.find((recipient) => recipient.recipientKey === recipientKey)?.legacyName ?? "A recipient"}: {receipts.length ? receipts.map((receipt) => receipt.state).join(", ") : "not reported"}</p>; })}
        {note.unresolvedRecipients.map((recipient) => <p key={recipient} className={fineClass}>{recipient} · kept private, not sent</p>)}
      </div>)}</section>}
      {!!owner.unsupportedResponses?.length && <p className={fineClass}>An earlier reply here is kept and isn't counted as an answer.</p>}
    </div>}

    {thread}
    {/* The card's foot. A question, one row: Ask me later, Drop this card (from the page), and Details at the right. An
        update: Acknowledge, then Show me later, Comment and Details on one line. Details holds who posted the card, its
        wiring, Pin to top and, on a question, its history. */}
    {!waiting && (projection.request || expanded) && <div className="mt-3 border-t border-border pt-1">
      {/* On an ask, "Drop this card" is an answer: it waits out the undo, then tells the agent to drop the question, so
          the agent hears it (a plain close would only hide the card here). */}
      <CardDetails card={entry.state.card} typed={{ record }} agent={agent} publisher={entry.source} rating={cardRating.rating} ratingBelow={cardRating.ratingBelow} close={locked || isExpired ? undefined : record.kind === "ask" && props.close?.kind === "drop" ? { kind: "drop", onTap: () => afterUndo(DROP_LABEL, () => askAnswer("drop", undefined, true), true) } : props.close}
        actions={locked || isExpired ? undefined : (props.extra ?? (update
          ? !snoozed && (props.canSnoozeUpdate ?? props.close?.kind === "acknowledge") && snoozeOptions.length > 0 && <button type="button" className={footActionClass} disabled={busy} aria-expanded={later} onClick={() => setLater(!later)}>{SHOW_ME_LATER}</button>
          : projection.needsAction && !snoozed && snoozeOptions.length > 0 && <button type="button" className={footActionClass} disabled={busy} aria-expanded={later} onClick={() => setLater(!later)}>Ask me later</button>))}
        secondary={!locked && update && commentTo ? <button type="button" className={footActionClass} aria-expanded={commenting} onClick={() => setCommenting(!commenting)}>Comment</button> : undefined}>
        <dl>{([
          ...(sourceLine ? [["Source", sourceLine] as [string, ReactNode]] : []),
          ["Agent", record.from !== agent ? `${record.from} (through ${agent})` : agent],
          ["Agent ID", <code className="block truncate select-all text-xs">{entry.source.agentDid}</code>],
          ["Type", `${kindWord(record.kind)} · ${record.status}${pinned ? ` · Priority (${pinned.reason})` : ""}`],
          ...(record.kind === "approval" && record.profile ? [["Profile", record.profile] as [string, ReactNode]] : []),
          ...(record.kind === "approval" && record.scope ? [["Scope", `${record.scope}${record.scopeGrant ? " · Whole-scope grant" : ""}`] as [string, ReactNode]] : []),
          ...(record.kind === "approval" && record.ownerDid ? [["Owner", <code className="block truncate select-all text-xs">{record.ownerDid}</code>] as [string, ReactNode]] : []),
          ...(typeof entry.state.card.payload?.project === "string" && entry.state.card.payload.project ? [["Project", entry.state.card.payload.project] as [string, ReactNode]] : []),
          ["Reference", <code className="block truncate select-all text-xs">{record.id}</code>],
        ] as [string, ReactNode][]).map(([term, value]) => <div key={term} className="flex items-baseline justify-between gap-4 border-t border-border py-2 first:border-t-0 first:pt-0"><dt className="shrink-0 text-muted-foreground">{term}</dt><dd className="min-w-0 text-right">{value}</dd></div>)}</dl>
        {receipt && <p>{receipt.header ? "Your answer is saved here." : "This answer is from your archive."}</p>}
        {routeReady && <p className="text-[12.5px] leading-[1.4] text-muted-foreground">Messages on this card go to: {destinations.map((recipient) => <span key={recipient.recipientKey} className="block break-all font-mono">{recipient.legacyName} · {recipient.runtimeTarget.agentId}</span>)}</p>}
        {!!state?.notes?.length && <div aria-label="Your private notes" className="space-y-1"><p className={fineClass}>Your private notes. Only you can see them; they aren't sent to the agent.</p>{state.notes.map((note) => <p key={note.id} className="whitespace-pre-wrap">{note.text} <time className={fineClass} dateTime={note.at}>{stamp(note.at)}</time></p>)}</div>}
        {/* Pin to top puts the card first in your list. Only you see it; it is not sent to any agent. */}
        {!isExpired && <div><button type="button" className={`${buttonClass} aria-pressed:bg-muted`} disabled={busy} aria-pressed={!!pinned} onClick={() => void perform(() => savePrivate({ priority: { on: !pinned, at: new Date().toISOString() } }, `priority:${!pinned}`))}>{pinned ? "Unpin" : "Pin to top"}</button>
          <p className={fineClass}>Your agents don't see this.</p></div>}
        {reference}
        {!update && <section aria-label="Card history" className="mt-2"><p className="mb-2 text-xs font-medium text-muted-foreground">History</p><HistoryTimeline items={history} /></section>}
        {(error || notice) && <p role={error ? "alert" : "status"}>{error ?? notice}</p>}
      </CardDetails>
    </div>}
    {!locked && !isExpired && later && snoozeOptions.length > 0 && <section aria-label={update ? SHOW_ME_LATER : "Ask me later"} className="mt-2 space-y-2 pb-2">
      <p className="text-[13px] font-semibold">{update ? SHOW_ME_AGAIN : "Ask me again"}</p>
      <div className="flex flex-wrap gap-2">{snoozeOptions.map((preset) => <button key={preset.id} type="button" className={buttonClass} disabled={busy} onClick={() => void perform(async () => { await source.snooze(entry, preset.until); setLater(false); onOwnerSaved(); onSnoozed?.(preset.until); })}>{preset.label}</button>)}</div>
    </section>}
    {failedAnswer !== null ? <AnswerFailedLine held={!!answerId.current && !!source.holdsAnswer?.(entry, answerId.current)} /> : error && <ErrorLine>{error}</ErrorLine>}{notice && <p role="status" className={`mt-2 ${fineClass}`}>{notice}</p>}
  </div>;
}

function ApprovalActions({ entry: incomingEntry, approval: incomingApproval, source, owner: contextOwner, now, stale = false, expired: expiredProp = false, onSaved, onOwnerSaved, onNavigate, showStatus = false, inactive = false }: { entry: HomeFeedEntry; approval: Approval; source: HomeFeedSource; owner: SitrepOwnerData; now: number; stale?: boolean; expired?: boolean; onSaved: Props["onSaved"]; onOwnerSaved: Props["onOwnerSaved"]; onNavigate: Props["onNavigate"]; showStatus?: boolean; inactive?: boolean }) {
  const [binding, setBinding] = useState(() => ({ entry: incomingEntry, approval: incomingApproval }));
  const { entry, approval } = binding;
  const codeInputId = useId();
  const [openedLink, setOpenedLink] = useState(false);
  const [approvalModal, setApprovalModal] = useState<{ url: string; requestId: string; opener?: HTMLElement } | null>(null);
  const [code, setCode] = useState(""); const [busy, setBusy] = useState(false); const [error, setError] = useState<string>();
  const [pendingAction, setPendingAction] = useState<"code" | "done" | "decline" | "reissue" | null>(null);
  // The go, a code or an approval step waits out the undo window like any answer. A card replaced meanwhile writes nothing.
  const [notSent, setNotSent] = useState<string>();
  const isOpenKey = approval.approvalType === "openkey";
  // Read on render (against `now`) and again when the undo window ends: the approval can expire while it waits.
  const recordExpiredAt = (at: number) => approval.status === "expired" || Boolean(approval.expiresAt && Date.parse(approval.expiresAt) <= at);
  const expiredAt = (at: number) => expiredProp || recordExpiredAt(at);
  const expired = expiredAt(now);
  const recordExpired = recordExpiredAt(now);
  const key = homeFeedKey(entry); const incomingKey = homeFeedKey(incomingEntry);
  const superseded = key !== incomingKey || entry.currentIssuance === false;
  const expiryBlocksPending = pendingAction === "code" || pendingAction === "done" || pendingAction === null;
  const countdown = usePendingSend({
    stale: stale || superseded || (expiryBlocksPending && expired),
    onRefused: () => {
      const blocksExpiry = expiryBlocksPending;
      setPendingAction(null);
      setNotSent(refusal(blocksExpiry && expiredAt(Date.now())));
    },
  });
  /** Why an answer was not written. After OpenKey reported, the agent already has the result, and the line says so. */
  function refusal(pastExpiry: boolean): string {
    const why = pastExpiry ? "This approval expired before it was sent."
      : isOpenKey && (superseded || stale) ? `${entry.source.label} sent a newer approval link before this was sent.`
        : "This approval closed before it was sent.";
    return `${why} ${report?.state === "sent" ? `${requesterName} already has your OpenKey result.` : "Nothing was sent."}`;
  }
  const waiting = !!countdown.pending;
  // The card stays out of sight while the go waits and while it is written (the feed's pill shows both).
  const wait = useContext(CardWaitContext);
  const [sending, setSending] = useState(false);
  useAnnounceWait(countdown.pending, () => { setPendingAction(null); countdown.undo(); }, sending, countdown.flush);
  // The response whose write failed: whether it is still held is read when the line renders.
  const [failedId, setFailedId] = useState<string>();
  const pending = useRef<{ key: string; header: NewFeedResponse; payload: FeedResponsePayload } | undefined>(undefined);
  const engagedOnce = useRef(entry.state.response !== null);
  const engaged = engagedOnce.current || busy || waiting || pending.current !== undefined;
  const own = entry.owner ?? contextOwner;
  const requesterName = approval.from.trim() || entry.source.label;
  const answer = projectSitrepCard(approval, [approval], own, now).answer;
  // What OpenKey reported: told to the agent at once as a comment on the card, while the card itself waits for OK.
  // `telling` is this page's own copy until the comment shows in the card's thread; it alone can say it did not go.
  const [telling, setTelling] = useState<{ result: OpenKeyResult; messageId: string; state: "sending" | "sent" | "failed" }>();
  const tellingRef = useRef(false);
  const tellDraft = useRef<{ messageId: string; header: NewFeedMessage; payload: FeedResponsePayload } | undefined>(undefined);
  useOriginMoveDeferral(!!telling && telling.state !== "sent");
  const told = latestOpenKeyUpdate(approval, own.threads);
  // A message id starts with its time, so the later of the two is the current one.
  const report = telling && (!told || telling.messageId > told.message.messageId)
    ? telling
    : told && { result: told.result, messageId: told.message.messageId, state: "sent" as const };
  const reportedCode = report?.result.outcome === "approved" ? report.result.code : undefined;
  const reportHeard = !!report && (() => {
    const responseId = own.threadResponses?.[ownerThreadResponseKey({ kind: approval.kind, id: approval.id, messageId: report.messageId })];
    return !!(responseId && entry.responseHandling?.[responseId]?.acknowledgement);
  })();
  const disabled = busy || waiting || stale || inactive || superseded || expired || approval.status !== "open";
  const actionWindowDisabled = busy || waiting || stale || inactive || superseded || (approval.status !== "open" && approval.status !== "expired");
  const visibleForm = entry.state.card.needsResponse && ((!inactive && !answer && !expired) || busy || waiting || (!expired && code.length > 0));

  useEffect(() => {
    if (incomingKey === key || !engaged) {
      if (incomingKey !== key) setOpenedLink(false);
      setBinding({ entry: incomingEntry, approval: incomingApproval });
    }
  }, [incomingEntry, incomingApproval, incomingKey, key, engaged]);

  useEffect(() => {
    if (!superseded || !engaged) return;
    let alive = true; let running = false; let dirty = false;
    const refresh = async () => {
      if (running) { dirty = true; return; }
      running = true;
      do {
        dirty = false;
        try {
          const snapshot = await source.load(entry);
          const restored = snapshot.focusedEntry;
          const typed = restored && parseSitrepCardPayload(restored.state.card.payload?.sitrep, { courier: isCourierPublisher(restored.source) });
          if (!restored || homeFeedKey(restored) !== key || typed?.record.kind !== "approval" || JSON.stringify(typed.record) !== JSON.stringify(approval)) throw new Error("Original approval identity could not be refreshed");
          if (alive) setBinding((current) => homeFeedKey(current.entry) === key ? { ...current, entry: restored } : current);
        } catch { if (alive) setError("This request couldn't be refreshed. What you typed stays with it."); }
      } while (alive && dirty);
      running = false;
    };
    const unsubscribe = source.subscribe(() => { void refresh(); });
    void refresh();
    return () => { alive = false; unsubscribe(); };
  }, [source, key, superseded, engaged]);

  async function openCurrent() {
    setBusy(true); setError(undefined);
    try {
      const snapshot = await source.load();
      const latest = snapshot.entries.find((candidate) => candidate.source.sourceId === entry.source.sourceId && candidate.state.card.cardId === entry.state.card.cardId);
      if (!latest || latest.currentIssuance === false) throw new Error("Current approval is not available");
      onNavigate(latest);
    } catch { setError("The new request couldn't be opened. Try again."); }
    finally { setBusy(false); }
  }
  const trimmedCode = (reportedCode ?? code).trim();
  const codeLooksLikeUrl = /^https?:\/\//i.test(trimmedCode);
  const codeInvalidChars = trimmedCode.length > 0 && !codeLooksLikeUrl && (/\s/.test(trimmedCode) || trimmedCode.length < 4);
  const codeTooLong = trimmedCode.length > 12000;
  const codeValidationError = codeLooksLikeUrl
    ? "That looks like a link, not the code. Copy the one-time code shown after you approve in OpenKey."
    : codeInvalidChars
      ? "Paste the one-time code with no spaces."
      : codeTooLong
        ? "That code is too long."
        : undefined;
  const validCode = isValidApprovalCode(trimmedCode);

  function holdApproval(label: string, kind: "code" | "done" | "decline" | "reissue") {
    if (kind === "code" && (disabled || !validCode)) return;
    if (kind === "done" && (disabled || approval.codeExpected)) return;
    if (kind === "decline" && actionWindowDisabled) return;
    if (kind === "reissue" && (actionWindowDisabled || !isOpenKey || !recordExpired || Boolean(answer))) return;
    engagedOnce.current = true;
    setError(undefined); setFailedId(undefined); setNotSent(undefined);
    setPendingAction(kind);
    const issuedAt = approval.issuedAt;
    // The latest render's `submit` runs when the window ends, so it sees what changed while it waited.
    countdown.start(label, () => { setSending(true); void submitLatest.current(issuedAt, kind).then((written) => { setSending(false); if (written) wait?.sent(); }); });
  }
  async function submit(issuedAt: string, kind: "code" | "done" | "decline" | "reissue") {
    // The undo window has ended. A request that expired, closed or was re-issued meanwhile is not written; the card says so.
    const needsLiveLink = kind === "code" || kind === "done";
    if (needsLiveLink && expiredAt(Date.now())) { setPendingAction(null); setNotSent(refusal(true)); return; }
    if (kind === "reissue" && !recordExpiredAt(Date.now())) { setPendingAction(null); setNotSent("This approval link has not expired."); return; }
    const statusOk = needsLiveLink ? approval.status === "open" : (approval.status === "open" || approval.status === "expired");
    if (stale || inactive || superseded || !statusOk || approval.issuedAt !== issuedAt) {
      setPendingAction(null);
      setNotSent(refusal(false));
      return;
    }
    if (busy || (kind === "code" && !validCode)) return;
    engagedOnce.current = true;
    setBusy(true); setError(undefined);
    const codeText = kind === "code" ? trimmedCode : "";
    const key = `${approval.issuedAt}:${kind}:${codeText}`;
    let draft = pending.current?.key === key ? pending.current : undefined;
    try {
      if (!draft) {
        const value: Answer = { askId: approval.id, action: kind, text: codeText, at: new Date().toISOString(), issuedAt: approval.issuedAt };
        const action = validateSitrepAction(approval, "sitrep.answer", value, value.at);
        const card = entry.state.card; const saved = entry.state.response;
        draft = { key, header: { cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId, responseId: crypto.randomUUID(), kind: saved ? "followup" : "answer", ...(saved ? { supersedesResponseId: saved.responseId } : {}), text: safeSitrepActionSummary(action), createdAt: value.at }, payload: { type: "sitrep.answer", version: 1, data: jsonValue(value) } };
        pending.current = draft;
      }
      const { header, payload } = draft;
      const result = await retryAfterHide(() => source.saveResponse(entry, header, payload, { hold: true }), () => !!source.holdsAnswer?.(entry, header.responseId));
      pending.current = undefined; if (kind === "code") setCode(""); onSaved(entry, result); onOwnerSaved();
      return true;
    } catch { if (draft) setFailedId(draft.header.responseId); else setError("Couldn't send that. Try again."); }
    finally { setBusy(false); setPendingAction(null); }
  }
  const submitLatest = useRef(submit);
  submitLatest.current = submit;

  /**
   * Tells the agent what OpenKey reported, the way a comment does: the agent can go on, the card stays where it is, and
   * nothing is answered until OK. "Try again" sends the same comment, so the agent never gets it twice.
   */
  async function tellAgent(result: OpenKeyResult, retry = false) {
    if (tellingRef.current) return;
    if (stale || inactive || superseded || approval.status !== "open") { setNotSent(refusal(false)); return; }
    engagedOnce.current = true;
    setError(undefined); setFailedId(undefined); setNotSent(undefined);
    let draft = retry ? tellDraft.current : undefined;
    if (!draft) {
      const at = new Date().toISOString();
      const messageId = `${compactStamp(at)}-${id()}`;
      const action = validateSitrepAction(approval, "sitrep.thread", { side: "sam", kind: approval.kind, id: approval.id, at, text: openKeyUpdateText(result), messageId }, at);
      const card = entry.state.card;
      draft = { messageId, header: { cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId, responseId: crypto.randomUUID(), kind: "message", text: safeSitrepActionSummary(action), createdAt: at }, payload: { type: "sitrep.thread", version: 1, data: jsonValue(action.value) } };
      tellDraft.current = draft;
    }
    const { messageId, header, payload } = draft;
    tellingRef.current = true;
    setTelling({ result, messageId, state: "sending" });
    try {
      if (!source.sendMessage) throw new Error("This feed source does not provide durable card messaging");
      const saved = await source.sendMessage(entry, header, payload);
      setTelling({ result, messageId, state: "sent" });
      onSaved(entry, saved); onOwnerSaved();
    } catch { setTelling({ result, messageId, state: "failed" }); }
    finally { tellingRef.current = false; }
  }
  // The link that opened OpenKey gives way to the result, so focus goes to the result.
  const resultBox = useRef<HTMLDivElement>(null);
  const tellingId = telling?.messageId;
  useEffect(() => { if (tellingId) resultBox.current?.focus({ preventScroll: true }); }, [tellingId]);

  const link = approval.url && safeUrl(approval.url) ? new URL(approval.url) : undefined;
  // Hide OpenKey approval links completely whenever expired, superseded, inactive, answered, or closed (Principle #22).
  const linkVisible = Boolean(link) && (!isOpenKey || (!expired && !superseded && !inactive && !answer && approval.status === "open"));
  const canEmbedOpenKey = Boolean(link && isOpenKey && isEmbeddableOpenKeyApprovalUrl(link.href) && !Capacitor.isNativePlatform());
  useEffect(() => {
    if (!linkVisible && approvalModal) setApprovalModal(null);
  }, [linkVisible, approvalModal]);
  function handleOpenKeyLinkClick(event: MouseEvent<HTMLAnchorElement>) {
    engagedOnce.current = true;
    setOpenedLink(true);
    if (canEmbedOpenKey && plainClick(event.nativeEvent)) {
      event.preventDefault();
      setError(undefined);
      setNotSent(undefined);
      setApprovalModal({ url: approval.url!, requestId: crypto.randomUUID(), opener: event.currentTarget });
    }
  }
  // OpenKey's result stands in for the approval's steps until OK, and stays as one line once the card is answered.
  const openResult = !!report && entry.state.card.needsResponse && !inactive && !answer;
  const okKind = report?.result.outcome === "declined" ? "decline" as const : approval.codeExpected ? "code" as const : "done" as const;
  const canFinish = openResult && !superseded && !stale && (okKind === "decline" ? approval.status === "open" || approval.status === "expired" : !expired && approval.status === "open");
  const codeShown = visibleForm && approval.codeExpected && !openResult;
  const action = visibleForm && !approval.codeExpected && !openResult;
  const canReissue = !openResult && isOpenKey && entry.state.card.needsResponse && recordExpired && !superseded && !inactive && !answer && (approval.status === "open" || approval.status === "expired");
  const expiredOpenKeyActions = !openResult && isOpenKey && entry.state.card.needsResponse && expired && !superseded && !inactive && !answer && (approval.status === "open" || approval.status === "expired");
  const reissuedOpenKeyActions = isOpenKey && entry.state.card.needsResponse && answer?.action === "reissue" && !superseded && !inactive && (approval.status === "open" || approval.status === "expired");
  const showDecline = isOpenKey && entry.state.card.needsResponse && !inactive && !superseded && (approval.status === "open" || approval.status === "expired") && (!answer || answer.action === "reissue") && (action || codeShown || expiredOpenKeyActions || reissuedOpenKeyActions);
  const doneLabel = approval.approvalType === "go" ? "Give the go" : isOpenKey ? "I approved in OpenKey" : "I've done this step";
  const doneCountdownLabel = approval.approvalType === "go" ? "your go-ahead" : isOpenKey ? "your OpenKey confirmation" : "“done”";
  const sourceDiffers = approval.from.trim() !== entry.source.label.trim();
  const openLinkLabel = link ? (isOpenKey || /openkey/i.test(link.hostname) ? "Open in OpenKey" : `Review on ${link.hostname}`) : "";
  const hasConfirmFlowAction = !waiting && action && linkVisible;
  const hasBareAction = !waiting && action && !linkVisible;
  const showActionBox = !waiting && !openResult && (codeShown || hasConfirmFlowAction || hasBareAction || canReissue || linkVisible);
  const secondaryMetaCount =
    (approval.target ? 1 : 0)
    + (approval.names?.length ? 1 : 0)
    + (approval.copiedNames?.length ? 1 : 0)
    + (approval.keepNames?.length ? 1 : 0)
    + (approval.nameWhy?.length ?? 0)
    + (approval.issuedAt ? 1 : 0)
    + (approval.redeemedAt ? 1 : 0);
  // Plain-English grants and core timing first, verbose request details folded, grouped approval action box + Decline at the bottom.
  return <div role="group" aria-label="Approval request" className="mt-3.5 space-y-3 text-sm" onFocusCapture={() => { engagedOnce.current = true; }}>
    <p className="font-semibold text-foreground">Approval request</p>
    {superseded && <div role="status" className="space-y-2 rounded-xl bg-muted px-3 py-2.5"><p>{report?.state === "sent" ? `${requesterName} already has your OpenKey result for this one, and sent a newer version of the request.` : "This request was replaced. Use the new one below; a code for this one won't work there."}</p><button type="button" className={`${buttonClass} bg-background`} disabled={busy} onClick={() => void openCurrent()}>Open the new request</button></div>}
    {showStatus && <TypedAnswerStatus entry={entry} owner={own} answer={answer} record={approval} />}
    <p>{[approvalWords(approval.approvalType, approval.approvalKind), expired && !approval.expiresAt && "Expired", approval.expiresAt && `${recordExpired ? "Expired" : "Expires"} ${stamp(approval.expiresAt)}`, isOpenKey && approval.codeExpected && !approval.expiresAt && !expired && "Link stays open", approval.grantLifetime && `Access lasts ${lifetimeWords(approval.grantLifetime)}`].filter(Boolean).join(" · ")}</p>
    <p className={fineClass}>Requested by <span className="font-medium text-foreground">{approval.from}</span>{sourceDiffers && <> · Verified source: <span className="font-medium text-foreground">{entry.source.label}</span></>}</p>
    {approval.permissions && <p><strong className="font-semibold">Permissions: </strong>{approval.permissions}</p>}
    {approval.warning && <p className="font-medium text-destructive">{approval.warning}</p>}
    {secondaryMetaCount > 0 && <Fold title="Request details" count={`${secondaryMetaCount} ${secondaryMetaCount === 1 ? "item" : "items"}`}>
      <div className="space-y-1.5 pb-1 text-sm leading-[1.45]">
        <p className={fineClass}>{[`Issued ${stamp(approval.issuedAt)}`, approval.redeemedAt && `Used ${stamp(approval.redeemedAt)}`].filter(Boolean).join(" · ")}</p>
        {approval.target && <p>Target: {approval.target}</p>}
        {approval.names && <p>Names: {approval.names.join(", ")}</p>}
        {approval.copiedNames && <p>Already copied: {approval.copiedNames.join(", ")}</p>}
        {approval.keepNames && <p>Also retained: {approval.keepNames.join(", ")}</p>}
        {approval.nameWhy?.map((entry) => <p key={entry.name}>{entry.name}: {entry.why}</p>)}
      </div>
    </Fold>}
    {approval.steps && <Fold title="Steps" count={`${approval.steps.length} ${approval.steps.length === 1 ? "step" : "steps"}`} open><ol className="list-decimal space-y-1 pl-5">{approval.steps.map((step, index) => <li key={index}>{step}</li>)}</ol></Fold>}
    {/* An approval signs with a passkey on its own page: the phone app's browser can, a frame on the web cannot. */}
    {showActionBox && <div className={approvalBoxClass} data-approval-actions={codeShown ? "code" : hasConfirmFlowAction ? "confirm" : canReissue ? "expired" : "plain"}>
      {codeShown ? <>
        {linkVisible && <div className="space-y-2">
          <div className="flex items-center gap-2 text-[13px] font-semibold text-foreground">
            <span aria-hidden className={approvalStepBadgeClass}>1</span>
            <span>{isOpenKey ? "Generate a code in OpenKey" : `Open ${link!.hostname} to get a code`}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <FeedLink href={approval.url!} sheet={false} onClick={handleOpenKeyLinkClick} className={!openedLink && trimmedCode.length === 0 ? approvePrimaryClass : approveSecondaryClass}>
              {openedLink && <CheckIcon aria-hidden className="size-4" />}
              {openLinkLabel}
              <ExternalLinkIcon aria-hidden className="size-4" />
            </FeedLink>
            <span className={fineClass}>{canEmbedOpenKey ? `Approve right here. The code fills in and goes to ${requesterName}.` : isOpenKey ? "Approve with your passkey to get a one-time code." : "Complete sign-in to get a one-time code."}</span>
          </div>
        </div>}
        <div className={linkVisible ? "space-y-2 border-t border-black/[0.06] pt-3 dark:border-white/[0.08]" : "space-y-2"}>
          <label htmlFor={codeInputId} className="flex items-center gap-2 text-[13px] font-semibold text-foreground">
            {linkVisible && <span aria-hidden className={approvalStepBadgeClass}>2</span>}
            <span>Approval code</span>
          </label>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <input id={codeInputId} aria-label="Approval code" type="text" inputMode="text" spellCheck={false} autoCapitalize="none" autoCorrect="off" autoComplete="off" placeholder={isOpenKey ? "Paste code from OpenKey" : "Paste approval code"} value={code} disabled={disabled} onInput={(event) => { engagedOnce.current = true; setCode(event.currentTarget.value); pending.current = undefined; }} onPaste={(event) => { const pasted = event.clipboardData?.getData("text"); if (typeof pasted === "string") { event.preventDefault(); engagedOnce.current = true; setCode(pasted.trim()); pending.current = undefined; } }} onKeyDown={(event) => { if (event.key === "Enter" && validCode && !disabled) { event.preventDefault(); holdApproval("your code", "code"); } }} className={approvalCodeInputClass} />
            <button type="button" disabled={disabled || !validCode} className={`${validCode || openedLink ? approvePrimaryClass : approveSecondaryClass} shrink-0`} onClick={() => holdApproval("your code", "code")}>{busy ? "Saving…" : "Send code"}</button>
          </div>
          <p className={fineClass}>{canEmbedOpenKey ? "Fills in when you approve above. You can also paste a code from another device." : isOpenKey ? "Paste the one-time code (or full code) OpenKey shows after you approve." : "Paste the one-time code with no spaces."}</p>
          {codeValidationError && <p role="alert" className="text-sm font-medium text-destructive">{codeValidationError}</p>}
        </div>
      </> : hasConfirmFlowAction ? <>
        <p className={fineClass}>
          {openedLink
            ? (isOpenKey ? `Finished in OpenKey? Confirm below so ${requesterName} picks it up.` : `Finished on ${link!.hostname}? Confirm below so ${requesterName} picks it up.`)
            : (canEmbedOpenKey ? `Approve right here in OpenKey. ${requesterName} hears at once, and the card stays open until you press OK.` : isOpenKey ? "1. Open OpenKey to review and approve. 2. Confirm below when you're done." : `1. Open ${link!.hostname} to complete this step. 2. Confirm below when you're done.`)}
        </p>
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          <FeedLink href={approval.url!} sheet={false} onClick={handleOpenKeyLinkClick} className={openedLink ? approveSecondaryClass : approvePrimaryClass}>
            {openedLink && <CheckIcon aria-hidden className="size-4" />}
            {openLinkLabel}
            <ExternalLinkIcon aria-hidden className="size-4" />
          </FeedLink>
          <button type="button" disabled={disabled} className={openedLink ? approvePrimaryClass : approveSecondaryClass} onClick={() => holdApproval(doneCountdownLabel, "done")}>
            {openedLink && !busy && <CheckIcon aria-hidden className="size-4" />}
            {busy ? "Saving…" : doneLabel}
          </button>
        </div>
      </> : canReissue ? <>
        <p className="text-muted-foreground">{approval.expiresAt ? `This approval link expired · ${stamp(approval.expiresAt)}.` : "This approval link expired."}</p>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" disabled={actionWindowDisabled} className={approvePrimaryClass} onClick={() => holdApproval("your fresh link request", "reissue")}>{busy ? "Saving…" : "Request fresh link"}</button>
        </div>
      </> : hasBareAction ? (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" disabled={disabled} className={approvePrimaryClass} onClick={() => holdApproval(doneCountdownLabel, "done")}>{busy ? "Saving…" : doneLabel}</button>
        </div>
      ) : linkVisible ? (
        <div className="flex flex-wrap items-center gap-2">
          <FeedLink href={approval.url!} sheet={false} onClick={handleOpenKeyLinkClick} className={approveSecondaryClass}>
            {openLinkLabel}
            <ExternalLinkIcon aria-hidden className="size-4" />
          </FeedLink>
        </div>
      ) : null}
    </div>}
    {!waiting && report && (openResult || answer) && <section ref={resultBox} tabIndex={-1} aria-label="OpenKey result" data-openkey-result={report.state} className={`${approvalBoxClass} focus:outline-none`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
          {report.result.outcome === "approved" ? <CheckIcon aria-hidden className="size-4" /> : <XIcon aria-hidden className="size-4" />}
          {report.result.outcome === "approved" ? "Approved in OpenKey" : "Declined in OpenKey"}
        </span>
        {report.state === "failed"
          ? <span className="flex items-center gap-x-1.5 text-[13px] text-destructive"><span role="alert">Couldn't tell {requesterName}</span><span aria-hidden>·</span>
            <button type="button" onClick={() => void tellAgent(report.result, true)} className={`relative rounded-sm font-medium underline underline-offset-2 after:absolute after:-inset-x-2 after:-inset-y-3.5 ${focusRing}`}>Try again</button></span>
          : <span role="status" className="text-[13px] text-muted-foreground">{report.state === "sending" ? `Telling ${requesterName}…` : reportHeard ? `${requesterName} got it` : `Sent to ${requesterName}`}</span>}
      </div>
      {openResult && <>
        {canFinish && okKind === "code" && <div className="space-y-2">
          <label htmlFor={codeInputId} className="block text-[13px] font-semibold text-foreground">Approval code</label>
          <input id={codeInputId} aria-label="Approval code" type="text" spellCheck={false} autoCapitalize="none" autoCorrect="off" autoComplete="off" placeholder="Paste code from OpenKey" readOnly={!!reportedCode} value={reportedCode ?? code} disabled={disabled} onInput={(event) => { setCode(event.currentTarget.value.trim()); }} className={approvalCodeInputClass} />
          {codeValidationError && <p role="alert" className="text-sm font-medium text-destructive">{codeValidationError}</p>}
        </div>}
        <div className="flex flex-wrap items-center gap-2.5">
          {canFinish && <button type="button" disabled={okKind === "decline" ? actionWindowDisabled : disabled || (okKind === "code" && !validCode)} className={`${approvePrimaryClass} min-w-24`} onClick={() => holdApproval(okKind === "decline" ? "your decline" : okKind === "code" ? "your code" : doneCountdownLabel, okKind)}>{busy ? "Saving…" : "OK"}</button>}
          {linkVisible && <FeedLink href={approval.url!} sheet={false} onClick={handleOpenKeyLinkClick} className={approveSecondaryClass}>Open OpenKey again<ExternalLinkIcon aria-hidden className="size-4" /></FeedLink>}
        </div>
        {canFinish && <p className={fineClass}>The card stays open until you press OK, so you can comment first.</p>}
      </>}
    </section>}
    {approvalModal && linkVisible && (
      <OpenKeyApprovalModal
        url={approvalModal.url}
        requestId={approvalModal.requestId}
        opener={approvalModal.opener}
        onApproved={(returnedCode) => {
          setApprovalModal(null);
          if (approval.codeExpected) {
            const trimmed = returnedCode?.trim() ?? "";
            if (isValidApprovalCode(trimmed)) {
              void tellAgent({ outcome: "approved", code: trimmed });
            } else {
              setError("Approved in OpenKey, but no code was returned. Paste the code below or open OpenKey again.");
            }
          } else {
            void tellAgent({ outcome: "approved" });
          }
        }}
        onDeclined={() => {
          setApprovalModal(null);
          void tellAgent({ outcome: "declined" });
        }}
        onClose={() => setApprovalModal(null)}
      />
    )}
    {!waiting && showDecline && <div className="flex items-center">
      <button type="button" disabled={actionWindowDisabled} className={quietClass} onClick={() => holdApproval("your decline", "decline")}>Decline</button>
    </div>}
    {countdown.pending && <PendingAnswer label={countdown.pending.label} seconds={countdown.pending.seconds} onUndo={() => { setPendingAction(null); countdown.undo(); }}><p>Sending {countdown.pending.label}…</p></PendingAnswer>}
    {notSent && <p role="status">{notSent}</p>}
    {failedId ? <AnswerFailedLine held={!!source.holdsAnswer?.(entry, failedId)} /> : error && <ErrorLine>{error}</ErrorLine>}
  </div>;
}
