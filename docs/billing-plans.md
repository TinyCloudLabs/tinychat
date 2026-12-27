# Plans in TinyCloud One

One reads an account's plan, limits and current usage window from Billing's
`GET /api/credit-entitlement/:account?window=current`. Both chat routes record
usage against the window Billing returned when the reply started. The pricing
dialog uses Billing's public `GET /api/plans` list. If the list offers monthly
and yearly billing for the same plan, only the subscriber's own interval is
marked “Your plan”. Checkout and subscription management are in the Account app.

## Configuration

- Set `LEDGER_SERVICE_URL` and `LEDGER_SERVICE_SECRET` on the One backend to
  connect it to Billing. `PAYWALL_ENABLED` enables One's chat limits. With it
  off, plan status keeps the older behavior too.
- If Billing returns no `window_kind` or `usage_state`, One uses its older
  Stripe lookup and usage path. Keep `STRIPE_SECRET_KEY` and the existing
  `STRIPE_PRICE_*` mappings while supporting older Billing. Keep
  `STRIPE_WEBHOOK_SECRET` if One receives subscription webhooks. The
  `CREDIT_BUDGET_*` overrides, `LEDGER_AUTHORITATIVE` and `LEDGER_OUTAGE_POLICY`
  retain their previous meaning on that path. They do not set limits for a
  current-window answer.
- Apply Billing's database migrations before offering new plans. Billing owns
  the plan definitions, subscription mappings and public list; One does not
  publish a second paid catalog.
