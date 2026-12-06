import { useEffect, useId, useMemo, useState } from "react";
import { CourierPeers } from "@/bots/courier/CourierPeers";
import { courierPeersApi, type CourierPeer, type CourierPeersApi } from "@/bots/courier/courierPeersApi";
import { courierThreadsApi, type CourierThreadSummary, type CourierThreadsApi } from "@/bots/courier/courierThreadsApi";
import { focusRing } from "../cardKit";
import {
  buildCourierCuratorPrompt,
  buildPrivateAgentTuningPrompt,
  DEFAULT_CURATOR_PROMPT,
  DEFAULT_TUNING_THREAD_SUBJECT,
  matchCourierTuningThreads,
} from "./curatorHandoff";
import type { CuratorBinding, CuratorMode, FeedPolicyV1 } from "./types";
import "../blocks/tokens.css";

export interface CuratorAssignmentCardProps {
  binding: CuratorBinding;
  policy: FeedPolicyV1;
  promptText: string;
  connectedSources?: readonly string[];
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
  const [copied, setCopied] = useState(false);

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

  const matchingThreads = useMemo(
    () => matchCourierTuningThreads(threads, binding.peerHandle, binding.threadSubject),
    [threads, binding.peerHandle, binding.threadSubject],
  );

  const setMode = (mode: CuratorMode) => {
    setCopied(false);
    if (mode === "private_agent") {
      onChange({
        mode: "private_agent",
        ...(binding.curatorPrompt ? { curatorPrompt: binding.curatorPrompt } : {}),
      });
    } else {
      const firstPaired = peers?.find((p) => p.status === "paired");
      onChange({
        mode: "courier_peer",
        ...(binding.peerHandle ? { peerHandle: binding.peerHandle } : firstPaired ? { peerHandle: firstPaired.handle, peerDid: firstPaired.peerDid } : {}),
        ...(binding.peerDid ? { peerDid: binding.peerDid } : {}),
        threadSubject: binding.threadSubject || DEFAULT_TUNING_THREAD_SUBJECT,
        curatorPrompt: binding.curatorPrompt || DEFAULT_CURATOR_PROMPT,
      });
    }
  };

  const handleCopyBrief = async () => {
    const brief = buildCourierCuratorPrompt(binding, policy, promptText);
    try {
      await navigator.clipboard?.writeText(brief);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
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
          <p className="text-[13px] leading-[19px] text-[var(--af-ink-secondary)]">
            Assign an agent you already use over Courier. It gets a dedicated tuning thread and receives your synced <code className="text-[12px]">feed_policy</code> automatically.
          </p>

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
              {copied ? "Copied Courier brief" : "Copy Courier curator brief"}
            </button>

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

          {courierOffline && (
            <p className="text-[12px] text-[var(--af-ink-meta)]">
              Courier peer list is offline here — you can still save your handle and copy the Curator brief for your agent.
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
