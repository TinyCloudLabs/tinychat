// Answering a feed card with one tap: the tap chooses, the answer waits UNDO_SECONDS with Undo in its row, then it
// is sent. Plain cards (HomeFeedEntries.tsx) and typed asks (SitrepCard.tsx) share these rows and their words. The
// wait itself is the caller's `usePendingSend` (cardKit.tsx): the caller calls `start(label, run)` from `onChoose`
// and passes the countdown down as `pending`, so the view-change registry, pagehide and the stale-card guard apply.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { PencilIcon } from "lucide-react";
import { ComposerField } from "./ComposerField";
import { StatefulSendButton, type SendState } from "./StatefulSendButton";
import { displayOptions, UNDO_SECONDS } from "./cardKit";
import { useOriginMoveDeferral } from "@/shell/OriginMoveNotice";
import { holdsTypedWords } from "@/shell/unsavedWork";

/** What a send control reads while its answer waits (`seconds` left) or is being sent (null), naming who gets it (`to`). */
export const sendingLabel = (seconds: number | null, verb = "Sending", to?: string) => seconds === null ? "Sending…" : `${verb}${to ? ` to ${to}` : ""} in ${seconds}s`;

/** The line a card keeps once its answer is sent: what was chosen (by the owner or by their rule), or else what was written. */
export const answerSummary = (label?: string, text?: string, byRule = false) => label ? `${byRule ? "Your rule answered" : "You chose"} ${label}` : `You answered “${text}”`;

export interface AnswerOption {
  id: string; label: string; detail?: string; cost?: string;
  /** "Request edits": a tap opens a text box in this option's slot (`editor`), prefilled with the agent's draft. */
  editable?: boolean;
  invalidEdit?: boolean;
}

/** The last entry of every option list: it opens a box to write your own answer. Its id is the `choiceId` of a written answer's countdown. */
export const OWN_OPTION: AnswerOption = { id: "own-answer", label: "Your own answer" };

/**
 * A question's options as buttons (design mock): one outlined button per option, 44px tall at least, one per row and
 * full width on every screen, stacked for legibility, with "Suggested" under the label of the one its agent recommends
 * (`suggested`, or else an option whose label ends in "(Recommended)"; the marker comes off the label, as in
 * `displayOptions`). The chosen one stays pressed; while its answer waits (`pending`) or is being saved (`saving`) it
 * reads as the wait, with Undo and a line that runs out, and the others dim. "Your own answer" is the last button:
 * tapping it turns that same slot into the text field (no extra element appears below), and Cancel turns it back.
 */
export function AnswerOptions({ options: given, suggested: recommended, pending, saving, chosen, disabled = false, own, editor, note, recipient, onChoose, onUndo, onSendNow }: {
  options: readonly AnswerOption[];
  /** The option the agent recommends. */
  suggested?: string;
  /** The countdown from `usePendingSend`: which option waits, and its seconds left. */
  pending?: { choiceId: string; seconds: number } | null;
  /** The option whose save is running, after its countdown ended. */
  saving?: string;
  /** An option that stays pressed with no wait, such as one whose save failed and can be retried. */
  chosen?: string;
  /** Every button off: a stale or closed card. */
  disabled?: boolean;
  /** "Your own answer" as the last entry: while `open` its slot holds `box` (the text and Send) in place of the button; `onOpen(true)` opens it. */
  own?: { open: boolean; onOpen: (open: boolean) => void; box: ReactNode };
  /** An editable option whose text box is open: its slot holds `box` in place of the button, as "Your own answer" does. */
  editor?: { choiceId: string; box: ReactNode };
  /** Small text on its own line under the buttons, such as when the question expires. */
  note?: string;
  recipient?: string;
  /** A tap on an option, with its label as the owner sees it (for `usePendingSend.start`). Never called for the own row. */
  onChoose: (choiceId: string, label: string) => void;
  onUndo: () => void;
  /** Optional flush callback to send immediately when Enter is pressed on an active countdown. */
  onSendNow?: () => void;
}) {
  const { options: shown, suggested } = displayOptions(given, recommended);
  const options = own ? [...shown, OWN_OPTION] : shown;
  const waitingId = pending?.choiceId ?? saving;
  // What a screen reader hears: the wait when it starts, and "Undone" after Undo here, until the next wait.
  const [undone, setUndone] = useState(false);
  if (pending && undone) setUndone(false);
  const waiting = waitingId !== undefined;
  const waitingLabel = options.find((option) => option.id === waitingId)?.label;
  function undo() { setUndone(true); onUndo(); }
  // A text box that closes without starting a wait (Cancel, Escape) gives focus back to the button it replaced, so it
  // never drops to the page. A send moves focus to Undo instead (its autoFocus), so this only acts on a lost focus.
  const writingId = own?.open ? OWN_OPTION.id : editor?.choiceId;
  const lastWriting = useRef(writingId);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  useEffect(() => {
    const was = lastWriting.current;
    lastWriting.current = writingId;
    if (was === undefined || writingId !== undefined || waiting) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    buttons.current.get(was)?.focus();
  }, [writingId, waiting]);
  const buttonRef = (id: string) => (node: HTMLButtonElement | null) => { if (node) buttons.current.set(id, node); else buttons.current.delete(id); };
  function choose(option: AnswerOption) {
    // A tap during the wait would flush the waiting answer and start another: nothing changes until it is sent or undone.
    if (waiting || disabled) return;
    if (option === OWN_OPTION) own?.onOpen(!own.open);
    else onChoose(option.id, option.label);
  }
  function onKeyDown(event: KeyboardEvent) {
    if (!pending) return;
    if (event.key === "Escape") { event.preventDefault(); undo(); return; }
    if (event.key === "Enter" && onSendNow && !(event.target as HTMLElement | null)?.closest("[data-option-undo]")) {
      event.preventDefault();
      onSendNow();
    }
  }
  const status = pending && waitingLabel ? `Your answer, ${waitingLabel}, sends in ${UNDO_SECONDS} seconds. Undo is available until then.` : saving ? "Sending…" : undone ? "Undone. Nothing was sent." : "";
  return <fieldset className="text-sm" onKeyDown={onKeyDown}>
    <legend className="sr-only">Choose an option</legend>
    {recipient && <p className="mb-2 break-words text-sm text-muted-foreground">Your answer goes to <bdi className="font-medium text-foreground">{recipient}</bdi></p>}
    <div className="grid gap-2">
    {options.map((option, index) => {
      if (option.invalidEdit) return <p key={option.id} className="break-words px-3.5 py-2 text-sm text-muted-foreground">
        <bdi className="font-medium">{option.label}</bdi> · Editing unavailable. Ask the agent to resend this card.
      </p>;
      const held = waitingId === option.id;
      const isOwn = option === OWN_OPTION;
      const writing = (isOwn && !!own?.open) || editor?.choiceId === option.id;
      const pressed = held || (!waiting && chosen === option.id);
      const off = disabled || (waiting && !held);
      const keyHint = !isOwn && index < 4 ? String(index + 1) : undefined;
      const shell = writing && !held ? "" : isOwn && !pressed ? "bg-muted" : `bg-background ring-inset ${pressed ? "bg-selected ring-[1.5px] ring-foreground" : "ring-1 ring-muted-foreground"}`;
      return <div key={option.id} className={`relative min-w-0 rounded-xl ${shell} ${off ? "opacity-50" : ""}`}>
        {writing
          ? <div className={held ? "invisible" : ""}>{isOwn ? own?.box : editor?.box}</div>
          : isOwn
            ? <button ref={buttonRef(option.id)} type="button" aria-pressed={false} disabled={off} onClick={() => choose(option)} className="flex min-h-11 w-full items-center gap-2 rounded-xl px-3.5 text-left text-sm font-medium hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring fine:min-h-9"><PencilIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />{option.label}</button>
            : <button ref={buttonRef(option.id)} type="button" aria-pressed={pressed} aria-keyshortcuts={keyHint} data-key-hint={keyHint} disabled={off} onClick={() => choose(option)} className={`relative flex min-h-11 w-full flex-col justify-center gap-px rounded-xl px-3.5 py-[9px] text-left transition-[background-color,transform] hover:bg-muted active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:hover:bg-transparent disabled:active:scale-100 ${keyHint ? "fine:pr-9 fine:after:pointer-events-none fine:after:absolute fine:after:right-3 fine:after:top-1/2 fine:after:-translate-y-1/2 fine:after:rounded fine:after:border fine:after:border-border fine:after:px-1.5 fine:after:py-0.5 fine:after:font-mono fine:after:text-[11px] fine:after:leading-none fine:after:text-muted-foreground fine:after:content-[attr(data-key-hint)]" : ""} ${held ? "invisible" : ""}`}>
              <span className="min-w-0 break-words text-[13.5px] font-semibold leading-[17px]">{option.label}</span>
              {suggested === option.id && <span className="block text-[11px] leading-[14px] text-muted-foreground">Suggested</span>}
              {option.detail && <span className="block break-words text-[12.5px] leading-[1.35] text-muted-foreground">{option.detail}</span>}
              {option.cost && <span className="block text-xs">Cost: {option.cost}</span>}
              {option.editable && <span className="flex items-center gap-1 text-[11px] leading-[14px] text-muted-foreground"><PencilIcon aria-hidden className="size-3" />Edit before sending</span>}
            </button>}
        {/* The wait lies over the button, which keeps its size: nothing moves while Undo is on offer. The label never
            shortens; the countdown does. A screen reader hears the full status line below instead. */}
        {held && <div className="pointer-events-none absolute inset-0 flex items-center gap-2 overflow-hidden rounded-xl pl-3.5 pr-2">
          {/* Working: a ring while the answer waits or is being saved; the check is the answered panel that replaces these rows. */}
          <span aria-hidden className="size-4 shrink-0 rounded-full border-2 border-foreground/25 border-t-foreground motion-safe:animate-spin motion-safe:[animation-duration:0.8s]" />
          <span aria-hidden className="min-w-0 truncate font-semibold">{option.label}</span>
          <span aria-hidden className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">{pending ? `Sends in ${pending.seconds}s` : "Sending…"}</span>
          {/* Focus moves to Undo when the wait starts, so Enter or Escape undoes from the keyboard. */}
          {pending && <button type="button" data-option-undo="" autoFocus onClick={undo} className="pointer-events-auto min-h-10 shrink-0 rounded-lg border border-border bg-background px-3 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Undo</button>}
          {pending && <span aria-hidden className="absolute inset-x-0 bottom-0 h-0.5 bg-foreground motion-safe:animate-out motion-safe:slide-out-to-left motion-safe:ease-linear motion-safe:fill-mode-forwards motion-reduce:hidden" style={{ animationDuration: `${UNDO_SECONDS}s` }} />}
        </div>}
      </div>;
    })}
    </div>
    {note && <p className="mt-2 text-xs leading-4 tabular-nums text-muted-foreground">{note}</p>}
    <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{status}</p>
  </fieldset>;
}

/**
 * What "Your own answer" opens: one field with Cancel and Send inside it (Sam, 23:35Z). Send starts the same countdown
 * as a tap (the caller calls `start` with `OWN_OPTION.id` as the pending choice); the real save runs later in the
 * caller, so the caller passes `state` for that save (sending/error) and `onRetry` to re-run it after a failure.
 * `onCancel` clears the words and closes the box; it steps aside while the answer counts down or saves (Undo is how
 * to take that back).
 */
export function OwnAnswerBox({ text, disabled, onText, onSend, onCancel, state = "idle", onRetry }: {
  text: string; disabled: boolean; onText: (text: string) => void; onSend: () => void; onCancel?: () => void;
  state?: SendState; onRetry?: () => void;
}) {
  // While the answer waits out its countdown, the option row above is the only status, so Send steps aside; it
  // comes back to show the save itself (sending, or "Couldn't send · Retry").
  const holding = disabled && state === "idle";
  // Words written and not yet sent exist only in this page: a held tinycloud.chat page does not move under them.
  useOriginMoveDeferral(holdsTypedWords(text));
  return <ComposerField autoFocus label={OWN_OPTION.label} placeholder={OWN_OPTION.label} value={text} onValue={onText} disabled={disabled} onCancel={disabled ? undefined : onCancel}
    send={!holding && <StatefulSendButton compact state={state} disabled={disabled || !text.trim()} onSend={state === "error" ? (onRetry ?? onSend) : onSend} />} />;
}

/**
 * "Request edits": the agent's draft in a text box, with a count of characters left, Cancel and Send. Send starts the
 * same countdown as a tap; the words go with the choice as the answer's `text`. The words are plain text throughout:
 * never parsed as HTML or markdown here, and the limit holds here, in the store, and where the answer is saved.
 */
export function EditAnswerBox({ label, text, maxLength, placeholder, disabled, onText, onSend, onCancel, state = "idle", onRetry }: {
  /** The option's label, for the field's accessible name. */
  label: string;
  text: string; maxLength: number; placeholder?: string; disabled: boolean;
  onText: (text: string) => void; onSend: () => void; onCancel?: () => void;
  state?: SendState; onRetry?: () => void;
}) {
  const holding = disabled && state === "idle";
  useOriginMoveDeferral(holdsTypedWords(text));
  const left = maxLength - text.length;
  const over = left < 0;
  // Said aloud only near the limit and past it, not on every key.
  const near = left <= Math.max(20, Math.floor(maxLength * 0.1));
  return <div className="space-y-1">
    <ComposerField autoFocus label={`${label}: edit the draft`} placeholder={placeholder ?? "Edit the draft"} value={text} onValue={onText} disabled={disabled} onCancel={disabled ? undefined : onCancel}
      send={!holding && <StatefulSendButton compact state={state} disabled={disabled || !text.trim() || over} onSend={state === "error" ? (onRetry ?? onSend) : onSend} />} />
    <p className={`px-3 text-xs tabular-nums ${over ? "font-medium text-destructive" : "text-muted-foreground"}`} {...(near ? { "aria-live": "polite" as const } : {})}>
      {over ? `${-left} over the ${maxLength}-character limit` : `${left} characters left`}
    </p>
  </div>;
}
