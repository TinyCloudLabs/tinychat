import { expect, test } from "bun:test";
import { billingPlanName, billingStatusNote, currentPlanId } from "./billingPresentation";
import type { BillingStatus } from "./billingApi";

const now = Date.UTC(2030, 0, 5);
const end = "2030-01-08T14:15:00Z";
const status: BillingStatus = {
  tier: "a", usage: null, subscription: { status: "active", interval: "monthly", currentPeriodEnd: end },
};
const web = { billingLinks: true, planName: "Plan a" };
const phone = { billingLinks: false, planName: "Plan a" };

test("payment copy distinguishes grace and confirmed Free limits, on web and phones", () => {
  const subscription = { status: "past_due", interval: "monthly" as const, currentPeriodEnd: end, graceUntil: end };
  const graceLabel = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(end));
  const before = { ...status, subscription };
  const expired = { ...before, tier: "free" };
  expect(billingStatusNote(before, web, now)).toBe(`There's a problem with your payment. You have the limits of Plan a until ${graceLabel}, and then those of the Free plan until the payment goes through. To fix it, go to Billing.`);
  expect(billingStatusNote(before, phone, now)).toBe(`There's a problem with your plan. You have its limits until ${graceLabel}, and then those of the Free plan until it's solved.`);
  expect(billingStatusNote(expired, web, Date.parse(end))).toBe("There's a problem with your payment, so you have the limits of the Free plan for now. Your plan hasn't ended. To fix it, go to Billing.");
  expect(billingStatusNote(expired, phone, Date.parse(end))).toBe("There's a problem with your plan, so you have the limits of the Free plan for now. Your plan hasn't ended.");
  expect(billingStatusNote(before, phone, Date.parse(end))).toBe("Problem with your plan");
  expect(billingStatusNote(before, { ...web, compact: true }, now)).toBe("Problem with your payment");
  expect(billingStatusNote(before, { ...phone, compact: true }, now)).toBe("Problem with your plan");
  expect(currentPlanId(expired)).toBeNull();
});

test("dates and names not in older billing answers aren't invented", () => {
  const legacy = { ...status, tier: "pro" };
  const tiers = [{ id: "pro", name: "Plan b" }];
  expect(billingPlanName(legacy, [], tiers)).toBe("Plan b");
  expect(billingPlanName({ ...legacy, tier: "paid" }, [], tiers)).toBe("Plan b");
  expect(billingStatusNote(legacy, web, now)).toBeNull();
  expect(billingStatusNote({ ...legacy, subscription: { status: "past_due", interval: null, currentPeriodEnd: end } }, web, now)).toBe("Problem with your payment");
  expect(billingPlanName(status, [], tiers)).toBeNull();
});

test("scheduled end, outage and unrecognised price use distinct messages", () => {
  expect(billingStatusNote({ ...status, subscription: { status: "active", interval: null, currentPeriodEnd: end, cancelAtPeriodEnd: true } }, web, now)).toBe(
    `Your plan ends on ${new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(end))}. After that, you're on the Free plan.`,
  );
  expect(billingStatusNote({ ...status, tier: "unmapped" }, phone, now)).toBe("We can't show your plan right now. That's our mistake. Until it's fixed, you have the limits of the Free plan.");
  const paused = { ...status, tier: null, billingPaused: true };
  for (const platform of [web, phone]) {
    expect(billingStatusNote(paused, platform, now)).toBe("We can't check your plan right now, so AI replies are paused. The problem is on our side, not with your plan. Try again later.");
  }
  expect(currentPlanId(paused)).toBeNull();
});
