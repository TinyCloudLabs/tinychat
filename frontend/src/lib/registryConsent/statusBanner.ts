// Resolves which single registry status banner (if any) should show on Home.
// Mutually exclusive: an incomplete record always takes priority over finish-setup,
// so at most one registry banner can ever render.
import {
  inspectRegistryRecord,
  readRegistryUnregistered,
  registryRepairSupported,
  type OwnerRegistryRecordState,
  type RegistryPublishClient,
  type RegistryRepairClient,
} from "./adapter";
import { registryDismissedStore, type DismissedStore } from "./dismissed";
import { finishSetupRegistryPublishEnabled } from "./publishFlag";
import { canOpenRegistrySetupLink } from "./setupLink";

/** Client surface accepted by the consolidated registry status banner. */
export type RegistryStatusClient = Partial<RegistryPublishClient> & RegistryRepairClient;

/** The mutually exclusive banner kind to display in the Home registry status slot. */
export type RegistryStatusBannerKind = "repair" | "finish-setup" | "none";

export interface ResolveRegistryStatusBannerOptions {
  inspect?: (tcw: RegistryRepairClient) => Promise<OwnerRegistryRecordState>;
  unregistered?: (tcw: Pick<RegistryPublishClient, "did">) => Promise<boolean>;
  canOpenSetupLink?: () => boolean;
  dismissed?: DismissedStore;
  enabled?: () => boolean;
}

/**
 * Determine which single registry banner to show for `tcw`:
 * - `"repair"` when the owner's registry record is `"incomplete"` (independent of the publish flag).
 * - `"finish-setup"` when the record is `"absent"`, the publish flag is enabled, and not dismissed on this device.
 * - `"none"` when `"complete"`, `"unavailable"`, signed out, dismissed, flag off for `"absent"`, or setup links cannot open.
 */
export async function resolveRegistryStatusBanner(
  tcw: RegistryStatusClient | null | undefined,
  options: ResolveRegistryStatusBannerOptions = {},
): Promise<RegistryStatusBannerKind> {
  const {
    inspect,
    unregistered = readRegistryUnregistered,
    canOpenSetupLink = canOpenRegistrySetupLink,
    dismissed = registryDismissedStore,
    enabled = finishSetupRegistryPublishEnabled,
  } = options;

  if (!tcw || !canOpenSetupLink()) return "none";

  const canFinishSetup = () =>
    enabled() &&
    typeof tcw.ensureOwnerRegistryRecord === "function" &&
    !(tcw.did && dismissed.read(tcw.did));

  if (inspect || registryRepairSupported(tcw)) {
    const readState = inspect ?? inspectRegistryRecord;
    let state: OwnerRegistryRecordState;
    try {
      state = await readState(tcw);
    } catch {
      return "none";
    }
    if (state === "incomplete") return "repair";
    if (state === "absent") return canFinishSetup() ? "finish-setup" : "none";
    return "none";
  }

  if (!canFinishSetup()) return "none";
  try {
    const isUnregistered = await unregistered(tcw);
    return isUnregistered && canFinishSetup() ? "finish-setup" : "none";
  } catch {
    return "none";
  }
}
