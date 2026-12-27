import { clearSessionAfterHandoff } from "./sessionSignedOut";
import { BILLING_PAUSED_NOTICE } from "./billingPresentation";
import { OUT_OF_CREDITS, outOfCreditsMessage } from "./creditLimit";
import {
  type SessionStore,
} from "@tinyboilerplate/client";

const DEFAULT_REQUEST_HEADER_NAME = "X-Requested-With";
const DEFAULT_REQUEST_HEADER_VALUE = "XMLHttpRequest";

export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

/** Shape of the 402 body the backend returns when a request is paywalled. */
export interface PaywallErrorPayload {
  error: "model_not_allowed" | "credit_budget_exceeded";
  message: string;
  tier: string | null;
  windowKind?: "utc_day" | "anchored_week" | "calendar_month";
  noCreditsUsed?: boolean;
  billingPaused?: boolean;
  requiredTier?: "plus" | "pro";
  usage?: { used: number; limit: number; resetsAt: string };
}
export interface StoragePaywallErrorPayload {
  error: "STORAGE_QUOTA_EXCEEDED" | "STORAGE_LIMIT_REACHED";
  message: string;
}

export type PaywallEventPayload = PaywallErrorPayload | StoragePaywallErrorPayload;

export interface ModelSelectionErrorPayload {
  error: "model_not_offered" | "model_blocklisted";
  message: string;
}

/** SSE usage chunk surfaced to the caller when the stream completes. */
export interface UsageInfo {
  promptTokens: number;
  completionTokens: number;
}

/**
 * Thrown when the chat endpoint returns 402 (model not allowed for the current
 * tier, or credit budget exhausted). Carries the parsed body so the UI can both
 * surface `message` in-chat (via assistant-ui ErrorPrimitive) AND open the
 * pricing dialog. Errors thrown from `streamChat` bubble up through the
 * ChatModelAdapter, so we ALSO emit on a small global emitter (below) at throw
 * time — the runtime doesn't give us a place to inspect the thrown error before
 * assistant-ui renders it.
 */
export class PaywallError extends Error {
  readonly payload: PaywallErrorPayload;
  constructor(payload: PaywallErrorPayload) {
    super(payload.billingPaused === true ? BILLING_PAUSED_NOTICE
      : payload.error === "credit_budget_exceeded"
        ? outOfCreditsMessage({ resetsAt: payload.usage?.resetsAt ?? null }, Date.now(), payload.noCreditsUsed === true)
        : "This model is not available.");
    this.name = "PaywallError";
    this.payload = payload;
  }
}

export async function readPaywallResponse(response: Response): Promise<PaywallErrorPayload> {
  const body: PaywallErrorPayload | null = await response.json().catch(() => null);
  if (body?.error === "credit_budget_exceeded" || body?.error === "model_not_allowed") {
    return typeof body.tier === "string" || body.tier === null ? body : { ...body, tier: null };
  }
  return { error: "credit_budget_exceeded", message: OUT_OF_CREDITS, tier: null };
}

export class ModelSelectionError extends Error {
  readonly payload: ModelSelectionErrorPayload;
  constructor(payload: ModelSelectionErrorPayload) {
    super(payload.message || "This model is not available.");
    this.name = "ModelSelectionError";
    this.payload = payload;
  }
}

/**
 * Thrown when the backend (or Wall-A body parser) signals a context-window
 * overflow (spec §C.12): HTTP 413 — including the non-JSON `PayloadTooLargeError`
 * body the global express.json limit emits before any handler runs — or a JSON
 * body carrying `error.code === "context_overflow"`. Kept DISTINCT from the
 * 401/402/403 typed emitters (§F.8) so the adapter can compact-and-retry.
 */
export class ContextOverflowError extends Error {
  readonly code = "context_overflow";
  constructor(message = "The conversation exceeds the model's context window.") {
    super(message);
    this.name = "ContextOverflowError";
  }
}

/**
 * Defensive classifier for the non-ok branch. A 413 (JSON or not) is always an
 * overflow; otherwise a parsed JSON `error.code === "context_overflow"` (nested
 * or flat) is too. Returns null when the response is not an overflow so the
 * caller can fall through to its existing generic error. Consumes the body via
 * `res.text()` so the caller does not double-read it.
 */
export async function classifyContextOverflow(
  res: Response,
): Promise<{ overflow: ContextOverflowError | null; detail: string; code?: string }> {
  let bodyText = "";
  try {
    bodyText = await res.text();
  } catch {
    // body already consumed / unreadable — status alone still classifies 413.
  }
  let detail = res.statusText;
  let code: unknown;
  try {
    const parsed = JSON.parse(bodyText) as {
      message?: unknown;
      code?: unknown;
      error?: { code?: unknown; message?: unknown } | string;
    };
    code =
      (parsed.error && typeof parsed.error === "object" ? parsed.error.code : undefined) ??
      parsed.code;
    const nestedMsg =
      parsed.error && typeof parsed.error === "object" ? parsed.error.message : undefined;
    const msg = nestedMsg ?? parsed.message ?? (typeof parsed.error === "string" ? parsed.error : undefined);
    if (typeof msg === "string" && msg.length > 0) detail = msg;
  } catch {
    // non-JSON body (Wall-A PayloadTooLargeError) — status drives the decision.
  }
  const errorCode = typeof code === "string" ? code : undefined;
  if (res.status === 413 || code === "context_overflow") {
    return {
      overflow: new ContextOverflowError(detail || undefined),
      detail,
      ...(errorCode ? { code: errorCode } : {}),
    };
  }
  return { overflow: null, detail, ...(errorCode ? { code: errorCode } : {}) };
}

// ── Billing-event emitter (paywall + receipt) ───────────────────────

export type BillingEvent =
  | { type: "paywall"; payload: PaywallEventPayload }
  | { type: "receipt"; messageId: string; credits: number; modelId: string };

type BillingListener = (event: BillingEvent) => void;
const billingListeners = new Set<BillingListener>();

/** Subscribe to billing events (paywall 402s and per-message receipts). */
export function onBillingEvent(listener: BillingListener): () => void {
  billingListeners.add(listener);
  return () => {
    billingListeners.delete(listener);
  };
}

function emitBilling(event: BillingEvent): void {
  for (const listener of billingListeners) {
    try {
      listener(event);
    } catch {
      // a listener throwing must not break the chat error / receipt path
    }
  }
}

type ModelSelectionListener = (payload: ModelSelectionErrorPayload) => void;
const modelSelectionListeners = new Set<ModelSelectionListener>();

export function onModelSelectionError(listener: ModelSelectionListener): () => void {
  modelSelectionListeners.add(listener);
  return () => {
    modelSelectionListeners.delete(listener);
  };
}

function emitModelSelectionError(payload: ModelSelectionErrorPayload): void {
  for (const listener of modelSelectionListeners) {
    try {
      listener(payload);
    } catch {
      // a listener throwing must not break the chat error path
    }
  }
}

/** Subscribe to LLM and storage paywall events. */
export function onPaywallError(
  listener: (payload: PaywallEventPayload) => void,
): () => void {
  return onBillingEvent((event) => {
    if (event.type === "paywall") listener(event.payload);
  });
}

export function emitStoragePaywallError(
  message: string,
  error: StoragePaywallErrorPayload["error"] = "STORAGE_QUOTA_EXCEEDED",
): void {
  emitBilling({ type: "paywall", payload: { error, message } });
}

/** Emit a receipt event (called from runtime.tsx after a stream completes). */
export function emitReceipt(messageId: string, credits: number, modelId: string): void {
  emitBilling({ type: "receipt", messageId, credits, modelId });
}

export type BackgroundReasoningPreference = "off" | "minimal";

export interface StreamChatOptions {
  backendUrl: string;
  sessionStore: SessionStore;
  model: string;
  messages: ChatMessage[];
  /** Optional output cap, forwarded as max_tokens. */
  maxTokens?: number;
  /** Optional output cap, forwarded as max_output_tokens. */
  maxOutputTokens?: number;
  /** Extraction-only reasoning preference; visible replies leave this absent. */
  reasoning?: BackgroundReasoningPreference;
  abortSignal?: AbortSignal;
  /**
   * Called once when the SSE usage chunk (final frame with empty `choices` and
   * `usage: { prompt_tokens, completion_tokens, ... }`) is observed. The
   * cumulative-text yield contract is unaffected — runtime.tsx still receives
   * text deltas via the generator.
   */
  onUsage?: (usage: UsageInfo) => void;
  /** Called with the completion id emitted by the backend stream. */
  onCompletionId?: (id: string) => void;
  /** Called only after the backend verifies this reply's receipt. */
  onReceiptVerification?: (status: "verified") => void;
  /**
   * Called with the `status` of every `tinycloud.receipt-verification` event that is not `verified` (or is malformed:
   * `undefined`). `completeChat` uses it to fail closed; the visible reply path leaves it out.
   */
  onReceiptRejected?: (status: unknown) => void;
}

/** `completeChat`'s refusal of a reply the backend did not verify came from the private enclave (TC-1441). */
export const PRIVATE_RESPONSE_UNVERIFIED = "private_response_unverified";

/**
 * Raw streaming fetch against the backend chat proxy.
 *
 * The api client (`createApiClient`) parses JSON, so it cannot be used for the
 * SSE response. This helper mirrors its auth/CSRF headers but streams the body.
 *
 * Yields the CUMULATIVE assistant text after each delta — assistant-ui's
 * ChatModelAdapter expects the full text-so-far on every yield. Token usage is
 * surfaced via the `onUsage` option, not the yield stream.
 */
export async function* streamChat(options: StreamChatOptions): AsyncGenerator<string, void, unknown> {
  const {
    backendUrl, sessionStore, model, messages, maxTokens, maxOutputTokens,
    reasoning, abortSignal, onUsage, onCompletionId, onReceiptVerification, onReceiptRejected,
  } = options;

  const token = sessionStore.getToken();
  if (!token) {
    throw new Error("Not authenticated. Please sign in.");
  }
  if (sessionStore.isExpired()) {
    await clearSessionAfterHandoff(sessionStore);
    throw new Error("Session expired. Please sign in again.");
  }

  const res = await fetch(`${backendUrl}/api/chat`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      [DEFAULT_REQUEST_HEADER_NAME]: DEFAULT_REQUEST_HEADER_VALUE,
    },
    body: JSON.stringify({
      model,
      messages,
      ...(typeof maxTokens === "number" && maxTokens > 0 ? { max_tokens: maxTokens } : {}),
      ...(typeof maxOutputTokens === "number" && maxOutputTokens > 0
        ? { max_output_tokens: maxOutputTokens }
        : {}),
      ...(reasoning ? { reasoning } : {}),
    }),
    signal: abortSignal,
  });

  if (res.status === 401) {
    await clearSessionAfterHandoff(sessionStore);
    throw new Error("Session expired. Please sign in again.");
  }
  if (res.status === 402) {
    // Paywalled: parse the typed body, broadcast so the UI can open the
    // pricing dialog, and throw PaywallError so the human message still renders
    // in-chat via ErrorPrimitive.
    const payload = await readPaywallResponse(res);
    emitBilling({ type: "paywall", payload });
    throw new PaywallError(payload);
  }
  if (res.status === 403) {
    let payload: ModelSelectionErrorPayload | null = null;
    try {
      const body = (await res.json()) as Partial<ModelSelectionErrorPayload>;
      if (body.error === "model_not_offered" || body.error === "model_blocklisted") {
        payload = {
          error: body.error,
          message: typeof body.message === "string" ? body.message : "This model is not available.",
        };
      }
    } catch {
      // non-JSON 403 body; fall through to the generic error path
    }
    if (payload) {
      emitModelSelectionError(payload);
      throw new ModelSelectionError(payload);
    }
  }
  if (!res.ok || !res.body) {
    // Context-overflow (§C.12): 413 (incl. Wall-A non-JSON) or a JSON
    // error.code === "context_overflow" → typed ContextOverflowError so the
    // adapter can compact-and-retry. Kept ahead of the generic throw below and
    // distinct from the 401/402/403 branches handled earlier (§F.8). This
    // consumes the body, so the generic branch reads statusText only.
    const { overflow, detail, code } = await classifyContextOverflow(res);
    if (overflow) throw overflow;
    if (code === "billing_unavailable") throw new Error(BILLING_PAUSED_NOTICE);
    if (code === "private_response_unverified") {
      throw new Error("The model service could not complete this request. Try again later.");
    }
    throw new Error(`Chat request failed (${res.status}): ${detail}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let idReported = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // SSE frames are separated by a blank line.
      let separatorIndex: number;
      while ((separatorIndex = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, separatorIndex);
        buffer = buffer.slice(separatorIndex + 2);
        const eventType = frame.split(/\r?\n/)
          .map((line) => line.trimStart())
          .find((line) => line.startsWith("event:"))
          ?.slice(6).trim();
        if (eventType === "tinycloud.receipt-verification") {
          const data = frame.split(/\r?\n/)
            .filter((line) => line.trimStart().startsWith("data:"))
            .map((line) => line.trimStart().slice(5).trimStart())
            .join("\n");
          let status: unknown;
          try {
            status = JSON.parse(data)?.status;
          } catch {
            // A malformed verification event cannot mark a reply verified.
          }
          if (status === "verified") {
            try { onReceiptVerification?.("verified"); } catch { /* Listener failures never break the stream. */ }
          } else {
            try { onReceiptRejected?.(status); } catch { /* Listener failures never break the stream. */ }
          }
          continue;
        }

        for (const rawLine of frame.split("\n")) {
          const line = rawLine.trimStart();
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") return;
          if (!data) continue;
          try {
            const json = JSON.parse(data);
            // Fired before the delta yield so the badge can wire up early; kept
            // strictly off the reply path (a throwing listener is swallowed).
            const completionId = json?.id;
            if (onCompletionId && !idReported && typeof completionId === "string" && completionId) {
              idReported = true;
              try {
                onCompletionId(completionId);
              } catch {
                // caller throwing must not break the stream
              }
            }
            const chunk: string = json?.choices?.[0]?.delta?.content ?? "";
            if (chunk) {
              text += chunk;
              yield text;
              continue;
            }
            // Final usage frame: empty `choices`, populated `usage`. Surface
            // to the caller without disturbing the cumulative-text contract.
            const usage = json?.usage;
            if (
              onUsage &&
              usage &&
              typeof usage.prompt_tokens === "number" &&
              typeof usage.completion_tokens === "number"
            ) {
              try {
                onUsage({
                  promptTokens: usage.prompt_tokens,
                  completionTokens: usage.completion_tokens,
                });
              } catch {
                // caller throwing must not break the stream
              }
            }
          } catch {
            // ignore malformed frame
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Single-shot, non-streaming completion built on top of `streamChat`.
 *
 * The backend proxy only exposes the streaming endpoint; this helper
 * accumulates the SSE deltas and returns the final assistant text. Used by
 * the memory extraction pipeline (off the visible reply path), so a small
 * model + tight max-output should be passed via `model`.
 *
 * No backend/route change: this reuses the existing `/api/chat` proxy.
 *
 * Fails closed (TC-1441): its text is saved without anyone reading it first (summaries, speaker names, memory,
 * compaction), so it returns only a reply whose receipt the backend verified (`tinycloud.receipt-verification`,
 * `status: "verified"`). A stream that ends without that event, or carries a failed/malformed one, rejects with
 * `private_response_unverified` and nothing is returned. A caller's own `onReceiptVerification` still runs.
 */
export async function completeChat(options: StreamChatOptions): Promise<string> {
  let verified = false;
  let rejected = false;
  let final = "";
  for await (const text of streamChat({
    ...options,
    onReceiptVerification: (status) => {
      verified = true;
      options.onReceiptVerification?.(status);
    },
    onReceiptRejected: (status) => {
      rejected = true;
      options.onReceiptRejected?.(status);
    },
  })) {
    final = text; // streamChat yields the cumulative text-so-far per delta
  }
  if (!verified || rejected) throw new Error(PRIVATE_RESPONSE_UNVERIFIED);
  return final;
}
