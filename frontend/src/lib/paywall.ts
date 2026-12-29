import type { PaywallEventPayload } from "@/lib/chatApi";
import type { BillingConfig, BillingPlan } from "@/lib/billingApi";
import { creditsPerDay } from "@/lib/creditLimit";

/** Auto-open only when the catalog contains a purchasable offer that can resolve the refusal. */
export function isPaywallActionable(
  payload: PaywallEventPayload,
  config?: BillingConfig | null,
  plans?: readonly BillingPlan[] | null,
): boolean {
  if (!plans?.length) return false;
  if (payload.error === "model_not_allowed") {
    return plans.some(plan => plan.purchasable && plan.tier_id === payload.requiredTier);
  }
  if (payload.error !== "credit_budget_exceeded" || payload.billingPaused || payload.tier === null) return false;
  const legacy = payload.windowKind === undefined ? config?.tiers.find(tier => tier.id === payload.tier) : undefined;
  const window = payload.windowKind ?? (legacy ? legacy.budgetWindow === "day" ? "utc_day" : "anchored_week" : undefined);
  const limit = payload.usage?.limit ?? legacy?.creditBudget;
  if (window === undefined || limit === undefined) return false;
  const now = Date.now();
  const currentDaily = creditsPerDay(limit, window, now);
  return plans.some(plan => plan.purchasable && plan.tier_id !== payload.tier &&
    creditsPerDay(plan.credit_limit, plan.period_anchor, now) > currentDaily);
}
