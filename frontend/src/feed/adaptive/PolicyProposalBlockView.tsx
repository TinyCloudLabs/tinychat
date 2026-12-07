import { useMemo, useState } from "react";
import { CheckIcon, EyeIcon, SparklesIcon } from "lucide-react";
import { focusRing } from "../cardKit";
import { diffPolicies, summarizePolicyWindows } from "./compiler";
import type { FeedPolicyV1, PolicyProposalPayload } from "./types";
import "../blocks/tokens.css";

export interface PolicyProposalBlockViewProps {
  proposal: PolicyProposalPayload;
  currentPolicy: FeedPolicyV1 | null;
  onPreview?: (proposal: PolicyProposalPayload) => void;
  onApply?: (proposal: PolicyProposalPayload) => Promise<void> | void;
}

/**
 * Renders an inline Feed Tuner algorithm proposal (`payload.policyProposal`) with a clean diff
 * and one-tap Preview / Apply buttons. Applying runs in the owner's browser (`saveFeedPolicy`)
 * so `threads.feed_policy` stays strictly owner-written while Tuner agents can ship real updates.
 */
export function PolicyProposalBlockView({
  proposal,
  currentPolicy,
  onPreview,
  onApply,
}: PolicyProposalBlockViewProps) {
  const [applying, setApplying] = useState(false);
  const [applied, setApplied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const diffLines = useMemo(
    () => diffPolicies(proposal.policy, currentPolicy),
    [proposal.policy, currentPolicy],
  );
  const windows = useMemo(
    () => summarizePolicyWindows(proposal.policy),
    [proposal.policy],
  );

  const handleApply = async () => {
    if (!onApply || applying) return;
    setApplying(true);
    setError(null);
    try {
      await onApply(proposal);
      setApplied(true);
    } catch {
      setError("Could not apply this algorithm. Try again.");
    } finally {
      setApplying(false);
    }
  };

  return (
    <div
      data-policy-proposal-block=""
      className="mt-3 space-y-3.5 rounded-[20px] border border-[var(--af-accent-border)]/25 bg-[var(--af-bg-surface)] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="af-status-pill af-status-pill--accent inline-flex items-center gap-1">
            <SparklesIcon aria-hidden className="size-3 shrink-0" />
            Feed algorithm proposal
          </span>
          <span className="text-[14px] font-medium text-[var(--af-ink-primary)]">
            {proposal.policy.name}
          </span>
        </div>
        {applied && (
          <span role="status" className="af-status-pill af-status-pill--ok inline-flex items-center gap-1">
            <CheckIcon aria-hidden className="size-3 shrink-0" />
            Applied
          </span>
        )}
      </div>

      {proposal.summary && (
        <p className="text-[13.5px] leading-[20px] text-[var(--af-ink-secondary)]">
          {proposal.summary}
        </p>
      )}

      {diffLines.length > 0 && (
        <ul className="space-y-1.5 text-[13px] leading-[18px] text-[var(--af-ink-primary)]">
          {diffLines.map((line, index) => (
            <li key={index} className="flex items-start gap-2">
              <span aria-hidden="true" className="text-[var(--af-accent)]">•</span>
              <span>{line}</span>
            </li>
          ))}
        </ul>
      )}

      <div className="grid grid-cols-1 gap-2 border-t border-[var(--af-border-subtle)] pt-3 sm:grid-cols-2">
        {windows.map((win) => (
          <div key={win.windowId} className="min-w-0">
            <div className="flex items-center gap-1.5">
              <p className="text-[12px] font-medium text-[var(--af-ink-primary)]">
                {win.label}{" "}
                <span className="tnum font-normal text-[var(--af-ink-meta)]">{win.range}</span>
              </p>
              {win.quiet && (
                <span className="rounded-full bg-[var(--af-bg-track)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--af-ink-meta)]">
                  Quiet
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[12px] leading-[16px] text-[var(--af-ink-meta)]">
              {win.items.length ? win.items.join(" · ") : win.quiet ? "Quiet · P0 only" : "Standard stream"}
            </p>
          </div>
        ))}
      </div>

      {error && (
        <p role="alert" className="text-[12.5px] font-medium text-[var(--af-status-warn-ink)]">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        {onApply && (
          <button
            type="button"
            data-apply-policy-proposal-btn=""
            disabled={applying || applied}
            onClick={() => void handleApply()}
            className={`af-pill-btn h-9 bg-[var(--af-accent)] px-4 text-[13px] text-white hover:opacity-95 disabled:opacity-50 ${focusRing}`}
          >
            {applying ? "Applying…" : applied ? "Algorithm active" : "Apply algorithm"}
          </button>
        )}
        {onPreview && (
          <button
            type="button"
            data-preview-policy-proposal-btn=""
            disabled={applying}
            onClick={() => onPreview(proposal)}
            className={`af-pill-btn af-pill-btn--tune h-9 px-3.5 text-[13px] ${focusRing}`}
          >
            <EyeIcon aria-hidden className="size-3.5 shrink-0" />
            Preview feed
          </button>
        )}
      </div>
    </div>
  );
}
