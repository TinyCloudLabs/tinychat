# Stripe settings for older Billing

Checkout and subscription management are in the Account app. One's local
checkout and portal routes do not open Stripe sessions. See
[Plans in TinyCloud One](billing-plans.md) for the Billing connection.

When supporting older Billing, keep `STRIPE_SECRET_KEY` and the existing
`STRIPE_PRICE_*` mappings on the backend. The old lookup uses the wallet address
on Stripe's customer metadata and caches the result. The `CREDIT_BUDGET_*`
overrides apply only to the older allowance path.

If Stripe sends subscription events to One, configure `STRIPE_WEBHOOK_SECRET`
for `POST /api/billing/webhook`. The signed subscription events invalidate the
older lookup's cache. The endpoint needs the raw body for signature verification.
