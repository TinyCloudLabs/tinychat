// Home's "repair storage settings" card (incident 2026-11-30): should it show, and what the button does. Independent of
// the finish-setup kill switch (publishFlag.ts): the repair must work while that publish stays off.
import { inspectRegistryRecord, repairRegistryRecord, type OwnerRegistryRecordState, type RegistryRepairClient, type RegistryRepairResult } from "./adapter";
import type { StepUpConnect } from "../../apps/stepUp";
import { canOpenRegistrySetupLink, openRegistrySetupLink } from "./setupLink";

/**
 * Show the card only when the SDK can repair, the owner's record is there but misses some spaces, and this app can open
 * TinyCloud One (the SDK may send the owner there to sign). A complete, absent (finish setup's job) or unreadable record
 * shows nothing.
 */
export async function repairBannerVisible(
  tcw: RegistryRepairClient | null | undefined,
  inspect: (tcw: RegistryRepairClient) => Promise<OwnerRegistryRecordState> = inspectRegistryRecord,
  canOpenSetupLink: () => boolean = canOpenRegistrySetupLink,
): Promise<boolean> {
  if (!tcw || !canOpenSetupLink()) return false;
  return (await inspect(tcw)) === "incomplete";
}

/**
 * Ask the SDK to repair. On "needs-one" the owner is sent to TinyCloud One, as finish setup does (setupLink.ts).
 * "declined": the owner closed OpenKey's approval, so nothing was written and the card stays as it was.
 */
export async function repairStorageSettings(
  tcw: RegistryRepairClient,
  currentOrigin: string,
  openSetupLink: (currentOrigin: string) => Promise<void> = openRegistrySetupLink,
  connect?: StepUpConnect,
): Promise<RegistryRepairResult> {
  const outcome = await repairRegistryRecord(tcw, connect);
  if (outcome === "needs-one") await openSetupLink(currentOrigin);
  return outcome;
}
