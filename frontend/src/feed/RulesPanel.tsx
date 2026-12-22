// Every tap teaches (feedRules.ts, ruleSuggest.ts): the Rules list with one-tap revoke, the rule suggestion with its
// explicit approve step, and the optional reason chips under an answered card. Loaded on demand.
import { useMemo, useEffect, useRef, useState } from "react";
import { TriangleAlertIcon } from "lucide-react";
import type { FeedCard, FeedResponsePayload, NewFeedMessage } from "@tinycloud/sdk-services/feed";
import { RULE_DEFAULT_DAYS, RULE_REPEATS, type FeedRuleRecord, type RuleView } from "./feedRules";
import { autoApprovalMatched, autoApprovalRef, dismissSuggestion, newRuleMessage, readDismissedSuggestions, reasonMessage, revokeRuleMessage, ruleScope, ruleSentence, ruleSuggestion, ruleViews, type RuleSuggestion } from "./ruleSuggest";
import type { HomeFeedEntry } from "./feedStoreTypes";
import { reasonChipsOf } from "./feedRules";
import { shortTime } from "./ShortTime";
import { feedRuleApprovalEnabled } from "./ruleApprovalFeature";

export const pill = "inline-flex min-h-11 items-center rounded-full border border-border px-3 text-[13px] font-medium text-foreground transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 fine:min-h-9";
const primary = "inline-flex min-h-11 items-center rounded-full bg-foreground px-4 text-[13px] font-semibold text-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 fine:min-h-9";
const box = "mb-4 rounded-[20px] px-[18px] py-4 text-[15px] shadow-[inset_0_0_0_1px_hsl(var(--border))]";
export const quietBox = "my-4 rounded-2xl border border-dashed border-border px-4 py-3 text-[14px] text-muted-foreground [&_b]:text-foreground";

/** What no rule ever does, in the owner's words. Shown wherever a rule is approved or listed. */
export const RULE_FLOOR_COPY = "Rules never spend, grant access, send, publish, ship, merge, deploy, delete or make other rules, and never touch drafts, top-priority or urgent cards. Those always wait for you.";
const STATUS_WORD = { revoked: "Revoked", expired: "Expired", "outside-floor": "Never applied: outside what rules may do" } as const;

/** The Rules list: active rules with one-tap Revoke, then the ones that ended. */
export function RulesPanel({ views, highlight, now, onRevoke, onClose }: {
  views: readonly RuleView[]; highlight?: string | null; now: number;
  onRevoke: (view: RuleView) => Promise<void>; onClose: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [state, setState] = useState<Record<string, "revoking" | "failed">>({});
  const [revoked, setRevoked] = useState("");
  // The heading takes focus when the list opens; a revoke link (?rules=<id>) then scrolls to its rule and focuses it,
  // once, as soon as the rules have been read.
  const linkedDone = useRef<string | null>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    if (!highlight || linkedDone.current === highlight) return;
    const linked = [...(list.current?.querySelectorAll<HTMLElement>("[data-rule-id]") ?? [])].find((node) => node.dataset.ruleId === highlight);
    if (!linked) return;
    linkedDone.current = highlight;
    linked.scrollIntoView?.({ block: "center" });
    linked.focus();
  }, [highlight, views]);
  const active = views.filter((view) => view.status === "active");
  const ended = views.filter((view) => view.status !== "active");
  async function revoke(view: RuleView) {
    setState((current) => ({ ...current, [view.rule.id]: "revoking" }));
    try {
      await onRevoke(view);
      setState(({ [view.rule.id]: _done, ...rest }) => rest);
      // The rule leaves the active list with its button: focus goes to the heading and the change is said once.
      setRevoked(`Rule revoked: ${ruleSentence(view.rule)}`);
      heading.current?.focus();
    } catch { setState((current) => ({ ...current, [view.rule.id]: "failed" })); }
  }
  return <section aria-labelledby="feed-rules-title" data-feed-rules className={box}>
    <div className="flex items-center gap-2">
      <h2 id="feed-rules-title" ref={heading} tabIndex={-1} className="min-w-0 flex-1 font-display text-title-2 focus-visible:outline-none">Rules</h2>
      <button type="button" className={pill} onClick={onClose}>Close</button>
    </div>
    <p role="status" className={revoked ? "mt-1 text-[13px] font-medium" : "sr-only"}>{revoked}</p>
    <p className="mt-1 text-[13px] text-muted-foreground">Rules answer cards for you, only the kinds you approved. {RULE_FLOOR_COPY}</p>
    {!views.length && <p className="mt-3 text-muted-foreground">No rules yet. When you give the same answer to {RULE_REPEATS} similar cards, the Feed offers one.</p>}
    {!!active.length && <ul ref={list} className="mt-3 space-y-2" aria-label="Active rules">{active.map((view) => {
      const sentence = ruleSentence(view.rule);
      const busy = state[view.rule.id];
      return <li key={`${view.sourceId}:${view.rule.id}`} id={`feed-rule-${view.rule.id}`} data-rule-id={view.rule.id} tabIndex={highlight === view.rule.id ? -1 : undefined}
        className={`rounded-xl border px-3 py-2.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring ${highlight === view.rule.id ? "border-foreground" : "border-border"}`}>
        <p className="font-medium">{sentence}</p>
        <p className="mt-0.5 text-[13px] text-muted-foreground">From {view.agent} · Since {shortTime(view.rule.createdAt, now)} · {view.rule.expiresAt ? `Until ${shortTime(view.rule.expiresAt, now)}` : "Until you revoke it"}</p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button type="button" className={pill} disabled={busy === "revoking"} aria-label={`Revoke rule: ${sentence}`} onClick={() => void revoke(view)}>{busy === "revoking" ? "Revoking…" : "Revoke"}</button>
          {busy === "failed" && <span role="alert" className="text-[13px]">Not revoked. Try again.</span>}
        </div>
      </li>;
    })}</ul>}
    {!!ended.length && <>
      <h3 className="mt-4 text-[13px] font-semibold text-muted-foreground">Ended</h3>
      <ul className="mt-1 space-y-1" aria-label="Ended rules">{ended.map((view) => <li key={`${view.sourceId}:${view.rule.id}`} data-rule-id={view.rule.id} className="text-[13px] text-muted-foreground">
        <span className="text-foreground">{ruleSentence(view.rule)}</span> {STATUS_WORD[view.status as keyof typeof STATUS_WORD]}{view.status === "revoked" && view.rule.revokedAt ? ` ${shortTime(view.rule.revokedAt, now)}` : ""} · {view.agent}
      </li>)}</ul>
    </>}
  </section>;
}

/** "Make it a rule?": nothing happens until the owner reviews the exact rule and taps Approve rule. */
export function RuleSuggestionNotice({ suggestion, onReview, onApprove, onDismiss, onDone, onOpenRules, onLeave }: {
  suggestion: RuleSuggestion;
  /** The owner opened the review: the suggestion is kept on screen until they finish, whatever the feed does. */
  onReview: () => void;
  onApprove: (untilRevoked: boolean) => Promise<void>;
  /** "Not now": not offered again on this device. */
  onDismiss: () => void;
  onDone: () => void;
  onOpenRules: () => void;
  /** After "Not now" or Done the notice is gone: the Feed puts focus somewhere sensible. */
  onLeave?: () => void;
}) {
  const [step, setStep] = useState<"ask" | "review" | "saving" | "failed" | "done">("ask");
  const [untilRevoked, setUntilRevoked] = useState(false);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const approved = useRef<HTMLDivElement>(null);
  const backToAsk = useRef(false);
  // Focus follows each step, so it never drops to the page: the review heading, Review rule after Cancel, the
  // "Rule approved" line after approving.
  useEffect(() => {
    if (step === "review") reviewHeading.current?.focus();
    else if (step === "done") approved.current?.focus();
    else if (step === "ask" && backToAsk.current) { backToAsk.current = false; reviewButton.current?.focus(); }
  }, [step]);
  const sentence = ruleSentence(suggestion);
  async function approve() {
    setStep("saving");
    try { await onApprove(untilRevoked); setStep("done"); } catch { setStep("failed"); }
  }
  if (step === "done") return <div ref={approved} tabIndex={-1} role="status" data-rule-suggestion className={`${box} focus:outline-none`}>
    <p><b className="font-semibold">Rule approved.</b> {sentence}</p>
    <div className="mt-2 flex gap-2"><button type="button" className={pill} onClick={onOpenRules}>See rules</button><button type="button" className={pill} onClick={() => { onDone(); onLeave?.(); }}>Done</button></div>
  </div>;
  // An offer, never a push: a quiet line with plain pills, after the cards that need the owner.
  if (step === "ask") return <section aria-label="Suggested rule" data-rule-suggestion className={quietBox}>
    <p>You answered <b className="font-semibold">“{suggestion.action.choiceLabel}”</b> on {suggestion.count} {ruleScope(suggestion.condition)} from {suggestion.agent}. Make it a rule?</p>
    <div className="mt-2 flex flex-wrap gap-2">
      <button ref={reviewButton} type="button" className={pill} onClick={() => { onReview(); setStep("review"); }}>Review rule</button>
      <button type="button" className={pill} onClick={() => { onDismiss(); onLeave?.(); }}>Not now</button>
    </div>
  </section>;
  return <section aria-labelledby="feed-rule-review" data-rule-suggestion className={box}>
    <h2 id="feed-rule-review" ref={reviewHeading} tabIndex={-1} className="font-semibold focus-visible:outline-none">Approve this rule?</h2>
    <p className="mt-1">{suggestion.agent}'s {ruleScope(suggestion.condition)} will be answered <b className="font-semibold">“{suggestion.action.choiceLabel}”</b> without asking you, as long as {suggestion.agent} still offers “{suggestion.action.choiceLabel}”.</p>
    <p className="mt-1 text-[13px] text-muted-foreground">{RULE_FLOOR_COPY} Each time it is used you get an update with a link to revoke it.</p>
    <fieldset className="mt-3 space-y-1 text-[14px]">
      <legend className="sr-only">How long</legend>
      <label className="flex min-h-11 items-center gap-2 fine:min-h-8"><input type="radio" name="rule-length" checked={!untilRevoked} onChange={() => setUntilRevoked(false)} /> For {RULE_DEFAULT_DAYS} days</label>
      <label className="flex min-h-11 items-center gap-2 fine:min-h-8"><input type="radio" name="rule-length" checked={untilRevoked} onChange={() => setUntilRevoked(true)} /> Until I revoke it</label>
    </fieldset>
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <button type="button" className={primary} disabled={step === "saving"} onClick={() => void approve()}>{step === "saving" ? "Approving…" : "Approve rule"}</button>
      <button type="button" className={pill} disabled={step === "saving"} onClick={() => { backToAsk.current = true; setStep("ask"); }}>Cancel</button>
      {step === "failed" && <span role="alert" className="text-[13px]">Not saved. Try again.</span>}
    </div>
  </section>;
}

/** "Why? (optional)": one tap tells the agent the reason for the answer, as a message on the answered card. */
export function ReasonChips({ card, choiceId, sent, send }: {
  card: FeedCard; choiceId?: string; sent?: string; send: (message: NewFeedMessage, payload: FeedResponsePayload) => Promise<void>;
}) {
  const [state, setState] = useState<{ chip: string; phase: "sending" | "sent" | "failed" } | null>(sent ? { chip: sent, phase: "sent" } : null);
  // The same message on a retry, so a write that landed is not doubled.
  const pending = useRef<{ chip: string; built: ReturnType<typeof reasonMessage> } | null>(null);
  const chips = reasonChipsOf(card);
  // After a pick the chips go off and then give way to the sent line: focus moves with them, never to the page.
  const picked = useRef(false);
  const group = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (picked.current) (line.current ?? group.current)?.focus(); }, [state]);
  if (!chips.length && !state) return null;
  if (state?.phase === "sent") return <p ref={line} tabIndex={-1} role="status" data-reason-chips className="text-[13px] text-muted-foreground focus:outline-none">Why: <span className="text-foreground">{state.chip}</span></p>;
  async function pick(chip: string) {
    picked.current = true;
    setState({ chip, phase: "sending" });
    const built = pending.current?.chip === chip ? pending.current.built : reasonMessage(card, chip, choiceId, new Date());
    pending.current = { chip, built };
    try { await send(built.message, built.payload); pending.current = null; setState({ chip, phase: "sent" }); } catch { setState({ chip, phase: "failed" }); }
  }
  return <div ref={group} tabIndex={-1} role="group" aria-label="Why? (optional)" data-reason-chips className="focus:outline-none flex flex-wrap items-center gap-1.5 text-[13px]">
    <span className="text-muted-foreground">Why? (optional)</span>
    {chips.map((chip) => <button key={chip} type="button" className={pill} disabled={state?.phase === "sending"} onClick={() => void pick(chip)}>{chip}</button>)}
    {state?.phase === "failed" && <span role="alert">Not sent. Try again.</span>}
  </div>;
}

/**
 * On a card that says one of the owner's rules answered it: a warning when no such rule of that agent was active then,
 * or when that rule could not have answered the card (outside its condition or the floor, a relabelled choice, or an
 * update whose named card is not in the Feed). Nothing while the rules are unread, and nothing when the rule matches.
 */
export function AutoApprovalMark({ card, sourceId, records, now, entries = [] }: {
  card: FeedCard; sourceId: string; records: FeedRuleRecord[] | null; now: number;
  /** The Feed's cards, current and earlier: an update's claim is checked against the card it names. */
  entries?: readonly HomeFeedEntry[];
}) {
  const views = useMemo(() => records ? ruleViews(records, now) : null, [records, now]);
  const named = useMemo(() => namedCard(card, sourceId, entries), [card, sourceId, entries]);
  if (!views || autoApprovalMatched(card, sourceId, views, named)) return null;
  return <p data-auto-approval-unmatched className="mt-3 flex items-start gap-1.5 text-[13px] font-medium">
    <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" /><span>Not matched to an active rule. Check what was answered, and your Rules.</span>
  </p>;
}

/** The card an update's auto-approval claim names, at that exact revision, among this agent's cards; null when absent. */
export function namedCard(card: FeedCard, sourceId: string, entries: readonly HomeFeedEntry[]): FeedCard | null | undefined {
  const ref = autoApprovalRef(card.payload?.autoApproval);
  if (!ref) return undefined;
  for (const entry of entries) {
    if (entry.source.sourceId !== sourceId || entry.state.card.cardId !== ref.cardId) continue;
    const found = [entry.state.card, ...(entry.earlierRevisions ?? [])].find((revision) => sameCard(revision, ref));
    if (found) return found;
  }
  return null;
}

const sameCard = (a: Pick<FeedCard, "cardId" | "revision" | "issuanceId">, b: Pick<FeedCard, "cardId" | "revision" | "issuanceId">) =>
  a.cardId === b.cardId && a.revision === b.revision && a.issuanceId === b.issuanceId;

/**
 * The rules' place in the Feed: the Rules list when it is open, otherwise the suggested rule, if any. Nothing is
 * suggested until the rules have been read (`records` null): a rule that already exists or was revoked must be known.
 */
export function RuleCenter({ part = "both", records, open, onOpen, entries, current, now, send, onWritten, onRevoked, onLeave }: {
  /** Which part this place in the Feed shows: the Rules list (top), the suggestion (after the cards), or both. */
  part?: "panel" | "suggestion" | "both";
  records: FeedRuleRecord[] | null;
  /** false: closed; a string: open, on the rule a link names (or "" for none). */
  open: string | false;
  onOpen: (open: string | false) => void;
  /** Every plain (untyped) card the Feed holds, current and earlier. */
  entries: readonly HomeFeedEntry[];
  /** The Feed's current cards. */
  current: readonly HomeFeedEntry[];
  now: number;
  /** Absent when this Feed can't write messages: then nothing is suggested and nothing can be revoked here. */
  send?: (entry: HomeFeedEntry, message: NewFeedMessage, payload: FeedResponsePayload) => Promise<void>;
  onWritten: () => void;
  onRevoked: (record: FeedRuleRecord) => void;
  /** The suggestion closed ("Not now", Done): where focus goes next. */
  onLeave?: () => void;
}) {
  const views = useMemo(() => records ? ruleViews(records, now) : [], [records, now]);
  const [dismissed, setDismissed] = useState(readDismissedSuggestions);
  // Kept while the owner reviews it, even if the feed changes under it.
  const [pinned, setPinned] = useState<RuleSuggestion | null>(null);
  // Approving a rule is off unless the build opts in: with it off no suggestion is built, so nothing offers or reaches the save.
  const approvalEnabled = feedRuleApprovalEnabled();
  const suggestion = useMemo(() => {
    if (!approvalEnabled || !records || !send) return undefined;
    const answered = entries.map((entry) => ({ sourceId: entry.source.sourceId, agent: entry.source.label, card: entry.state.card, response: entry.state.response }));
    return ruleSuggestion(answered, views, dismissed);
  }, [approvalEnabled, records, send, entries, views, dismissed]);
  const shown = approvalEnabled ? pinned ?? suggestion : undefined;

  async function approve(chosen: RuleSuggestion, untilRevoked: boolean) {
    if (!approvalEnabled) throw new Error("Rules can't be approved here");
    const entry = entries.find((candidate) => candidate.source.sourceId === chosen.sourceId && sameCard(candidate.state.card, chosen.anchor));
    if (!entry || !send) throw new Error("The card this rule comes from is no longer here");
    const { message, payload } = newRuleMessage(chosen, { untilRevoked, now: new Date() });
    await send(entry, message, payload);
    onWritten();
  }
  /** One tap: the revocation goes on the card the rule was approved on, else on another card of the same agent. */
  async function revoke(view: RuleView) {
    if (!send) throw new Error("Rules can't be changed here");
    const mine = entries.filter((entry) => entry.source.sourceId === view.sourceId);
    const candidates = [...new Set([mine.find((entry) => sameCard(entry.state.card, view.origin)), ...current.filter((entry) => entry.source.sourceId === view.sourceId), ...mine]
      .filter((entry): entry is HomeFeedEntry => !!entry))].slice(0, 3);
    let failure: unknown = new Error("No card of this agent to record the revocation on");
    for (const entry of candidates) {
      try {
        const { message, payload } = revokeRuleMessage(view.rule, entry.state.card, new Date());
        await send(entry, message, payload);
        onRevoked({ sourceId: view.sourceId, agent: view.agent, rule: { ...view.rule, state: "revoked", revokedAt: message.createdAt }, response: { responseId: message.responseId, cardId: message.cardId, revision: message.revision, issuanceId: message.issuanceId, createdAt: message.createdAt } });
        onWritten();
        return;
      } catch (error) { failure = error; }
    }
    throw failure;
  }

  if (part !== "suggestion" && open !== false) return <RulesPanel views={views} highlight={open || null} now={now} onRevoke={revoke} onClose={() => onOpen(false)} />;
  if (part === "panel" || !shown || (part === "both" && open !== false)) return null;
  return <RuleSuggestionNotice key={shown.key} suggestion={shown} onReview={() => setPinned(shown)} onApprove={(untilRevoked) => approve(shown, untilRevoked)}
    onDismiss={() => { setDismissed(dismissSuggestion(shown.key)); setPinned(null); }} onDone={() => setPinned(null)} onOpenRules={() => { setPinned(null); onOpen(""); }} onLeave={onLeave} />;
}
