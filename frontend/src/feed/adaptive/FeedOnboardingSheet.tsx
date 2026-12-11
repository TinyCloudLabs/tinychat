import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  CopyIcon,
  EyeIcon,
  MicIcon,
  SendIcon,
  SparklesIcon,
  SquareIcon,
} from "lucide-react";
import { BotsRouteMissing } from "@/bots/botsApi";
import { courierPeersApi, type CourierPeersApi } from "@/bots/courier/courierPeersApi";
import { ResponsiveSheet, ResponsiveSheetBody } from "@/components/ui/responsive-sheet";
import { focusRing } from "../cardKit";
import {
  compileFeedPrompt,
  STARTER_FEED_PROMPTS,
  type FeedCompilerComplete,
} from "./compiler";
import {
  buildAgentOnboardingPrompt,
  buildPrivateAgentTuningPrompt,
  DEFAULT_CURATOR_PROMPT,
  DEFAULT_TUNING_THREAD_SUBJECT,
  FEED_AGENT_ROLE_META,
} from "./curatorHandoff";
import { activeTimeWindow } from "./engine";
import { createDefaultFeedPolicy } from "./parse";
import type {
  CourierHandshakeRecord,
  CuratorBinding,
  CuratorMode,
  FeedAgentRole,
  FeedOnboardingBrief,
  FeedOperatorStatus,
  FeedPolicyV1,
  TimeWindowId,
} from "./types";
import { FEED_AGENT_ROLES } from "./types";
import type { FeedPreviewRequest } from "./TuneFeedSheet";
import { backoffSchedule, startVisiblePoll } from "@/lib/visiblePoll";
import { useSpeechCapture } from "./useSpeechCapture";
import "../blocks/tokens.css";

export interface FeedOnboardingSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Starting operator mode when opened from the Feed card. */
  initialMode?: CuratorMode;
  /** Starting step ("connect" for own agent, "describe" when choosing TinyCloud Private Agent directly). */
  initialStep?: "connect" | "describe";
  policy: FeedPolicyV1 | null;
  promptText?: string;
  nowMs?: number;
  connectedSources?: readonly string[];
  complete?: FeedCompilerComplete;
  courierPeersApi?: CourierPeersApi;
  /** Live readiness probe (polls TinyCloud KV + SQL `feed_operator_status` + new agents). */
  onCheckOperatorReady?: () => Promise<FeedOperatorStatus | null>;
  /** Reads TinyCloud KV Courier handshake state for automatic zero-copy-paste pairing. */
  onReadCourierHandshake?: () => Promise<CourierHandshakeRecord | null>;
  /** Writes TinyCloud KV Courier handshake response (`accept` or `paired`). */
  onSaveCourierHandshake?: (record: CourierHandshakeRecord) => Promise<void>;
  /** Fans out any queued ideal-feed brief + feed_policy to newly connected agents. */
  onSyncBriefToAgents?: () => Promise<void>;
  /** Saves the compiled initial `FeedPolicyV1` into owner-only `threads` SQL. */
  onSavePolicy: (policy: FeedPolicyV1, promptText: string) => Promise<void> | void;
  /** Persists the user's raw text/voice ideal-feed brief to TinyCloud for the agent. */
  onSendOnboardingBrief?: (brief: FeedOnboardingBrief) => Promise<void> | void;
  /** Opens TinyCloud One's built-in Private Agent chat with the user's ideal-feed brief. */
  onDiscussWithMain?: (prompt: string) => void;
  /** Drops the user into live Preview mode to inspect Morning / Workday / Evening / Night. */
  onPreviewFeed?: (preview: FeedPreviewRequest) => void;
}

const POLL_BACKOFF_MS = [3500, 7000, 15_000] as const;

export function FeedOnboardingSheet({
  open,
  onOpenChange,
  initialMode = "courier_peer",
  initialStep,
  policy,
  promptText = "",
  nowMs = Date.now(),
  connectedSources = [],
  complete,
  courierPeersApi: peersApi = courierPeersApi,
  onCheckOperatorReady,
  onReadCourierHandshake,
  onSaveCourierHandshake,
  onSyncBriefToAgents,
  onSavePolicy,
  onSendOnboardingBrief,
  onDiscussWithMain,
  onPreviewFeed,
}: FeedOnboardingSheetProps) {
  const id = useId();
  const [mode, setMode] = useState<CuratorMode>(initialMode);
  const [step, setStep] = useState<"connect" | "describe" | "done">(
    initialStep ?? (initialMode === "private_agent" ? "describe" : "connect"),
  );
  const [roles, setRoles] = useState<FeedAgentRole[]>([...FEED_AGENT_ROLES]);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [showPromptText, setShowPromptText] = useState(false);
  const [courierAvailable, setCourierAvailable] = useState<boolean | null>(null);
  const [autoPairState, setAutoPairState] = useState<"idle" | "pairing" | "awaiting_final" | "paired">("idle");

  const [idealFeedText, setIdealFeedText] = useState(promptText);
  const [usedVoice, setUsedVoice] = useState(false);
  const [usedTyping, setUsedTyping] = useState(false);

  const [operatorStatus, setOperatorStatus] = useState<FeedOperatorStatus | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submittedPolicy, setSubmittedPolicy] = useState<FeedPolicyV1 | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const baselinePeerHandlesRef = useRef<Set<string> | null>(null);
  const consumedPairArtifactsRef = useRef<Set<string>>(new Set());
  const syncedOnReadyRef = useRef(false);
  const stepRef = useRef(step);
  stepRef.current = step;
  const rolesRef = useRef(roles);
  rolesRef.current = roles;
  const courierAvailableRef = useRef<boolean | null>(courierAvailable);
  const autoPairStateRef = useRef<"idle" | "pairing" | "awaiting_final" | "paired">(autoPairState);
  const operatorReadyRef = useRef(false);

  const updateCourierAvailable = (next: boolean | null) => {
    courierAvailableRef.current = next;
    setCourierAvailable(next);
  };
  const updateAutoPairState = (next: "idle" | "pairing" | "awaiting_final" | "paired") => {
    autoPairStateRef.current = next;
    setAutoPairState(next);
  };

  const speech = useSpeechCapture({
    onFinalTranscript: (chunk) => {
      setUsedVoice(true);
      setIdealFeedText((prev) => {
        const trimmed = prev.trim();
        return trimmed ? `${trimmed} ${chunk}` : chunk;
      });
    },
  });

  // Reset cleanly whenever the sheet opens.
  useEffect(() => {
    if (!open) {
      speech.stop();
      return;
    }
    const nextMode = initialMode;
    setMode(nextMode);
    setStep(initialStep ?? (nextMode === "private_agent" ? "describe" : "connect"));
    setRoles([...FEED_AGENT_ROLES]);
    setCopyState("idle");
    setShowPromptText(false);
    setCourierAvailable(null);
    setAutoPairState("idle");
    courierAvailableRef.current = null;
    autoPairStateRef.current = "idle";
    operatorReadyRef.current = false;
    setIdealFeedText(promptText);
    setUsedVoice(false);
    setUsedTyping(Boolean(promptText.trim()));
    setOperatorStatus(null);
    setSubmitting(false);
    setSubmittedPolicy(null);
    setSubmitError(null);
    baselinePeerHandlesRef.current = null;
    consumedPairArtifactsRef.current = new Set();
    syncedOnReadyRef.current = false;
  }, [open, initialMode, initialStep, promptText]);

  // Live listener: poll TinyCloud for the agent's readiness flag, auto-complete Courier pairing over TinyCloud if a pair code is present, and deliver queued briefs.
  useEffect(() => {
    if (!open || mode !== "courier_peer") return;
    let alive = true;

    const tryAutoPair = async (artifact: string, isFinal = false): Promise<boolean> => {
      if (!artifact || consumedPairArtifactsRef.current.has(artifact)) return false;
      consumedPairArtifactsRef.current.add(artifact);
      if (alive) updateAutoPairState("pairing");
      try {
        const result = await peersApi.pairPeer({ artifact });
        if (!alive) return false;
        updateCourierAvailable(true);
        if ("pending" in result) {
          updateAutoPairState("awaiting_final");
          if (onSaveCourierHandshake) {
            await onSaveCourierHandshake({
              phase: "accept",
              handle: result.handle,
              acceptArtifact: result.acceptArtifact,
              pendingExpiresAt: result.pendingExpiresAt,
              updatedAt: new Date().toISOString(),
            });
          }
          return true;
        } else {
          updateAutoPairState("paired");
          setOperatorStatus((prev) => ({
            agentId: prev?.agentId ?? result.peer.handle,
            ready: true,
            label: prev?.label ?? `@${result.peer.handle}`,
            peerHandle: result.peer.handle,
            roles: prev?.roles ?? rolesRef.current,
            note: `Courier paired (@${result.peer.handle}) and ready in TinyCloud.`,
            updatedAt: new Date().toISOString(),
          }));
          if (onSaveCourierHandshake) {
            await onSaveCourierHandshake({
              phase: "paired",
              handle: result.peer.handle,
              updatedAt: new Date().toISOString(),
            });
          }
          return true;
        }
      } catch (cause) {
        if (!alive) return false;
        if (cause instanceof BotsRouteMissing) {
          updateCourierAvailable(false);
          updateAutoPairState("idle");
        } else if (!isFinal) {
          updateAutoPairState("idle");
        }
        return false;
      }
    };

    const probe = async () => {
      let madeProgress = false;
      const autoPairTasks: Promise<boolean>[] = [];
      try {
        if (onCheckOperatorReady) {
          const found = await onCheckOperatorReady();
          if (alive && found?.ready) {
            if (!operatorReadyRef.current) {
              operatorReadyRef.current = true;
              madeProgress = true;
            }
            setOperatorStatus((prev) => ({
              ...found,
              peerHandle: found.peerHandle ?? prev?.peerHandle,
              note: prev?.note && autoPairStateRef.current === "paired" ? prev.note : found.note,
            }));
            if (!syncedOnReadyRef.current) {
              syncedOnReadyRef.current = true;
              madeProgress = true;
              void onSyncBriefToAgents?.();
            }
            if (found.pairArtifact && courierAvailableRef.current !== false) {
              autoPairTasks.push(tryAutoPair(found.pairArtifact, false));
            }
            if (found.finalArtifact && courierAvailableRef.current !== false) {
              autoPairTasks.push(tryAutoPair(found.finalArtifact, true));
            }
          }
        }

        if (onReadCourierHandshake && courierAvailableRef.current !== false) {
          const hs = await onReadCourierHandshake().catch(() => null);
          if (alive && hs?.phase === "final" && hs.finalArtifact) {
            autoPairTasks.push(tryAutoPair(hs.finalArtifact, true));
          }
        }

        if (courierAvailableRef.current !== false) {
          const res = await peersApi.listPeers().then(
            (ok) => {
              if (alive) updateCourierAvailable(true);
              return ok;
            },
            (cause) => {
              if (alive && cause instanceof BotsRouteMissing) updateCourierAvailable(false);
              return null;
            },
          );
          if (!alive) return;
          if (res) {
            const paired = res.peers.filter((p) => p.status === "paired");
            if (baselinePeerHandlesRef.current === null) {
              baselinePeerHandlesRef.current = new Set(paired.map((p) => p.handle.toLowerCase()));
            } else {
              const newlyPaired = paired.find((p) => !baselinePeerHandlesRef.current!.has(p.handle.toLowerCase()));
              if (newlyPaired) {
                updateAutoPairState("paired");
                madeProgress = true;
                setOperatorStatus({
                  agentId: newlyPaired.handle,
                  ready: true,
                  label: `@${newlyPaired.handle}`,
                  peerHandle: newlyPaired.handle,
                  roles: rolesRef.current,
                  note: `Courier paired (@${newlyPaired.handle}) and ready.`,
                  updatedAt: new Date().toISOString(),
                });
                if (!syncedOnReadyRef.current) {
                  syncedOnReadyRef.current = true;
                  void onSyncBriefToAgents?.();
                }
              }
            }
          }
        }

        if (autoPairTasks.length > 0) {
          const outcomes = await Promise.all(autoPairTasks);
          if (!alive) return;
          if (outcomes.some(Boolean)) madeProgress = true;
        }
      } catch {
        /* stay quietly in listening state */
      }
      if (!alive) return;
      const pairingSettled =
        autoPairStateRef.current === "paired" ||
        courierAvailableRef.current === false ||
        (stepRef.current === "done" && autoPairStateRef.current === "idle");
      if (operatorReadyRef.current && syncedOnReadyRef.current && pairingSettled) {
        return "stop" as const;
      }
      if (madeProgress) return "progress" as const;
    };

    const stop = startVisiblePoll({
      intervalMs: backoffSchedule(POLL_BACKOFF_MS),
      task: probe,
    });

    return () => {
      alive = false;
      stop();
    };
  }, [open, mode, onCheckOperatorReady, onReadCourierHandshake, onSaveCourierHandshake, onSyncBriefToAgents, peersApi]);

  const previewBasePolicy = useMemo(
    () => policy ?? createDefaultFeedPolicy("Daily Rhythm"),
    [policy],
  );

  const onboardingPrompt = useMemo(
    () =>
      buildAgentOnboardingPrompt({
        roles,
        policy: previewBasePolicy,
        promptText: idealFeedText,
        connectedSources,
      }),
    [roles, previewBasePolicy, idealFeedText, connectedSources],
  );

  const toggleRole = (role: FeedAgentRole) => {
    setCopyState("idle");
    setRoles((prev) => {
      if (prev.includes(role)) {
        return prev.length === 1
          ? [role === "tuner" ? "curator" : "tuner"]
          : prev.filter((r) => r !== role);
      }
      return FEED_AGENT_ROLES.filter((r) => r === role || prev.includes(r));
    });
  };

  const handleCopyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(onboardingPrompt);
      setCopyState("copied");
      window.setTimeout(() => setCopyState("idle"), 2400);
    } catch {
      setShowPromptText(true);
      setCopyState("failed");
    }
  };

  const handleSendIdealFeed = async () => {
    const cleaned = idealFeedText.trim();
    if (!cleaned) {
      setSubmitError("Tell us what you want your feed to look like—type a sentence, pick a starter, or tap Speak.");
      return;
    }
    speech.stop();
    setSubmitting(true);
    setSubmitError(null);
    try {
      const compiled = await compileFeedPrompt(cleaned, { existing: policy, complete });
      const curatorBinding: CuratorBinding =
        mode === "private_agent"
          ? {
              mode: "private_agent",
              curatorPrompt: cleaned,
            }
          : {
              mode: "courier_peer",
              agentId: operatorStatus?.agentId ?? "feed-agent",
              ...(operatorStatus?.label ? { agentLabel: operatorStatus.label } : {}),
              ...(operatorStatus?.peerHandle ? { peerHandle: operatorStatus.peerHandle } : {}),
              threadSubject: DEFAULT_TUNING_THREAD_SUBJECT,
              curatorPrompt: DEFAULT_CURATOR_PROMPT,
              roles,
            };

      const nextPolicy: FeedPolicyV1 = {
        ...compiled.policy,
        curator: curatorBinding,
      };

      await onSavePolicy(nextPolicy, cleaned);

      const inputMode: FeedOnboardingBrief["inputMode"] =
        usedVoice && usedTyping ? "mixed" : usedVoice ? "voice" : "text";
      const brief: FeedOnboardingBrief = {
        id: typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `brief-${Date.now()}`,
        text: cleaned,
        inputMode,
        targetMode: mode,
        roles,
        ...(operatorStatus?.peerHandle ? { peerHandle: operatorStatus.peerHandle } : {}),
        createdAt: new Date().toISOString(),
      };

      if (onSendOnboardingBrief) {
        await onSendOnboardingBrief(brief);
      }

      setSubmittedPolicy(nextPolicy);
      setStep("done");
    } catch {
      setSubmitError("Could not save your ideal feed right now. Try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenPreviewWindow = (windowId: TimeWindowId) => {
    if (!onPreviewFeed || !submittedPolicy) return;
    onPreviewFeed({
      windowId,
      policy: submittedPolicy,
      promptText: idealFeedText.trim(),
      isDraft: false,
    });
    onOpenChange(false);
  };

  const activeNowWindow = useMemo(
    () => activeTimeWindow(submittedPolicy ?? previewBasePolicy, nowMs),
    [submittedPolicy, previewBasePolicy, nowMs],
  );

  const title =
    step === "connect"
      ? "Set up your feed agent"
      : step === "describe"
        ? mode === "private_agent"
          ? "Describe your ideal feed"
          : "While your agent connects…"
        : "Your feed rhythm is live";

  const description =
    step === "connect"
      ? "Give any agent this prompt to operate your feed—or let TinyCloud's Private Agent run it for you."
      : step === "describe"
        ? "Type or speak how you want your mornings, workdays, and evenings to feel. We'll shape your feed right away and hand this straight to your agent."
        : mode === "private_agent"
          ? "Your feed preferences are active now, and TinyCloud's Private Agent has your brief."
          : operatorStatus?.ready
            ? `${operatorStatus.label || operatorStatus.agentId} is connected and has your ideal-feed brief.`
            : "Your feed preferences are active now and your brief is queued in TinyCloud for your agent.";

  return (
    <ResponsiveSheet
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
    >
      <ResponsiveSheetBody className="space-y-5 px-4 pb-5 pt-2">
        {/* Step indicator */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[12px] text-[var(--af-ink-meta)]">
            <span
              className={`inline-flex size-5 items-center justify-center rounded-full text-[11px] font-medium ${
                step === "connect"
                  ? "bg-[var(--af-accent)] text-white"
                  : "bg-[var(--af-status-ok-bg)] text-[var(--af-status-ok-ink)]"
              }`}
            >
              {step === "connect" ? "1" : <CheckIcon aria-hidden className="size-3" />}
            </span>
            <span className={step === "connect" ? "font-medium text-[var(--af-ink-primary)]" : ""}>
              Connect agent
            </span>
            <span aria-hidden="true" className="opacity-40">·</span>
            <span
              className={`inline-flex size-5 items-center justify-center rounded-full text-[11px] font-medium ${
                step === "describe"
                  ? "bg-[var(--af-accent)] text-white"
                  : step === "done"
                    ? "bg-[var(--af-status-ok-bg)] text-[var(--af-status-ok-ink)]"
                    : "bg-[var(--af-bg-track)] text-[var(--af-ink-meta)]"
              }`}
            >
              {step === "done" ? <CheckIcon aria-hidden className="size-3" /> : "2"}
            </span>
            <span className={step === "describe" ? "font-medium text-[var(--af-ink-primary)]" : ""}>
              Describe ideal feed
            </span>
          </div>

          {step !== "done" && (
            <div
              role="tablist"
              aria-label="Feed operator choice"
              className="inline-flex rounded-full bg-[var(--af-bg-track)] p-[2px]"
            >
              {(
                [
                  { id: "courier_peer" as const, label: "Your agent" },
                  { id: "private_agent" as const, label: "Private Agent" },
                ] as const
              ).map((tab) => {
                const active = mode === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => {
                      setMode(tab.id);
                      if (tab.id === "private_agent" && step === "connect") setStep("describe");
                    }}
                    className={`rounded-full px-2.5 py-1 text-[12px] transition-all ${focusRing} ${
                      active
                        ? "bg-[var(--af-bg-seg-active)] font-medium text-[var(--af-ink-primary)] shadow-[var(--af-seg-active-shadow)]"
                        : "text-[var(--af-ink-secondary)] hover:text-[var(--af-ink-primary)]"
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* STEP 1: Connect an agent */}
        {step === "connect" && mode === "courier_peer" && (
          <div data-onboarding-step="connect" className="space-y-4">
            <fieldset className="space-y-2 rounded-[20px] border border-[var(--af-border-subtle)] bg-[var(--af-bg-surface)] p-3.5">
              <legend className="px-1 text-[12px] font-medium text-[var(--af-ink-primary)]">
                What this agent will handle
              </legend>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {FEED_AGENT_ROLES.map((role) => {
                  const checked = roles.includes(role);
                  const meta = FEED_AGENT_ROLE_META[role];
                  return (
                    <label
                      key={role}
                      className="flex cursor-pointer items-start gap-2.5 rounded-xl bg-[var(--af-bg-seg-active)] px-3 py-2.5 transition-colors hover:bg-[var(--af-bg-surface-hover)]"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleRole(role)}
                        className="mt-0.5 size-4 shrink-0 rounded border-[var(--af-border-chip)] accent-[var(--af-accent)]"
                      />
                      <span className="min-w-0">
                        <span className="block text-[13px] font-medium leading-[18px] text-[var(--af-ink-primary)]">
                          {meta.label}
                        </span>
                        <span className="block text-[11.5px] leading-[16px] text-[var(--af-ink-meta)]">
                          {meta.description}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>

            <div className="space-y-3 rounded-[20px] border border-[var(--af-border-subtle)] bg-[var(--af-bg-surface)] p-4">
              <div className="space-y-1">
                <p className="text-[13px] font-medium text-[var(--af-ink-primary)]">
                  Send this onboarding message to any agent
                </p>
                <p className="text-[12px] leading-[17px] text-[var(--af-ink-meta)]">
                  Your agent connects to TinyCloud, signals readiness automatically, audits your feed, and publishes a First Edition across Morning, Workday, Evening, and Night.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  data-onboarding-copy-prompt=""
                  onClick={() => void handleCopyPrompt()}
                  className={`af-pill-btn af-pill-btn--tune h-9 px-3.5 text-[13px] ${focusRing}`}
                >
                  {copyState === "copied" ? (
                    <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                  ) : (
                    <CopyIcon aria-hidden className="size-3.5 shrink-0" />
                  )}
                  {copyState === "copied" ? "Copied onboarding message" : "Copy onboarding message"}
                </button>
                <button
                  type="button"
                  data-toggle-onboarding-text=""
                  aria-expanded={showPromptText}
                  onClick={() => setShowPromptText((v) => !v)}
                  className={`text-[12.5px] font-medium text-[var(--af-ink-secondary)] underline-offset-2 hover:text-[var(--af-ink-primary)] hover:underline ${focusRing}`}
                >
                  {showPromptText ? "Hide message" : "Show message"}
                </button>
              </div>

              {showPromptText && (
                <div>
                  <label htmlFor={`${id}-prompt`} className="sr-only">
                    Feed agent onboarding prompt
                  </label>
                  <textarea
                    id={`${id}-prompt`}
                    readOnly
                    rows={7}
                    value={onboardingPrompt}
                    onFocus={(event) => event.currentTarget.select()}
                    className={`w-full resize-y rounded-xl border border-[var(--af-border-subtle)] bg-[var(--af-bg-seg-active)] p-3 font-mono text-[12px] leading-relaxed text-[var(--af-ink-primary)] ${focusRing}`}
                  />
                </div>
              )}

              {copyState === "failed" && (
                <p role="status" className="text-[12px] text-[var(--af-ink-meta)]">
                  Copy unavailable — select the message above and copy it manually.
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  setMode("private_agent");
                  setStep("describe");
                }}
                className={`text-[13px] text-[var(--af-ink-secondary)] underline-offset-2 hover:text-[var(--af-ink-primary)] hover:underline ${focusRing}`}
              >
                Don't have an agent? Use TinyCloud Private Agent
              </button>

              <button
                type="button"
                data-onboarding-next-btn=""
                onClick={() => setStep("describe")}
                className={`af-pill-btn h-10 bg-[var(--af-accent)] px-4 text-[13.5px] text-white hover:opacity-95 ${focusRing}`}
              >
                <span>I sent the prompt · Next</span>
                <ArrowRightIcon aria-hidden className="size-4 shrink-0" />
              </button>
            </div>
          </div>
        )}

        {/* STEP 2: Describe ideal feed (text OR speech) while agent connects */}
        {step === "describe" && (
          <div data-onboarding-step="describe" className="space-y-4">
            <div className="space-y-3 rounded-[22px] border border-[var(--af-border-subtle)] bg-[var(--af-bg-surface)] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor={`${id}-ideal-feed`}
                  className="text-[13.5px] font-medium text-[var(--af-ink-primary)]"
                >
                  How should your feed feel?
                </label>

                <button
                  type="button"
                  data-onboarding-voice-btn=""
                  aria-pressed={speech.listening}
                  onClick={speech.toggle}
                  className={`af-pill-btn h-8 px-3 text-[12.5px] ${
                    speech.listening
                      ? "bg-[var(--af-status-warn-bg)] text-[var(--af-status-warn-ink)]"
                      : "af-pill-btn--tune"
                  } ${focusRing}`}
                >
                  {speech.listening ? (
                    <>
                      <SquareIcon aria-hidden className="size-3 fill-current" />
                      <span>Listening ({speech.elapsedSec}s) · Stop</span>
                    </>
                  ) : (
                    <>
                      <MicIcon aria-hidden className="size-3.5 shrink-0" />
                      <span>Speak</span>
                    </>
                  )}
                </button>
              </div>

              <textarea
                id={`${id}-ideal-feed`}
                rows={4}
                value={idealFeedText}
                onChange={(event) => {
                  setIdealFeedText(event.target.value);
                  setUsedTyping(true);
                  setSubmitError(null);
                }}
                placeholder="e.g. In the morning show today's meetings, my sleep report, and an overnight digest from my agents. Keep evenings strictly calm with a daily Gene Keys reflection and a 10-minute meditation timer—hold work until morning unless it's P0."
                className={`w-full resize-y rounded-2xl border border-[var(--af-border-chip)] bg-[var(--af-bg-seg-active)] p-3.5 text-[14.5px] leading-[21px] text-[var(--af-ink-primary)] placeholder:text-[var(--af-ink-meta)] ${focusRing}`}
              />

              {speech.listening && speech.interimTranscript && (
                <p
                  aria-live="polite"
                  className="rounded-xl bg-[var(--af-accent-soft)] px-3 py-2 text-[12.5px] italic text-[var(--af-ink-primary)]"
                >
                  “{speech.interimTranscript}…”
                </p>
              )}

              {speech.error && (
                <p role="status" className="text-[12px] text-[var(--af-status-warn-ink)]">
                  {speech.error}
                </p>
              )}

              <div className="flex flex-wrap gap-1.5" aria-label="Starter rhythms">
                {STARTER_FEED_PROMPTS.map((starter) => (
                  <button
                    key={starter.id}
                    type="button"
                    onClick={() => {
                      setIdealFeedText(starter.prompt);
                      setUsedTyping(true);
                      setSubmitError(null);
                    }}
                    className={`af-chip h-8 px-3 text-[12px] ${focusRing}`}
                  >
                    {starter.label}
                  </button>
                ))}
              </div>
            </div>

            {submitError && (
              <p role="alert" className="text-[13px] font-medium text-[var(--af-status-warn-ink)]">
                {submitError}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              {mode === "courier_peer" ? (
                <button
                  type="button"
                  onClick={() => setStep("connect")}
                  className={`af-pill-btn af-pill-btn--quiet h-9 px-3 text-[13px] ${focusRing}`}
                >
                  <ArrowLeftIcon aria-hidden className="size-3.5 shrink-0" />
                  Back to prompt
                </button>
              ) : (
                <span className="text-[12px] text-[var(--af-ink-meta)]">
                  Powered by TinyCloud's built-in Private Agent
                </span>
              )}

              <button
                type="button"
                data-onboarding-send-btn=""
                disabled={submitting || !idealFeedText.trim()}
                onClick={() => void handleSendIdealFeed()}
                className={`af-pill-btn h-10 bg-[var(--af-accent)] px-4 text-[13.5px] text-white hover:opacity-95 disabled:opacity-45 ${focusRing}`}
              >
                <SendIcon aria-hidden className="size-3.5 shrink-0" />
                <span>
                  {submitting
                    ? "Sending…"
                    : mode === "private_agent"
                      ? "Apply & send to Private Agent"
                      : operatorStatus?.ready
                        ? "Send to my agent"
                        : "Save & send when ready"}
                </span>
              </button>
            </div>
          </div>
        )}

        {/* STEP 3: Done / Live Handoff */}
        {step === "done" && (
          <div data-onboarding-step="done" className="space-y-4">
            <div className="space-y-2.5 rounded-[22px] border border-[var(--af-border-subtle)] bg-[var(--af-bg-surface)] p-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="af-status-pill af-status-pill--ok inline-flex items-center gap-1">
                  <CheckIcon aria-hidden className="size-3 shrink-0" />
                  Feed algorithm active
                </span>
                <span className="text-[13px] font-medium text-[var(--af-ink-primary)]">
                  {submittedPolicy?.name ?? "Daily Rhythm"}
                </span>
              </div>
              <p className="text-[13.5px] leading-[20px] text-[var(--af-ink-secondary)]">
                {mode === "private_agent"
                  ? "Quiet windows and adaptive ranking are on right now. Continue chatting with your Private Agent anytime to refine your rhythm."
                  : operatorStatus?.ready
                    ? `Your brief was written to TinyCloud for ${operatorStatus.label || operatorStatus.agentId}. Quiet windows are already active while your agent curates your First Edition.`
                    : "Quiet windows are already active, and your brief is saved in TinyCloud—your agent will pick it up the moment it finishes connecting."}
              </p>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => onOpenChange(false)}
                  className={`af-pill-btn h-9 bg-[var(--af-accent)] px-4 text-[13px] text-white hover:opacity-95 ${focusRing}`}
                >
                  Open my feed
                </button>
                {onPreviewFeed && submittedPolicy && (
                  <button
                    type="button"
                    onClick={() => handleOpenPreviewWindow(activeNowWindow.id)}
                    className={`af-pill-btn af-pill-btn--tune h-9 px-3.5 text-[13px] ${focusRing}`}
                  >
                    <EyeIcon aria-hidden className="size-3.5 shrink-0" />
                    Preview windows
                  </button>
                )}
                {mode === "private_agent" && onDiscussWithMain && submittedPolicy && (
                  <button
                    type="button"
                    onClick={() => {
                      onOpenChange(false);
                      onDiscussWithMain(
                        buildPrivateAgentTuningPrompt(submittedPolicy, idealFeedText.trim(), connectedSources),
                      );
                    }}
                    className={`af-pill-btn af-pill-btn--tune h-9 px-3.5 text-[13px] ${focusRing}`}
                  >
                    <SparklesIcon aria-hidden className="size-3.5 shrink-0" />
                    Chat with Private Agent
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Persistent Live Agent Status Footer (Bring-Your-Own-Agent mode) */}
        {mode === "courier_peer" && (
          <div
            data-operator-status-bar=""
            role="status"
            aria-live="polite"
            className={`rounded-[20px] border px-4 py-3 ${
              operatorStatus?.ready
                ? "border-[var(--af-status-ok-ink)]/30 bg-[var(--af-status-ok-bg)]"
                : "border-[var(--af-border-subtle)] bg-[var(--af-bg-drawer)]"
            }`}
          >
            <div className="flex min-w-0 items-center gap-2.5">
              {operatorStatus?.ready ? (
                <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-[var(--af-status-ok-ink)] text-white">
                  <CheckIcon aria-hidden className="size-3" />
                </span>
              ) : (
                <span
                  aria-hidden="true"
                  className="size-2.5 shrink-0 animate-pulse rounded-full bg-[var(--af-accent)]"
                />
              )}
              <div className="min-w-0">
                <p className="text-[13px] font-medium text-[var(--af-ink-primary)]">
                  {operatorStatus?.ready
                    ? `Agent connected · ${operatorStatus.label || operatorStatus.agentId}`
                    : "Waiting for your agent to connect…"}
                </p>
                <p className="text-[12px] leading-[16px] text-[var(--af-ink-secondary)]">
                  {operatorStatus?.ready
                    ? autoPairState === "pairing" || autoPairState === "awaiting_final"
                      ? "Connected via TinyCloud · finishing setup automatically…"
                      : operatorStatus.note || "Connected in TinyCloud—your ideal-feed brief is synced automatically."
                    : "Listening in TinyCloud—describe your ideal feed above while your agent connects."}
                </p>
              </div>
            </div>
          </div>
        )}
      </ResponsiveSheetBody>
    </ResponsiveSheet>
  );
}
