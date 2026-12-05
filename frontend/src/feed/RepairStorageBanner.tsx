import { useCallback } from "react";
import type { RegistryRepairClient, RegistryRepairOutcome } from "@/lib/registryConsent/adapter";
import { repairBannerVisible, repairStorageSettings } from "@/lib/registryConsent/repair";
import type { RegistryStatusClient } from "@/lib/registryConsent/statusBanner";
import { RegistryStatusBanner } from "./RegistryStatusBanner";

/** How long "Storage settings repaired." stays after the card hides. */
const REPAIRED_STATUS_MS = 6_000;

/**
 * Home's "repair storage settings" card. Delegates to `RegistryStatusBanner` in repair mode so the
 * shared card layout and client-scoped repair lifecycle stay in one place.
 */
export function RepairStorageBanner({ tcw, visible = repairBannerVisible, repair = (client) => repairStorageSettings(client, window.location.origin), repairedStatusMs = REPAIRED_STATUS_MS }: {
  tcw: RegistryRepairClient | null;
  visible?: (tcw: RegistryRepairClient | null) => Promise<boolean>;
  repair?: (tcw: RegistryRepairClient) => Promise<RegistryRepairOutcome>;
  repairedStatusMs?: number;
}) {
  const resolve = useCallback(
    async (client: RegistryStatusClient | null) => ((await visible(client)) ? "repair" : "none"),
    [visible],
  );
  return <RegistryStatusBanner tcw={tcw} resolve={resolve} repair={repair} repairedStatusMs={repairedStatusMs} />;
}
