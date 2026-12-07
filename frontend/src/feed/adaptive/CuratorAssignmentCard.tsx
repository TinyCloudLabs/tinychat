import { useEffect, useId, useMemo, useState } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { CourierPeers } from "@/bots/courier/CourierPeers";
import { courierPeersApi, type CourierPeer, type CourierPeersApi } from "@/bots/courier/courierPeersApi";
import { courierThreadsApi, type CourierThreadSummary, type CourierThreadsApi } from "@/bots/courier/courierThreadsApi";
import { focusRing } from "../cardKit";
import {
  buildAgentOnboardingPrompt,
  buildCourierCuratorPrompt,
  buildPrivateAgentTuningPrompt,
  DEFAULT_CURATOR_PROMPT,
  DEFAULT_TUNING_THREAD_SUBJECT,
  FEED_AGENT_ROLE_META,
  matchCourierTuningThreads,
  resolveCuratorRoles,
} from "./curatorHandoff";
import {
  FEED_AGENT_ROLES,
  type CuratorBinding,
  type CuratorMode,
  type FeedAgentRole,
  type FeedOperatorStatus,
  type FeedPolicyV1,
  type FeedRoleAgentRef,
} from "./types";
import "../blocks/tokens.css";

export interface CuratorAssignmentCardProps {
  binding: CuratorBinding;
  policy: FeedPolicyV1;
  promptText: string;
  connectedSources?: readonly string[];
  /** Live TinyCloud operator status (e.g. an agent connected via TinyCloud KV / home_feed). */
  operatorStatus?: FeedOperatorStatus | null;
  /** Injectable APIs for testing & harness preview; defaults to live TinyCloud One Courier APIs. */
  peersApi?: CourierPeersApi;
  threadsApi?: CourierThreadsApi;
  onChange: (next: CuratorBinding) => void;
  /** Opens TinyCloud One's built-in Private Agent (Main / TrustBot) with a prefilled tuning chat. */
  onOpenPrivateAgentChat?: (prompt: string) => void;
}

export function CuratorAssignmentCard({
  binding,
  policy,
  promptText,
  connectedSources = [],
  operatorStatus = null,
  peersApi = courierPeersApi,
  threadsApi = courierThreadsApi,
  onChange,
  onOpenPrivateAgentChat,
}: CuratorAssignmentCardProps) {
  const id = useId();
  const [peers, setPeers] = useState<CourierPeer[] | null>(null);
  const [threads, setThreads] = useState<CourierThreadSummary[]>([]);
  const [courierOffline, setCourierOffline] = useState(false);
  const [showPairPanel, setShowPairPanel] = useState(false);
  const [showOnboardOverride, setShowOnboardOverride] = useState<boolean | null>(null);
  const [showPromptText, setShowPromptText] = useState(false);
  const [onboardTarget, setOnboardTarget] = useState<"primary" | "companion">("primary");
  const [copiedBrief, setCopiedBrief] = useState(false);
  const [onboardCopyState, setOnboardCopyState] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    if (binding.mode !== "courier_peer") return;
    let alive = true;
    const controller = new AbortController();
    setCourierOffline(false);

    void peersApi.listPeers().then(
      (res) => { if (alive) setPeers(res.peers); },
      () => { if (alive) { setPeers([]); setCourierOffline(true); } },
    );

    void threadsApi.list(controller.signal).then(
      (list) => { if (alive && list) setThreads(list); },
      () => { /* Optional thread summary — stay quiet if Courier is unavailable. */ },
    );

    return () => {
      alive = false;
      controller.abort();
    };
  }, [binding.mode, peersApi, threadsApi]);

  const activeRoles = useMemo(() => resolveCuratorRoles(binding), [binding]);
  const isSplit = activeRoles.length === 1;
  const primaryRole = activeRoles[0]!;
  const otherRole: FeedAgentRole = primaryRole === "tuner" ? "curator" : "tuner";
  const companion: FeedRoleAgentRef = binding.companion ?? { mode: "private_agent" };
  const companionIsCourier = isSplit && companion.mode === "courier_peer";

  useEffect(() => {
    if (!companionIsCourier && onboardTarget === "companion") {
      setOnboardTarget("primary");
    }
  }, [companionIsCourier, onboardTarget]);

  const matchingThreads = useMemo(
    () => matchCourierTuningThreads(threads, binding.peerHandle, binding.threadSubject),
    [threads, binding.peerHandle, binding.threadSubject],
  );

  const connectedOperator = operatorStatus?.ready ? operatorStatus : null;
  const connectedAgentName =
    connectedOperator?.label ||
    binding.agentLabel ||
    (binding.peerHandle ? `@${binding.peerHandle}` : undefined) ||
    connectedOperator?.agentId ||
    binding.agentId;
  const hasConnectedAgent = Boolean(
    connectedOperator ||
    binding.agentId ||
    binding.peerHandle ||
    (peers && peers.length > 0),
  );
  const hasNoPairedPeers = !hasConnectedAgent && peers !== null && peers.length === 0;
  const showOnboarding = showOnboardOverride ?? hasNoPairedPeers;

  const onboardingPrompt = useMemo(() => {
    if (companionIsCourier && onboardTarget === "companion") {
      const primaryLabel = binding.peerHandle?.trim() ? `@${binding.peerHandle.trim()}` : "another agent";
      return buildAgentOnboardingPrompt({
        roles: [otherRole],
        policy,
        promptText,
        peerHandle: companion.peerHandle,
        threadSubject: companion.threadSubject || binding.threadSubject,
        connectedSources,
        splitCompanionLabel: primaryLabel,
      });
    }
    const companionLabel = isSplit
      ? companion.mode === "courier_peer"
        ? companion.peerHandle?.trim()
          ? `@${companion.peerHandle.trim()}`
          : "another Courier agent"
        : "TinyCloud One's Private Agent"
      : undefined;
    return buildAgentOnboardingPrompt({
      roles: activeRoles,
      policy,
      promptText,
      peerHandle: binding.peerHandle,
      threadSubject: binding.threadSubject,
      connectedSources,
      splitCompanionLabel: companionLabel,
    });
  }, [
    companionIsCourier,
    onboardTarget,
    otherRole,
    policy,
    promptText,
    companion.peerHandle,
    companion.threadSubject,
    companion.mode,
    binding.peerHandle,
    binding.threadSubject,
    connectedSources,
    isSplit,
    activeRoles,
  ]);

  const setMode = (mode: CuratorMode) => {
    setCopiedBrief(false);
    setOnboardCopyState("idle");
    if (mode === "private_agent") {
      onChange({
        mode: "private_agent",
        ...(binding.curatorPrompt ? { curatorPrompt: binding.curatorPrompt } : {}),
      });
    } else {
      const firstPaired = peers?.find((p) => p.status === "paired");
      onChange({
        mode: "courier_peer",
        ...(binding.agentId
          ? { agentId: binding.agentId }
          : connectedOperator?.agentId
            ? { agentId: connectedOperator.agentId }
            : {}),
        ...(binding.agentLabel
          ? { agentLabel: binding.agentLabel }
          : connectedOperator?.label
            ? { agentLabel: connectedOperator.label }
            : {}),
        ...(binding.peerHandle
          ? { peerHandle: binding.peerHandle }
          : connectedOperator?.peerHandle
            ? { peerHandle: connectedOperator.peerHandle }
            : firstPaired
              ? { peerHandle: firstPaired.handle, peerDid: firstPaired.peerDid }
              : {}),
        ...(binding.peerDid ? { peerDid: binding.peerDid } : {}),
        threadSubject: binding.threadSubject || DEFAULT_TUNING_THREAD_SUBJECT,
        curatorPrompt: binding.curatorPrompt || DEFAULT_CURATOR_PROMPT,
        ...(binding.roles
          ? { roles: binding.roles }
          : connectedOperator?.roles
            ? { roles: connectedOperator.roles }
            : {}),
        ...(binding.companion ? { companion: binding.companion } : {}),
      });
    }
  };

  const toggleRole = (role: FeedAgentRole) => {
    setOnboardCopyState("idle");
    const has = activeRoles.includes(role);
    let nextRoles: FeedAgentRole[];
    if (has) {
      if (activeRoles.length === 1) {
        // Keep at least one role assigned: toggling off the sole role swaps to the other role.
        nextRoles = [role === "tuner" ? "curator" : "tuner"];
      } else {
        nextRoles = activeRoles.filter((r) => r !== role);
      }
    } else {
      nextRoles = FEED_AGENT_ROLES.filter((r) => r === role || activeRoles.includes(r));
    }

    const nextIsSplit = nextRoles.length === 1;
    onChange({
      ...binding,
      mode: "courier_peer",
      roles: nextRoles,
      ...(nextIsSplit
        ? { companion: binding.companion ?? { mode: "private_agent" } }
        : { companion: undefined }),
    });
  };

  const updateCompanion = (nextCompanion: FeedRoleAgentRef) => {
    setOnboardCopyState("idle");
    onChange({
      ...binding,
      mode: "courier_peer",
      roles: activeRoles,
      companion: nextCompanion,
    });
  };

  const handleCopyBrief = async () => {
    const brief = buildCourierCuratorPrompt(binding, policy, promptText);
    try {
      await navigator.clipboard?.writeText(brief);
      setCopiedBrief(true);
      window.setTimeout(() => setCopiedBrief(false), 2000);
    } catch {
      setCopiedBrief(false);
    }
  };

  const handleCopyOnboarding = async () => {
    try {
      await navigator.clipboard.writeText(onboardingPrompt);
      setOnboardCopyState("copied");
      window.setTimeout(() => setOnboardCopyState("idle"), 2400);
    } catch {
      setShowPromptText(true);
      setOnboardCopyState("failed");
    }
  };

  return (
    <section
      data-curator-assignment=""
      aria-labelledby={`${id}-heading`}
      className="space-y-3.5 rounded-[20px] border border-[var(--af-border-subtle)] bg-[var(--af-bg-surface)] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 id={`${id}-heading`} className="text-[14px] font-medium text-[var(--af-ink-primary)]">
            Live Curator & tuning chat
          </h3>
          <p className="mt-0.5 text-[12px] leading-[17px] text-[var(--af-ink-meta)]">
            Choose who holds your ongoing feed-tuning conversations and curates daily cards.
          </p>
        </div>
      </div>

      <div
        role="tablist"
        aria-label="Curator mode"
        className="grid grid-cols-2 rounded-full bg-[var(--af-bg-track)] p-[3px]"
      >
        {(
          [
            { id: "private_agent" as const, label: "Private Agent" },
            { id: "courier_peer" as const, label: "Your Agent (Courier)" },
          ] as const
        ).map((tab) => {
          const active = binding.mode === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setMode(tab.id)}
              className={`min-h-9 rounded-full px-3 text-[13px] transition-all ${focusRing} ${
                active
                  ? "bg-[var(--af-bg-seg-active)] font-medium text-[var(--af-ink-primary)] shadow-[var(--af-seg-active-shadow)]"
                  : "font-normal text-[var(--af-ink-secondary)] hover:text-[var(--af-ink-primary)]"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {binding.mode === "private_agent" ? (
        <div className="space-y-3" data-curator-mode="private_agent">
          <p className="text-[13px] leading-[19px] text-[var(--af-ink-secondary)]">
            Your built-in Private Agent holds your tuning chats directly inside TinyCloud One and updates your feed rhythm privately.
          </p>

          <div>
            <label htmlFor={`${id}-private-prompt`} className="block text-[12px] font-medium text-[var(--af-ink-secondary)]">
              Standing tuning instructions (optional)
            </label>
            <textarea
              id={`${id}-private-prompt`}
              rows={2}
              value={binding.curatorPrompt ?? ""}
              onChange={(event) =>
                onChange({
                  ...binding,
                  mode: "private_agent",
                  ...(event.target.value ? { curatorPrompt: event.target.value } : { curatorPrompt: undefined }),
                })
              }
              placeholder="e.g. Keep evenings strictly quiet, check in weekly on what felt noisy."
              className={`mt-1.5 w-full resize-y rounded-xl border border-[var(--af-border-subtle)] bg-[var(--af-bg-seg-active)] px-3 py-2 text-[13px] leading-[19px] text-[var(--af-ink-primary)] placeholder:text-[var(--af-ink-meta)] ${focusRing}`}
            />
          </div>

          {onOpenPrivateAgentChat && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() =>
                  onOpenPrivateAgentChat(
                    buildPrivateAgentTuningPrompt({ ...policy, curator: binding }, promptText, connectedSources),
                  )
                }
                className={`af-pill-btn af-pill-btn--tune h-9 px-3.5 text-[13px] ${focusRing}`}
              >
                Start tuning chat with Private Agent
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3.5" data-curator-mode="courier_peer">
          {(connectedOperator || binding.agentId) && connectedAgentName ? (
            <div
              data-connected-operator=""
              className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--af-status-ok-ink)]/30 bg-[var(--af-status-ok-bg)] px-3.5 py-2.5"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-[var(--af-status-ok-ink)] text-white">
                  <CheckIcon aria-hidden className="size-3" />
                </span>
                <div className="min-w-0">
                  <p className="truncate text-[13px] font-medium text-[var(--af-ink-primary)]">
                    Connected · {connectedAgentName}
                  </p>
                  <p className="text-[12px] text-[var(--af-ink-secondary)]">
                    {binding.peerHandle
                      ? `Active in TinyCloud and paired as @${binding.peerHandle}.`
                      : "Connected in TinyCloud — receives your synced feed_policy automatically."}
                  </p>
                </div>
              </div>
              <span className="af-status-pill af-status-pill--ok shrink-0">Active</span>
            </div>
          ) : (
            <p className="text-[13px] leading-[19px] text-[var(--af-ink-secondary)]">
              Assign an agent you already use, or onboard a new one below. It connects in TinyCloud and receives your synced <code className="text-[12px]">feed_policy</code> automatically.
            </p>
          )}

          <fieldset
            data-agent-roles=""
            className="space-y-2 rounded-2xl border border-[var(--af-border-subtle)] bg-[var(--af-bg-seg-active)] p-3"
          >
            <legend className="px-1 text-[12px] font-medium text-[var(--af-ink-primary)]">
              Agent roles
            </legend>
            <div className="space-y-2">
              {FEED_AGENT_ROLES.map((role) => {
                const checked = activeRoles.includes(role);
                const meta = FEED_AGENT_ROLE_META[role];
                return (
                  <label
                    key={role}
                    className="flex cursor-pointer items-start gap-2.5 rounded-xl px-2 py-1.5 transition-colors hover:bg-[var(--af-bg-surface)]"
                  >
                    <input
                      type="checkbox"
                      data-role-checkbox={role}
                      checked={checked}
                      onChange={() => toggleRole(role)}
                      className="mt-0.5 size-4 shrink-0 rounded border-[var(--af-border-chip)] accent-[var(--af-accent)]"
                    />
                    <span className="min-w-0">
                      <span className="block text-[13px] font-medium leading-[18px] text-[var(--af-ink-primary)]">
                        {meta.label}
                      </span>
                      <span className="block text-[12px] leading-[16px] text-[var(--af-ink-meta)]">
                        {meta.description}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
            <p className="px-2 text-[11.5px] leading-[16px] text-[var(--af-ink-meta)]">
              {isSplit
                ? `Split mode: this agent handles ${FEED_AGENT_ROLE_META[primaryRole].shortLabel.toLowerCase()}, and a separate agent handles ${FEED_AGENT_ROLE_META[otherRole].shortLabel.toLowerCase()}.`
                : "Default: one agent handles both roles. Uncheck one to split them — e.g., a stronger agent for the algorithm and a more private agent for your personal context."}
            </p>
          </fieldset>

          {isSplit && (
            <div
              data-split-role-panel=""
              className="space-y-2.5 rounded-2xl border border-[var(--af-border-subtle)] bg-[var(--af-bg-drawer)] p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[12.5px] font-medium text-[var(--af-ink-primary)]">
                  Who handles {FEED_AGENT_ROLE_META[otherRole].label.toLowerCase()}?
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label={`Agent for ${FEED_AGENT_ROLE_META[otherRole].label}`}>
                <button
                  type="button"
                  aria-pressed={companion.mode === "private_agent"}
                  onClick={() => updateCompanion({ mode: "private_agent" })}
                  className={`af-chip h-8 px-3 text-[12px] ${companion.mode === "private_agent" ? "is-active" : ""} ${focusRing}`}
                >
                  Private Agent (more private)
                </button>
                <button
                  type="button"
                  aria-pressed={companion.mode === "courier_peer"}
                  onClick={() =>
                    updateCompanion({
                      mode: "courier_peer",
                      ...(companion.peerHandle ? { peerHandle: companion.peerHandle } : {}),
                      ...(companion.peerDid ? { peerDid: companion.peerDid } : {}),
                      threadSubject: companion.threadSubject || DEFAULT_TUNING_THREAD_SUBJECT,
                    })
                  }
                  className={`af-chip h-8 px-3 text-[12px] ${companion.mode === "courier_peer" ? "is-active" : ""} ${focusRing}`}
                >
                  Another Courier agent
                </button>
              </div>

              {companion.mode === "courier_peer" && (
                <div className="space-y-2 pt-0.5">
                  {peers && peers.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {peers.map((peer) => {
                        const selected = companion.peerHandle?.toLowerCase() === peer.handle.toLowerCase();
                        return (
                          <button
                            key={`companion-${peer.handle}`}
                            type="button"
                            aria-pressed={selected}
                            onClick={() =>
                              updateCompanion({
                                mode: "courier_peer",
                                peerHandle: peer.handle,
                                peerDid: peer.peerDid,
                                threadSubject: companion.threadSubject || DEFAULT_TUNING_THREAD_SUBJECT,
                              })
                            }
                            className={`af-chip h-7 px-2.5 text-[12px] ${selected ? "is-active" : ""} ${focusRing}`}
                          >
                            @{peer.handle}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  <div>
                    <label
                      htmlFor={`${id}-companion-handle`}
                      className="block text-[12px] font-medium text-[var(--af-ink-secondary)]"
                    >
                      {FEED_AGENT_ROLE_META[otherRole].shortLabel} agent handle
                    </label>
                    <input
                      id={`${id}-companion-handle`}
                      type="text"
                      value={companion.peerHandle ?? ""}
                      onChange={(event) =>
                        updateCompanion({
                          ...companion,
                          mode: "courier_peer",
                          peerHandle: event.target.value,
                        })
                      }
                      placeholder="e.g. private-curator"
                      className={`mt-1 h-9 w-full rounded-xl border border-[var(--af-border-subtle)] bg-[var(--af-bg-seg-active)] px-3 text-[13px] text-[var(--af-ink-primary)] placeholder:text-[var(--af-ink-meta)] ${focusRing}`}
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {showOnboarding && (
            <div
              data-agent-onboarding=""
              className="space-y-2.5 rounded-2xl border border-[var(--af-accent-border)]/30 bg-[var(--af-bg-seg-active)] p-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-[13px] font-medium text-[var(--af-ink-primary)]">
                    Onboard a new agent
                  </p>
                  {hasNoPairedPeers && (
                    <span className="af-status-pill af-status-pill--accent">No agents paired yet</span>
                  )}
                </div>
                {!hasNoPairedPeers && (
                  <button
                    type="button"
                    onClick={() => setShowOnboardOverride(false)}
                    className={`text-[12px] text-[var(--af-ink-meta)] underline-offset-2 hover:text-[var(--af-ink-primary)] hover:underline ${focusRing}`}
                  >
                    Hide
                  </button>
                )}
              </div>

              <p className="text-[12px] leading-[17px] text-[var(--af-ink-secondary)]">
                Copy and paste this onboarding message into any agent. It connects to your TinyCloud One Feed for{" "}
                {isSplit
                  ? companionIsCourier && onboardTarget === "companion"
                    ? FEED_AGENT_ROLE_META[otherRole].label.toLowerCase()
                    : FEED_AGENT_ROLE_META[primaryRole].label.toLowerCase()
                  : "both algorithm tuning and daily context curation"}
                .
              </p>

              {companionIsCourier && (
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="Onboarding message role target">
                  <button
                    type="button"
                    aria-pressed={onboardTarget === "primary"}
                    onClick={() => { setOnboardTarget("primary"); setOnboardCopyState("idle"); }}
                    className={`af-chip h-7 px-2.5 text-[12px] ${onboardTarget === "primary" ? "is-active" : ""} ${focusRing}`}
                  >
                    {FEED_AGENT_ROLE_META[primaryRole].shortLabel} agent
                  </button>
                  <button
                    type="button"
                    aria-pressed={onboardTarget === "companion"}
                    onClick={() => { setOnboardTarget("companion"); setOnboardCopyState("idle"); }}
                    className={`af-chip h-7 px-2.5 text-[12px] ${onboardTarget === "companion" ? "is-active" : ""} ${focusRing}`}
                  >
                    {FEED_AGENT_ROLE_META[otherRole].shortLabel} agent
                  </button>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  data-copy-onboarding-btn=""
                  onClick={() => void handleCopyOnboarding()}
                  className={`af-pill-btn af-pill-btn--tune h-9 px-3.5 text-[13px] ${focusRing}`}
                >
                  {onboardCopyState === "copied" ? (
                    <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                  ) : (
                    <CopyIcon aria-hidden className="size-3.5 shrink-0" />
                  )}
                  {onboardCopyState === "copied" ? "Copied onboarding message" : "Copy onboarding message"}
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
                  <label htmlFor={`${id}-onboarding-prompt`} className="sr-only">
                    Agent onboarding message
                  </label>
                  <textarea
                    id={`${id}-onboarding-prompt`}
                    readOnly
                    rows={5}
                    value={onboardingPrompt}
                    onFocus={(event) => event.currentTarget.select()}
                    className={`w-full resize-y rounded-xl border border-[var(--af-border-subtle)] bg-[var(--af-bg-surface)] p-2.5 font-mono text-body leading-relaxed text-[var(--af-ink-primary)] fine:text-[12px] ${focusRing}`}
                  />
                </div>
              )}

              {onboardCopyState === "failed" && (
                <p role="status" className="text-[12px] text-[var(--af-ink-meta)]">
                  Copy unavailable — select the message above and copy it manually.
                </p>
              )}
            </div>
          )}

          {peers && peers.length > 0 && (
            <div>
              <p className="text-[12px] font-medium text-[var(--af-ink-secondary)]">Paired Courier agents</p>
              <div className="mt-1.5 flex flex-wrap gap-2">
                {peers.map((peer) => {
                  const selected = binding.peerHandle?.toLowerCase() === peer.handle.toLowerCase();
                  return (
                    <button
                      key={peer.handle}
                      type="button"
                      aria-pressed={selected}
                      onClick={() =>
                        onChange({
                          ...binding,
                          mode: "courier_peer",
                          peerHandle: peer.handle,
                          peerDid: peer.peerDid,
                          threadSubject: binding.threadSubject || DEFAULT_TUNING_THREAD_SUBJECT,
                        })
                      }
                      className={`af-chip h-8 px-3 text-[12.5px] ${selected ? "is-active" : ""} ${focusRing}`}
                    >
                      @{peer.handle}
                      {peer.status === "expired" ? " (expired)" : ""}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor={`${id}-peer-handle`} className="block text-[12px] font-medium text-[var(--af-ink-secondary)]">
                Courier agent handle
              </label>
              <input
                id={`${id}-peer-handle`}
                type="text"
                value={binding.peerHandle ?? ""}
                onChange={(event) =>
                  onChange({
                    ...binding,
                    mode: "courier_peer",
                    peerHandle: event.target.value,
                    threadSubject: binding.threadSubject || DEFAULT_TUNING_THREAD_SUBJECT,
                  })
                }
                placeholder="e.g. luo-ji or holden"
                className={`mt-1 h-9 w-full rounded-xl border border-[var(--af-border-subtle)] bg-[var(--af-bg-seg-active)] px-3 text-[13px] text-[var(--af-ink-primary)] placeholder:text-[var(--af-ink-meta)] ${focusRing}`}
              />
            </div>

            <div>
              <label htmlFor={`${id}-thread-subject`} className="block text-[12px] font-medium text-[var(--af-ink-secondary)]">
                Dedicated tuning thread
              </label>
              <input
                id={`${id}-thread-subject`}
                type="text"
                value={binding.threadSubject ?? DEFAULT_TUNING_THREAD_SUBJECT}
                onChange={(event) =>
                  onChange({
                    ...binding,
                    mode: "courier_peer",
                    threadSubject: event.target.value,
                  })
                }
                placeholder={DEFAULT_TUNING_THREAD_SUBJECT}
                className={`mt-1 h-9 w-full rounded-xl border border-[var(--af-border-subtle)] bg-[var(--af-bg-seg-active)] px-3 text-[13px] text-[var(--af-ink-primary)] placeholder:text-[var(--af-ink-meta)] ${focusRing}`}
              />
            </div>
          </div>

          <div>
            <label htmlFor={`${id}-courier-prompt`} className="block text-[12px] font-medium text-[var(--af-ink-secondary)]">
              Curator job prompt
            </label>
            <textarea
              id={`${id}-courier-prompt`}
              rows={3}
              value={binding.curatorPrompt ?? DEFAULT_CURATOR_PROMPT}
              onChange={(event) =>
                onChange({
                  ...binding,
                  mode: "courier_peer",
                  curatorPrompt: event.target.value,
                })
              }
              className={`mt-1 w-full resize-y rounded-xl border border-[var(--af-border-subtle)] bg-[var(--af-bg-seg-active)] px-3 py-2 text-[13px] leading-[19px] text-[var(--af-ink-primary)] ${focusRing}`}
            />
          </div>

          {matchingThreads.length > 0 && (
            <div className="rounded-xl border border-[var(--af-border-subtle)] bg-[var(--af-bg-drawer)] px-3 py-2.5">
              <p className="text-[11.5px] font-medium uppercase tracking-[0.05em] text-[var(--af-ink-meta)]">
                Active Courier thread with @{binding.peerHandle}
              </p>
              <ul className="mt-1.5 space-y-1">
                {matchingThreads.slice(0, 2).map((thread) => (
                  <li key={thread.id} className="flex items-center justify-between gap-2 text-[12.5px]">
                    <span className="truncate font-medium text-[var(--af-ink-primary)]">{thread.title}</span>
                    <span className="shrink-0 text-[11.5px] text-[var(--af-ink-meta)]">
                      {new Date(thread.updatedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <button
              type="button"
              onClick={() => void handleCopyBrief()}
              className={`af-pill-btn af-pill-btn--tune h-9 px-3.5 text-[13px] ${focusRing}`}
            >
              {copiedBrief ? "Copied Courier brief" : "Copy Courier curator brief"}
            </button>

            <div className="flex flex-wrap items-center gap-3">
              {!showOnboarding && (
                <button
                  type="button"
                  onClick={() => setShowOnboardOverride(true)}
                  className={`text-[12.5px] font-medium text-[var(--af-accent)] underline-offset-2 hover:underline ${focusRing}`}
                >
                  Onboard a new agent
                </button>
              )}

              {!courierOffline && (
                <button
                  type="button"
                  aria-expanded={showPairPanel}
                  onClick={() => setShowPairPanel((v) => !v)}
                  className={`text-[12.5px] font-medium text-[var(--af-ink-secondary)] underline-offset-2 hover:text-[var(--af-ink-primary)] hover:underline ${focusRing}`}
                >
                  {showPairPanel ? "Hide Courier pairing" : "Pair another agent"}
                </button>
              )}
            </div>
          </div>

          {courierOffline && !connectedOperator && !binding.agentId && (
            <p className="text-[12px] text-[var(--af-ink-meta)]">
              Courier peer list is offline here — you can still copy the onboarding message so your agent connects directly via TinyCloud.
            </p>
          )}

          {showPairPanel && !courierOffline && (
            <div className="rounded-2xl border border-[var(--af-border-subtle)] bg-[var(--af-bg-seg-active)] p-3.5">
              <CourierPeers api={peersApi} />
            </div>
          )}
        </div>
      )}
    </section>
  );
}
