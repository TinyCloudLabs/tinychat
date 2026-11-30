import { useEffect, useState } from "react";
import { InfoIcon } from "lucide-react";
import type { RegistryRepairClient, RegistryRepairOutcome } from "@/lib/registryConsent/adapter";
import { REPAIR_STORAGE_BANNER_COPY } from "@/lib/registryConsent/copy";
import { repairBannerVisible, repairStorageSettings } from "@/lib/registryConsent/repair";

/** How long "Storage settings repaired." stays after the card hides. */
const REPAIRED_STATUS_MS = 6_000;

type Phase = "hidden" | "shown" | "working" | "failed" | "repaired";

/** What the card does with the repair's answer. "absent" is finish setup's job, so the card just goes. */
function phaseAfter(outcome: RegistryRepairOutcome): Phase {
  if (outcome === "repaired" || outcome === "already-complete") return "repaired";
  if (outcome === "absent") return "hidden";
  if (outcome === "needs-one") return "shown";
  return "failed";
}

/**
 * Home's "repair storage settings" card (incident 2026-11-30). Shown only when the SDK can repair and the owner's record
 * lists some of their spaces but not all (repair.ts). The button asks the SDK, which asks the owner to sign in OpenKey
 * only if something is missing. "repaired" or "already-complete" hides the card and says so briefly; "needs-one" sends
 * the owner to TinyCloud One and keeps the card; a refused signature or "unavailable" keeps the card with Try again.
 *
 * Everything here belongs to the client it was read for: a new client reads its own record, and an answer that arrives
 * after the client changed is dropped, so one account's card or result never shows for the next.
 */
export function RepairStorageBanner({ tcw, visible = repairBannerVisible, repair = (client) => repairStorageSettings(client, window.location.origin), repairedStatusMs = REPAIRED_STATUS_MS }: {
  tcw: RegistryRepairClient | null;
  visible?: (tcw: RegistryRepairClient | null) => Promise<boolean>;
  repair?: (tcw: RegistryRepairClient) => Promise<RegistryRepairOutcome>;
  repairedStatusMs?: number;
}) {
  const [state, setState] = useState<{ tcw: RegistryRepairClient | null; phase: Phase }>({ tcw: null, phase: "hidden" });
  // Read when this client loads, not on every render.
  useEffect(() => {
    let alive = true;
    setState({ tcw, phase: "hidden" });
    void visible(tcw).then((answer) => { if (alive && answer) setState({ tcw, phase: "shown" }); }, () => {});
    return () => { alive = false; };
  }, [tcw, visible]);
  useEffect(() => {
    if (state.phase !== "repaired") return;
    const timer = setTimeout(() => setState((now) => now.phase === "repaired" ? { ...now, phase: "hidden" } : now), repairedStatusMs);
    return () => clearTimeout(timer);
  }, [state.phase, repairedStatusMs]);
  const phase = state.tcw === tcw ? state.phase : "hidden";
  if (phase === "hidden") return null;
  const copy = REPAIR_STORAGE_BANNER_COPY;
  if (phase === "repaired") {
    return <p role="status" data-testid="repair-storage-done" className="mb-4 px-4 text-sm text-muted-foreground">{copy.repaired}</p>;
  }
  const run = () => {
    const client = tcw;
    if (!client) return;
    setState({ tcw: client, phase: "working" });
    const settle = (next: Phase) => setState((now) => now.tcw === client ? { tcw: client, phase: next } : now);
    void repair(client).then((outcome) => settle(phaseAfter(outcome)), () => settle("failed"));
  };
  return (
    <div role="status" data-testid="repair-storage-banner" className="mb-4 flex items-start gap-3 rounded-2xl bg-card px-4 py-3 text-sm leading-[1.45] shadow-[inset_0_0_0_1px_hsl(var(--border))]">
      <InfoIcon aria-hidden className="mt-px size-5 shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <p className="font-semibold">{copy.lead}</p>
        <p>{copy.support}</p>
        {phase === "failed" && <p className="mt-2 text-destructive">{copy.failed}</p>}
        <button type="button" disabled={phase === "working"} aria-busy={phase === "working"} onClick={run} className="mt-2 min-h-11 underline disabled:no-underline disabled:opacity-60">
          {phase === "working" ? copy.working : phase === "failed" ? copy.retry : copy.action}
        </button>
      </div>
    </div>
  );
}
