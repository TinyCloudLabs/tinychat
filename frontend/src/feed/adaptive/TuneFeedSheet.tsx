import { useEffect, useMemo, useRef, useState } from "react";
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
import { DEFAULT_CURATOR_PROMPT, DEFAULT_TUNING_THREAD_SUBJECT } from "./curatorHandoff";
import { activeTimeWindow, deviceTimeZone } from "./engine";
import { createDefaultFeedPolicy, parseCuratorBinding, parseFeedPolicy } from "./parse";
import type { CuratorBinding, FeedOperatorStatus, FeedPolicyV1, TimeWindowId } from "./types";
import type { LearnSetting } from "../ranker/useLearnSetting";
import { LearnOrderSwitch } from "./LearnOrderSwitch";
import "../blocks/tokens.css";

export interface FeedPreviewRequest {
  windowId: TimeWindowId;
  policy: FeedPolicyV1;
  promptText: string;
  /** True when previewing an unsaved draft or freshly compiled policy that differs from the saved policy. */
  isDraft: boolean;
}

export interface TuneFeedSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  policy: FeedPolicyV1 | null;
  promptText?: string;
  nowMs?: number;
  /** Currently active feed preview state (when reopening Tune from the preview banner). */
  activePreview?: FeedPreviewRequest | null;
  /** Source slugs already available in this account (e.g. "gene-keys", "feed-overnight", "meetings"). */
  connectedSources?: readonly string[];
  /** Live TinyCloud operator status if already known. */
  operatorStatus?: FeedOperatorStatus | null;
  /** Optional probe for a connected TinyCloud Feed Agent (`operator_ready` KV / SQL). */
  onCheckOperatorReady?: () => Promise<FeedOperatorStatus | null>;
  /** Optional model completion bridge; falls back seamlessly to deterministic local compilation. */
  complete?: FeedCompilerComplete;
  /** Optional Courier APIs for pairing & listing existing agents (defaults to live TinyCloud One APIs). */
  courierPeersApi?: CourierPeersApi;
  courierThreadsApi?: CourierThreadsApi;
  /** "Learn my order". Absent: nothing to choose on this device. */
  learnOrder?: LearnSetting | null;
  /** Opens TinyCloud One's built-in Private Agent chat prefilled with a feed-tuning prompt. */
  onDiscussWithMain?: (prompt: string) => void;
  /** Drops the user onto the live scrollable Feed in preview mode for the chosen view & policy. */
  onPreviewFeed?: (preview: FeedPreviewRequest) => void;
  onApply: (policy: FeedPolicyV1, promptText: string) => Promise<void> | void;
  onReset?: () => Promise<void> | void;
}

function defaultCuratorDraft(
  initialPolicy: FeedPolicyV1 | null,
  operatorStatus: FeedOperatorStatus | null,
): CuratorBinding {
  if (initialPolicy?.curator) {
    if (initialPolicy.curator.mode === "courier_peer" && operatorStatus?.ready) {
      return {
        ...initialPolicy.curator,
        agentId: initialPolicy.curator.agentId ?? operatorStatus.agentId,
        ...(initialPolicy.curator.agentLabel || operatorStatus.label
          ? { agentLabel: initialPolicy.curator.agentLabel ?? operatorStatus.label }
          : {}),
        ...(initialPolicy.curator.peerHandle || operatorStatus.peerHandle
          ? { peerHandle: initialPolicy.curator.peerHandle ?? operatorStatus.peerHandle }
          : {}),
      };
    }
    return initialPolicy.curator;
  }
  if (operatorStatus?.ready) {
    return {
      mode: "courier_peer",
      agentId: operatorStatus.agentId,
      ...(operatorStatus.label ? { agentLabel: operatorStatus.label } : {}),
      ...(operatorStatus.peerHandle ? { peerHandle: operatorStatus.peerHandle } : {}),
      ...(operatorStatus.roles ? { roles: operatorStatus.roles } : {}),
      threadSubject: DEFAULT_TUNING_THREAD_SUBJECT,
      curatorPrompt: DEFAULT_CURATOR_PROMPT,
    };
  }
  return { mode: "private_agent" };
}

export function TuneFeedSheet({
  open,
  onOpenChange,
  policy,
  promptText = "",
  nowMs = Date.now(),
  activePreview = null,
  connectedSources = [],
  operatorStatus = null,
  onCheckOperatorReady,
  complete,
  courierPeersApi,
  courierThreadsApi,
  learnOrder,
  onDiscussWithMain,
  onPreviewFeed,
  onApply,
  onReset,
}: TuneFeedSheetProps) {
  const [liveOperator, setLiveOperator] = useState<FeedOperatorStatus | null>(operatorStatus);
  const [draftPrompt, setDraftPrompt] = useState(promptText);
  const [curatorDraft, setCuratorDraft] = useState<CuratorBinding>(
    () => defaultCuratorDraft(policy, operatorStatus),
  );
  const curatorTouchedRef = useRef(false);
  const [preview, setPreview] = useState<FeedPolicyV1 | null>(null);
  const [selectedPreviewWindow, setSelectedPreviewWindow] = useState<TimeWindowId>(() =>
    activePreview?.windowId ?? activeTimeWindow(policy ?? createDefaultFeedPolicy("Daily Rhythm"), nowMs).id,
  );
  const [compiling, setCompiling] = useState(false);
  const [applying, setApplying] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [jsonDraft, setJsonDraft] = useState("");
  const [jsonError, setJsonError] = useState<string | null>(null);

  const nowMsRef = useRef(nowMs);
  nowMsRef.current = nowMs;

  useEffect(() => {
    setLiveOperator(operatorStatus);
  }, [operatorStatus]);

  useEffect(() => {
    if (!open) return;
    curatorTouchedRef.current = false;
    const initialPolicy = activePreview?.isDraft ? activePreview.policy : policy;
    const initialPrompt = activePreview?.promptText ?? promptText;
    setDraftPrompt(initialPrompt);
    setCuratorDraft(defaultCuratorDraft(initialPolicy ?? policy, liveOperator ?? operatorStatus));
    setPreview(activePreview?.isDraft ? activePreview.policy : null);
    setSelectedPreviewWindow(
      activePreview?.windowId ??
        activeTimeWindow(initialPolicy ?? createDefaultFeedPolicy("Daily Rhythm"), nowMsRef.current).id,
    );
    setStatusMessage(null);
    setErrorMessage(null);
    setJsonOpen(false);
    setJsonError(null);
    setJsonDraft(JSON.stringify(initialPolicy ?? createDefaultFeedPolicy("Daily Rhythm"), null, 2));
  }, [open, promptText, policy, activePreview]);

  useEffect(() => {
    if (!open || !onCheckOperatorReady) return;
    let alive = true;
    void onCheckOperatorReady().then(
      (found) => {
        if (!alive) return;
        setLiveOperator(found);
        if (found?.ready && !curatorTouchedRef.current && !policy?.curator) {
          setCuratorDraft((current) =>
            current.mode === "private_agent" ? defaultCuratorDraft(null, found) : current,
          );
        }
      },
      () => { /* stay quiet if readiness probe fails */ },
    );
    return () => { alive = false; };
  }, [open, onCheckOperatorReady, policy?.curator]);

  const effectivePolicy = useMemo(() => {
    const base = preview ?? policy ?? createDefaultFeedPolicy("Daily Rhythm");
    const validCurator = parseCuratorBinding(curatorDraft);
    return validCurator ? { ...base, curator: validCurator } : base;
  }, [preview, policy, curatorDraft]);
  const currentWindow = useMemo(() => activeTimeWindow(effectivePolicy, nowMs), [effectivePolicy, nowMs]);
  const windowLines = useMemo(() => summarizePolicyWindows(effectivePolicy), [effectivePolicy]);
  const diffLines = useMemo(() => (preview ? diffPolicies(preview, policy) : []), [preview, policy]);
  const localTz = useMemo(() => deviceTimeZone(), []);
  const timezoneMismatch = Boolean(effectivePolicy.timezone && localTz && effectivePolicy.timezone !== localTz);
  const quietToggleWindows = useMemo(
    () => effectivePolicy.windows.filter((w) => w.id === "evening" || w.id === "night" || w.mode === "quiet"),
    [effectivePolicy.windows],
  );
  const updateDraftPolicy = (updater: (current: FeedPolicyV1) => FeedPolicyV1) => {
    const next = updater(effectivePolicy);
    setPreview(next);
    setJsonDraft(JSON.stringify(next, null, 2));
    setJsonError(null);
    setErrorMessage(null);
    setStatusMessage(null);
  };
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

  const handleOpenFeedPreview = async (windowIdOverride?: TimeWindowId) => {
    if (!onPreviewFeed) return;
    setErrorMessage(null);
    setStatusMessage(null);
    const targetWindow = windowIdOverride ?? selectedPreviewWindow;
    const validCurator = parseCuratorBinding(curatorDraft);
    const trimmedPrompt = draftPrompt.trim();

    let targetPolicy: FeedPolicyV1;
    let isDraft: boolean;

    if (jsonOpen) {
      const parsedJson = parseFeedPolicy(jsonDraft);
      if (!parsedJson) {
        setJsonError("Invalid FeedPolicyV1 JSON.");
        return;
      }
      targetPolicy = parsedJson;
      isDraft = true;
    } else if (preview) {
      targetPolicy = validCurator ? { ...preview, curator: validCurator } : preview;
      isDraft = true;
    } else if (trimmedPrompt && (trimmedPrompt !== promptText.trim() || !policy)) {
      setCompiling(true);
      try {
        const compiled = await compileFeedPrompt(trimmedPrompt, { existing: policy, complete });
        targetPolicy = validCurator ? { ...compiled.policy, curator: validCurator } : compiled.policy;
        setPreview(targetPolicy);
        setJsonDraft(JSON.stringify(targetPolicy, null, 2));
        isDraft = true;
      } catch {
        setErrorMessage("Could not preview those rules. Try rephrasing.");
        return;
      } finally {
        setCompiling(false);
      }
    } else {
      targetPolicy = effectivePolicy;
      const savedCurator = policy?.curator ?? { mode: "private_agent" as const };
      isDraft = !policy || (!!validCurator && JSON.stringify(validCurator) !== JSON.stringify(savedCurator));
    }

    onPreviewFeed({
      windowId: targetWindow,
      policy: targetPolicy,
      promptText: trimmedPrompt,
      isDraft,
    });
    onOpenChange(false);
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

    const enrichedCurator: CuratorBinding =
      curatorDraft.mode === "courier_peer" && !curatorDraft.peerHandle?.trim() && !curatorDraft.agentId && liveOperator?.ready
        ? {
            ...curatorDraft,
            agentId: liveOperator.agentId,
            ...(liveOperator.label ? { agentLabel: liveOperator.label } : {}),
          }
        : curatorDraft;
    const validCurator = parseCuratorBinding(enrichedCurator);
    if (enrichedCurator.mode === "courier_peer" && !validCurator) {
      setErrorMessage("Enter a valid Courier agent handle (letters, numbers, hyphens, or underscores) or switch to Private Agent.");
      return;
    }
    if (
      curatorDraft.roles?.length === 1 &&
      curatorDraft.companion?.mode === "courier_peer" &&
      !validCurator?.companion
    ) {
      setErrorMessage("Enter a valid Courier handle for the second role, or assign it to Private Agent.");
      return;
    }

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
        <div className="space-y-3 rounded-2xl bg-[var(--af-bg-surface)] px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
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

          {onPreviewFeed && (
            <div
              data-view-preview-picker=""
              className="space-y-2.5 border-t border-[var(--af-border-subtle)] pt-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-[12.5px] font-medium text-[var(--af-ink-primary)]">
                    Preview a view on your feed
                  </p>
                  <p className="text-[12px] leading-[16px] text-[var(--af-ink-meta)]">
                    Turn on any window to scroll the feed as you would see it.
                  </p>
                </div>
                <button
                  type="button"
                  data-preview-feed-btn=""
                  disabled={compiling || applying}
                  onClick={() => void handleOpenFeedPreview()}
                  className={`af-pill-btn af-pill-btn--tune h-9 shrink-0 px-3.5 text-[13px] disabled:opacity-45 ${focusRing}`}
                >
                  {compiling ? "Preparing…" : "Preview feed"}
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="Choose a view to preview">
                {effectivePolicy.windows.map((win) => {
                  const selected = selectedPreviewWindow === win.id;
                  const isLiveNow = win.id === currentWindow.id;
                  return (
                    <button
                      key={win.id}
                      type="button"
                      aria-pressed={selected}
                      data-preview-window-chip={win.id}
                      onClick={() => setSelectedPreviewWindow(win.id)}
                      className={`af-chip h-8 px-3 text-[12px] ${selected ? "is-active" : ""} ${focusRing}`}
                    >
                      {win.label}
                      {isLiveNow ? " · Now" : ""}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div
            data-quiet-hours-controls=""
            className="space-y-2 border-t border-[var(--af-border-subtle)] pt-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-[12.5px] font-medium text-[var(--af-ink-primary)]">
                  Quiet hours
                </p>
                <p className="text-[12px] leading-[16px] text-[var(--af-ink-meta)]">
                  Hold routine work during selected windows (P0 alerts still break through).
                </p>
              </div>
              {timezoneMismatch && localTz && (
                <button
                  type="button"
                  data-tune-use-local-time=""
                  onClick={() =>
                    updateDraftPolicy((current) => {
                      const { timezone: _drop, ...rest } = current;
                      return rest;
                    })
                  }
                  className={`text-[12px] font-medium text-[var(--af-accent)] underline-offset-2 hover:underline ${focusRing}`}
                >
                  Use device time ({localTz})
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Quiet hours windows">
              {quietToggleWindows.map((win) => {
                const isQuiet = win.mode === "quiet";
                return (
                  <button
                    key={win.id}
                    type="button"
                    aria-pressed={isQuiet}
                    data-quiet-toggle={win.id}
                    onClick={() =>
                      updateDraftPolicy((current) => ({
                        ...current,
                        windows: current.windows.map((candidate) => {
                          if (candidate.id !== win.id) return candidate;
                          if (candidate.mode === "quiet") {
                            const { mode: _drop, ...rest } = candidate;
                            return rest;
                          }
                          return { ...candidate, mode: "quiet" as const };
                        }),
                      }))
                    }
                    className={`af-chip h-8 px-3 text-[12px] ${isQuiet ? "is-active" : ""} ${focusRing}`}
                  >
                    Quiet {win.label.toLowerCase()}
                  </button>
                );
              })}
              {effectivePolicy.timezone && (
                <span className="ml-auto text-[11.5px] text-[var(--af-ink-meta)]">
                  Timezone: {effectivePolicy.timezone}
                </span>
              )}
            </div>
          </div>

          {/* "For you" needs the owner's saved rules, and the learned order starts from them. */}
          {policy && learnOrder && <LearnOrderSwitch setting={learnOrder} />}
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
            placeholder="e.g. Show today's schedule and overnight agent updates in the morning, prioritize decisions during work hours, and keep evenings quiet except for urgent alerts."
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
          operatorStatus={liveOperator}
          {...(courierPeersApi ? { peersApi: courierPeersApi } : {})}
          {...(courierThreadsApi ? { threadsApi: courierThreadsApi } : {})}
          onChange={(next) => {
            curatorTouchedRef.current = true;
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
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-[14px] font-medium text-[var(--af-ink-primary)]">
                {preview ? "Proposed changes" : "Current rhythm"}
              </h3>
              <div className="flex items-center gap-2">
                {preview && <span className="af-status-pill af-status-pill--accent">Preview</span>}
                {preview && onPreviewFeed && (
                  <button
                    type="button"
                    disabled={compiling || applying}
                    onClick={() => void handleOpenFeedPreview()}
                    className={`text-[12.5px] font-medium text-[var(--af-accent)] underline-offset-2 hover:underline ${focusRing}`}
                  >
                    Open in feed
                  </button>
                )}
              </div>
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
                  <div className="flex items-center gap-1.5">
                    <p className="text-[12.5px] font-medium text-[var(--af-ink-primary)]">
                      {win.label}{" "}
                      <span className="tnum font-normal text-[var(--af-ink-meta)]">{win.range}</span>
                    </p>
                    {win.quiet && (
                      <span className="rounded-full bg-[var(--af-bg-track)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--af-ink-meta)]">
                        Quiet
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[12.5px] leading-[17px] text-[var(--af-ink-meta)]">
                    {win.items.length ? win.items.join(" · ") : win.quiet ? "Quiet · P0 only" : "Standard stream"}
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
