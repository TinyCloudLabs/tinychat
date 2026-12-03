// Approve several (Sam): pick some low-risk cards in Needs you and approve them in one go. Only cards that opt in
// (`payload.batch`) and pass the risk rule in cardLifecycle.ts are offered; everything else keeps its own tap. Nothing
// is preselected, a confirm step lists exactly what will be sent, and each card is sent as its own ordinary answer
// (the same signed write as a tap), so each one succeeds or fails on its own and says so.
import { useEffect, useId, useRef, useState } from "react";
import { CheckIcon, TriangleAlertIcon } from "lucide-react";

export interface BatchItem {
  key: string;
  title: string;
  agent: string;
  /** The approve option's label, as the owner sees it. */
  choiceLabel: string;
}

export type BatchResult = { ok: true } | { ok: false; reason: string };

export const BATCH_COPY = {
  open: "Approve several",
  openLabel: (count: number) => `Approve several: ${count} low-risk ${count === 1 ? "card" : "cards"} can be approved together`,
  heading: "Approve several",
  explain: "Only low-risk cards their agents marked for batch approval are listed. Spend, access, send, publish, ship and rule cards, P0 and P1, and urgent cards always need their own tap.",
  review: (count: number) => count ? `Review ${count}` : "Review",
  confirmHeading: (count: number) => `Approve ${count} ${count === 1 ? "card" : "cards"}?`,
  confirmExplain: "Each card is sent to its agent as its own answer. You can't undo an answer after it's sent.",
  approve: (count: number) => `Approve ${count}`,
  back: "Back",
  cancel: "Cancel",
  sending: "Sending…",
  resultsHeading: (sent: number, failed: number) => failed ? `${sent} sent, ${failed} not sent` : `${sent} sent`,
  retry: (count: number) => `Try ${count} again`,
  done: "Done",
  none: "Select at least one card.",
} as const;

type Step = "select" | "confirm" | "sending" | "results";

export function BatchApprove({ items, onApprove, onClose }: {
  /** The cards that can be approved together right now. */
  items: readonly BatchItem[];
  /** Sends one ordinary answer per card; each result is that card's own. */
  onApprove: (keys: readonly string[]) => Promise<Record<string, BatchResult>>;
  onClose: () => void;
}) {
  const [step, setStep] = useState<Step>("select");
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [results, setResults] = useState<Record<string, BatchResult>>({});
  const headingRef = useRef<HTMLHeadingElement>(null);
  const id = useId();
  const chosen = items.filter((item) => selected.has(item.key));
  // Each step's heading takes focus, so a screen reader and the keyboard start at the top of what changed.
  useEffect(() => { headingRef.current?.focus(); }, [step]);
  function toggle(key: string) {
    setSelected((current) => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  }
  async function send(keys: readonly string[]) {
    setStep("sending");
    const outcome = await onApprove(keys).catch(() => Object.fromEntries(keys.map((key) => [key, { ok: false, reason: "Couldn't send." } as BatchResult])));
    setResults((current) => ({ ...current, ...outcome }));
    setStep("results");
  }
  const button = "inline-flex min-h-11 items-center justify-center rounded-full px-4 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 fine:min-h-9";
  const primary = `${button} bg-foreground text-background`;
  const quiet = `${button} border border-border`;
  const failedKeys = Object.entries(results).filter(([, result]) => !result.ok).map(([key]) => key);
  const sentCount = Object.values(results).filter((result) => result.ok).length;
  // A sent card leaves Needs you (and this list); its name stays for the results.
  const names = useRef(new Map<string, BatchItem>());
  for (const item of items) names.current.set(item.key, item);
  const nameOf = (key: string) => names.current.get(key);
  const retryable = failedKeys.filter((key) => items.some((item) => item.key === key));
  return <section aria-labelledby={`${id}-heading`} className="mb-3 rounded-2xl border border-border bg-card p-4 text-sm" onKeyDown={(event) => {
    if (event.key === "Escape" && step !== "sending") { event.preventDefault(); onClose(); }
  }}>
    {step === "select" && <>
      <h3 id={`${id}-heading`} ref={headingRef} tabIndex={-1} className="text-[15px] font-semibold focus:outline-none">{BATCH_COPY.heading}</h3>
      <p className="mt-1 text-[13px] leading-[1.45] text-muted-foreground">{BATCH_COPY.explain}</p>
      <fieldset className="mt-3">
        <legend className="sr-only">Cards to approve</legend>
        <ul className="divide-y divide-border">
          {items.map((item) => <li key={item.key}>
            <label className="flex min-h-11 cursor-pointer items-start gap-3 py-2">
              <input type="checkbox" checked={selected.has(item.key)} onChange={() => toggle(item.key)} className="mt-0.5 size-5 shrink-0 accent-foreground" />
              <span className="min-w-0"><span className="block break-words font-medium">{item.title}</span>
                <span className="block text-[12.5px] text-muted-foreground">{item.agent} · {item.choiceLabel}</span></span>
            </label>
          </li>)}
        </ul>
      </fieldset>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" className={primary} disabled={!chosen.length} aria-describedby={chosen.length ? undefined : `${id}-none`} onClick={() => setStep("confirm")}>{BATCH_COPY.review(chosen.length)}</button>
        <button type="button" className={quiet} onClick={onClose}>{BATCH_COPY.cancel}</button>
        {!chosen.length && <span id={`${id}-none`} className="text-xs text-muted-foreground">{BATCH_COPY.none}</span>}
      </div>
    </>}
    {step === "confirm" && <>
      <h3 id={`${id}-heading`} ref={headingRef} tabIndex={-1} className="text-[15px] font-semibold focus:outline-none">{BATCH_COPY.confirmHeading(chosen.length)}</h3>
      <p className="mt-1 text-[13px] leading-[1.45] text-muted-foreground">{BATCH_COPY.confirmExplain}</p>
      <ul className="mt-3 list-disc space-y-1 pl-5">{chosen.map((item) => <li key={item.key} className="break-words"><span className="font-medium">{item.title}</span> <span className="text-muted-foreground">· {item.choiceLabel}</span></li>)}</ul>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={primary} onClick={() => void send(chosen.map((item) => item.key))}>{BATCH_COPY.approve(chosen.length)}</button>
        <button type="button" className={quiet} onClick={() => setStep("select")}>{BATCH_COPY.back}</button>
      </div>
    </>}
    {step === "sending" && <h3 id={`${id}-heading`} ref={headingRef} tabIndex={-1} aria-live="polite" className="text-[15px] font-semibold focus:outline-none">{BATCH_COPY.sending}</h3>}
    {step === "results" && <>
      <h3 id={`${id}-heading`} ref={headingRef} tabIndex={-1} className="text-[15px] font-semibold focus:outline-none">{BATCH_COPY.resultsHeading(sentCount, failedKeys.length)}</h3>
      <ul role="status" aria-live="polite" className="mt-2 space-y-1">
        {Object.entries(results).map(([key, result]) => <li key={key} className="flex items-start gap-2">
          {result.ok ? <CheckIcon aria-hidden className="mt-0.5 size-4 shrink-0" /> : <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />}
          <span className="min-w-0 break-words"><span className="font-medium">{nameOf(key)?.title ?? "A card"}</span>: {result.ok ? "Sent" : `Not sent. ${result.reason}`}</span>
        </li>)}
      </ul>
      <div className="mt-3 flex flex-wrap gap-2">
        {!!retryable.length && <button type="button" className={quiet} onClick={() => void send(retryable)}>{BATCH_COPY.retry(retryable.length)}</button>}
        <button type="button" className={primary} onClick={onClose}>{BATCH_COPY.done}</button>
      </div>
    </>}
  </section>;
}
