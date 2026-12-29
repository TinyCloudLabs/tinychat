import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { BillingPlan, BillingStatus } from "@/lib/billingApi";
import { PlatformContext } from "@/lib/platform";
import { StorageFullActions } from "./StorageFullActions";

const plan: BillingPlan = {
  tier_id: "b", name: "Plan b", price_cents: 725, currency: "usd", interval: "month", credit_limit: 99,
  period_anchor: "utc_day", storage_limit_bytes: 4321, max_bots: 2, max_private_bots: 0, purchasable: true,
};
const status: BillingStatus = { tier: "a", storageLimitBytes: 1234, usage: null, subscription: null };

test("storage full offers an upgrade only when billing lists a purchasable plan with more storage", () => {
  const render = (plans: BillingPlan[], account = status) => renderToStaticMarkup(<StorageFullActions paywallEnabled plans={plans} status={account} />);
  expect(render([plan])).toContain(">Upgrade</button>");
  const legacyFree = { tier: "free", usage: null, subscription: null };
  const withoutFree = render([plan], legacyFree);
  expect(withoutFree).toContain(">Manage storage</button>");
  expect(withoutFree).not.toContain(">Upgrade</button>");
  expect(withoutFree).not.toContain("There&#x27;s no bigger plan");
  expect(render([plan, { ...plan, tier_id: "free", purchasable: false, storage_limit_bytes: 1234 }], legacyFree)).toContain(">Upgrade</button>");
  for (const html of [render([]), render([{ ...plan, purchasable: false }]), render([plan], { ...status, storageLimitBytes: 4321 })]) {
    expect(html).toContain("There&#x27;s no bigger plan available right now.");
    expect(html).toContain(">Manage storage</button>");
    expect(html).not.toContain(">Upgrade</button>");
  }
  for (const platform of ["web", "tauri"] as const) {
    const html = renderToStaticMarkup(<PlatformContext.Provider value={platform}>
      <StorageFullActions paywallEnabled={false} plans={null} status={null} />
    </PlatformContext.Provider>);
    expect(html).toContain(">Manage storage</button>");
    expect(html).not.toContain(">Upgrade</button>");
  }
});

for (const platform of ["ios", "android"] as const) {
  test(`${platform} storage notice has no purchase action or direction to the web`, () => {
    const html = renderToStaticMarkup(<PlatformContext.Provider value={platform}>
      <StorageFullActions paywallEnabled plans={[plan]} status={status} />
    </PlatformContext.Provider>);
    expect(html).toBe("");
  });
}
