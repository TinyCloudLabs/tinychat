// Library header popover + Settings inline manager for peer voiceprint invites (behind `VITE_BIOMETRICS_VOICEPRINTS=true`).
// Only client-specific links need the legacy pending/claim flow. Family
// permissions come directly from OpenKey for the connected account.
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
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
  discoverVoiceprintPeers,
  formatVoiceprintShareMessage,
  listPendingVoiceprintInvites,
  loadActiveVoiceprintDelegations,
  OpenKeyAuthRequiredError,
  pollPendingVoiceprintInvites,
  resolveOpenKeyApiOrigin,
  saveFamilyVoiceprintLabel,
  voiceprintEnrollment,
  type PendingVoiceprintInvite,
  type VoiceprintInvite,
} from "@/lib/speakerNaming/voiceprintDelegationStore";
import type { VoiceprintDelegationCandidate } from "@/lib/speakerNaming/voiceprintMatchClient";
import { voiceprintModelMismatch } from "@/lib/speakerNaming/voiceprintLiveMatcher";
import { copyText } from "@/lib/copyText";
import { appPlatform, deviceName } from "@/lib/platform";
import { connectVoiceprints, getVoiceprintToken } from "@/lib/speakerNaming/voiceprintAuth";
import { voiceprintFamilyEnabled } from "@/lib/speakerNaming/voiceprintFeature";
import { disconnectVoiceprints, VAULT_UNAVAILABLE } from "@/lib/speakerNaming/voiceprintSession";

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

function PeerVoiceprintWarning({ tcw, delegateId }: { tcw: TinyCloudWeb; delegateId: string }) {
  const enrollment = voiceprintEnrollment(tcw);
  const missing = useSyncExternalStore(enrollment.subscribe, () => enrollment.missing(delegateId), () => false);
  if (missing) {
    return <p className="text-xs text-amber-700 dark:text-amber-400">No voiceprint in use. Ask this person to record their voice again.</p>;
  }
  return voiceprintModelMismatch(tcw, delegateId) && (
    <p className="text-xs text-amber-700">Different speaker model. Ask this peer to enroll again.</p>
  );
}

export function VoiceprintInviteButton({ tcw, openkeyHost, variant = "popover" }: VoiceprintInviteButtonProps) {
  const inline = variant === "inline";
  const [open, setOpen] = useState(inline);
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [canInviteFamily, setCanInviteFamily] = useState(false);
  const [allDevices, setAllDevices] = useState(false);
  const [termsUrl, setTermsUrl] = useState<string>();
  const [recipientHint, setRecipientHint] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [lastCreated, setLastCreated] = useState<VoiceprintInvite | null>(null);
  const [delegations, setDelegations] = useState<VoiceprintDelegationCandidate[]>([]);
  const [pending, setPending] = useState<PendingVoiceprintInvite[]>([]);

  const openkeyApiUrl = resolveOpenKeyApiOrigin(openkeyHost);
  const clientLabel = appPlatform() === "web" ? "Web only" : "Mac and phone only";

  const refreshLists = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    setDelegations([]);
    setCanInviteFamily(false);
    setAllDevices(false);
    try {
      const token = await getVoiceprintToken(tcw, openkeyApiUrl);
      setConnected(Boolean(token));
      if (token) {
        const { peers, canInvite } = await discoverVoiceprintPeers({ tcw, openkeyApiUrl });
        setDelegations(peers);
        setCanInviteFamily(canInvite);
      } else {
        setDelegations(await loadActiveVoiceprintDelegations(tcw));
      }
      const initialPending = await listPendingVoiceprintInvites(tcw);
      setPending(initialPending);
      if (token && initialPending.length > 0) {
        const res = await pollPendingVoiceprintInvites({ tcw, openkeyApiUrl });
        if (res.claimed > 0) setDelegations((await discoverVoiceprintPeers({ tcw, openkeyApiUrl })).peers);
        if (res.claimed > 0 || res.cleared > 0) setPending(await listPendingVoiceprintInvites(tcw));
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
    void refreshLists();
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

  const copyMessage = useCallback(async (inv: VoiceprintInvite) => {
    const msg = formatVoiceprintShareMessage(inv.shareUrl, inv.recipientHint, inv.familyScope);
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
      await connectVoiceprints(tcw, openkeyApiUrl);
      setTermsUrl(undefined);
      await refreshLists();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not connect OpenKey.");
    } finally {
      setCreating(false);
    }
  };

  const disconnect = async () => {
    setCreating(true);
    setConnected(false);
    setLastCreated(null);
    const removed = await disconnectVoiceprints();
    await refreshLists();
    if (!removed) setError(VAULT_UNAVAILABLE);
    setCreating(false);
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
        familyScope: allDevices ? "tinycloud-one/v1" : undefined,
      });
      setRecipientHint("");
      setLastCreated(created);
      setAllDevices(false);
      if (!created.familyScope) setPending((prev) => [created, ...prev.filter((p) => p.linkId !== created.linkId)]);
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
  }, [tcw, openkeyApiUrl, openkeyHost, recipientHint, copyLink, allDevices]);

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
            onClick={() => void refreshLists()}
            disabled={refreshing || creating}
            aria-label="Refresh voiceprint permissions"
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
        OpenKey compares a voice embedding, not your recording. Peers only need to{" "}
        <a className="underline" href="https://voiceprints.tinycloud.xyz" target="_blank" rel="noopener noreferrer">enroll their voice</a>{" "}
        if they don’t already have an eligible enrollment.
        {!canInviteFamily && appPlatform() !== "web" && " New invites cover Mac and phone only. Browser invites are separate."}
      </p>

      {!connected ? (
        <div className="mb-3 space-y-2 text-xs" data-testid="voiceprint-openkey-auth-prompt">
          <p>Connect OpenKey {voiceprintFamilyEnabled() ? `on ${deviceName()}` : "for this session"} to invite peers and recognize speakers.</p>
          {termsUrl && <a className="block underline" href={termsUrl} target="_blank" rel="noopener noreferrer">Review OpenKey terms</a>}
          <button type="button" disabled={creating || refreshing} onClick={() => void connect()}
            className="inline-flex items-center gap-1 rounded-lg bg-foreground px-2.5 py-1.5 font-medium text-background disabled:opacity-50">
            {creating ? "Connecting…" : "Connect OpenKey"} <ExternalLinkIcon className="size-3" />
          </button>
        </div>
      ) : (
        <div className="mb-3 space-y-2 text-xs">
          <button type="button" disabled={creating || refreshing} onClick={() => void disconnect()}
            className="underline disabled:opacity-50">Disconnect voiceprints on {deviceName()}</button>
          {canInviteFamily && (
            <>
              <label className="flex items-start gap-2 font-medium">
                <input type="checkbox" className="mt-0.5" checked={allDevices} disabled={creating || refreshing}
                  onChange={(event) => setAllDevices(event.target.checked)} />
                Ask for all TinyCloud One devices
              </label>
              <p className="text-muted-foreground">
                A fresh match-only approval works on web, macOS, iOS and Android. Connect the same OpenKey account on each.
                Approval replaces any prior all-device grant, not separate permissions. Declining changes nothing.
              </p>
            </>
          )}
          <div className="font-medium">New invite · {allDevices ? "All devices" : clientLabel}</div>
          <div className="flex gap-1.5">
            <input
              type="text"
              value={recipientHint}
              onChange={(e) => setRecipientHint(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !creating && !refreshing) void handleCreateInvite();
              }}
              placeholder="Colleague name (optional)"
              className="min-w-0 flex-1 rounded-lg border border-border bg-surface-0 px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground"
            />
            <button
              type="button"
              onClick={() => void handleCreateInvite()}
              disabled={creating || refreshing}
              data-testid="create-voiceprint-invite-btn"
              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-foreground px-2.5 py-1.5 text-xs font-medium text-background disabled:opacity-50"
            >
              <PlusIcon className="size-3.5" />
              {creating ? "Creating…" : "Invite"}
            </button>
          </div>
        </div>
      )}

      {lastCreated && (
        <div
          className="mb-2.5 flex flex-col gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs text-foreground"
          data-testid="voiceprint-invite-created-banner"
        >
          <div className="flex items-start justify-between gap-2">
            <span>
              {lastCreated.familyScope ? "All-device invite" : "Invite"} created{lastCreated.recipientHint ? ` for ${lastCreated.recipientHint}` : ""}.{" "}
              {copiedId === lastCreated.linkId ? "Link copied." : "Send the link by chat or email."}
              {lastCreated.familyScope && " Share it now; this link isn’t saved."}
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
            {lastCreated.familyScope && (
              <button type="button" className="shrink-0 underline" onClick={() => void copyLink(lastCreated.linkId, lastCreated.shareUrl)}>
                Copy link
              </button>
            )}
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
            Pending · {clientLabel} ({pending.length})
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
                      aria-label={`Remove pending invite for ${inv.recipientHint || "colleague"} from this list`}
                      title="Remove from this list, not from OpenKey"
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
          Peers ({delegations.length})
        </div>
        {delegations.length > 0 && (
          <p className="mb-2 text-xs text-muted-foreground">
            Removing a saved contact only changes this list. The voice owner revokes access in OpenKey.
            {delegations.some((d) => d.family) && " Revoking all-device access also ends separate peer matching for this account on the included clients."}
          </p>
        )}
        {delegations.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {refreshing ? "Checking permissions…" : "No peer permissions to show."}
          </p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {delegations.map((d) => {
              const exp = formatShortDate(d.expiresAt);
              return (
                <div key={d.delegateId} className="flex items-center justify-between gap-2 rounded-lg bg-surface-2/60 px-2.5 py-1.5 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground">{d.displayName || "Unnamed peer"}</div>
                    <div className="text-[11px] text-muted-foreground">
                      {d.family ? "All devices" : clientLabel}{exp && ` · Until ${exp}`}
                    </div>
                    {d.editableLabel && (
                      <form className="mt-1 flex gap-1" onSubmit={(event) => {
                        event.preventDefault();
                        const name = new FormData(event.currentTarget).get("name");
                        if (typeof name !== "string") return;
                        setError(null);
                        void saveFamilyVoiceprintLabel(tcw, d.delegateId, name)
                          .then((displayName) => setDelegations((peers) => peers.map((peer) =>
                            peer.delegateId === d.delegateId ? { ...peer, displayName } : peer)))
                          .catch(() => setError("Could not save this name. Enter a peer’s name and try again."));
                      }}>
                        <input name="name" required defaultValue={d.displayName} aria-label="Name in your notes"
                          placeholder="Name in your notes" className="min-w-0 flex-1 rounded border bg-surface-0 p-1" />
                        <button type="submit" className="underline">Save name</button>
                      </form>
                    )}
                    {!d.family && canInviteFamily && (
                      <button type="button" className="mt-1 underline" disabled={creating || refreshing}
                        onClick={() => { setRecipientHint(d.displayName); setAllDevices(true); }}>
                        Ask again for all devices
                      </button>
                    )}
                    <PeerVoiceprintWarning tcw={tcw} delegateId={d.delegateId} />
                  </div>
                  {!d.family && (
                    <button
                      type="button"
                      onClick={() => void handleDelete(d.delegateId)}
                      disabled={deletingId === d.delegateId}
                      aria-label={`Remove ${d.displayName} from saved contacts`}
                      title="Remove saved contact, not OpenKey permission"
                      className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-surface-2 hover:text-destructive disabled:opacity-50"
                    >
                      <Trash2Icon className="size-3.5" />
                    </button>
                  )}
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
          className="absolute right-0 top-11 z-40 max-h-[75dvh] w-84 max-w-[90vw] overflow-y-auto rounded-xl border border-border bg-surface-1 p-3.5 text-sm shadow-lg"
        >
          {panelContent}
        </div>
      )}
    </div>
  );
}
