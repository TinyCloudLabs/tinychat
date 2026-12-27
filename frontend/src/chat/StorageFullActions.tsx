import { useContext } from "react";
import { Button } from "@/components/ui/button";
import type { BillingPlan, BillingStatus } from "@/lib/billingApi";
import { billingLinksAllowed, openManageStorage } from "@/lib/openManageStorage";
import { PlatformContext } from "@/lib/platform";
import { NO_STORAGE_PLAN, storageUpgradeAvailable } from "@/lib/storageStatus";

export interface StorageFullActionsProps {
  paywallEnabled: boolean;
  plans?: readonly BillingPlan[] | null;
  status?: BillingStatus | null;
}

export function StorageFullActions({ paywallEnabled, plans, status }: StorageFullActionsProps) {
  if (!billingLinksAllowed(useContext(PlatformContext))) return null;
  const upgrade = paywallEnabled && plans != null ? storageUpgradeAvailable(plans, status ?? null) : null;
  const manage = () => void openManageStorage();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" onClick={manage}>Manage storage</Button>
      {upgrade
        ? <Button type="button" variant="outline" size="sm" onClick={manage}>Upgrade</Button>
        : upgrade === false && <p className="text-sm text-muted-foreground">{NO_STORAGE_PLAN}</p>}
    </div>
  );
}
