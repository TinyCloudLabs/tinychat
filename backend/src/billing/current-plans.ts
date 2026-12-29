import type { Response } from "express";
import { z } from "zod";
import { billingWindowKind, readBillingPlans } from "@tinyboilerplate/core";
import type { LedgerFlusher } from "./ledger-flusher.js";
import type { BillingBotLimits } from "../bot-caps.js";
import { paywallEnabled, resolveTier, stripeConfigured } from "./stripe.js";
import { creditBudgetFor } from "./tiers.js";
import { BILLING_UNAVAILABLE, CREDIT_LIMIT_DENIAL } from "./credit-denial.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
let nextUnmappedNoticeAt = Number.NEGATIVE_INFINITY;
const count = z.number().int().nonnegative();
const subscription = z.object({
  status: z.string(),
  interval: z.string().nullable(),
  current_period_end: z.string().nullable(),
  cancel_at_period_end: z.boolean(),
  grace_until: z.string().nullable(),
});

// The legacy Worker ignores ?window=current and returns no usage without window_start in the request.
const ENTITLEMENT_QUERY = "?window=current";
const legacyEntitlement = z.object({
  account: z.string(),
  tier_id: z.string().min(1),
  credit_limit: count,
  period_anchor: billingWindowKind,
  window_start: z.null(),
  committed_credits: z.null(),
  paid_through: z.string().datetime().nullable(),
}).strict();
const entitlement = z.object({
  account: z.string(),
  tier_id: z.string().nullable(),
  credit_limit: count.nullable(),
  window_kind: billingWindowKind.nullable(),
  window_start: count.positive().nullable(),
  window_reset: count.nullable(),
  committed_credits: z.number().finite().nonnegative().nullable(),
  usage_state: z.enum(["ok", "no_anchor", "unavailable"]),
  storage_limit_bytes: count.nullable(),
  max_bots: count.nullable(),
  max_private_bots: count.nullable(),
  subscription: subscription.nullable(),
});

type Entitlement = z.infer<typeof entitlement>;
type WindowKind = z.infer<typeof billingWindowKind>;

interface Counter { used: number; reset: number }

export interface BillingWindow {
  kind: WindowKind;
  start: number;
  reset: number;
  limit: number | null;
  counter: Counter;
}

interface VerifiedPlan {
  plan: Entitlement;
  verifiedAt: number;
  window: BillingWindow;
}

interface AccountPlans {
  verified?: VerifiedPlan;
  counters: Map<string, Counter>;
}

/** No usable answer or verified plan is distinct from a legacy reply. */
type PlanRead = CurrentPlan | "legacy" | undefined;

export interface CurrentPlan {
  tier: string | null;
  window: BillingWindow;
  storageLimitBytes: number | null;
  botLimits: BillingBotLimits;
  subscription: {
    status: string;
    interval: "monthly" | "yearly" | null;
    currentPeriodEnd: string | null;
    cancelAtPeriodEnd: boolean;
    graceUntil: string | null;
  } | null;
  billingPaused: boolean;
  stale: boolean;
}

function planView(verified: VerifiedPlan, window: BillingWindow, stale: boolean, billingPaused: boolean): CurrentPlan {
  const { plan } = verified;
  const sub = plan.subscription;
  return {
    tier: plan.tier_id, window, storageLimitBytes: plan.storage_limit_bytes,
    botLimits: { maxBots: plan.max_bots, maxPrivateBots: plan.max_private_bots },
    subscription: sub && {
      status: sub.status, interval: sub.interval === "month" ? "monthly" : sub.interval === "year" ? "yearly" : null,
      currentPeriodEnd: sub.current_period_end, cancelAtPeriodEnd: sub.cancel_at_period_end, graceUntil: sub.grace_until,
    },
    stale, billingPaused,
  };
}

function windowAfter(window: BillingWindow, now: number): { start: number; reset: number } {
  if (now < window.reset) return window;
  if (window.kind === "calendar_month") {
    const date = new Date(now);
    return { start: Date.UTC(date.getUTCFullYear(), date.getUTCMonth()), reset: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1) };
  }
  const duration = window.kind === "anchored_week" ? 7 * DAY : DAY;
  const start = window.reset + Math.floor((now - window.reset) / duration) * duration;
  return { start, reset: start + duration };
}

function windowCounter(state: AccountPlans, kind: WindowKind, start: number, reset: number): Counter {
  const key = `${kind}:${start}`;
  const known = state.counters.get(key);
  if (known) {
    known.reset = reset;
    return known;
  }
  const counter = { used: 0, reset };
  state.counters.set(key, counter);
  return counter;
}

function compare(address: string, plan: Entitlement): void {
  if (!paywallEnabled() || !stripeConfigured()) return;
  void resolveTier(address).then((legacy) => {
    const tier = legacy.tier ?? "free";
    const equivalent = plan.tier_id === "paid" ? tier !== "free" : plan.tier_id === tier;
    const limitDiffers = plan.credit_limit !== creditBudgetFor(tier);
    if (!equivalent || limitDiffers) console.info("[billing] plan comparison differs", { plan: !equivalent, limit: limitDiffers });
  }, () => { /* No comparison without a legacy answer. */ });
}

export class CurrentPlans {
  private readonly accounts = new Map<string, AccountPlans>();
  private readonly reads = new Map<string, Promise<PlanRead>>();

  constructor(private readonly url: string, private readonly secret: string, private readonly flusher?: LedgerFlusher) {}

  async publicCatalog() {
    try {
      const response = await fetch(`${this.url}/api/plans`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return { plans: readBillingPlans(await response.json()) };
    } catch { /* An unavailable catalog offers no paid plan. */ }
    return { plans: [] };
  }

  get(address: string): Promise<PlanRead> {
    const account = address.toLowerCase();
    const pending = this.reads.get(account);
    if (pending) return pending;
    const read = this.read(account).finally(() => { this.reads.delete(account); });
    this.reads.set(account, read);
    return read;
  }

  private async read(account: string): Promise<PlanRead> {
    let state = this.accounts.get(account);
    let answer: Entitlement | undefined;
    const uploadRevision = this.flusher?.uploadRevision;
    try {
      const response = await fetch(`${this.url}/api/credit-entitlement/${encodeURIComponent(account)}${ENTITLEMENT_QUERY}`, {
        signal: AbortSignal.timeout(2000), headers: { Authorization: `Bearer ${this.secret}` },
      });
      if (response.ok) {
        const body: unknown = await response.json();
        if (body && typeof body === "object" && "account" in body && body.account === account && account !== "invalid") {
          if ("window_kind" in body || "usage_state" in body) {
            answer = entitlement.parse(body);
            compare(account, answer);
          } else if (!state?.verified && legacyEntitlement.safeParse(body).success) {
            return "legacy";
          }
        }
      }
    } catch { /* Use the same last-verified rule for an unreadable response. */ }

    const now = Date.now();
    if (answer?.tier_id === "unmapped" && now >= nextUnmappedNoticeAt) {
      nextUnmappedNoticeAt = now + HOUR;
      console.warn("[billing] subscription price unmapped");
    }
    if (answer?.usage_state === "ok" && answer.window_kind !== null && answer.window_start !== null &&
        answer.window_reset !== null && answer.window_reset > answer.window_start && answer.committed_credits !== null) {
      if (!state) {
        state = { counters: new Map() };
        this.accounts.set(account, state);
      }
      for (const [key, counter] of state.counters) {
        if (counter.reset < now - DAY) state.counters.delete(key);
      }
      const counter = windowCounter(state, answer.window_kind, answer.window_start, answer.window_reset);
      const { credits, uncertain } = this.flusher?.unsubmittedUsage(account, answer.window_kind, answer.window_start) ?? { credits: 0, uncertain: false };
      const used = answer.committed_credits + credits;
      // A failed batch may have been partly booked; a concurrent acknowledgement can also
      // be newer than the read. Keep the local floor until an unambiguous reading arrives.
      counter.used = uncertain || this.flusher?.uploadRevision !== uploadRevision ? Math.max(counter.used, used) : used;
      const window = { kind: answer.window_kind, start: answer.window_start, reset: answer.window_reset, limit: answer.credit_limit, counter };
      const verified = { plan: answer, verifiedAt: now, window };
      state.verified = verified;
      return planView(verified, window, false, false);
    }

    if (!state?.verified) return undefined;
    const { verified } = state;
    const { kind, limit } = verified.window;
    const { start, reset } = windowAfter(verified.window, now);
    const counter = windowCounter(state, kind, start, reset);
    return planView(verified, { kind, limit, start, reset, counter }, true, now - verified.verifiedAt >= DAY);
  }
}

export function planUsage(window: BillingWindow) {
  return window.limit === null ? null : { used: window.counter.used, limit: window.limit, resetsAt: new Date(window.reset).toISOString() };
}

export function denyCurrentPlan(res: Response, plan: CurrentPlan): boolean {
  if (plan.billingPaused) {
    res.status(503).json(BILLING_UNAVAILABLE);
    return true;
  }
  const usage = planUsage(plan.window);
  if (usage && usage.used >= usage.limit) {
    res.status(402).json({
      ...CREDIT_LIMIT_DENIAL, tier: plan.tier, usage, windowKind: plan.window.kind,
    });
    return true;
  }
  return false;
}
