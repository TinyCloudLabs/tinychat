import { useEffect, useMemo, useState } from "react";
import type { CourierPeersApi } from "@/bots/courier/courierPeersApi";
import type { CourierThreadsApi } from "@/bots/courier/courierThreadsApi";
import { ResponsiveSheet, ResponsiveSheetBody } from "@/components/ui/responsive-sheet";
import { focusRing } from "../cardKit";
import {
  checkPolicySources,
  compileFeedPrompt,
  diffPolicies,
  STARTER_FEED_PROMPTS,
  summarizePolicyWindows,
  type FeedCompilerComplete,
} from "./compiler";
import { CuratorAssignmentCard } from "./CuratorAssignmentCard";
import { activeTimeWindow } from "./engine";
import { createDefaultFeedPolicy, parseCuratorBinding, parseFeedPolicy } from "./parse";
import type { CuratorBinding, FeedPolicyV1 } from "./types";
import "../blocks/tokens.css";

export interface TuneFeedSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  policy: FeedPolicyV1 | null;
  promptText?: string;
  nowMs?: number;
  /** Source slugs already available in this account (e.g. "gene-keys", "feed-overnight", "meetings"). */
  connectedSources?: readonly string[];
  /** Optional model completion bridge; falls back seamlessly to deterministic local compilation. */
  complete?: FeedCompilerComplete;
  /** Optional Courier APIs for pairing & listing existing agents (defaults to live TinyCloud One APIs). */
  courierPeersApi?: CourierPeersApi;
  courierThreadsApi?: CourierThreadsApi;
  /** Opens TinyCloud One's built-in Private Agent chat prefilled with a feed-tuning prompt. */
  onDiscussWithMain?: (prompt: string) => void;
  onApply: (policy: FeedPolicyV1, promptText: string) => Promise<void> | void;
  onReset?: () => Promise<void> | void;
}

export function TuneFeedSheet({
  open,
  onOpenChange,
  policy,
  promptText = "",
  nowMs = Date.now(),
  connectedSources = [],
  complete,
  courierPeersApi,
  courierThreadsApi,
  onDiscussWithMain,
  onApply,
  onReset,
}: TuneFeedSheetProps) {
  const [draftPrompt, setDraftPrompt] = useState(promptText);
  const [curatorDraft, setCuratorDraft] = useState<CuratorBinding>(
    () => policy?.curator ?? { mode: "private_agent" },
  );
  const [preview, setPreview] = useState<FeedPolicyV1 | null>(null);
  const [compiling, setCompiling] = useState(false);
  const [applying, setApplying] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [jsonDraft, setJsonDraft] = useState("");
  const [jsonError, setJsonError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setDraftPrompt(promptText);
    setCuratorDraft(policy?.curator ?? { mode: "private_agent" });
    setPreview(null);
    setStatusMessage(null);
    setErrorMessage(null);
    setJsonOpen(false);
    setJsonError(null);
    setJsonDraft(JSON.stringify(policy ?? createDefaultFeedPolicy("Daily Rhythm"), null, 2));
  }, [open, promptText, policy]);

  const effectivePolicy = useMemo(() => {
    const base = preview ?? policy ?? createDefaultFeedPolicy("Daily Rhythm");
    const validCurator = parseCuratorBinding(curatorDraft);
    return validCurator ? { ...base, curator: validCurator } : base;
  }, [preview, policy, curatorDraft]);
  const currentWindow = useMemo(() => activeTimeWindow(effectivePolicy, nowMs), [effectivePolicy, nowMs]);
  const windowLines = useMemo(() => summarizePolicyWindows(effectivePolicy), [effectivePolicy]);
  const diffLines = useMemo(() => (preview ? diffPolicies(preview, policy) : []), [preview, policy]);
  const sourceChecks = useMemo(
    () => checkPolicySources(effectivePolicy, connectedSources),
    [effectivePolicy, connectedSources],
  );

  const handlePreview = async () => {
    const trimmed = draftPrompt.trim();
    if (!trimmed) {
      setErrorMessage("Describe what you want to see in your feed first.");
      return;
    }
    setCompiling(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const compiled = await compileFeedPrompt(trimmed, { existing: policy, complete });
      const validCurator = parseCuratorBinding(curatorDraft);
      const nextPreview = validCurator ? { ...compiled.policy, curator: validCurator } : compiled.policy;
      setPreview(nextPreview);
      setJsonDraft(JSON.stringify(nextPreview, null, 2));
      setJsonError(null);
    } catch {
      setErrorMessage("Could not preview those rules. Try rephrasing.");
    } finally {
      setCompiling(false);
    }
  };

  const handleApply = async () => {
    setErrorMessage(null);
    setStatusMessage(null);
    let target = preview;

    if (jsonOpen) {
      const parsedJson = parseFeedPolicy(jsonDraft);
      if (!parsedJson) {
        setJsonError("Invalid FeedPolicyV1 JSON.");
        return;
      }
      target = parsedJson;
    }

    if (!target) {
      if (draftPrompt.trim()) {
        setCompiling(true);
        try {
          const compiled = await compileFeedPrompt(draftPrompt.trim(), { existing: policy, complete });
          target = compiled.policy;
          setPreview(target);
        } finally {
          setCompiling(false);
        }
      } else if (policy) {
        target = { ...policy };
      } else {
        setErrorMessage("Describe your feed or pick a starter first.");
        return;
      }
    }

    if (curatorDraft.mode === "courier_peer" && !parseCuratorBinding(curatorDraft)) {
      setErrorMessage("Enter a valid Courier agent handle (letters, numbers, hyphens, or underscores) or switch to Private Agent.");
      return;
    }

    const validCurator = parseCuratorBinding(curatorDraft);
    const finalPolicy: FeedPolicyV1 = validCurator
      ? { ...target, curator: validCurator }
      : target;

    setApplying(true);
    try {
      await onApply(finalPolicy, draftPrompt.trim());
      setStatusMessage("Feed preferences updated.");
      setPreview(null);
    } catch {
      setErrorMessage("Could not save feed preferences. Try again.");
    } finally {
      setApplying(false);
    }
  };

  const handleReset = async () => {
    if (!onReset || resetting) return;
    setResetting(true);
    setErrorMessage(null);
    try {
      await onReset();
      setPreview(null);
      setDraftPrompt("");
      setStatusMessage("Reset to default feed order.");
    } catch {
      setErrorMessage("Could not reset feed preferences.");
    } finally {
      setResetting(false);
    }
  };

  return (
    <ResponsiveSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Tune your feed"
      description="Describe what you want to see in the morning, workday, and evening in plain language."
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2.5 px-4">
          {statusMessage && (
            <span role="status" className="mr-auto text-[13px] font-medium text-[var(--af-status-ok-ink)]">
              {statusMessage}
            </span>
          )}
          <button
            type="button"
            disabled={compiling || applying}
            onClick={() => void handlePreview()}
            className={`af-pill-btn af-pill-btn--quiet border border-[var(--af-border-chip)] text-[var(--af-ink-primary)] ${focusRing}`}
          >
            {compiling ? "Previewing…" : "Preview changes"}
          </button>
          <button
            type="button"
            disabled={compiling || applying || (!draftPrompt.trim() && !preview && !jsonOpen && !policy)}
            onClick={() => void handleApply()}
            className={`af-pill-btn af-pill-btn--tune disabled:opacity-45 ${focusRing}`}
          >
            {applying ? "Applying…" : "Apply feed"}
          </button>
        </div>
      }
    >
      <ResponsiveSheetBody className="space-y-5 px-4 pb-5 pt-2">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-[var(--af-bg-surface)] px-4 py-3">
          <div className="min-w-0">
            <p className="text-[13px] font-medium text-[var(--af-ink-primary)]">
              Active now · {currentWindow.label}
            </p>
            <p className="tnum text-[12.5px] text-[var(--af-ink-meta)]">
              {currentWindow.start}–{currentWindow.end} · {policy ? policy.name : "Default order"}
            </p>
          </div>
          <span className="af-status-pill af-status-pill--accent">
            {effectivePolicy.urgentOverride.enabled
              ? effectivePolicy.urgentOverride.maxPriority === 0
                ? "P0 urgent override"
                : `P0–P${effectivePolicy.urgentOverride.maxPriority} override`
              : "Quiet mode"}
          </span>
        </div>

        <div>
          <label htmlFor="tune-feed-input" className="sr-only">
            Describe your feed
          </label>
          <textarea
            id="tune-feed-input"
            value={draftPrompt}
            onChange={(event) => {
              setDraftPrompt(event.target.value);
              setErrorMessage(null);
              setStatusMessage(null);
            }}
            rows={4}
            placeholder="e.g. In the morning show today's meetings, my sleep report, and overnight agent updates. Pull a daily Gene Keys reflection, and give me a 10m meditation timer in the evening."
            className={`w-full resize-y rounded-2xl border border-[var(--af-border-chip)] bg-[var(--af-bg-surface)] p-4 text-[15px] leading-[22px] text-[var(--af-ink-primary)] placeholder:text-[var(--af-ink-meta)] ${focusRing}`}
          />

          <div className="mt-2.5 flex flex-wrap gap-2" aria-label="Starter feed descriptions">
            {STARTER_FEED_PROMPTS.map((starter) => (
              <button
                key={starter.id}
                type="button"
                onClick={() => {
                  setDraftPrompt(starter.prompt);
                  setErrorMessage(null);
                  setStatusMessage(null);
                }}
                className={`af-chip ${focusRing}`}
              >
                {starter.label}
              </button>
            ))}
          </div>
        </div>

        <CuratorAssignmentCard
          binding={curatorDraft}
          policy={effectivePolicy}
          promptText={draftPrompt}
          connectedSources={connectedSources}
          {...(courierPeersApi ? { peersApi: courierPeersApi } : {})}
          {...(courierThreadsApi ? { threadsApi: courierThreadsApi } : {})}
          onChange={(next) => {
            setCuratorDraft(next);
            setErrorMessage(null);
            setStatusMessage(null);
          }}
          onOpenPrivateAgentChat={
            onDiscussWithMain
              ? (prompt) => {
                  onOpenChange(false);
                  onDiscussWithMain(prompt);
                }
              : undefined
          }
        />

        {errorMessage && (
          <p role="alert" className="text-[13px] font-medium text-[var(--af-status-warn-ink)]">
            {errorMessage}
          </p>
        )}

        {(preview || policy) && (
          <section
            aria-label={preview ? "Proposed feed rhythm" : "Current feed rhythm"}
            className="space-y-4 rounded-[22px] bg-[var(--af-bg-surface)] p-4"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[14px] font-medium text-[var(--af-ink-primary)]">
                {preview ? "Proposed changes" : "Current rhythm"}
              </h3>
              {preview && <span className="af-status-pill af-status-pill--accent">Preview</span>}
            </div>

            {diffLines.length > 0 && (
              <ul className="space-y-1.5 text-[13px] leading-[18px] text-[var(--af-ink-primary)]">
                {diffLines.map((line, idx) => (
                  <li key={idx} className="flex items-start gap-2">
                    <span aria-hidden="true" className="text-[var(--af-accent)]">•</span>
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
            )}

            <div className="grid grid-cols-1 gap-2.5 border-t border-[var(--af-border-subtle)] pt-3 sm:grid-cols-2">
              {windowLines.map((win) => (
                <div key={win.windowId} className="min-w-0">
                  <p className="text-[12.5px] font-medium text-[var(--af-ink-primary)]">
                    {win.label}{" "}
                    <span className="tnum font-normal text-[var(--af-ink-meta)]">{win.range}</span>
                  </p>
                  <p className="mt-0.5 text-[12.5px] leading-[17px] text-[var(--af-ink-meta)]">
                    {win.items.length ? win.items.join(" · ") : "Standard stream"}
                  </p>
                </div>
              ))}
            </div>

            {sourceChecks.length > 0 && (
              <div className="border-t border-[var(--af-border-subtle)] pt-3">
                <p className="text-[12.5px] font-medium text-[var(--af-ink-primary)]">Sources</p>
                <ul className="mt-2 space-y-2">
                  {sourceChecks.map((src) => (
                    <li key={src.id} className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="truncate text-[13px] font-medium text-[var(--af-ink-primary)]">
                          {src.label}
                        </p>
                        <p className="truncate text-[12px] text-[var(--af-ink-meta)]">{src.note}</p>
                      </div>
                      <span
                        className={`af-status-pill shrink-0 ${
                          src.status === "connected" ? "af-status-pill--ok" : "af-status-pill--warn"
                        }`}
                      >
                        {src.status === "connected" ? "Connected" : "Needs setup"}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--af-border-subtle)] pt-3">
          <button
            type="button"
            aria-expanded={jsonOpen}
            onClick={() => {
              const next = !jsonOpen;
              setJsonOpen(next);
              if (next) {
                setJsonDraft(JSON.stringify(effectivePolicy, null, 2));
                setJsonError(null);
              }
            }}
            className={`text-[13px] text-[var(--af-ink-meta)] underline-offset-2 hover:text-[var(--af-ink-primary)] hover:underline ${focusRing}`}
          >
            {jsonOpen ? "Hide policy JSON" : "Inspect JSON"}
          </button>

          {policy && onReset && (
            <button
              type="button"
              disabled={resetting}
              onClick={() => void handleReset()}
              className={`text-[13px] text-[var(--af-ink-meta)] underline-offset-2 hover:text-[var(--af-ink-primary)] hover:underline disabled:opacity-50 ${focusRing}`}
            >
              {resetting ? "Resetting…" : "Reset to default"}
            </button>
          )}
        </div>

        {jsonOpen && (
          <div>
            <label htmlFor="tune-feed-json" className="sr-only">
              Feed policy JSON
            </label>
            <textarea
              id="tune-feed-json"
              value={jsonDraft}
              onChange={(event) => {
                setJsonDraft(event.target.value);
                setJsonError(null);
              }}
              rows={10}
              spellCheck={false}
              className={`w-full resize-y rounded-xl border border-[var(--af-border-chip)] bg-[var(--af-bg-surface)] p-3 font-mono text-xs leading-relaxed text-[var(--af-ink-primary)] ${focusRing}`}
            />
            {jsonError && (
              <p role="alert" className="mt-1.5 text-xs text-[var(--af-status-warn-ink)]">
                {jsonError}
              </p>
            )}
          </div>
        )}
      </ResponsiveSheetBody>
    </ResponsiveSheet>
  );
}
