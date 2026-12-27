import { afterAll, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { installDom } from "@/test/dom";
import { PlatformContext, type AppPlatform } from "@/lib/platform";
import type { BillingPlan, BillingStatus } from "@/lib/billingApi";
// Happy DOM doesn't mount Radix portals; substitute only the dialog shell before loading pricing.
const primitives = { ...await import("@/components/ui/dialog") };
afterAll(() => { mock.module("@/components/ui/dialog", () => primitives); });
mock.module("@/components/ui/dialog", () => ({
  ...primitives,
  Dialog: ({ children, open }: { children: ReactNode; open: boolean }) => open ? <div role="dialog">{children}</div> : null,
  DialogContent: "div", DialogTitle: "h2", DialogDescription: "p",
}));
const { PricingDialog } = await import("./PricingDialog");

const config = {
  paywallEnabled: true, accountAppUrl: "https://account.example",
  tiers: [{ id: "free", name: "Free", creditBudget: 31, budgetWindow: "day", modelPatterns: [""] }],
} as const;
const a: BillingPlan = {
  tier_id: "a", name: "Plan a", price_cents: 725, currency: "usd", interval: "month", credit_limit: 99,
  period_anchor: "utc_day", storage_limit_bytes: 4321, max_bots: 2, max_private_bots: 0, purchasable: true,
};
const b: BillingPlan = { ...a, tier_id: "b", name: "Plan b", credit_limit: 371, period_anchor: "anchored_week",
  storage_limit_bytes: 7_735_120_000, max_private_bots: 4, purchasable: false, reason: "not_for_sale_yet" };
const freeStatus: BillingStatus = { tier: "free", usage: null, subscription: null };
const free: BillingPlan = { ...b, tier_id: "free", name: "Free", price_cents: 0, credit_limit: 13,
  period_anchor: "utc_day", max_private_bots: 1, reason: "included" };

async function check(plans: BillingPlan[], verify: (dialog: HTMLElement | null) => void, status: BillingStatus | null = null, platform: AppPlatform = "web") {
  const restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PlatformContext.Provider value={platform}>
      <PricingDialog open onOpenChange={() => {}} onOpenRates={() => {}} plans={plans}
        status={status} config={{ ...config, tiers: config.tiers.map(tier => ({ ...tier, modelPatterns: [""] })) }} />
    </PlatformContext.Provider>));
    verify(document.querySelector('[role="dialog"]'));
  } finally {
    await act(async () => root.unmount());
    restore();
  }
}

test("an empty catalog shows only the existing Free plan and quiet availability copy", async () => {
  await check([], dialog => {
    expect(dialog?.textContent).toContain("Upgrades aren't available right now. You can keep using your Free plan.");
    expect(dialog?.textContent).toContain("31 credits a day for AI");
    expect(dialog?.textContent).not.toContain("Early Access Demo");
    expect(dialog?.querySelector("button")?.textContent).not.toContain("Upgrade to");
  }, freeStatus);
});

test("billing's Free entry wins and only purchasable plans get an upgrade action", async () => {
  await check([free, a, b], dialog => {
    expect(dialog?.textContent).toContain("13 credits a day for AI");
    expect(dialog?.textContent).not.toContain("31 credits a day");
    expect(dialog?.textContent).toContain("4 times the AI use of Free (371 credits a week)");
    expect(dialog?.textContent).toContain("Storage: 7.2 GiB");
    expect(dialog?.textContent).toContain("4 private bots, including TrustBot");
    expect(dialog?.textContent).toContain("No private bots");
    expect(dialog?.textContent).toContain("1 private bot: TrustBot");
    expect(dialog?.textContent).toContain("$0");
    expect(dialog?.textContent).toContain("$7.25");
    expect(dialog?.textContent).toContain("Not available right now");
    const buttons = [...(dialog?.querySelectorAll("button") ?? [])].map(button => button.textContent);
    expect(buttons).toContain("Upgrade to Plan a");
    expect(buttons).not.toContain("Upgrade to Plan b");
  }, freeStatus);
});

test("monthly-equivalent price determines switch, not the credit allowance", async () => {
  const cheaper: BillingPlan = { ...b, price_cents: 7300, interval: "year", purchasable: true, reason: undefined };
  const status: BillingStatus = { tier: "a", usage: null, subscription: { status: "active", interval: "monthly", currentPeriodEnd: null } };
  await check([free, a, cheaper], dialog => {
    expect(dialog?.textContent).toContain("Switch to Plan b");
    expect(dialog?.textContent).not.toContain("Upgrade to Plan b");
    expect(dialog?.textContent).toContain("Your plan");
  }, status);
  await check([free, a, { ...cheaper, price_cents: 8700 }], dialog => {
    expect(dialog?.textContent).toContain("Switch to Plan b");
  }, status);
  await check([free, a, { ...cheaper, price_cents: 8900 }], dialog => {
    expect(dialog?.textContent).toContain("Upgrade to Plan b");
  }, status);
});

test("shows equal and smaller allowances without calling them an upgrade in AI use", async () => {
  await check([free, { ...a, credit_limit: 12 }, { ...b, credit_limit: 91 }], dialog => {
    expect(dialog?.textContent).toContain("Same AI use as Free (91 credits a week)");
    expect(dialog?.textContent).toContain("12 credits a day");
    expect(dialog?.textContent).not.toContain("0 times");
  }, freeStatus);
});

test("shows the actual allowance without rounding a ratio between one and two down to a multiplier", async () => {
  await check([free, { ...a, credit_limit: 19 }, { ...b, credit_limit: 182 }], dialog => {
    const [, justAboveFree, twiceFree] = Array.from(dialog!.querySelectorAll("li"));
    expect(justAboveFree.textContent).toContain("19 credits a day");
    expect(justAboveFree.textContent).not.toContain("times the AI use of Free");
    expect(twiceFree.textContent).toContain("2 times the AI use of Free (182 credits a week)");
  }, freeStatus);
});

test("an older subscriber without a public price sees management but no guessed direction", async () => {
  await check([a], dialog => {
    expect(dialog?.textContent).toContain("Manage subscription");
    expect(dialog?.textContent).not.toMatch(/(?:Upgrade|Switch) to Plan a/);
  }, { tier: "pro", usage: null, subscription: { status: "active", interval: "monthly", currentPeriodEnd: null } });
  await check([], dialog => {
    expect(dialog?.textContent).toContain("Other plans aren't available right now.");
    expect(dialog?.textContent).not.toContain("your Free plan");
  }, { tier: "pro", usage: null, subscription: null });
});

test("only the subscriber's billing interval is their plan; the other interval can be selected", async () => {
  const annually = { ...a, interval: "year" as const, price_cents: 7900 };
  await check([{ ...a, purchasable: false, reason: "not_for_sale_yet" }, annually], dialog => {
    const [monthly, yearly] = Array.from(dialog!.querySelectorAll('li')).slice(-2);
    expect(monthly.textContent).toContain("Your plan");
    expect(monthly.textContent).toContain("Manage subscription");
    expect(yearly.textContent).not.toContain("Your plan");
    expect(yearly.querySelector("button")?.textContent).toBe("Switch to Plan a");
  }, { tier: "a", usage: null, subscription: { status: "active", interval: "monthly", currentPeriodEnd: null } });
});

test("changing to a more expensive billing interval on the same tier is a switch", async () => {
  const annually = { ...a, interval: "year" as const, price_cents: 7900 };
  await check([a, annually], dialog => {
    const monthly = Array.from(dialog!.querySelectorAll("li")).at(-2);
    expect(monthly?.querySelector("button")?.textContent).toBe("Switch to Plan a");
  }, { tier: "a", usage: null, subscription: { status: "active", interval: "yearly", currentPeriodEnd: null } });
});

for (const platform of ["web", "tauri"] as const) {
  test(`${platform} keeps subscription management for an older payer even without a public match`, async () => {
    await check([], dialog => {
      expect([...dialog!.querySelectorAll("button")].map(btn => btn.textContent)).toContain("Manage subscription");
    }, { tier: "pro", usage: null, subscription: null }, platform);
    await check([], dialog => {
      expect(dialog?.textContent).toContain("Manage subscription");
    }, { ...freeStatus, subscription: { status: "past_due", interval: "monthly", currentPeriodEnd: null } }, platform);
  });
}

test("a zero allowance is shown explicitly in the pricing list", async () => {
  await check([{ ...a, credit_limit: 0 }], dialog => expect(dialog?.textContent).toContain("0 credits a day"), freeStatus);
});

test("failed payment with Free limits does not mark Free as the current plan", async () => {
  await check([a], dialog => {
    expect(dialog?.textContent).toContain("There's a problem with your payment, so you have the limits of the Free plan for now. Your plan hasn't ended. To fix it, go to Billing.");
    expect(dialog?.querySelector("ul")?.textContent).not.toContain("Your plan");
  }, {
    tier: "free", usage: null, subscription: { status: "past_due", interval: "monthly", currentPeriodEnd: null, graceUntil: "2000-01-02T00:00:00Z" },
  });
});

for (const platform of ["ios", "android"] as const) {
  test(`${platform} cannot show prices or purchase links even if pricing is opened`, async () => {
    await check([a, b], dialog => expect(dialog).toBeNull(), null, platform);
  });
}
