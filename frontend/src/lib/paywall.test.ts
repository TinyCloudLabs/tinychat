import { describe, expect, test } from "bun:test";

import { isPaywallActionable } from "./paywall";
import type { PaywallErrorPayload } from "./chatApi";
import type { BillingPlan } from "./billingApi";

function payload(over: Partial<PaywallErrorPayload>): PaywallErrorPayload {
  return { error: "model_not_allowed", message: "", tier: "free", ...over };
}

describe("ST3 — isPaywallActionable routes 402s to the right remedy", () => {
  test("a model refusal only opens plans when Billing offers the required tier for sale", () => {
    const offer: BillingPlan = {
      tier_id: "pro", name: "Plan a", price_cents: 725, currency: "usd", interval: "month",
      credit_limit: 37, period_anchor: "utc_day", storage_limit_bytes: 4321, max_bots: 2, max_private_bots: 0, purchasable: true,
    };
    const refusal = payload({ requiredTier: "pro" });
    expect(isPaywallActionable(refusal)).toBe(false);
    expect(isPaywallActionable(refusal, null, [offer])).toBe(true);
    expect(isPaywallActionable(refusal, null, [{ ...offer, purchasable: false }])).toBe(false);
  });

  test("model_not_allowed WITHOUT a requiredTier is NOT actionable → reset picker, no dialog", () => {
    // Every tier shares the phala/* namespace, so no upgrade unlocks the model;
    // popping the pricing dialog would be an un-fixable dead end.
    expect(isPaywallActionable(payload({ error: "model_not_allowed" }))).toBe(false);
    expect(
      isPaywallActionable(payload({ error: "model_not_allowed", requiredTier: undefined })),
    ).toBe(false);
  });
});
