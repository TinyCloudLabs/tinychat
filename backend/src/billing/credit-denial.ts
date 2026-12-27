/** A request refused before model work started. */
export const CREDIT_LIMIT_DENIAL = {
  error: "credit_budget_exceeded",
  message: "You've used all your credits, so this message got no reply and used no credits.",
  noCreditsUsed: true,
} as const;

export const BILLING_PAUSED_MESSAGE = "We can't check your plan right now, so AI replies are paused. The problem is on our side, not with your plan. Try again later.";

export const BILLING_UNAVAILABLE = {
  error: "billing_unavailable",
  code: "billing_unavailable",
  message: BILLING_PAUSED_MESSAGE,
} as const;

/** Older ledger gates keep their existing response code and carry the outage separately. */
export const LEGACY_BILLING_PAUSED = {
  error: "credit_budget_exceeded",
  message: BILLING_PAUSED_MESSAGE,
  billingPaused: true,
} as const;
