import { useContext } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { openExternalInTauri } from "@/feed/inAppLink";
import { billingLinksAllowed } from "@/lib/openManageStorage";
import { PlatformContext } from "@/lib/platform";
import { type BillingConfig, type BillingPlan, type BillingStatus } from "@/lib/billingApi";
import { billingPlanName, billingStatusNote, currentPlanId } from "@/lib/billingPresentation";
import { creditsPerDay } from "@/lib/creditLimit";

interface PricingDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  config: BillingConfig;
  plans: readonly BillingPlan[] | null;
  status: BillingStatus | null;
  onOpenRates: () => void;
}

const WINDOW_LABEL = { utc_day: "day", anchored_week: "week", calendar_month: "month" } as const;
const STORAGE_UNIT = ["B", "KiB", "MiB", "GiB", "TiB"];

// Match Account's binary units and one-decimal rounding.
function storageSize(bytes: number): string {
  if (bytes === 0) return "0 B";
  const unit = Math.min(STORAGE_UNIT.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${Number((bytes / 1024 ** unit).toFixed(1))} ${STORAGE_UNIT[unit]}`;
}

function aiUse(credits: number, window: BillingPlan["period_anchor"], freePerDay: number | null, free: boolean, now: number): string {
  const allowance = `${credits.toLocaleString()} credits a ${WINDOW_LABEL[window]}`;
  if (free) return `${allowance} for AI`;
  if (freePerDay === null || freePerDay <= 0) return allowance;
  const daily = creditsPerDay(credits, window, now);
  if (daily === freePerDay) return `Same AI use as Free (${allowance})`;
  const multiple = Math.floor(daily / freePerDay);
  return multiple >= 2 ? `${multiple.toLocaleString()} times the AI use of Free (${allowance})` : allowance;
}

function privateBots(max: number | null): string | null {
  if (max === null) return null;
  if (max === 0) return "No private bots";
  if (max === 1) return "1 private bot: TrustBot";
  return `${max.toLocaleString()} private bots, including TrustBot`;
}

export function PricingDialog({ open, onOpenChange, config, plans, status, onOpenRates }: PricingDialogProps) {
  if (!billingLinksAllowed(useContext(PlatformContext))) return null;
  const current = currentPlanId(status);
  const note = billingStatusNote(status, { billingLinks: true, planName: billingPlanName(status, plans, config.tiers) });
  const free = plans?.find(plan => plan.tier_id === "free");
  const legacyFree = free ? undefined : config.tiers.find(tier => tier.id === "free");
  const legacyFreeWindow = legacyFree?.budgetWindow === "week" ? "anchored_week" : "utc_day";
  const now = Date.now();
  const freePerDay = free ? creditsPerDay(free.credit_limit, free.period_anchor, now)
    : legacyFree ? creditsPerDay(legacyFree.creditBudget, legacyFreeWindow, now) : null;
  const currentInterval = status?.subscription?.interval;
  const currentOffer = current === "free" ? free : plans?.find(plan => plan.tier_id === current &&
    currentInterval === (plan.interval === "month" ? "monthly" : "yearly"));
  const canManage = Boolean(status?.subscription || (current && current !== "free"));
  const openAccountBilling = () => {
    const url = `${config.accountAppUrl || "https://account.tinycloud.xyz"}/billing`;
    if (!openExternalInTauri(url)) window.open(url, "_blank", "noopener,noreferrer");
  };

  const noAlternatives = plans !== null && !plans.some(plan => plan.tier_id !== "free");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl gap-4 rounded-xl">
        <DialogHeader className="pr-10">
          <DialogTitle className="text-xl">Choose your plan</DialogTitle>
        </DialogHeader>
        {note && <p className="text-sm text-muted-foreground">{note}</p>}
        <ul className="divide-y divide-border rounded-lg border border-border bg-card px-4 text-card-foreground">
          {legacyFree && (
            <PlanRow name={legacyFree.name} current={current === "free"} price="$0">
              <div>{aiUse(legacyFree.creditBudget, legacyFreeWindow, freePerDay, true, now)}</div>
            </PlanRow>
          )}
          {plans?.map(plan => {
            const price = new Intl.NumberFormat(undefined, {
              style: "currency", currency: plan.currency, minimumFractionDigits: plan.price_cents % 100 ? 2 : 0,
            }).format(plan.price_cents / 100);
            let action: string | null = null;
            if (plan === currentOffer && canManage) action = "Manage subscription";
            else if (plan !== currentOffer && !status?.billingPaused && plan.purchasable) {
              // Compare the price for the same length of time. A legacy subscription may not have a public price.
              const comparable = current === "free" || currentOffer?.currency.toUpperCase() === plan.currency.toUpperCase();
              if (comparable) {
                const candidate = plan.price_cents * (plan.interval === "month" ? 12 : 1);
                const currentPrice = currentOffer ? currentOffer.price_cents * (currentOffer.interval === "month" ? 12 : 1) : 0;
                action = `${plan.tier_id !== current && candidate > currentPrice ? "Upgrade" : "Switch"} to ${plan.name}`;
              }
            }
            return (
              <PlanRow key={`${plan.tier_id}:${plan.interval}`} name={plan.name} current={plan === currentOffer}
                price={price} interval={plan.price_cents > 0 ? plan.interval : undefined}>
                <div>{aiUse(plan.credit_limit, plan.period_anchor, freePerDay, plan.tier_id === "free", now)}</div>
                <div>Storage: {storageSize(plan.storage_limit_bytes)}</div>
                {plan.max_private_bots !== null && <div>{privateBots(plan.max_private_bots)}</div>}
                {!plan.purchasable && plan.reason !== "included" && <p className="pt-1">Not available right now</p>}
                {action && (
                  <Button size="sm" variant="outline" className="mt-2 min-h-11 text-foreground fine:min-h-0" onClick={openAccountBilling}>
                    {action}
                  </Button>
                )}
              </PlanRow>
            );
          })}
        </ul>
        {plans === null && <p className="text-sm text-muted-foreground">Loading plans…</p>}
        {noAlternatives && <p className="text-sm text-muted-foreground">{current === "free" && !status?.billingPaused
          ? "Upgrades aren't available right now. You can keep using your Free plan."
          : "Other plans aren't available right now."}</p>}
        {canManage && !currentOffer && (
          <Button size="sm" variant="outline" className="w-fit" onClick={openAccountBilling}>Manage subscription</Button>
        )}
        <div className="grid gap-1.5">
          <DialogDescription>Credits measure how much AI you use. Long chats and some models use more than others.</DialogDescription>
          <p className="text-sm text-muted-foreground">Every plan includes all AI models in TinyCloud One.</p>
        </div>
        <button type="button" aria-haspopup="dialog" onClick={onOpenRates} className="justify-self-start text-xs text-muted-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          How credits work →
        </button>
      </DialogContent>
    </Dialog>
  );
}

function PlanRow({ name, current, price, interval, children }: {
  name: string; current: boolean; price: string; interval?: string; children: React.ReactNode;
}) {
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-1 py-3.5">
      <h3 className="min-w-0 break-words text-sm font-semibold">
        {name} {current && <span className="ml-1 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">Your plan</span>}
      </h3>
      <div className="text-right text-lg font-semibold tabular-nums">
        {price}{interval && <span className="text-xs font-normal text-muted-foreground"> a {interval}</span>}
      </div>
      <div className="col-span-2 grid gap-0.5 text-sm text-muted-foreground">{children}</div>
    </li>
  );
}
