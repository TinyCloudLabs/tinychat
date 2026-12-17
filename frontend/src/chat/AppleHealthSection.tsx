// Production Apple Health (iOS v1) section in Connectors -> Sources.
//
// Read-only foreground sync (app open + manual refresh) stored encrypted (`health/v1`)
// in the owner's isolated `:health` space at `sources/healthkit/daily/{YYYY-MM-DD}`.
// Renders null off iOS (web, desktop, Android deferred to Phase 2).

import { useCallback, useEffect, useState } from "react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { CheckIcon, CopyIcon, ExternalLinkIcon, HeartPulseIcon, KeyRoundIcon, Loader2Icon, RefreshCwIcon, Trash2Icon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { PrivacyPolicyLink } from "@/components/ui/privacy-policy-link";
import { SectionCard } from "@/components/ui/section-card";
import {
  HEALTH_READ_GRANT_OPTIONS_DAYS,
  hasHealthSpaceWritePermissions,
  isAllowedHealthDelegateDid,
  listConnectedFeedAgents,
  mintHealthReadGrant,
  readTrackedHealthReadGrants,
  revokeHealthReadGrant,
  type ConnectedFeedAgent,
  type HealthReadGrantRecord,
} from "@/lib/health/healthAccess";
import {
  getHealthSyncSnapshot,
  setHealthSyncEnabled,
  subscribeHealthSync,
  syncAppleHealthNow,
  type HealthSyncSnapshot,
} from "@/lib/health/healthForegroundSync";
import {
  deleteAllHealthDailyRecords,
  loadRecentHealthDailyRecords,
  type HealthDailyRecord,
} from "@/lib/health/healthStore";
import {
  Health,
  nativeHealthAvailable,
  type HealthAvailability,
} from "@/lib/health/nativeHealth";

export type AppleHealthBusyAction = "connect" | "sync" | "settings" | "disconnect" | "delete" | "grant" | "revoke";

export function formatMinutes(minutes: number): string {
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
}

export function formatShortDid(did: string): string {
  return did.length > 26 ? `${did.slice(0, 16)}…${did.slice(-6)}` : did;
}

function formatSleepCell(day: HealthDailyRecord): string {
  if (day.sleepMinutes === undefined || day.sleepMinutes === null) return "—";
  const parts: string[] = [];
  if (typeof day.coreSleepMinutes === "number") parts.push(`Core ${formatMinutes(day.coreSleepMinutes)}`);
  if (typeof day.deepSleepMinutes === "number") parts.push(`Deep ${formatMinutes(day.deepSleepMinutes)}`);
  if (typeof day.remSleepMinutes === "number") parts.push(`REM ${formatMinutes(day.remSleepMinutes)}`);
  const base = formatMinutes(day.sleepMinutes);
  return parts.length > 0 ? `${base} (${parts.join(", ")})` : base;
}

export function formatHealthSyncNotice(mode: "connect" | "sync", savedCount: number): string {
  if (savedCount === 0) {
    return "No health summaries found for the last 7 days.";
  }
  const unit = savedCount === 1 ? "summary" : "summaries";
  return mode === "connect" ? `Synced ${savedCount} daily ${unit}.` : `Updated ${savedCount} daily ${unit}.`;
}

export async function connectAppleHealth(
  tcw: Parameters<typeof syncAppleHealthNow>[0],
  syncFn: typeof syncAppleHealthNow = syncAppleHealthNow,
) {
  const addr = tcw.session?.()?.address;
  const outcome = await syncFn(tcw, { interactive: true, force: true });
  if (addr) {
    setHealthSyncEnabled(addr, outcome.status === "synced");
  }
  return outcome;
}

function formatExpiryDate(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleDateString();
}

export interface AppleHealthViewProps {
  availability: HealthAvailability | null;
  enabled: boolean;
  hasStoragePermission: boolean;
  syncing: boolean;
  busyAction: AppleHealthBusyAction | null;
  confirmDeleteOpen: boolean;
  lastSyncedAt: number | null;
  records: readonly HealthDailyRecord[];
  agents: readonly ConnectedFeedAgent[];
  selectedDelegateDid: string;
  grantLabel: string;
  grantDays: number;
  showCustomAgentInput: boolean;
  grants: readonly HealthReadGrantRecord[];
  lastMintedSlip: { cid: string; label: string; serializedDelegation: string } | null;
  slipCopied: boolean;
  error: string | null;
  notice: string | null;
  onConnect: () => void;
  onSyncNow: () => void;
  onOpenAppleHealth: () => void;
  onDisconnect: () => void;
  onRequestDelete: () => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
  onChangeDelegateDid: (did: string) => void;
  onChangeGrantLabel: (label: string) => void;
  onChangeGrantDays: (days: number) => void;
  onSelectAgent: (agent: ConnectedFeedAgent) => void;
  onToggleCustomAgentInput: () => void;
  onGrantAccess: () => void;
  onRevokeGrant: (cid: string) => void;
  onCopyPermissionSlip: () => void;
}

export function AppleHealthView(props: AppleHealthViewProps) {
  const {
    availability,
    enabled,
    hasStoragePermission,
    syncing,
    busyAction,
    confirmDeleteOpen,
    lastSyncedAt,
    records,
    agents,
    selectedDelegateDid,
    grantLabel,
    grantDays,
    showCustomAgentInput,
    grants,
    lastMintedSlip,
    slipCopied,
    error,
    notice,
    onConnect,
    onSyncNow,
    onOpenAppleHealth,
    onDisconnect,
    onRequestDelete,
    onConfirmDelete,
    onCancelDelete,
    onChangeDelegateDid,
    onChangeGrantLabel,
    onChangeGrantDays,
    onSelectAgent,
    onToggleCustomAgentInput,
    onGrantAccess,
    onRevokeGrant,
    onCopyPermissionSlip,
  } = props;

  const isBusy = busyAction !== null || syncing;
  const connected = enabled && hasStoragePermission;
  const canCreateGrant = connected || hasStoragePermission;
  const showGrantSection = canCreateGrant || grants.length > 0;
  const showRawDidInputs = agents.length === 0 || showCustomAgentInput;
  const deviceReady = availability?.status === "available" && availability.permissionsDeclared;
  const trimmedDid = selectedDelegateDid.trim();
  const didInvalid = trimmedDid.length > 0 && !isAllowedHealthDelegateDid(trimmedDid);
  const canGrant = trimmedDid.length > 0 && !didInvalid && !isBusy;

  return (
    <SectionCard icon={HeartPulseIcon} title="Apple Health" id="apple-health">
      <p className="text-xs text-muted-foreground">
        Read-only sync of steps, sleep stages, heart rate, resting heart rate, and HRV whenever you open the app or
        refresh manually. Stored encrypted in your private health space.
      </p>
      <div className="mt-1">
        <PrivacyPolicyLink />
      </div>

      {!availability && (
        <p className="mt-3 text-xs text-muted-foreground" data-testid="apple-health-loading">
          Checking Apple Health availability…
        </p>
      )}

      {availability && availability.status !== "available" && (
        <p className="mt-3 text-xs text-muted-foreground" data-testid="apple-health-unavailable">
          Apple Health is not available on this iOS device.
        </p>
      )}

      {availability && availability.status === "available" && !availability.permissionsDeclared && (
        <p className="mt-3 text-xs text-muted-foreground" data-testid="apple-health-missing-usage">
          This build is missing Apple Health read permission metadata.
        </p>
      )}

      {deviceReady && !connected && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={isBusy}
            onClick={onConnect}
            data-testid="apple-health-connect"
          >
            {busyAction === "connect" && <Loader2Icon className="size-4 animate-spin" />}
            Connect Apple Health
          </Button>
          {records.length > 0 && !confirmDeleteOpen && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isBusy}
              onClick={onRequestDelete}
              data-testid="apple-health-delete-request"
            >
              <Trash2Icon className="size-3.5" />
              Delete synced health data
            </Button>
          )}
        </div>
      )}

      {deviceReady && connected && (
        <div className="mt-3 flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-foreground" data-testid="apple-health-status">
              Connected · Read-only foreground sync
            </span>
            <span className="text-muted-foreground" data-testid="apple-health-last-sync">
              {lastSyncedAt !== null
                ? `Last synced ${new Date(lastSyncedAt).toLocaleString()}`
                : "Ready to sync"}
            </span>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={isBusy}
              onClick={onSyncNow}
              data-testid="apple-health-sync"
            >
              {(busyAction === "sync" || syncing)
                ? <Loader2Icon className="size-3.5 animate-spin" />
                : <RefreshCwIcon className="size-3.5" />}
              Sync now
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isBusy}
              onClick={onOpenAppleHealth}
              data-testid="apple-health-settings"
            >
              <ExternalLinkIcon className="size-3.5" />
              Open Apple Health
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isBusy}
              onClick={onDisconnect}
              data-testid="apple-health-disconnect"
            >
              Disconnect
            </Button>
            {!confirmDeleteOpen && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isBusy}
                onClick={onRequestDelete}
                data-testid="apple-health-delete-request"
              >
                <Trash2Icon className="size-3.5" />
                Delete synced health data
              </Button>
            )}
          </div>
          <p className="text-xs text-muted-foreground" data-testid="apple-health-settings-path">
            Manage categories in Apple Health: Sharing → Apps → TinyCloud One.
          </p>
        </div>
      )}

      {confirmDeleteOpen && (
        <div
          className="mt-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs"
          data-testid="apple-health-delete-confirm-panel"
        >
          <p className="font-medium text-foreground">Delete all synced Apple Health summaries?</p>
          <p className="mt-1 text-muted-foreground">
            This permanently deletes synced daily summaries from your private health space and disconnects sync.
            Data inside the Apple Health app on your iPhone is untouched.
          </p>
          {grants.length > 0 && (
            <p className="mt-1 text-muted-foreground" data-testid="apple-health-delete-grants-note">
              Active agent read grants stay listed below until you revoke them or they expire.
            </p>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={isBusy}
              onClick={onConfirmDelete}
              data-testid="apple-health-delete-confirm"
            >
              {busyAction === "delete" && <Loader2Icon className="size-3.5 animate-spin" />}
              Confirm delete
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isBusy}
              onClick={onCancelDelete}
              data-testid="apple-health-delete-cancel"
            >
              Cancel
            </Button>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="mt-2 text-xs text-destructive" data-testid="apple-health-error">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-2 text-xs text-muted-foreground" data-testid="apple-health-notice">
          {notice}
        </p>
      )}

      {deviceReady && connected && records.length === 0 && (
        <div className="mt-3 rounded-md border border-border bg-muted/30 p-3 text-xs" data-testid="apple-health-empty">
          <p className="font-medium text-foreground">No health summaries found for the last 7 days.</p>
          <p className="mt-1 text-muted-foreground">
            iOS keeps read choices private, so TinyCloud One cannot tell whether no data was recorded or read access is
            turned off. Open Apple Health → Sharing → Apps → TinyCloud One to review allowed categories.
          </p>
        </div>
      )}

      {records.length > 0 && (
        <div className="mt-4 overflow-x-auto" data-testid="apple-health-summaries">
          <table className="w-full text-left text-xs">
            <thead className="text-muted-foreground">
              <tr>
                <th className="py-1 pr-2 font-medium">Day</th>
                <th className="py-1 pr-2 font-medium">Steps</th>
                <th className="py-1 pr-2 font-medium">Sleep</th>
                <th className="py-1 pr-2 font-medium">Heart rate</th>
                <th className="py-1 pr-2 font-medium">Resting HR</th>
                <th className="py-1 font-medium">HRV</th>
              </tr>
            </thead>
            <tbody>
              {[...records].reverse().map((day) => (
                <tr key={day.date} data-testid="apple-health-day" className="border-t border-border">
                  <td className="py-1 pr-2 whitespace-nowrap">{day.date}</td>
                  <td className="py-1 pr-2">
                    {day.steps === undefined || day.steps === null ? "—" : day.steps.toLocaleString()}
                  </td>
                  <td className="py-1 pr-2">{formatSleepCell(day)}</td>
                  <td className="py-1 pr-2 whitespace-nowrap">
                    {day.heartRate === undefined || day.heartRate === null
                      ? "—"
                      : `${day.heartRate.avg} (${day.heartRate.min}–${day.heartRate.max}) bpm`}
                  </td>
                  <td className="py-1 pr-2 whitespace-nowrap">
                    {day.restingHeartRateBpm === undefined || day.restingHeartRateBpm === null
                      ? "—"
                      : `${day.restingHeartRateBpm} bpm`}
                  </td>
                  <td className="py-1 whitespace-nowrap">
                    {day.hrvMs === undefined || day.hrvMs === null ? "—" : `${day.hrvMs} ms`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-1.5 text-xs text-muted-foreground">
            — means no data recorded, or read access is off in Apple Health (iOS keeps read choices private).
          </p>
        </div>
      )}

      {showGrantSection && (
        <div className="mt-4 border-t border-border pt-3" data-testid="apple-health-grants">
          <div className="flex items-center gap-1.5 text-xs font-medium">
            <KeyRoundIcon className="size-3.5 text-muted-foreground" />
            <span>Feed Curator &amp; agent read access</span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            Connected agents cannot read your health data unless you grant them separate, read-only access to your
            private health space.
          </p>

          {canCreateGrant && (
            <>
              {agents.length > 0 && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5" data-testid="apple-health-agent-picks">
                  {agents.map((agent) => (
                    <Button
                      key={agent.agentId}
                      type="button"
                      size="sm"
                      variant={selectedDelegateDid === agent.agentDid ? "default" : "outline"}
                      onClick={() => onSelectAgent(agent)}
                      disabled={isBusy}
                    >
                      {agent.label}
                    </Button>
                  ))}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={onToggleCustomAgentInput}
                    disabled={isBusy}
                    data-testid="apple-health-custom-agent-toggle"
                  >
                    {showCustomAgentInput ? "Hide custom agent ID" : "Another agent (enter ID)"}
                  </Button>
                </div>
              )}

              {showRawDidInputs && (
                <>
                  <p className="mt-2 text-xs text-muted-foreground" data-testid="apple-health-custom-agent-hint">
                    Copy the agent&apos;s verifiable ID from its settings or profile (<code>did:key</code>,{" "}
                    <code>did:pkh</code>, or <code>did:jwk</code>).
                  </p>
                  <div className="mt-1.5 grid gap-2 sm:grid-cols-3">
                    <input
                      type="text"
                      value={selectedDelegateDid}
                      onChange={(e) => onChangeDelegateDid(e.target.value)}
                      placeholder="Agent ID (did:key, did:pkh, or did:jwk)"
                      aria-label="Agent DID"
                      className="h-8 rounded-md border border-input bg-background px-2 text-xs sm:col-span-2"
                      data-testid="apple-health-delegate-did"
                    />
                    <input
                      type="text"
                      value={grantLabel}
                      onChange={(e) => onChangeGrantLabel(e.target.value)}
                      placeholder="Label (e.g. Feed Curator)"
                      aria-label="Agent label"
                      className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                      data-testid="apple-health-delegate-label"
                    />
                  </div>
                </>
              )}

              {didInvalid && (
                <p className="mt-1 text-xs text-destructive" data-testid="apple-health-did-invalid">
                  Enter a verified <code>did:key</code>, <code>did:pkh</code> (eip155), or <code>did:jwk</code>{" "}
                  identifier.
                </p>
              )}

              <div className="mt-2 flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  Duration
                  <select
                    value={grantDays}
                    onChange={(e) => onChangeGrantDays(Number(e.target.value))}
                    aria-label="Grant duration"
                    className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                    data-testid="apple-health-grant-days"
                  >
                    {HEALTH_READ_GRANT_OPTIONS_DAYS.map((days) => (
                      <option key={days} value={days}>
                        {days} days
                      </option>
                    ))}
                  </select>
                </label>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!canGrant}
                  onClick={onGrantAccess}
                  data-testid="apple-health-grant-submit"
                >
                  {busyAction === "grant" && <Loader2Icon className="size-3.5 animate-spin" />}
                  Grant read access
                </Button>
              </div>

              {lastMintedSlip && (
                <div
                  className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs"
                  data-testid="apple-health-minted-slip"
                >
                  <div className="flex flex-col gap-0.5">
                    <span>
                      Read-only permission slip created for <strong>{lastMintedSlip.label}</strong> (health summaries
                      only).
                    </span>
                    <span className="text-muted-foreground">
                      Paste this permission slip into your agent so it can read your health summaries.
                    </span>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={onCopyPermissionSlip}
                    data-testid="apple-health-copy-slip"
                  >
                    {slipCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
                    {slipCopied ? "Copied" : "Copy permission slip"}
                  </Button>
                </div>
              )}
            </>
          )}

          {grants.length > 0 && (
            <ul className="mt-2 flex flex-col gap-1.5" data-testid="apple-health-grant-list">
              {grants.map((grant) => (
                <li
                  key={grant.cid}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-2.5 py-1.5 text-xs"
                  data-testid="apple-health-grant-item"
                >
                  <div>
                    <span className="font-medium">{grant.label}</span>{" "}
                    <span className="text-muted-foreground">({formatShortDid(grant.delegateDid)})</span>
                    <div className="text-muted-foreground">Expires {formatExpiryDate(grant.expiresAt)}</div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isBusy}
                    onClick={() => onRevokeGrant(grant.cid)}
                    data-testid={`apple-health-revoke-${grant.cid}`}
                  >
                    Revoke
                  </Button>
                </li>
              ))}
            </ul>
          )}

          <p className="mt-2 text-xs text-muted-foreground" data-testid="apple-health-delegations-link">
            Grants listed here are tracked on this device. View or revoke grants from any device at{" "}
            <a
              href="https://account.tinycloud.xyz/delegations"
              target="_blank"
              rel="noopener noreferrer"
              className="underline hover:text-foreground"
            >
              account.tinycloud.xyz/delegations
            </a>
            .
          </p>
        </div>
      )}
    </SectionCard>
  );
}

function AppleHealthController({ tcw }: { tcw: TinyCloudWeb }) {
  const ownerAddress = tcw.session()?.address ?? null;
  const [availability, setAvailability] = useState<HealthAvailability | null>(null);
  const [syncSnapshot, setSyncSnapshot] = useState<HealthSyncSnapshot>(() => getHealthSyncSnapshot(ownerAddress));
  const [hasStoragePermission, setHasStoragePermission] = useState<boolean>(() => hasHealthSpaceWritePermissions(tcw));
  const [records, setRecords] = useState<HealthDailyRecord[]>([]);
  const [agents, setAgents] = useState<ConnectedFeedAgent[]>([]);
  const [grants, setGrants] = useState<HealthReadGrantRecord[]>(() =>
    ownerAddress ? readTrackedHealthReadGrants(ownerAddress) : [],
  );
  const [selectedDelegateDid, setSelectedDelegateDid] = useState("");
  const [grantLabel, setGrantLabel] = useState("");
  const [grantDays, setGrantDays] = useState<number>(29);
  const [showCustomAgentInput, setShowCustomAgentInput] = useState(false);
  const [lastMintedSlip, setLastMintedSlip] = useState<{ cid: string; label: string; serializedDelegation: string } | null>(null);
  const [slipCopied, setSlipCopied] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<AppleHealthBusyAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refreshState = useCallback(async () => {
    const addr = tcw.session()?.address ?? null;
    setSyncSnapshot(getHealthSyncSnapshot(addr));
    const permitted = hasHealthSpaceWritePermissions(tcw);
    setHasStoragePermission(permitted);
    if (addr) {
      setGrants(readTrackedHealthReadGrants(addr));
      if (permitted) {
        const loaded = await loadRecentHealthDailyRecords(tcw, { limit: 7 });
        if (loaded.ok) setRecords(loaded.data);
      }
    }
  }, [tcw]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const avail = await Health.availability();
        if (active) setAvailability(avail);
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : String(err));
      }
      if (active) {
        await refreshState();
        const foundAgents = await listConnectedFeedAgents(tcw);
        if (active) setAgents(foundAgents);
      }
    })();
    const unsubscribe = subscribeHealthSync(() => {
      void refreshState();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [refreshState, tcw]);

  const handleConnect = async () => {
    const addr = tcw.session()?.address;
    if (!addr) return;
    setBusyAction("connect");
    setError(null);
    setNotice(null);
    try {
      const outcome = await connectAppleHealth(tcw);
      await refreshState();
      if (outcome.status === "synced") {
        setNotice(formatHealthSyncNotice("connect", outcome.outcome.saved.length));
      } else if (outcome.status === "error") {
        setError(outcome.error);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncNow = async () => {
    setBusyAction("sync");
    setError(null);
    setNotice(null);
    try {
      const outcome = await syncAppleHealthNow(tcw, { interactive: true, force: true });
      await refreshState();
      if (outcome.status === "synced") {
        setNotice(formatHealthSyncNotice("sync", outcome.outcome.saved.length));
      } else if (outcome.status === "error") {
        setError(outcome.error);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenAppleHealth = async () => {
    setBusyAction("settings");
    setError(null);
    try {
      await Health.openSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDisconnect = () => {
    const addr = tcw.session()?.address;
    if (!addr) return;
    setBusyAction("disconnect");
    setError(null);
    setConfirmDeleteOpen(false);
    setHealthSyncEnabled(addr, false);
    setSyncSnapshot(getHealthSyncSnapshot(addr));
    setNotice("Apple Health sync disconnected. Previously synced summaries stay in your private health space until you delete them.");
    setBusyAction(null);
  };

  const handleConfirmDelete = async () => {
    const addr = tcw.session()?.address;
    if (!addr) return;
    setBusyAction("delete");
    setError(null);
    setNotice(null);
    try {
      const deleted = await deleteAllHealthDailyRecords(tcw);
      if (!deleted.ok) {
        setError(deleted.error.message);
        return;
      }
      setHealthSyncEnabled(addr, false);
      setRecords([]);
      setConfirmDeleteOpen(false);
      setSyncSnapshot(getHealthSyncSnapshot(addr));
      setNotice(`Deleted ${deleted.data.deleted} daily health ${deleted.data.deleted === 1 ? "summary" : "summaries"} from your private health space.`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleGrantAccess = async () => {
    setBusyAction("grant");
    setError(null);
    setNotice(null);
    setSlipCopied(false);
    try {
      const minted = await mintHealthReadGrant(tcw, {
        delegateDid: selectedDelegateDid,
        label: grantLabel,
        expiryMs: grantDays * 24 * 60 * 60 * 1000,
      });
      if (!minted.ok) {
        setError(minted.error.message);
        return;
      }
      setLastMintedSlip({
        cid: minted.data.grant.cid,
        label: minted.data.grant.label,
        serializedDelegation: minted.data.serializedDelegation,
      });
      setSelectedDelegateDid("");
      setGrantLabel("");
      setShowCustomAgentInput(false);
      const addr = tcw.session()?.address;
      if (addr) setGrants(readTrackedHealthReadGrants(addr));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRevokeGrant = async (cid: string) => {
    setBusyAction("revoke");
    setError(null);
    setNotice(null);
    try {
      const res = await revokeHealthReadGrant(tcw, cid);
      if (!res.ok) {
        setError(res.error.message);
        return;
      }
      if (lastMintedSlip?.cid === cid) setLastMintedSlip(null);
      const addr = tcw.session()?.address;
      if (addr) setGrants(readTrackedHealthReadGrants(addr));
      setNotice("Read access revoked.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopySlip = async () => {
    if (!lastMintedSlip || typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(lastMintedSlip.serializedDelegation);
      setSlipCopied(true);
    } catch {
      setError("Could not copy permission slip to clipboard.");
    }
  };

  return (
    <AppleHealthView
      availability={availability}
      enabled={syncSnapshot.enabled}
      hasStoragePermission={hasStoragePermission}
      syncing={syncSnapshot.syncing}
      busyAction={busyAction}
      confirmDeleteOpen={confirmDeleteOpen}
      lastSyncedAt={syncSnapshot.lastSyncedAt}
      records={records}
      agents={agents}
      selectedDelegateDid={selectedDelegateDid}
      grantLabel={grantLabel}
      grantDays={grantDays}
      showCustomAgentInput={showCustomAgentInput}
      grants={grants}
      lastMintedSlip={lastMintedSlip}
      slipCopied={slipCopied}
      error={error ?? syncSnapshot.lastError}
      notice={notice}
      onConnect={() => void handleConnect()}
      onSyncNow={() => void handleSyncNow()}
      onOpenAppleHealth={() => void handleOpenAppleHealth()}
      onDisconnect={handleDisconnect}
      onRequestDelete={() => setConfirmDeleteOpen(true)}
      onConfirmDelete={() => void handleConfirmDelete()}
      onCancelDelete={() => setConfirmDeleteOpen(false)}
      onChangeDelegateDid={setSelectedDelegateDid}
      onChangeGrantLabel={setGrantLabel}
      onChangeGrantDays={setGrantDays}
      onSelectAgent={(agent) => {
        setSelectedDelegateDid(agent.agentDid);
        setGrantLabel(agent.label);
        setShowCustomAgentInput(false);
      }}
      onToggleCustomAgentInput={() => {
        setShowCustomAgentInput((prev) => {
          const next = !prev;
          if (next && agents.some((agent) => agent.agentDid === selectedDelegateDid)) {
            setSelectedDelegateDid("");
            setGrantLabel("");
          }
          return next;
        });
      }}
      onGrantAccess={() => void handleGrantAccess()}
      onRevokeGrant={(cid) => void handleRevokeGrant(cid)}
      onCopyPermissionSlip={() => void handleCopySlip()}
    />
  );
}

export function AppleHealthSection({ tcw }: { tcw: TinyCloudWeb }) {
  if (!nativeHealthAvailable()) return null;
  return <AppleHealthController tcw={tcw} />;
}
