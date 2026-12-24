import { useEffect, useState, useSyncExternalStore } from "react";
import { InfoIcon } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import type { RegistryRepairClient, RegistryRepairResult } from "@/lib/registryConsent/adapter";
import { FINISH_SETUP_BANNER_COPY, REPAIR_STORAGE_BANNER_COPY } from "@/lib/registryConsent/copy";
import { registryDismissedStore, type DismissedStore } from "@/lib/registryConsent/dismissed";
import { FINISH_SETUP_CARD_STATE, FINISH_SETUP_INTENT_SEARCH } from "@/lib/registryConsent/intent";
import { repairStorageSettings } from "@/lib/registryConsent/repair";
import { setupPendingStore, type SetupPendingStore } from "@/lib/registryConsent/setupPending";
import {
  resolveRegistryStatusBanner,
  type RegistryStatusBannerKind,
  type RegistryStatusClient,
} from "@/lib/registryConsent/statusBanner";

/** How long "Storage settings updated." stays after the repair card hides. */
const REPAIRED_STATUS_MS = 6_000;

/** How long one registry status answer serves every banner mount for the same client. */
const SHARED_LOOKUP_TTL_MS = 30_000;

const sharedLookups = new WeakMap<RegistryStatusClient, { promise: Promise<RegistryStatusBannerKind>; expiresAt: number }>();

/**
 * One registry status lookup per client (that is, per account session), shared by every mount
 * of the banner (Feed, Finish setup, Repair storage). A failure is not kept; a repair forgets it.
 */
export function sharedRegistryStatusLookup(
  tcw: RegistryStatusClient,
  lookup: (tcw: RegistryStatusClient) => Promise<RegistryStatusBannerKind> = (client) => resolveRegistryStatusBanner(client),
  now: () => number = Date.now,
): Promise<RegistryStatusBannerKind> {
  const held = sharedLookups.get(tcw);
  if (held && held.expiresAt > now()) return held.promise;
  const entry = { promise: lookup(tcw), expiresAt: Number.POSITIVE_INFINITY };
  sharedLookups.set(tcw, entry);
  entry.promise.then(
    () => { if (sharedLookups.get(tcw) === entry) entry.expiresAt = now() + SHARED_LOOKUP_TTL_MS; },
    () => { if (sharedLookups.get(tcw) === entry) sharedLookups.delete(tcw); },
  );
  return entry.promise;
}

/** The record changed (a repair ran): the next mount asks again. */
export function forgetRegistryStatusLookup(tcw: RegistryStatusClient): void {
  sharedLookups.delete(tcw);
}

type RepairPhase = "shown" | "working" | "failed" | "repaired";

type BannerState =
  | { tcw: RegistryStatusClient | null; kind: "none" }
  | { tcw: RegistryStatusClient; kind: "finish-setup" }
  | { tcw: RegistryStatusClient; kind: "repair"; phase: RepairPhase };

function repairPhaseAfter(outcome: RegistryRepairResult): RepairPhase | "hidden" {
  if (outcome === "repaired" || outcome === "already-complete") return "repaired";
  if (outcome === "absent") return "hidden";
  // "declined": the owner closed OpenKey's approval, which is not a failure.
  if (outcome === "needs-one" || outcome === "declined") return "shown";
  return "failed";
}

function FinishSetupCard() {
  const navigate = useNavigate();
  const copy = FINISH_SETUP_BANNER_COPY;
  return (
    <div
      role="status"
      data-testid="finish-setup-banner"
      data-registry-status-banner="finish-setup"
      className="mb-4 flex items-start gap-3 rounded-2xl bg-card px-4 py-3 text-sm leading-[1.45] shadow-[inset_0_0_0_1px_hsl(var(--border))]"
    >
      <InfoIcon aria-hidden className="mt-px size-5 shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <p className="font-semibold">{copy.lead}</p>
        <p>{copy.support}</p>
        <button
          type="button"
          onClick={() => navigate({ search: FINISH_SETUP_INTENT_SEARCH }, { state: FINISH_SETUP_CARD_STATE })}
          className="mt-2 min-h-11 underline"
        >
          {copy.action}
        </button>
      </div>
    </div>
  );
}

function RepairStorageCard({ phase, onRepair }: { phase: RepairPhase; onRepair: () => void }) {
  const copy = REPAIR_STORAGE_BANNER_COPY;
  if (phase === "repaired") {
    return <p role="status" data-testid="repair-storage-done" className="mb-4 px-4 text-sm text-muted-foreground">{copy.repaired}</p>;
  }
  return (
    <div
      role="status"
      data-testid="repair-storage-banner"
      data-registry-status-banner="repair"
      className="mb-4 flex items-start gap-3 rounded-2xl bg-card px-4 py-3 text-sm leading-[1.45] shadow-[inset_0_0_0_1px_hsl(var(--border))]"
    >
      <InfoIcon aria-hidden className="mt-px size-5 shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <p className="font-semibold">{copy.lead}</p>
        <p>{copy.support}</p>
        {phase === "failed" && <p className="mt-2 text-[var(--red-text)]">{copy.failed}</p>}
        <Button
          type="button"
          disabled={phase === "working"}
          aria-busy={phase === "working"}
          onClick={onRepair}
          className="mt-3 min-h-11 rounded-full px-5"
        >
          {phase === "working" ? copy.working : phase === "failed" ? copy.retry : copy.action}
        </Button>
      </div>
    </div>
  );
}

export interface RegistryStatusBannerProps {
  tcw: RegistryStatusClient | null;
  resolve?: (tcw: RegistryStatusClient | null) => Promise<RegistryStatusBannerKind>;
  dismissed?: DismissedStore;
  pending?: SetupPendingStore;
  repair?: (tcw: RegistryRepairClient) => Promise<RegistryRepairResult>;
  repairedStatusMs?: number;
}

/**
 * Home's consolidated registry status banner slot. Renders at most one registry status banner at a time:
 * - Repair storage settings when the owner's registry record is incomplete (highest priority).
 * - Finish setup when the record is absent, the publish flag is enabled, the account has not published from
 *   this device, and the shell finish-setup dialog is not currently open for this client.
 * - Nothing when complete, unavailable, loading, dismissed, or signed out.
 *
 * State is tied to the client instance it was resolved for, so switching accounts never carries over a card or outcome.
 */
export function RegistryStatusBanner({
  tcw,
  resolve,
  dismissed = registryDismissedStore,
  pending = setupPendingStore,
  repair = (client) => repairStorageSettings(client, window.location.origin),
  repairedStatusMs = REPAIRED_STATUS_MS,
}: RegistryStatusBannerProps) {
  const [state, setState] = useState<BannerState>({ tcw: null, kind: "none" });
  const pendingClient = useSyncExternalStore(pending.subscribe, pending.current);

  useEffect(() => {
    let alive = true;
    setState({ tcw, kind: "none" });
    if (!tcw) return () => { alive = false; };
    const lookup = resolve ? resolve(tcw)
      : dismissed === registryDismissedStore ? sharedRegistryStatusLookup(tcw)
        : resolveRegistryStatusBanner(tcw, { dismissed });
    void lookup.then((kind) => {
      if (!alive) return;
      if (kind === "repair") {
        setState({ tcw, kind: "repair", phase: "shown" });
      } else if (kind === "finish-setup" && !(tcw.did && dismissed.read(tcw.did))) {
        setState({ tcw, kind: "finish-setup" });
      } else {
        setState({ tcw, kind: "none" });
      }
    }, () => {
      if (alive) setState({ tcw, kind: "none" });
    });
    return () => { alive = false; };
  }, [tcw, resolve, dismissed]);

  // Hide the finish-setup card immediately once a publish succeeds for this account on this device.
  useEffect(() => dismissed.subscribe(() => {
    if (!tcw?.did || !dismissed.read(tcw.did)) return;
    setState((now) => (now.tcw === tcw && now.kind === "finish-setup" ? { tcw, kind: "none" } : now));
  }), [dismissed, tcw]);

  const isRepaired = state.tcw === tcw && state.kind === "repair" && state.phase === "repaired";
  useEffect(() => {
    if (!isRepaired) return;
    const timer = setTimeout(() => {
      setState((now) => (now.tcw === tcw && now.kind === "repair" && now.phase === "repaired" ? { tcw, kind: "none" } : now));
    }, repairedStatusMs);
    return () => clearTimeout(timer);
  }, [isRepaired, tcw, repairedStatusMs]);

  const current: BannerState = state.tcw === tcw ? state : { tcw, kind: "none" };
  if (current.kind === "none") return null;
  if (current.kind === "finish-setup") {
    if (pendingClient === tcw) return null;
    return <FinishSetupCard />;
  }

  const runRepair = () => {
    const client = tcw;
    if (!client) return;
    setState({ tcw: client, kind: "repair", phase: "working" });
    const settle = (next: RepairPhase | "hidden") => {
      setState((now) => {
        if (now.tcw !== client) return now;
        if (next === "hidden") return { tcw: client, kind: "none" };
        return { tcw: client, kind: "repair", phase: next };
      });
    };
    forgetRegistryStatusLookup(client);
    void repair(client).then((outcome) => settle(repairPhaseAfter(outcome)), () => settle("failed"))
      .finally(() => forgetRegistryStatusLookup(client));
  };

  return <RepairStorageCard phase={current.phase} onRepair={runRepair} />;
}
