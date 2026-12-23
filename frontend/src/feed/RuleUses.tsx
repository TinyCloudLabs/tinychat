// The owner's approved rules at work in the Feed (ruleEnforcer.ts), loaded on demand with the Rules list: which waiting
// cards to hand to the store, and an update for every answer a rule gave, with the link that revokes it.
import { useEffect, useMemo, useReducer, useRef, useState, type MouseEvent } from "react";
import { PATHS } from "@/shell/routes";
import { isCardRating } from "./cardRatingNames";
import { optionText } from "./cardKit";
import { entryKey } from "./feedLineage";
import { isUnseenRuleAnswer, RULE_MESSAGE_TYPE, RULES_LINK_PARAM } from "./feedRuleNames";
import type { FeedRuleRecord } from "./feedRules";
import type { HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";
import { feedRuleApprovalEnabled } from "./ruleApprovalFeature";
import { ruleAnswerOf } from "./ruleAnswer";
import { decidingRule } from "./ruleSuggest";
import { pill, quietBox } from "./RulesPanel";
import { isSetupChoice } from "./setupChoice";
import { shortTime } from "./ShortTime";

/** Nothing said on the card yet and never put off: only the owner's rules, reasons for them, and ratings are on it. */
const untouched = (entry: HomeFeedEntry) => !entry.state.response && !entry.view.snoozedUntil && !entry.viewEvents?.some((event) => event.kind === "snoozed")
  && !entry.responses?.some((response) => response.payloadType !== RULE_MESSAGE_TYPE && !isCardRating(response));

/** A rule's answer that could not be saved is tried again this much later. */
const RETRY_MS = 60_000;

/**
 * Hands each waiting card a rule covers to the store, one at a time, once for each change of the Feed or the rules. The
 * store decides again on fresh data and writes; a card it leaves, or fails to answer, waits as it did. One the owner
 * turned to meanwhile is offered again once they leave it, and one that failed after RETRY_MS.
 */
export function RuleRunner({ records, current, now, source, busy }: {
  records: readonly FeedRuleRecord[] | null;
  /** The Feed's current plain cards. */
  current: readonly HomeFeedEntry[];
  now: number;
  source: HomeFeedSource;
  /** The owner has this card open, is writing on it, or has an action on it counting down. */
  busy: (entry: HomeFeedEntry) => boolean;
}) {
  const [, next] = useReducer((count: number) => count + 1, 0);
  const candidates = useMemo(() => {
    if (!feedRuleApprovalEnabled() || !source.answerByRule || !records?.length) return [];
    return current.filter((entry) => untouched(entry) && !isSetupChoice(entry) && decidingRule(entry.state.card, entry.source.sourceId, records, now));
  }, [records, current, now, source]);
  const busyNow = useRef(busy);
  const alive = useRef(true);
  const running = useRef(false);
  const tried = useRef<{ records: unknown; current: unknown; keys: Set<string> }>({ records: null, current: null, keys: new Set() });
  const retries = useRef(new Set<number>());
  useEffect(() => {
    alive.current = true;
    const timers = retries.current;
    return () => { alive.current = false; for (const timer of timers) window.clearTimeout(timer); timers.clear(); };
  }, []);
  // Every render: a card the owner just closed is a candidate again, without a read of its own.
  useEffect(() => {
    busyNow.current = busy;
    if (tried.current.records !== records || tried.current.current !== current) tried.current = { records, current, keys: new Set() };
    if (running.current) return;
    const { keys } = tried.current;
    const later = () => { if (alive.current) next(); };
    const entry = candidates.find((candidate) => !keys.has(entryKey(candidate)) && !busy(candidate));
    if (!entry) return;
    keys.add(entryKey(entry));
    running.current = true;
    let turnedTo = false;
    void source.answerByRule!(entry, () => !alive.current || (turnedTo ||= busyNow.current(entry))).then(
      (answer) => { if (!answer && turnedTo) keys.delete(entryKey(entry)); },
      () => {
        const timer = window.setTimeout(() => { retries.current.delete(timer); keys.delete(entryKey(entry)); later(); }, RETRY_MS);
        retries.current.add(timer);
      },
    ).finally(() => { running.current = false; later(); });
  });
  return null;
}

export interface RuleUse { key: string; entry: HomeFeedEntry; ruleId: string; choiceLabel: string; at: string }

/** Every answer a rule gave that the owner has not looked at since, newest first. Read from the answers themselves. */
export function ruleUses(entries: readonly HomeFeedEntry[]): RuleUse[] {
  return entries.flatMap((entry) => (entry.responses ?? []).flatMap((response) => {
    if (!isUnseenRuleAnswer(response, entry.view.seenAt)) return [];
    const used = ruleAnswerOf(entry.responsePayloads?.[response.responseId]);
    const label = used?.choiceLabel ?? entry.state.card.choices?.find((choice) => choice.id === response.choiceId)?.label ?? "";
    return [{ key: response.responseId, entry, ruleId: used?.ruleId ?? "", choiceLabel: label, at: response.createdAt }];
  })).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/** `?rules=<id>`: opens the Rules list on that rule. In the Feed it opens in place. */
export function RevokeLink({ ruleId, onOpenRules, className = pill }: { ruleId: string; onOpenRules: (ruleId: string) => void; className?: string }) {
  function open(event: MouseEvent) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onOpenRules(ruleId);
  }
  return <a href={`${PATHS.feed}?${RULES_LINK_PARAM}=${encodeURIComponent(ruleId)}`} onClick={open} className={className}>Revoke rule</a>;
}

const SHOWN = 3;

/** The updates: one line per answer a rule gave, until the owner taps Got it. Shown on every device. */
export function RuleUses({ entries, now, source, onOpenRules, onLeave }: {
  /** Every plain card the Feed holds, current and earlier. */
  entries: readonly HomeFeedEntry[];
  now: number; source: HomeFeedSource; onOpenRules: (ruleId: string) => void;
  /** The last update is put away: focus moves on. */
  onLeave: () => void;
}) {
  const [done, setDone] = useState<ReadonlySet<string>>(() => new Set());
  const [failed, setFailed] = useState("");
  const [all, setAll] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const uses = useMemo(() => ruleUses(entries), [entries]).filter((use) => !done.has(use.key));
  if (!uses.length) return null;
  async function gotIt(use: RuleUse) {
    setFailed("");
    try { await source.markSeen(use.entry); } catch { setFailed(use.key); return; }
    setDone((current) => new Set(current).add(use.key));
    if (uses.length > 1) heading.current?.focus(); else onLeave();
  }
  return <section aria-labelledby="feed-rule-uses" data-rule-uses className={quietBox}>
    <h2 id="feed-rule-uses" ref={heading} tabIndex={-1} className="text-[13px] font-semibold text-foreground focus-visible:outline-none">Answered by your rules</h2>
    <ul className="mt-2 space-y-3">{uses.slice(0, all ? undefined : SHOWN).map((use) => <li key={use.key} data-rule-use={use.ruleId}>
      <p className="break-words"><b className="font-semibold">{use.entry.state.card.title}</b></p>
      <p>Your rule answered <b className="font-semibold">“{optionText(use.choiceLabel)}”</b> · {use.entry.source.label} · {shortTime(use.at, now)}</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <RevokeLink ruleId={use.ruleId} onOpenRules={onOpenRules} />
        <button type="button" className={pill} aria-label={`Got it: ${use.entry.state.card.title}`} onClick={() => void gotIt(use)}>Got it</button>
        {failed === use.key && <span role="alert">Not saved. Try again.</span>}
      </div>
    </li>)}</ul>
    {!all && uses.length > SHOWN && <button type="button" className={`${pill} mt-3`} onClick={() => setAll(true)}>Show {uses.length - SHOWN} more</button>}
  </section>;
}
