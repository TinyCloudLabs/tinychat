// ── Reply settlement ──────────────────────────────────────────────────────────
// The one place a reply's usage becomes a charge (agent chat, Eliza tasks and
// /api/chat all settle here, once per reply). Rules:
//   - The user is never charged above the allowance they had when the reply
//     started, nor above what was left of that window when it settles. The
//     excess is platform cost; the raw figure is only logged.
//   - A failed reply is charged only when the model's own output broke it
//     (failureCause "model"), whether or not anything was delivered. Our
//     failures (provider, network, our limits and code) are free, even after
//     content was delivered. An unknown cause is ours.
//   - The charge goes to the window the reply STARTED in, even if it settles
//     after the window rolled over.
// Settlement is synchronous: reading what is left and writing the charge never
// interleave with another reply's settlement. The counter, the allowance and
// this clamp assume ONE backend instance (docs/credits.md).

import { creditsFor, FALLBACK_MODEL_RATES, type ModelRates } from "./credits.js";
import type { LedgerFlusher } from "./ledger-flusher.js";
import type { BillingWindow } from "./current-plans.js";
import { creditBudgetFor, type BudgetWindow, type TierConfig } from "./tiers.js";
import { recordUsageInWindow, usedInWindow, windowStartFor } from "./usage.js";

export type ReplyOutcome = "success" | "limit_stop" | "failed" | "timed_out" | "cancelled";
export type FailureCause = "model" | "ours";

export interface SettleReplyInput {
  address: string;
  tier: TierConfig;
  anchor: number | null;
  billingWindow?: BillingWindow;
  /** Epoch ms when the reply was admitted; selects the legacy window that is charged. */
  startedAt: number;
  /** Credits the account had left in that window at admission. */
  allowance: number;
  model: string;
  usage: { promptTokens: number; completionTokens: number };
  /** Null prices the usage at the conservative fallback rates. */
  rates: ModelRates | null;
  outcome: ReplyOutcome;
  /** Who broke a "failed" reply. Missing means ours: an unclassified failure is never charged. */
  failureCause?: FailureCause;
  /** True once answer content (not an error notice) reached the user. Logged only. */
  deliveredOutput: boolean;
  /** Becomes the ledger record id, so a replayed enqueue is a no-op. */
  executionId: string;
  flusher?: Pick<LedgerFlusher, "enqueue">;
}

export interface SettledReply {
  charged: number;
  /** What the observed usage would cost unclamped; platform cost beyond `charged`. */
  rawCredits: number;
  /** The window actually charged, for wording the limit ("today's" vs "this week's"). */
  windowKind: BudgetWindow | "month";
  windowStart: number;
}

/** Never throws: the reply's bytes are already on the wire. */
export function settleReply(input: SettleReplyInput): SettledReply {
  const { address, tier, anchor, billingWindow, startedAt, usage } = input;
  const rawCredits = creditsFor(input.rates ?? FALLBACK_MODEL_RATES, usage.promptTokens, usage.completionTokens);
  const windowStart = billingWindow?.start ?? windowStartFor(tier, anchor, startedAt);
  const ledgerKind = billingWindow?.kind ?? (tier.budgetWindow === "week" ? "anchored_week" : "utc_day");
  const windowKind = ledgerKind === "anchored_week" ? "week" : ledgerKind === "calendar_month" ? "month" : "day";
  const windowUsed = billingWindow?.counter.used ?? usedInWindow(address, tier, anchor, startedAt);
  const limit = billingWindow ? billingWindow.limit : creditBudgetFor(tier.id);
  let charged = 0;
  if (!(input.outcome === "failed" && input.failureCause !== "model") && rawCredits > 0) {
    const left = windowUsed === null || limit === null ? Number.POSITIVE_INFINITY : Math.max(0, limit - windowUsed);
    charged = Math.max(0, Math.min(rawCredits, input.allowance, left));
  }
  if (charged > 0) {
    // Failures are logged without error text, which can carry keys or account data; these fields are what a later reconciliation needs.
    const reconcile = { executionId: input.executionId, account: address, model: input.model, charged, rawCredits, windowKind, windowStart };
    try {
      if (billingWindow) billingWindow.counter.used += charged;
      else recordUsageInWindow(address, tier, charged, anchor, startedAt);
    }
    catch { console.error("[billing] local usage recording failed", reconcile); }
    if (input.flusher) {
      try {
        input.flusher.enqueue({
          record_id: input.executionId, account: address, model: input.model, credits: charged,
          window_start: windowStart, window_kind: ledgerKind,
          prompt_tokens: usage.promptTokens, completion_tokens: usage.completionTokens,
          occurred_at: Date.now(), signed_token_count: null,
        }, billingWindow !== undefined);
      } catch { console.error("[billing] ledger enqueue failed", reconcile); }
    }
  }
  console.info("[billing] reply settled", {
    executionId: input.executionId, outcome: input.outcome, ...(input.outcome === "failed" ? { failureCause: input.failureCause ?? "ours" } : {}), deliveredOutput: input.deliveredOutput,
    allowance: input.allowance, rawCredits, charged, windowKind, windowStart, windowRecordLost: windowUsed === null,
  });
  return { charged, rawCredits, windowKind, windowStart };
}
