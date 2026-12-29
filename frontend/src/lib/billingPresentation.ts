import type { BillingPlan, BillingStatus } from "./billingApi";

export const BILLING_PAUSED_NOTICE = "We can't check your plan right now, so AI replies are paused. The problem is on our side, not with your plan. Try again later.";

function paymentFailed(status: BillingStatus | null): boolean {
  const state = status?.subscription?.status;
  return state === "past_due" || state === "unpaid";
}

export function currentPlanId(status: BillingStatus | null): string | null {
  const tier = status?.tier ?? null;
  return tier === "unmapped" || (tier === "free" && paymentFailed(status)) ? null : tier;
}

export function billingPlanName(
  status: BillingStatus | null,
  plans: readonly BillingPlan[] | null,
  legacyTiers: readonly { id: string; name: string }[],
): string | null {
  const tier = currentPlanId(status);
  if (!tier) return null;
  // Billing's existing paid tier uses the same display name as One's legacy pro tier.
  const legacyId = tier === "paid" ? "pro" : tier;
  return plans?.find(plan => plan.tier_id === tier)?.name ?? legacyTiers.find(plan => plan.id === legacyId)?.name ?? null;
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const graceFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function billingStatusNote(
  status: BillingStatus | null,
  { billingLinks, planName, compact }: { billingLinks: boolean; planName?: string | null; compact?: boolean },
  now = Date.now(),
): string | null {
  if (status?.billingPaused) return BILLING_PAUSED_NOTICE;
  if (status?.tier === "unmapped") return "We can't show your plan right now. That's our mistake. Until it's fixed, you have the limits of the Free plan.";
  const sub = status?.subscription;
  if (paymentFailed(status)) {
    const short = billingLinks ? "Problem with your payment" : "Problem with your plan";
    if (compact) return short;
    const grace = Date.parse(sub?.graceUntil ?? "");
    const tier = currentPlanId(status);
    if (grace > now && tier && tier !== "free") {
      const date = graceFormat.format(grace);
      if (!billingLinks) return `There's a problem with your plan. You have its limits until ${date}, and then those of the Free plan until it's solved.`;
      if (planName) return `There's a problem with your payment. You have the limits of ${planName} until ${date}, and then those of the Free plan until the payment goes through. To fix it, go to Billing.`;
    }
    if (status?.tier === "free") {
      return billingLinks
        ? "There's a problem with your payment, so you have the limits of the Free plan for now. Your plan hasn't ended. To fix it, go to Billing."
        : "There's a problem with your plan, so you have the limits of the Free plan for now. Your plan hasn't ended.";
    }
    return short;
  }
  if (sub?.cancelAtPeriodEnd && status?.tier && status.tier !== "free") {
    const end = Date.parse(sub.currentPeriodEnd ?? "");
    if (end > now) return `Your plan ends on ${dateFormat.format(end)}. After that, you're on the Free plan.`;
  }
  return null;
}
