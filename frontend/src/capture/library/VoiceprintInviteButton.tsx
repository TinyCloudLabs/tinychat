// Compact Library header control for peer voiceprint invites (strictly behind `VITE_BIOMETRICS_VOICEPRINTS=true`).
// Lets the user mint & copy an OpenKey consent link (`openkey.so/a/bcl_...`) to send to a colleague, check/claim
// approved cross-device delegations via OpenKey `GET /:id/result`, and view or remove saved peer voiceprints.
import { useCallback, useEffect, useState } from "react";
import { AudioLinesIcon, CheckIcon, CopyIcon, PlusIcon, RefreshCwIcon, Trash2Icon, XIcon } from "lucide-react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import {
  createPeerVoiceprintInvite,
  deleteVoiceprintDelegation,
  listPendingVoiceprintInvites,
  loadActiveVoiceprintDelegations,
  pollPendingVoiceprintInvites,
  resolveOpenKeyApiOrigin,
  type PendingVoiceprintInvite,
} from "@/lib/speakerNaming/voiceprintDelegationStore";
import type { VoiceprintDelegationCandidate } from "@/lib/speakerNaming/voiceprintMatchClient";

export interface VoiceprintInviteButtonProps {
  tcw: TinyCloudWeb;
  openkeyHost: string;
}

export function VoiceprintInviteButton({ tcw, openkeyHost }: VoiceprintInviteButtonProps) {
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recipientHint, setRecipientHint] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [delegations, setDelegations] = useState<VoiceprintDelegationCandidate[]>([]);
  const [pending, setPending] = useState<PendingVoiceprintInvite[]>([]);

  const openkeyApiUrl = resolveOpenKeyApiOrigin(openkeyHost);

  const refreshLists = useCallback(async (pollRemote: boolean) => {
    setRefreshing(true);
    setError(null);
    try {
      if (pollRemote) {
        await pollPendingVoiceprintInvites({ tcw, openkeyApiUrl }).catch(() => undefined);
      }
      const activeList = await loadActiveVoiceprintDelegations(tcw);
      const pendingList = await listPendingVoiceprintInvites(tcw);
      setDelegations(activeList);
      setPending(pendingList);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load voiceprints.");
    } finally {
      setRefreshing(false);
    }
  }, [tcw, openkeyApiUrl]);

  useEffect(() => {
    if (!open) return;
    void refreshLists(true);
  }, [open, refreshLists]);

  const copyLink = useCallback(async (linkId: string, url: string) => {
    try {
      await navigator.clipboard?.writeText(url);
      setCopiedId(linkId);
      setTimeout(() => setCopiedId((prev) => (prev === linkId ? null : prev)), 2000);
    } catch {
      setError(`Copy manually: ${url}`);
    }
  }, []);

  const handleCreateInvite = useCallback(async () => {
    setCreating(true);
    setError(null);
    try {
      const created = await createPeerVoiceprintInvite({
        tcw,
        openkeyApiUrl,
        openkeyWebUrl: openkeyHost,
        requesterName: "TinyCloud One",
        recipientHint: recipientHint.trim() || undefined,
      });
      setRecipientHint("");
      setPending((prev) => [created, ...prev.filter((p) => p.linkId !== created.linkId)]);
      await copyLink(created.linkId, created.shareUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign in to OpenKey first to create an invite link.");
    } finally {
      setCreating(false);
    }
  }, [tcw, openkeyApiUrl, openkeyHost, recipientHint, copyLink, refreshLists]);

  const handleDelete = useCallback(async (delegateId: string) => {
    setRefreshing(true);
    try {
      await deleteVoiceprintDelegation(tcw, delegateId);
      await refreshLists(false);
    } finally {
      setRefreshing(false);
    }
  }, [tcw, refreshLists]);

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="Voiceprint invites"
        title="Request peer voiceprints"
        data-testid="voiceprint-invites-btn"
        className="tap-transparent inline-flex h-9 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
      >
        <AudioLinesIcon aria-hidden="true" className="size-4" />
        <span className="hidden sm:inline">Voiceprints</span>
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="Peer voiceprints"
          data-testid="voiceprint-invites-popover"
          className="absolute right-0 top-11 z-40 w-80 rounded-xl border border-border bg-surface-1 p-3.5 text-sm shadow-lg"
        >
          <div className="mb-2.5 flex items-center justify-between">
            <span className="font-semibold text-foreground">Peer Voiceprints</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => void refreshLists(true)}
                disabled={refreshing}
                aria-label="Check pending invites"
                className="rounded-md p-1 text-muted-foreground hover:bg-surface-2 hover:text-foreground disabled:opacity-50"
              >
                <RefreshCwIcon className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close"
                className="rounded-md p-1 text-muted-foreground hover:bg-surface-2 hover:text-foreground"
              >
                <XIcon className="size-3.5" />
              </button>
            </div>
          </div>

          <p className="mb-2.5 text-xs text-muted-foreground">
            Send a consent link to a colleague so their voice is labeled automatically in your future calls (match-only).
          </p>

          <div className="mb-3 flex gap-1.5">
            <input
              type="text"
              value={recipientHint}
              onChange={(e) => setRecipientHint(e.target.value)}
              placeholder="Colleague name (optional)"
              className="min-w-0 flex-1 rounded-lg border border-border bg-surface-0 px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground"
            />
            <button
              type="button"
              onClick={() => void handleCreateInvite()}
              disabled={creating}
              data-testid="create-voiceprint-invite-btn"
              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-foreground px-2.5 py-1.5 text-xs font-medium text-background disabled:opacity-50"
            >
              <PlusIcon className="size-3.5" />
              Invite
            </button>
          </div>

          {error ? <p className="mb-2 text-xs text-red-500">{error}</p> : null}

          {pending.length > 0 ? (
            <div className="mb-2.5">
              <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                Pending ({pending.length})
              </div>
              <ul className="space-y-1">
                {pending.map((inv) => (
                  <li key={inv.linkId} className="flex items-center justify-between gap-2 rounded-lg bg-surface-2/60 px-2 py-1.5 text-xs">
                    <span className="truncate text-foreground">{inv.recipientHint || inv.linkId}</span>
                    <button
                      type="button"
                      onClick={() => void copyLink(inv.linkId, inv.shareUrl)}
                      className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-surface-2 hover:text-foreground"
                    >
                      {copiedId === inv.linkId ? <CheckIcon className="size-3 text-emerald-500" /> : <CopyIcon className="size-3" />}
                      {copiedId === inv.linkId ? "Copied" : "Copy link"}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div>
            <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Active ({delegations.length})
            </div>
            {delegations.length === 0 ? (
              <p className="text-xs text-muted-foreground">No peer voiceprints saved yet.</p>
            ) : (
              <ul className="space-y-1">
                {delegations.map((d) => (
                  <li key={d.delegateId} className="flex items-center justify-between gap-2 rounded-lg bg-surface-2/60 px-2 py-1.5 text-xs">
                    <span className="truncate font-medium text-foreground">{d.displayName}</span>
                    <button
                      type="button"
                      onClick={() => void handleDelete(d.delegateId)}
                      disabled={refreshing}
                      aria-label={`Remove ${d.displayName}`}
                      className="rounded p-1 text-muted-foreground hover:bg-surface-2 hover:text-red-500"
                    >
                      <Trash2Icon className="size-3" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
