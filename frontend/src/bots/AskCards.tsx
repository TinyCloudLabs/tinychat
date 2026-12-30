// Main's questions and proposals as cards. The question, choices and proposed message come from the box, so they are
// only ever rendered as text children: no markup, links or images, and hidden or direction-changing characters are
// removed first (askText.ts). A proposal card is made from its fields alone; the bot writes none of the card's words.
import { Fragment, useEffect, useId, useState } from "react";
import { availableSnoozePresets } from "@tinyboilerplate/core/feed/sitrep";
import { canSnoozeCard, TCAP_CARD_UNDO_SECONDS, TCAP_MAX_CARD_COMMENT_CHARS, TCAP_MAX_CARD_COMMENTS } from "@tinyboilerplate/core/tcap";

import { Button } from "@/components/ui/button";
import { LaterTodayDrawer, type LaterTodayItem } from "@/feed/adaptive/LaterTodayDrawer";
import { COMMENT_COPY, dueTime, pillClass } from "@/feed/cardKit";
import { SendPills } from "@/feed/SendPills";
import { useUndoBar } from "@/feed/UndoBar";
import type { ActionRequest, AskDecision, AskRequest, SecretLine } from "./botsApi";
import { ACTION_STRINGS, joinNames } from "./actionStrings";
import { ASK_STRINGS as COPY, SECRET_STRINGS, askedAgo, secretDate, secretWith } from "./askStrings";
import { MAX_ANSWER, MAX_CHOICE, MAX_CHOICES, MAX_QUESTION, plainLines, plainText } from "./askText";
import { ACCESS_OFFER_STRINGS, BOTS_STRINGS } from "./botsStrings";
import { actionNames, type Asks, type CommentResult } from "./useAsks";

/** The longest proposed message the service keeps; anything longer is cut where the card shows it. */
const MAX_ACTION_TEXT = 2000;

const MINUTE_MS = 60_000;

type QueueAskUndo = (
  request: AskRequest,
  decision: AskDecision,
  label: string,
  draftToRestore?: string,
) => void;

/** Inline non-answering comments attached to a pending ask or proposal card; never resolves or approves the card. */
function CardComments({ request, asks, isAction = false }: { request: AskRequest | ActionRequest; asks: Asks; isAction?: boolean }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const comments = request.comments ?? [];
  const canComment = Boolean(asks.comment);
  if (!canComment && comments.length === 0) return null;
  const limitReached = comments.length >= TCAP_MAX_CARD_COMMENTS;
  const trimmed = draft.trim();
  const copy = isAction ? ACTION_STRINGS : COPY;

  const errorFor = (result: CommentResult): string | null => {
    if (result === "secret_blocked") return copy.commentSecretBlocked;
    if (result === "limit_reached") return copy.commentLimitReached;
    if (result === "failed") return copy.commentFailed;
    return null;
  };

  const submitComment = async () => {
    if (!asks.comment || saving || !trimmed || limitReached) return;
    setSaving(true);
    setError(null);
    const result = await asks.comment(request, trimmed);
    setSaving(false);
    if (result === "ok") {
      setDraft("");
      return;
    }
    setError(errorFor(result));
  };

  return (
    <div className="flex flex-col gap-2 border-t border-border/70 pt-2.5" data-card-comments="">
      {comments.length > 0 ? (
        <ul aria-label={COMMENT_COPY.list} className="flex flex-col gap-1.5">
          {comments.map((entry) => (
            <li key={entry.id} data-card-comment="" className="rounded-xl bg-muted/60 px-3 py-1.5 text-callout text-foreground">
              <span className="font-medium text-muted-foreground">{entry.author === "owner" ? COMMENT_COPY.you : BOTS_STRINGS.mainName}: </span>
              <span className="whitespace-pre-wrap break-words">{plainText(entry.text, TCAP_MAX_CARD_COMMENT_CHARS)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {canComment ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-card-comment-toggle=""
              aria-expanded={open}
              aria-controls={`${id}-composer`}
              onClick={() => { setOpen((current) => !current); setError(null); }}
              className="inline-flex min-h-11 items-center text-meta font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-0"
            >
              {COMMENT_COPY.button}
            </button>
          </div>
          {open ? (
            <form
              id={`${id}-composer`}
              data-card-comment-form=""
              className="flex flex-col gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void submitComment();
              }}
            >
              <label className="flex flex-col gap-1">
                <span className="sr-only">{copy.commentPlaceholder}</span>
                <input
                  type="text"
                  data-card-comment-input=""
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  maxLength={TCAP_MAX_CARD_COMMENT_CHARS}
                  placeholder={copy.commentPlaceholder}
                  disabled={saving || limitReached}
                  aria-describedby={`${id}-note`}
                  className="block min-h-11 w-full rounded-xl border border-input bg-transparent px-3 py-2 text-base text-foreground placeholder:text-muted-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9 fine:text-callout"
                />
              </label>
              <p id={`${id}-note`} data-card-comment-note="" className="text-meta text-muted-foreground">
                {isAction ? `${COMMENT_COPY.notAnAnswer} ${ACTION_STRINGS.commentNotApproval}` : COMMENT_COPY.notAnAnswer}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" variant="outline" size="sm" disabled={saving || !trimmed || limitReached}>
                  {copy.commentSend}
                </Button>
              </div>
              {limitReached ? <p role="status" className="text-meta text-muted-foreground">{copy.commentLimitReached}</p> : null}
              {error ? <p role="alert" data-card-comment-error="" className="text-callout text-muted-foreground">{error}</p> : null}
            </form>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function AskCard({
  request,
  asks,
  useUndo,
  queueUndo,
  initialDraft,
  externalFailed,
  clearExternalFailed,
}: {
  request: AskRequest;
  asks: Asks;
  useUndo: boolean;
  queueUndo: QueueAskUndo;
  initialDraft?: string;
  externalFailed: boolean;
  clearExternalFailed: () => void;
}) {
  const id = useId();
  const [now, setNow] = useState(Date.now);
  const [answer, setAnswer] = useState(initialDraft ?? "");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [laterOpen, setLaterOpen] = useState(false);
  const [snoozing, setSnoozing] = useState(false);
  const [snoozeError, setSnoozeError] = useState<string | null>(null);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), MINUTE_MS);
    return () => clearInterval(timer);
  }, []);

  const question = plainText(request.question ?? "", MAX_QUESTION);
  const choices = (request.choices ?? []).slice(0, MAX_CHOICES).flatMap((choice, index) => {
    const label = plainText(choice, MAX_CHOICE);
    return label ? [{ index, label }] : [];
  });
  const text = answer.trim();
  const termsChanged = Boolean(asks.changedTerms?.has(request.id));
  const validPresets = asks.snooze ? availableSnoozePresets(now, request.expiresAt) : [];
  const snoozeEligible = Boolean(asks.snooze)
    && canSnoozeCard({ kind: "ask", expiresAt: request.expiresAt }, now)
    && validPresets.length > 0;

  const submit = async (decision: AskDecision, undoLabel?: string, draftToRestore?: string) => {
    if (busy) return;
    setFailed(false);
    setSnoozeError(null);
    clearExternalFailed();
    const stamped: AskDecision = request.termsOf && decision.decision !== "approve" && !decision.termsOf
      ? { ...decision, termsOf: request.termsOf }
      : decision;
    if (useUndo && undoLabel) {
      queueUndo(request, stamped, undoLabel, draftToRestore);
      return;
    }
    setBusy(true);
    const result = await asks.decide(request, stamped);
    // On success the card is gone; on failure or terms_changed it stays, and the next read updates it.
    setBusy(false);
    if (result === "failed") setFailed(true);
  };

  const handleSnooze = async (until: string) => {
    if (!asks.snooze || snoozing) return;
    if (!canSnoozeCard({ kind: "ask", expiresAt: request.expiresAt, until }, now)) {
      setSnoozeError(COPY.laterUnavailable);
      return;
    }
    setSnoozing(true);
    setSnoozeError(null);
    const result = await asks.snooze(request, until);
    setSnoozing(false);
    if (result === "ok") {
      setLaterOpen(false);
      return;
    }
    setSnoozeError(result === "snooze_blocked" ? COPY.laterUnavailable : COPY.laterFailed);
  };

  return (
    <section
      aria-labelledby={`${id}-title`}
      data-ask-card=""
      data-ask-id={request.id}
      className="flex flex-col gap-3 rounded-[18px] border-2 border-[#2f9be6] bg-card p-4 shadow-[0_10px_24px_rgba(47,155,230,0.08)]"
    >
      <div className="flex items-baseline justify-between gap-2">
        <p id={`${id}-title`} className="text-meta font-medium text-[#1b7fd1] dark:text-[#60b6ff]">{COPY.asking}</p>
        <p className="text-meta text-muted-foreground">{askedAgo(now - Date.parse(request.askedAt))}</p>
      </div>
      <p className="whitespace-pre-wrap break-words text-body font-medium text-foreground" data-ask-question="">{COPY.quote(question)}</p>
      {termsChanged ? <p role="alert" data-ask-terms-changed="" className="text-callout font-medium text-foreground">{COPY.termsChanged}</p> : null}
      {request.outside ? <p className="text-callout" data-ask-outside="">{COPY.outside}</p> : null}
      <form
        className="flex flex-col gap-2.5"
        onSubmit={(event) => {
          event.preventDefault();
          if (text) void submit({ decision: "answer", answer: text }, COPY.undoAnswer(plainText(text, 40) || text), answer);
        }}
      >
        {choices.length > 0 ? (
          <div className="flex flex-col gap-1.5" data-ask-choices="">
            {choices.map(({ index, label }, position) => (
              <button
                key={index}
                type="button"
                disabled={busy}
                data-choice-letter={`${String.fromCharCode(65 + position)} · `}
                onClick={() => void submit({ decision: "answer", choice: index }, COPY.undoAnswer(label))}
                className="tap-transparent flex min-h-11 w-full items-center rounded-xl border border-transparent bg-chrome px-3 py-2 text-left text-callout text-foreground transition-colors before:mr-1 before:font-medium before:text-muted-foreground before:content-[attr(data-choice-letter)] hover:border-border hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 fine:min-h-9"
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}
        <label className="relative flex flex-col gap-1">
          <span className="sr-only">{COPY.answerLabel}</span>
          <textarea
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
            maxLength={MAX_ANSWER}
            rows={1}
            placeholder={COPY.answer}
            disabled={busy}
            aria-describedby={`${id}-hint`}
            className="block min-h-11 w-full resize-y rounded-xl border border-input bg-transparent px-3 py-2.5 text-base text-foreground placeholder:text-muted-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-9 fine:py-2 fine:text-callout"
          />
        </label>
        <p id={`${id}-hint`} className="text-meta text-muted-foreground">{COPY.answerHint}</p>
        {asks.webOn ? <p className="text-meta text-muted-foreground" data-ask-web="">{COPY.webAccessOn}</p> : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" disabled={busy || !text}>{COPY.answer}</Button>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void submit({ decision: "decline" }, COPY.undoDecline)}>{COPY.notNow}</Button>
          {snoozeEligible ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy || snoozing}
              data-ask-later-toggle=""
              aria-expanded={laterOpen}
              onClick={() => { setLaterOpen((current) => !current); setSnoozeError(null); }}
            >
              {COPY.later}
            </Button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={() => { setBusy(true); void asks.stop().then((result) => { setBusy(false); if (result === "failed") setFailed(true); }); }}
            className="ml-auto inline-flex min-h-11 items-center text-meta text-muted-foreground underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-0"
          >
            {COPY.stop}
          </button>
        </div>
        {snoozeEligible && laterOpen ? (
          <div data-ask-later-choices="" className="pt-1">
            <div role="group" aria-label="Ask me later" className="flex flex-wrap gap-2 pb-2">
              {validPresets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={pillClass}
                  disabled={busy || snoozing}
                  onClick={() => void handleSnooze(preset.until)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {snoozeError ? <p role="alert" data-ask-later-error="" className="text-callout text-muted-foreground">{snoozeError}</p> : null}
      </form>
      <CardComments request={request} asks={asks} />
      <p className="text-meta text-muted-foreground">{COPY.footer}</p>
      {(failed || externalFailed) && !termsChanged ? <p role="alert" className="text-callout text-muted-foreground">{COPY.sendFailed}</p> : null}
    </section>
  );
}

/**
 * One proposal: who it goes to, Main's message as written, and Send or Don't send. Send names the binding the
 * service gave with this card, so only this message to these bots can go.
 */
function ActionCard({ request, asks }: { request: ActionRequest; asks: Asks }) {
  const id = useId();
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [held, setHeld] = useState(false);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), MINUTE_MS);
    return () => clearInterval(timer);
  }, []);

  const names = actionNames(request).map((name) => plainText(name, 120) || ACTION_STRINGS.missing);
  const message = plainLines(request.text ?? "", MAX_ACTION_TEXT);
  const binding = request.binding;

  const submit = async (decision: Parameters<Asks["decide"]>[1]) => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    const result = await asks.decide(request, decision);
    setBusy(false);
    if (result === "failed") setFailed(true);
    if (result === "held") setHeld(true);
  };

  return (
    <section
      aria-labelledby={`${id}-title`}
      data-action-card=""
      data-ask-id={request.id}
      className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4"
    >
      <p id={`${id}-title`} className="text-headline">{ACTION_STRINGS.title(joinNames(names))}</p>
      <p className="text-callout text-muted-foreground">{ACTION_STRINGS.label}</p>
      <p className="whitespace-pre-wrap break-words rounded-xl border border-border px-3 py-2 text-body" data-action-text="">{message}</p>
      <p className="text-callout text-muted-foreground">{askedAgo(now - Date.parse(request.askedAt))}</p>
      {request.outside ? <p className="text-callout" data-action-outside="">{ACTION_STRINGS.outside}</p> : null}
      <p className="text-callout text-muted-foreground">{ACTION_STRINGS.footer}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={busy || held || !binding || !message} onClick={() => { if (binding) void submit({ decision: "approve", binding }); }}>{ACTION_STRINGS.send}</Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => void submit({ decision: "decline" })}>{ACTION_STRINGS.decline}</Button>
      </div>
      <CardComments request={request} asks={asks} isAction />
      {failed ? <p role="alert" className="text-callout text-muted-foreground">{ACTION_STRINGS.sendFailed}</p> : null}
      {held ? <p role="alert" className="text-callout" data-action-held="">{ACTION_STRINGS.held}</p> : null}
    </section>
  );
}

/**
 * One-tap confirmation card for a mutating secret-backed call after private/outside reads.
 * Displays exact method, host, path, secretName, and bounded body preview (never obscured by model summary).
 */
function SecretCallActionCard({ request, asks }: { request: ActionRequest; asks: Asks }) {
  const id = useId();
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), MINUTE_MS);
    return () => clearInterval(timer);
  }, []);

  const sc = request.secretCall;
  if (!sc) return null;
  const binding = request.binding;
  const preview = sc.bodyPreview ? plainLines(sc.bodyPreview, 500) : "";

  const submit = async (decision: Parameters<Asks["decide"]>[1]) => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    const result = await asks.decide(request, decision);
    setBusy(false);
    if (result === "failed") setFailed(true);
  };

  return (
    <section
      aria-labelledby={`${id}-title`}
      data-secret-call-card=""
      data-ask-id={request.id}
      className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4"
    >
      <p id={`${id}-title`} className="text-headline">{ACTION_STRINGS.secretCallTitle(sc.method, sc.host)}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-callout">
        <dt className="text-muted-foreground">{ACTION_STRINGS.secretCallPath}</dt>
        <dd className="break-all font-mono text-foreground" data-secret-call-path="">{sc.path}</dd>
        <dt className="text-muted-foreground">{ACTION_STRINGS.secretCallSecret}</dt>
        <dd className="font-mono text-foreground" data-secret-call-name="">{sc.secretName}</dd>
      </dl>
      {preview ? (
        <div className="flex flex-col gap-1">
          <p className="text-callout text-muted-foreground">{ACTION_STRINGS.secretCallBody}</p>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border px-3 py-2 font-mono text-callout" data-secret-call-body="">{preview}</pre>
        </div>
      ) : null}
      <p className="text-callout text-muted-foreground">{askedAgo(now - Date.parse(request.askedAt))}</p>
      {request.outside ? <p className="text-callout" data-action-outside="">{ACTION_STRINGS.outside}</p> : null}
      <p className="text-callout text-muted-foreground">{ACTION_STRINGS.secretCallFooter}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={busy || !binding} onClick={() => { if (binding) void submit({ decision: "approve", binding }); }}>
          {ACTION_STRINGS.secretCallAllowOnce}
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => void submit({ decision: "decline" })}>
          {ACTION_STRINGS.secretCallDecline}
        </Button>
      </div>
      <CardComments request={request} asks={asks} isAction />
      {failed ? <p role="alert" className="text-callout text-muted-foreground">{ACTION_STRINGS.sendFailed}</p> : null}
    </section>
  );
}

/** What a proposal card collapses to, from the latest read of its request. */
function actionOutcomeText(request: ActionRequest): string | null {
  if (request.action === "secret_call" && request.secretCall) {
    const { method, host } = request.secretCall;
    if (request.state === "sending") return ACTION_STRINGS.secretCallSending;
    if (request.state === "declined") return ACTION_STRINGS.secretCallDeclined;
    if (request.state === "expired") return ACTION_STRINGS.secretCallExpired;
    if (request.state !== "done") return null;
    return request.secretOk === false ? ACTION_STRINGS.secretCallFailed(method, host) : ACTION_STRINGS.secretCallDone(method, host);
  }
  const nameOf = new Map(request.targets.map((target) => [target.key, plainText(target.name ?? "", 120) || ACTION_STRINGS.missing]));
  if (request.state === "sending") return ACTION_STRINGS.sending;
  if (request.state === "declined") return ACTION_STRINGS.declined;
  if (request.state === "expired") return ACTION_STRINGS.expired;
  if (request.state !== "done") return null;
  const outcomes = request.outcomes ?? [];
  const sent = outcomes.filter((outcome) => outcome.delivered).map((outcome) => nameOf.get(outcome.key) ?? ACTION_STRINGS.missing);
  const failed = outcomes.filter((outcome) => !outcome.delivered).map((outcome) => nameOf.get(outcome.key) ?? ACTION_STRINGS.missing);
  if (sent.length === 0) return ACTION_STRINGS.notSent;
  return failed.length === 0 ? ACTION_STRINGS.sent(joinNames(sent)) : ACTION_STRINGS.partly(joinNames(sent), joinNames(failed));
}

const APP_LINES = { answered: COPY.lineAnswered, declined: COPY.lineDeclined, stopped: COPY.lineStopped, expired: COPY.lineExpired } as const;

export type AppLineDecision = keyof typeof APP_LINES | "approved" | "revoked" | "ended";

/** A secret request's chat line, which names the secret; null when the line has nothing to name. */
function secretLineText(decision: AppLineDecision, secret: SecretLine): string | null {
  switch (decision) {
    case "approved": return secret.until ? SECRET_STRINGS.lineApproved(secret.name, secretWith(secret), secretDate(secret.until)) : null;
    case "revoked": return SECRET_STRINGS.lineRevoked(secret.name);
    case "declined": return SECRET_STRINGS.lineDeclined(secret.name);
    case "expired": return SECRET_STRINGS.lineExpired(secret.name);
    case "ended": return SECRET_STRINGS.lineEnded(secret.name);
    default: return null;
  }
}

/**
 * What the app shows in the chat for the owner's decision on a request or proposal card, in a muted style so it is not
 * taken for words the owner typed. A "not now" or decline the owner just gave is already on the card, which collapses
 * to it; once the card is gone (a reload), the line is what is left. An expired request, or a secret's access that
 * ended, has no message to Main: its line is only for the owner, and only for a request the owner saw in this chat. A
 * proposal's line names its recipients when this page knows them.
 */
export function AppLine({ decision, live, secret, names, secretCall }: { decision: AppLineDecision | "action_approved" | "action_declined" | "access_granted"; live: boolean; secret?: SecretLine; names?: readonly string[]; secretCall?: { method: string; host: string } }) {
  if (decision === "access_granted") {
    return <p className="self-end text-callout text-muted-foreground" data-app-line="access_granted">{ACCESS_OFFER_STRINGS.continuingLine}</p>;
  }
  if (decision === "action_approved" || decision === "action_declined") {
    if (secretCall) {
      const method = plainText(secretCall.method, 16) || "POST";
      const host = plainText(secretCall.host, 200) || "the service";
      const text = decision === "action_approved" ? ACTION_STRINGS.secretCallLineAllowed(method, host) : ACTION_STRINGS.secretCallLineDeclined(method, host);
      return <p className="self-end text-callout text-muted-foreground" data-app-line={decision}>{text}</p>;
    }
    const recipients = names?.length ? joinNames(names.map((name) => plainText(name, 120) || ACTION_STRINGS.missing)) : ACTION_STRINGS.otherBots;
    const text = decision === "action_approved" ? ACTION_STRINGS.lineSent(recipients) : ACTION_STRINGS.lineDeclined(recipients);
    return <p className="self-end text-callout text-muted-foreground" data-app-line={decision}>{text}</p>;
  }
  if (decision === "declined" && live) return null;
  const text = secret ? secretLineText(decision, secret) : decision in APP_LINES ? APP_LINES[decision as keyof typeof APP_LINES] : null;
  if (!text) return null;
  return <p className="self-end text-callout text-muted-foreground" data-app-line={decision}>{text}</p>;
}

/**
 * The cards for Main's pending questions and proposals, one per request. `outcomes` is for Main's chat: what became
 * of a card the owner was looking at. Home leaves it out, so a resolved request there just goes away.
 */
export function AskCards({ asks, outcomes = false, undoSeconds }: { asks: Asks; outcomes?: boolean; undoSeconds?: number }) {
  const effectiveUndoSeconds = undoSeconds ?? TCAP_CARD_UNDO_SECONDS;
  const [undoActive, setUndoActive] = useState(false);
  const [failedIds, setFailedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [restoredDrafts, setRestoredDrafts] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [drawerNow, setDrawerNow] = useState(Date.now);
  const hasSnoozed = (asks.snoozed?.length ?? 0) > 0;
  useEffect(() => {
    if (!hasSnoozed) return;
    setDrawerNow(Date.now());
    const timer = setInterval(() => setDrawerNow(Date.now()), MINUTE_MS);
    return () => clearInterval(timer);
  }, [hasSnoozed]);

  const undoBar = useUndoBar(() => {}, undefined, { undoSeconds: effectiveUndoSeconds });

  const markFailed = (id: string) => {
    setFailedIds((current) => new Set([...current, id]));
  };
  const clearFailed = (id: string) => {
    setFailedIds((current) => {
      if (!current.has(id)) return current;
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  };
  const saveRestoredDraft = (id: string, draft: string) => {
    setRestoredDrafts((current) => new Map(current).set(id, draft));
  };
  const clearRestoredDraft = (id: string) => {
    setRestoredDrafts((current) => {
      if (!current.has(id)) return current;
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  };

  const queueUndo: QueueAskUndo = (request, decision, label, draftToRestore) => {
    setUndoActive(true);
    clearFailed(request.id);
    clearRestoredDraft(request.id);
    undoBar.push({
      key: request.id,
      text: label,
      announce: COPY.undoAnnounce(label, effectiveUndoSeconds),
      sendNow: true,
      undo: draftToRestore !== undefined ? () => saveRestoredDraft(request.id, draftToRestore) : undefined,
      commit: async () => {
        const result = await asks.decide(request, decision);
        if (result === "failed") {
          markFailed(request.id);
          if (draftToRestore !== undefined) saveRestoredDraft(request.id, draftToRestore);
        } else if (result === "terms_changed") {
          clearFailed(request.id);
          if (draftToRestore !== undefined) saveRestoredDraft(request.id, draftToRestore);
        } else {
          clearFailed(request.id);
          clearRestoredDraft(request.id);
        }
      },
    });
  };

  if (asks.support !== "yes") return null;
  const visiblePending = asks.pending.filter((request) => !undoBar.hidden(request.id));
  const snoozedItems: LaterTodayItem[] = (asks.snoozed ?? []).map((item) => ({
    key: item.id,
    title: plainText(item.question ?? "", MAX_QUESTION) || COPY.asking,
    author: BOTS_STRINGS.mainName,
    reason: item.snoozedUntil ? COPY.laterBackAt(dueTime(item.snoozedUntil, drawerNow)) : COPY.later,
    onOpen: () => { void asks.snooze?.(item, null); },
  }));

  return (
    <>
      {asks.stopped ? <p className="text-callout text-muted-foreground" data-ask-stopped="">{COPY.stopped}</p> : null}
      {visiblePending.map((request) => request.kind === "action"
        ? request.action === "secret_call"
          ? <SecretCallActionCard key={request.id} request={request} asks={asks} />
          : <ActionCard key={request.id} request={request} asks={asks} />
        : (
          <AskCard
            key={request.id}
            request={request}
            asks={asks}
            useUndo={undoSeconds !== undefined ? undoSeconds > 0 : Boolean(request.termsOf)}
            queueUndo={queueUndo}
            initialDraft={restoredDrafts.get(request.id)}
            externalFailed={failedIds.has(request.id)}
            clearExternalFailed={() => clearFailed(request.id)}
          />
        ))}
      {snoozedItems.length > 0 ? (
        <LaterTodayDrawer
          items={snoozedItems}
          title={COPY.laterDrawerTitle}
          subtitle={COPY.laterDrawerNote}
        />
      ) : null}
      {outcomes
        ? asks.outcomes.map((outcome) => {
          if (outcome.kind === "action") {
            const text = actionOutcomeText(outcome.request);
            return text ? <p key={outcome.id} className="text-callout text-muted-foreground" data-action-outcome={outcome.request.state}>{text}</p> : null;
          }
          const { id, kind } = outcome;
          return kind === "declined" ? (
            <p key={id} className="text-callout text-muted-foreground" data-ask-outcome={kind}>{COPY.declined}</p>
          ) : (
            <Fragment key={id}>
              <p className="text-callout text-muted-foreground" data-ask-outcome={kind}>{COPY.expired}</p>
              <AppLine decision="expired" live />
            </Fragment>
          );
        })
        : null}
      {undoActive ? <SendPills items={undoBar.pills} /> : null}
    </>
  );
}

/** Settings: Main's questions on or off. Nothing shows until the service says it has them. */
export function AsksToggle({ asks }: { asks: Asks }) {
  const id = useId();
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  if (asks.support !== "yes") return null;
  return (
    <div className="flex flex-col gap-1" data-bots-asks="">
      <label className="flex min-h-11 cursor-pointer items-start gap-3">
        <input
          type="checkbox"
          checked={asks.enabled}
          disabled={saving}
          aria-describedby={`${id}-help`}
          onChange={(event) => {
            const next = event.target.checked;
            setSaving(true);
            setFailed(false);
            void asks.setEnabled(next).then((result) => { setSaving(false); if (result === "failed") setFailed(true); });
          }}
          className="mt-1 size-4 shrink-0 accent-primary"
        />
        <span className="text-body">{COPY.toggleLabel}</span>
      </label>
      <p id={`${id}-help`} className="text-callout text-muted-foreground">{COPY.toggleHelp}</p>
      {failed ? <p role="alert" className="text-callout text-muted-foreground">{COPY.toggleFailed}</p> : null}
    </div>
  );
}
