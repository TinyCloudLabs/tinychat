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

import { requestLogAccountHash } from "../request-context.js";
import { creditsFor, FALLBACK_MODEL_RATES, type ModelRates } from "./credits.js";
import type { LedgerFlusher } from "./ledger-flusher.js";
import { creditBudgetFor, type BudgetWindow, type TierConfig } from "./tiers.js";
import { recordUsageInWindow, usedInWindow, windowStartFor } from "./usage.js";

export type ReplyOutcome = "success" | "limit_stop" | "failed" | "timed_out" | "cancelled";
export type FailureCause = "model" | "ours";

export interface SettleReplyInput {
  address: string;
  tier: TierConfig;
  anchor: number | null;
  /** Epoch ms when the reply was admitted; selects the window that is charged. */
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
  windowKind: BudgetWindow;
  windowStart: number;
}

// The execution ID matches the ledger record ID. Do not copy the ledger's account field or error text into diagnostics.
function logSettlementFailure(message: string, input: SettleReplyInput, charged: number, rawCredits: number, windowStart: number): void {
  const accountHash = requestLogAccountHash(input.address);
  console.error(message, {
    executionId: input.executionId, ...(accountHash ? { account_hash: accountHash } : {}),
    model: input.model, charged, rawCredits, windowKind: input.tier.budgetWindow, windowStart,
  });
}

/** Never throws: the reply's bytes are already on the wire. */
export function settleReply(input: SettleReplyInput): SettledReply {
  const { address, tier, anchor, startedAt, usage } = input;
  const rawCredits = creditsFor(input.rates ?? FALLBACK_MODEL_RATES, usage.promptTokens, usage.completionTokens);
  const windowStart = windowStartFor(tier, anchor, startedAt);
  // Null when the window rolled over twice: no record says what it used, so only the allowance bounds the charge.
  const windowUsed = usedInWindow(address, tier, anchor, startedAt);
  let charged = 0;
  if (!(input.outcome === "failed" && input.failureCause !== "model") && rawCredits > 0) {
    const left = windowUsed === null ? Number.POSITIVE_INFINITY : Math.max(0, creditBudgetFor(tier.id) - windowUsed);
    charged = Math.max(0, Math.min(rawCredits, input.allowance, left));
  }
  if (charged > 0) {
    try { recordUsageInWindow(address, tier, charged, anchor, startedAt); }
    catch { logSettlementFailure("[billing] local usage recording failed", input, charged, rawCredits, windowStart); }
    if (input.flusher) {
      try {
        input.flusher.enqueue({
          record_id: input.executionId, account: address, model: input.model, credits: charged,
          window_start: windowStart, window_kind: tier.budgetWindow === "week" ? "anchored_week" : "utc_day",
          prompt_tokens: usage.promptTokens, completion_tokens: usage.completionTokens,
          occurred_at: Date.now(), signed_token_count: null,
        });
      } catch { logSettlementFailure("[billing] ledger enqueue failed", input, charged, rawCredits, windowStart); }
    }
  }
  console.info("[billing] reply settled", {
    executionId: input.executionId, outcome: input.outcome, ...(input.outcome === "failed" ? { failureCause: input.failureCause ?? "ours" } : {}), deliveredOutput: input.deliveredOutput,
    allowance: input.allowance, rawCredits, charged, windowKind: tier.budgetWindow, windowStart, windowRecordLost: windowUsed === null,
  });
  return { charged, rawCredits, windowKind: tier.budgetWindow, windowStart };
}
