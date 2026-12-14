// Library header popover + Settings inline manager for peer voiceprint invites (behind `VITE_BIOMETRICS_VOICEPRINTS=true`).
// Lets the user create OpenKey hosted consent links (`openkey.so/a/bcl_...`), cancel pending invites, claim
// approved cross-device delegations via OpenKey `GET /:id/result`, and view or remove saved peer voiceprints.
import { useCallback, useEffect, useState } from "react";
import {
  AudioLinesIcon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  MessageSquareIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import {
  createPeerVoiceprintInvite,
  deletePendingVoiceprintInvite,
  deleteVoiceprintDelegation,
  formatVoiceprintShareMessage,
  listPendingVoiceprintInvites,
  loadActiveVoiceprintDelegations,
  OpenKeyAuthRequiredError,
  pollPendingVoiceprintInvites,
  resolveOpenKeyApiOrigin,
  type PendingVoiceprintInvite,
} from "@/lib/speakerNaming/voiceprintDelegationStore";
import type { VoiceprintDelegationCandidate } from "@/lib/speakerNaming/voiceprintMatchClient";
import { voiceprintModelMismatch } from "@/lib/speakerNaming/voiceprintLiveMatcher";
import { copyText } from "@/lib/copyText";
import { appPlatform } from "@/lib/platform";

export interface VoiceprintInviteButtonProps {
  tcw: TinyCloudWeb;
  openkeyHost: string;
  /** "popover" renders the compact Library header button; "inline" renders the panel directly (e.g. in Settings). */
  variant?: "popover" | "inline";
}

function formatShortDate(iso?: string): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  try {
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(new Date(ms));
  } catch {
    return iso.slice(0, 10);
  }
}

export function VoiceprintInviteButton({ tcw, openkeyHost, variant = "popover" }: VoiceprintInviteButtonProps) {
  const inline = variant === "inline";
  const [open, setOpen] = useState(inline);
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [termsUrl, setTermsUrl] = useState<string>();
  const [recipientHint, setRecipientHint] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [lastCreated, setLastCreated] = useState<PendingVoiceprintInvite | null>(null);
  const [delegations, setDelegations] = useState<VoiceprintDelegationCandidate[]>([]);
  const [pending, setPending] = useState<PendingVoiceprintInvite[]>([]);

  const openkeyApiUrl = resolveOpenKeyApiOrigin(openkeyHost);

  const refreshLists = useCallback(async (pollRemote: boolean) => {
    setRefreshing(true);
    setError(null);
    try {
      const { getVoiceprintToken } = await import("@/lib/speakerNaming/voiceprintAuth");
      const token = await getVoiceprintToken(tcw, openkeyApiUrl);
      setConnected(Boolean(token));
      const initialActive = await loadActiveVoiceprintDelegations(tcw);
      setDelegations(initialActive);
      const initialPending = await listPendingVoiceprintInvites(tcw);
      setPending(initialPending);
      if (token && pollRemote && initialPending.length > 0) {
        const res = await pollPendingVoiceprintInvites({ tcw, openkeyApiUrl });
        if (res && (res.claimed > 0 || res.cleared > 0)) {
          setDelegations(await loadActiveVoiceprintDelegations(tcw));
          setPending(await listPendingVoiceprintInvites(tcw));
        }
      }
    } catch (err) {
      if (err instanceof OpenKeyAuthRequiredError) {
        setConnected(false);
        setTermsUrl(err.termsUrl);
      }
      setError(err instanceof Error ? err.message : "Could not load voiceprints.");
    } finally {
      setRefreshing(false);
    }
  }, [tcw, openkeyApiUrl]);

  useEffect(() => {
    if (!open && !inline) return;
    void refreshLists(true);
  }, [open, inline, refreshLists]);

  const copyLink = useCallback(async (linkId: string, url: string) => {
    try {
      if (!await copyText(url)) return setError(`Copy manually: ${url}`);
      setCopiedId(linkId);
      setTimeout(() => setCopiedId((prev) => (prev === linkId ? null : prev)), 2200);
    } catch {
      setError(`Copy manually: ${url}`);
    }
  }, []);

  const copyMessage = useCallback(async (inv: PendingVoiceprintInvite) => {
    const msg = formatVoiceprintShareMessage(inv.shareUrl, inv.recipientHint);
    try {
      if (!await copyText(msg)) return setError(`Copy manually: ${msg}`);
      setCopiedMsgId(inv.linkId);
      setTimeout(() => setCopiedMsgId((prev) => (prev === inv.linkId ? null : prev)), 2200);
    } catch {
      setError(`Copy manually: ${inv.shareUrl}`);
    }
  }, []);

  const connect = async () => {
    setCreating(true);
    setError(null);
    try {
      // Preloaded by refreshLists when the panel opens, not by the app entry.
      const { connectVoiceprints } = await import("@/lib/speakerNaming/voiceprintAuth");
      await connectVoiceprints(tcw, openkeyApiUrl);
      setTermsUrl(undefined);
      await refreshLists(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not connect OpenKey.");
    } finally {
      setCreating(false);
    }
  };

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
      setLastCreated(created);
      setPending((prev) => [created, ...prev.filter((p) => p.linkId !== created.linkId)]);
      await copyLink(created.linkId, created.shareUrl);
    } catch (err) {
      if (err instanceof OpenKeyAuthRequiredError) {
        setTermsUrl(err.termsUrl);
        setConnected(false);
        setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : "Could not create voiceprint invite.");
      }
    } finally {
      setCreating(false);
    }
  }, [tcw, openkeyApiUrl, openkeyHost, recipientHint, copyLink]);

  const handleCancelPending = useCallback(async (linkId: string) => {
    setDeletingId(linkId);
    setPending((prev) => prev.filter((p) => p.linkId !== linkId));
    setLastCreated((prev) => (prev?.linkId === linkId ? null : prev));
    try {
      await deletePendingVoiceprintInvite(tcw, linkId);
    } finally {
      setDeletingId((prev) => (prev === linkId ? null : prev));
    }
  }, [tcw]);

  const handleDelete = useCallback(async (delegateId: string) => {
    setDeletingId(delegateId);
    try {
      await deleteVoiceprintDelegation(tcw, delegateId);
      setDelegations((prev) => prev.filter((d) => d.delegateId !== delegateId));
    } finally {
      setDeletingId((prev) => (prev === delegateId ? null : prev));
    }
  }, [tcw]);

  const panelContent = (
    <>
      <div className="mb-2.5 flex items-center justify-between">
        <span className="font-semibold text-foreground">Peer Voiceprints</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void refreshLists(true)}
            disabled={refreshing}
            aria-label="Check pending invites"
            title="Check for newly approved invites"
            className="rounded-md p-1 text-muted-foreground hover:bg-surface-2 hover:text-foreground disabled:opacity-50"
          >
            <RefreshCwIcon className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
          </button>
          {!inline && (
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Close"
              className="rounded-md p-1 text-muted-foreground hover:bg-surface-2 hover:text-foreground"
            >
              <XIcon className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      <p className="mb-2.5 text-xs text-muted-foreground">
        Invite colleagues to approve match-only access. Ask them to{" "}
        <a className="underline" href="https://voiceprints.tinycloud.xyz" target="_blank" rel="noopener noreferrer">enroll their voice</a>{" "}
        first. For matching, OpenKey receives a voice embedding, not the recording.
        {appPlatform() !== "web" && " Mac and phone share permissions. Browser invites are separate."}
      </p>

      {!connected ? (
        <div className="mb-3 space-y-2 text-xs" data-testid="voiceprint-openkey-auth-prompt">
          <p>Connect OpenKey for this session to invite peers and recognize speakers.</p>
          {termsUrl && <a className="block underline" href={termsUrl} target="_blank" rel="noopener noreferrer">Review OpenKey terms</a>}
          <button type="button" disabled={creating || refreshing} onClick={() => void connect()}
            className="inline-flex items-center gap-1 rounded-lg bg-foreground px-2.5 py-1.5 font-medium text-background disabled:opacity-50">
            {creating ? "Connecting…" : "Connect OpenKey"} <ExternalLinkIcon className="size-3" />
          </button>
        </div>
      ) : (
        <div className="mb-3 flex gap-1.5">
          <input
            type="text"
            value={recipientHint}
            onChange={(e) => setRecipientHint(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !creating) void handleCreateInvite();
            }}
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
            {creating ? "Creating…" : "Invite"}
          </button>
        </div>
      )}

      {lastCreated && (
        <div
          className="mb-2.5 flex flex-col gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs text-foreground"
          data-testid="voiceprint-invite-created-banner"
        >
          <div className="flex items-start justify-between gap-2">
            <span>
              Invite created{lastCreated.recipientHint ? ` for ${lastCreated.recipientHint}` : ""}.{" "}
              {copiedId === lastCreated.linkId ? "Link copied." : "Send the link by chat or email."}
            </span>
            <button
              type="button"
              onClick={() => setLastCreated(null)}
              aria-label="Dismiss copied notice"
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              <XIcon className="size-3.5" />
            </button>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void copyMessage(lastCreated)}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-surface-0 px-2 py-1 text-[11px] font-medium hover:bg-surface-2"
            >
              {copiedMsgId === lastCreated.linkId ? <CheckIcon className="size-3 text-emerald-500" /> : <MessageSquareIcon className="size-3" />}
              {copiedMsgId === lastCreated.linkId ? "Message copied" : "Copy ready-to-send message"}
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="mb-2.5 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
          {error}
        </div>
      )}

      {pending.length > 0 && (
        <div className="mb-3">
          <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Pending ({pending.length})
          </div>
          <div className="flex flex-col gap-1.5">
            {pending.map((inv) => {
              const exp = formatShortDate(inv.expiresAt);
              return (
                <div key={inv.linkId} className="flex items-center justify-between gap-2 rounded-lg bg-surface-2/60 px-2.5 py-1.5 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground">{inv.recipientHint || "Unnamed invite"}</div>
                    {exp && <div className="text-[11px] text-muted-foreground">Expires {exp}</div>}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => void copyLink(inv.linkId, inv.shareUrl)}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-surface-2 hover:text-foreground"
                      title="Copy invite link"
                    >
                      {copiedId === inv.linkId ? <CheckIcon className="size-3 text-emerald-500" /> : <CopyIcon className="size-3" />}
                      {copiedId === inv.linkId ? "Copied" : "Link"}
                    </button>
                    <button
                      type="button"
                      onClick={() => void copyMessage(inv)}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-surface-2 hover:text-foreground"
                      title="Copy ready-to-send message"
                    >
                      {copiedMsgId === inv.linkId ? <CheckIcon className="size-3 text-emerald-500" /> : <MessageSquareIcon className="size-3" />}
                      {copiedMsgId === inv.linkId ? "Copied" : "Msg"}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleCancelPending(inv.linkId)}
                      disabled={deletingId === inv.linkId}
                      aria-label={`Cancel pending invite for ${inv.recipientHint || "colleague"}`}
                      title="Remove pending invite"
                      className="rounded-md p-1 text-muted-foreground hover:bg-surface-2 hover:text-destructive disabled:opacity-50"
                    >
                      <XIcon className="size-3" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div>
        <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          Active ({delegations.length})
        </div>
        {delegations.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No active peer permissions yet.
          </p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {delegations.map((d) => {
              const exp = formatShortDate(d.expiresAt);
              return (
                <div key={d.delegateId} className="flex items-center justify-between gap-2 rounded-lg bg-surface-2/60 px-2.5 py-1.5 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground">{d.displayName}</div>
                    {exp && <div className="text-[11px] text-muted-foreground">Until {exp}</div>}
                    {voiceprintModelMismatch(tcw, d.delegateId) && (
                      <p className="text-xs text-amber-700">Different speaker model. Ask this peer to enroll again.</p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleDelete(d.delegateId)}
                    disabled={deletingId === d.delegateId}
                    aria-label={`Remove ${d.displayName}`}
                    title={`Remove ${d.displayName}`}
                    className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-surface-2 hover:text-destructive disabled:opacity-50"
                  >
                    <Trash2Icon className="size-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );

  if (inline) {
    return (
      <div
        data-testid="settings-peer-voiceprints"
        className="mt-4 rounded-xl border border-border bg-surface-1/50 p-3.5 text-sm"
      >
        {panelContent}
      </div>
    );
  }

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-label="Voiceprint invites"
        title="Request peer voiceprints"
        data-testid="voiceprint-invites-btn"
        className="inline-flex h-10 items-center gap-1.5 rounded-full border border-border bg-surface-1 px-3 text-xs font-medium text-foreground transition hover:bg-surface-2"
      >
        <AudioLinesIcon className="size-3.5" />
        <span className="hidden sm:inline">Voiceprints</span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Peer voiceprints"
          className="absolute right-0 top-11 z-40 w-84 rounded-xl border border-border bg-surface-1 p-3.5 text-sm shadow-lg"
        >
          {panelContent}
        </div>
      )}
    </div>
  );
}
