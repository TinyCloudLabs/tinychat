import { describe, expect, test } from "bun:test";

import type { BillingConfig, BillingPlan, BillingTier } from "./billingApi";
import type { PaywallErrorPayload } from "./chatApi";
import { isPaywallActionable } from "./paywall";

function tier(id: string, creditBudget: number): BillingTier {
  return { id, name: id, creditBudget, budgetWindow: "day", modelPatterns: [""] } as unknown as BillingTier;
}

const config = { paywallEnabled: true, accountAppUrl: "", tiers: [tier("free", 17), tier("pro", 83)] } as BillingConfig;

function exceeded(tierId: string): PaywallErrorPayload {
  return { error: "credit_budget_exceeded", message: "", tier: tierId };
}

describe("pricing dialog rule for credit_budget_exceeded", () => {
  test("only opens a legacy 402 when the public list offers more per day", () => {
    const offer: BillingPlan = {
      tier_id: "a", name: "Plan a", price_cents: 725, currency: "usd", interval: "month",
      credit_limit: 37, period_anchor: "utc_day", storage_limit_bytes: 4321, max_bots: 2, max_private_bots: 0, purchasable: true,
    };
    expect(isPaywallActionable(exceeded("free"), config, [])).toBe(false);
    expect(isPaywallActionable(exceeded("free"), config, [offer])).toBe(true);
    expect(isPaywallActionable(exceeded("free"), config, [{ ...offer, purchasable: false }])).toBe(false);
    expect(isPaywallActionable(exceeded("pro"), config, [offer])).toBe(false);
    expect(isPaywallActionable(exceeded("free"), null, [offer])).toBe(false);
    expect(isPaywallActionable({ ...exceeded("free"), tier: null }, config, [offer])).toBe(false);
  });

  test("compares the catalog allowance per day in both directions", () => {
    const daily: BillingPlan = {
      tier_id: "a", name: "Plan a", price_cents: 725, currency: "usd", interval: "month",
      credit_limit: 37, period_anchor: "utc_day", storage_limit_bytes: 4321, max_bots: 2, max_private_bots: 0, purchasable: true,
    };
    const weekly: BillingPlan = { ...daily, tier_id: "b", name: "Plan b", credit_limit: 120, period_anchor: "anchored_week" };
    const usage = { used: 37, limit: 37, resetsAt: "2030-01-03T00:00:00Z" };
    expect(isPaywallActionable({ ...exceeded("a"), windowKind: "utc_day", usage }, config, [weekly])).toBe(false);
    expect(isPaywallActionable({ ...exceeded("b"), windowKind: "anchored_week", usage: { ...usage, limit: 120 } }, config, [daily])).toBe(true);
  });
});
