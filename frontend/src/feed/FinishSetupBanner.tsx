import { useCallback } from "react";
import { finishSetupBannerVisible } from "@/lib/registryConsent/bannerGate";
import { registryDismissedStore, type DismissedStore } from "@/lib/registryConsent/dismissed";
import type { RegistryPublishClient } from "@/lib/registryConsent/adapter";
import type { RegistryStatusClient } from "@/lib/registryConsent/statusBanner";
import { RegistryStatusBanner } from "./RegistryStatusBanner";

/**
 * Home's "finish setup" card. Delegates to `RegistryStatusBanner` in finish-setup mode so the
 * shared card layout and dismissal behavior stay in one place.
 */
export function FinishSetupBanner({ tcw, visible = finishSetupBannerVisible, dismissed = registryDismissedStore }: {
  tcw: RegistryPublishClient | null;
  visible?: (tcw: RegistryPublishClient | null) => Promise<boolean>;
  dismissed?: DismissedStore;
}) {
  const resolve = useCallback(
    async (client: RegistryStatusClient | null) => ((await visible(client as RegistryPublishClient | null)) ? "finish-setup" : "none"),
    [visible],
  );
  return <RegistryStatusBanner tcw={tcw} resolve={resolve} dismissed={dismissed} />;
}
