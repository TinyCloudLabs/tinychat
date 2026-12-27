import { z } from "zod";

export const billingWindowKind = z.enum(["utc_day", "anchored_week", "calendar_month"]);
const count = z.number().int().nonnegative();
const plan = z.object({
  tier_id: z.string().min(1), name: z.string().min(1), price_cents: count, currency: z.string().regex(/^[a-z]{3}$/i),
  interval: z.enum(["month", "year"]), credit_limit: count, period_anchor: billingWindowKind,
  storage_limit_bytes: count, max_bots: count, max_private_bots: count,
  purchasable: z.boolean(), reason: z.enum(["not_for_sale_yet", "included"]).optional(),
});

export type BillingPlan = z.infer<typeof plan>;

export function readBillingPlans(body: unknown): BillingPlan[] {
  const entries = body && typeof body === "object" && "plans" in body ? body.plans : null;
  if (!Array.isArray(entries)) return [];
  const plans: BillingPlan[] = [];
  for (const entry of entries) {
    const parsed = plan.safeParse(entry);
    if (parsed.success) plans.push(parsed.data);
  }
  return plans;
}
