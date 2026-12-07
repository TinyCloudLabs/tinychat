/**
 * Shared model catalog: fetches RedPill's /models endpoint, parses pricing,
 * caches the result in-process for 5 minutes.
 *
 * Used by the chat router (/models annotation), the rates endpoint, and any
 * other surface that needs the upstream model list + per-model pricing.
 * Errors are surfaced as typed exceptions so route handlers can translate them
 * to the existing 500/502 contract.
 */

import {
  OFFERED_CHAT_MODELS,
  isBackgroundChatModel,
  isOfferedChatModel,
  offeredChatModelContextTokens,
} from "@tinyboilerplate/core";

import { DEFAULT_RED_PILL_BASE_URL } from "../redpill-aci.js";
const REDPILL_BASE_URL = process.env.REDPILL_BASE_URL ?? DEFAULT_RED_PILL_BASE_URL;
const CACHE_TTL_MS = 5 * 60 * 1000;
// Hard ceiling on a single catalog fetch. RedPill's /models is "up" but its
// gateway has flaky TLS termination — ~30% of handshakes stall, and successful
// ones can take up to ~12s — while inference is fine. Measured 200s arrive in
// 1–12s, so 30s comfortably catches a slow-but-good response while still
// tripping the retry/serve-stale path on a true hang.
const CATALOG_FETCH_TIMEOUT_MS = 30_000;
// Total attempts per refresh (1 initial + retries). Per-attempt failure runs
// ~30% right now, so 3 attempts ≈ 97% success per refresh — enough to populate
// the cache, after which serve-stale shields callers for the rest of an outage.
const CATALOG_FETCH_ATTEMPTS = 3;
const CATALOG_RETRY_BACKOFF_MS = 300;

export interface CatalogModel {
  id: string;
  pricing: { prompt: number; completion: number } | null;
}

interface CacheEntry {
  models: CatalogModel[];
  fetchedAt: number;
}

let cache: CacheEntry | null = null;

/**
 * Mislabeled models — dropped from the catalog entirely.
 *
 * Their `phala/` TEE alias serves a DIFFERENTLY-named model than the id claims
 * (confirmed 2026-06-09 via a served-model probe: each completion's attested
 * `model` name belongs to a different model family/size). We don't offer a model
 * whose label lies about what it is. The non-`phala/` versions (routed to the
 * real provider) are unaffected.
 */
const MISLABELED_BLOCKLIST: ReadonlySet<string> = new Set([
  "phala/deepseek-chat-v3.1", // serves Qwen/Qwen3.5-122B-A10B
  "phala/qwen3-30b-a3b-instruct-2507", // serves Qwen/Qwen3.6-35B-A3B
  "phala/qwen2.5-vl-72b-instruct", // serves Qwen3-VL-30B-A3B
  "phala/glm-4.7", // serves zai-org/GLM-5.1-FP8
]);

/**
 * True when the model id is on the mislabeled blocklist — a `phala/` alias that
 * serves a differently-named model than its id claims. Exported so the chat
 * gating path can refuse it directly (the `getCatalog()` prune only hides it
 * from the display catalog; a direct POST must still be rejected — see ST7).
 */
export function isBlocklistedModel(id: string): boolean {
  return MISLABELED_BLOCKLIST.has(id);
}

/**
 * Canonical offered-model allowlist, derived from the shared ordered ladder.
 * It is the single source of truth for both the model list
 * (GET /api/chat/models) and the offered-model gate on every relay/agent POST.
 * A model NOT in this list is never listed, never proxied, and never reachable
 * by the agent tool path.
 *
 * The offered models are confidential (TEE-hosted). Response-level
 * verification remains capability-gated in frontend/completionStore.ts; do not
 * infer a flat per-message signature merely from catalog `is_tee` metadata.
 */
export const PICKER_MODELS = OFFERED_CHAT_MODELS.map(({ id }) => id);

export type BackgroundReasoningPreference = "off" | "minimal";

export type BackgroundReasoningControl =
  | { kind: "parameter"; effort: "none" | "low" }
  | { kind: "qwen_no_think" };

/**
 * RedPill's catalog advertises the standard reasoning parameter for Kimi K3,
 * Kimi K3.1 Pro and GLM 5.x. Qwen 3.6's current NEAR entry does not, so it
 * uses Qwen's prompt-level hybrid-mode control instead.
 *
 * Kimi K3.1 Pro always reasons; "low" is the least it accepts. Without it a
 * capped background call can spend its whole output cap on reasoning and
 * return no answer.
 */
export function backgroundReasoningControlFor(
  modelId: string,
  preference: BackgroundReasoningPreference,
): BackgroundReasoningControl | undefined {
  if (modelId === "z-ai/glm-5.2" && preference === "off") {
    return { kind: "parameter", effort: "none" };
  }
  if (
    (modelId === "z-ai/glm-5.3" ||
      modelId === "moonshotai/kimi-k3" ||
      modelId === "moonshotai/kimi-k3.1-pro") &&
    preference === "minimal"
  ) {
    return { kind: "parameter", effort: "low" };
  }
  if (modelId === "qwen/qwen3.6-35b-a3b" && preference === "off") {
    return { kind: "qwen_no_think" };
  }
  return undefined;
}

/** Prefix the last user message with Qwen's prompt-level switch that turns its thinking off. */
export function withQwenNoThink(messages: unknown[]): unknown[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message &&
      typeof message === "object" &&
      "role" in message &&
      message.role === "user" &&
      "content" in message &&
      typeof message.content === "string"
    ) {
      return messages.map((entry, entryIndex) =>
        entryIndex === index
          ? { ...message, content: `/no_think\n${message.content}` }
          : entry,
      );
    }
  }
  return messages;
}

/**
 * Static, in-code context-window map (tokens) used by the chat-compaction path.
 *
 * The estimator is chars/4 (no real tokenizer), so these are the token budgets
 * the compaction planner and the agent-path guard size against. This is a static
 * map by design — §C.4c / §I.3 forbid a runtime dependency on the upstream
 * catalog for context length. The cached RedPill /models payload carries only
 * `id` + `pricing` (see CatalogModel above and fetchCatalogOnce's map), so any
 * window recorded here must come from a manual check of the raw upstream
 * catalog, with a source comment (per §C.4c). Ids without an entry fall back to
 * DEFAULT_CONTEXT_TOKENS.
 */
export const DEFAULT_CONTEXT_TOKENS = 64000;

export const CONTEXT_TOKENS: Record<string, number> = Object.fromEntries(
  OFFERED_CHAT_MODELS.map(({ id, contextTokens }) => [id, contextTokens]),
);

/**
 * Context-window length (integer tokens) for a model id, from the static
 * CONTEXT_TOKENS map with a DEFAULT_CONTEXT_TOKENS fallback for any unknown id.
 * Pure and side-effect-free; no upstream dependency (§C.4c / §D.5).
 */
export function contextLengthFor(modelId: string): number {
  return CONTEXT_TOKENS[modelId] ?? offeredChatModelContextTokens(modelId) ?? DEFAULT_CONTEXT_TOKENS;
}

/**
 * True when the model id is an offered model — an exact member of the picker
 * allowlist. Used by the offered-model gate on every relay/agent POST and to
 * filter the display catalog (see chat.ts). Replaces the older
 * `startsWith("phala/") && !isBlocklistedModel()` heuristic so only the curated
 * four are reachable.
 */
export function isOfferedModel(id: string): boolean {
  return isOfferedChatModel(id);
}

/**
 * True when the model id is one the app may call for background work without
 * it being offered for conversations (see BACKGROUND_CHAT_MODELS). POST
 * /api/chat admits these under its own conditions; no other route does.
 */
export function isBackgroundModel(id: string): boolean {
  return isBackgroundChatModel(id);
}

/** Clear the in-memory catalog cache. Exposed for tests. */
export function _resetCatalogCache(): void {
  cache = null;
}

export type CatalogErrorDetail =
  | { kind: "fetch_failed"; cause: unknown }
  | { kind: "upstream_not_ok"; statusCode: number; body: string }
  | { kind: "parse_failed"; cause: unknown };

export class CatalogFetchError extends Error {
  detail: CatalogErrorDetail;
  constructor(detail: CatalogErrorDetail) {
    super(`catalog_${detail.kind}`);
    this.name = "CatalogFetchError";
    this.detail = detail;
  }
}

/**
 * Parse a single side of RedPill's pricing payload. RedPill encodes USD per
 * token as a string (e.g. "0.0000025"); accept numbers too in case the API
 * shape ever changes. Returns null for missing/unparseable/negative values.
 */
function parsePrice(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

function parsePricing(raw: unknown): CatalogModel["pricing"] {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { prompt?: unknown; completion?: unknown };
  const prompt = parsePrice(r.prompt);
  const completion = parsePrice(r.completion);
  if (prompt === null || completion === null) return null;
  return { prompt, completion };
}

/**
 * One upstream fetch + parse attempt. Throws a typed CatalogFetchError on any
 * failure (fetch_failed for network/timeout/missing-key, upstream_not_ok for a
 * definitive HTTP error, parse_failed for a malformed body). Does NOT touch the
 * cache — the caller decides whether to commit the result or serve stale.
 */
async function fetchCatalogOnce(apiKey: string): Promise<CatalogModel[]> {
  let upstreamRes: globalThis.Response;
  try {
    upstreamRes = await fetch(`${REDPILL_BASE_URL}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS),
      // Reuse the connection across the 5-min polls so we don't pay (and gamble
      // on) a fresh TLS handshake every time — the gateway's flakiness is in the
      // handshake, so a warm connection sidesteps most of it.
      keepalive: true,
    });
  } catch (cause) {
    // Network error OR the AbortSignal.timeout firing both surface here.
    throw new CatalogFetchError({ kind: "fetch_failed", cause });
  }

  if (!upstreamRes.ok) {
    const body = await upstreamRes.text().catch(() => "");
    throw new CatalogFetchError({
      kind: "upstream_not_ok",
      statusCode: upstreamRes.status,
      body: body || upstreamRes.statusText,
    });
  }

  let data: unknown;
  try {
    data = await upstreamRes.json();
  } catch (cause) {
    throw new CatalogFetchError({ kind: "parse_failed", cause });
  }

  const raw = (data as { data?: Array<{ id?: unknown; pricing?: unknown }> }).data ?? [];
  return raw
    .filter((m) => typeof m.id === "string" && m.id)
    .filter((m) => !MISLABELED_BLOCKLIST.has(m.id as string))
    .map((m) => ({ id: m.id as string, pricing: parsePricing(m.pricing) }));
}

/**
 * Return the cached catalog, refreshing from RedPill when the cache is empty or
 * expired.
 *
 * Resilience contract (RedPill /models gateway has flaky TLS while inference is fine):
 *   - Each attempt is bounded by CATALOG_FETCH_TIMEOUT_MS.
 *   - A transient failure (fetch_failed network/timeout, or parse_failed from a
 *     body truncated by the timeout) is retried up to CATALOG_FETCH_ATTEMPTS
 *     total with a short backoff. A definitive HTTP error (upstream_not_ok) is
 *     NOT retried — retrying a real 4xx/5xx would only stall callers.
 *   - SERVE-STALE: if a refresh fails for ANY reason and a previous cache exists,
 *     the last-good list is returned silently instead of throwing. Once the
 *     catalog has ever loaded, later flakiness can never strand the picker.
 *   - CatalogFetchError is thrown ONLY when there is no cache at all (cold start
 *     with a broken upstream) so callers can degrade to PICKER_MODELS.
 */
export async function getCatalog(): Promise<CatalogModel[]> {
  if (cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS) {
    return cache.models;
  }

  const apiKey = process.env.REDPILL_API_KEY;
  if (!apiKey) {
    // Missing key is a hard misconfiguration; preserve the fetch_failed throw.
    // A pre-existing cache shouldn't paper over a key that has gone away.
    throw new CatalogFetchError({
      kind: "fetch_failed",
      cause: new Error("REDPILL_API_KEY is not configured"),
    });
  }

  let lastError: unknown;
  for (let attempt = 1; attempt <= CATALOG_FETCH_ATTEMPTS; attempt++) {
    try {
      const models = await fetchCatalogOnce(apiKey);
      cache = { models, fetchedAt: Date.now() };
      return models;
    } catch (error) {
      lastError = error;
      // Only transient failures are worth retrying; a definitive HTTP error is not.
      const retryable =
        error instanceof CatalogFetchError &&
        (error.detail.kind === "fetch_failed" || error.detail.kind === "parse_failed");
      if (!retryable || attempt === CATALOG_FETCH_ATTEMPTS) break;
      await new Promise((r) => setTimeout(r, CATALOG_RETRY_BACKOFF_MS));
    }
  }
  // Exhausted attempts (or hit a non-retryable error): serve stale or throw.
  return serveStaleOrThrow(lastError);
}

/**
 * On a failed refresh, return the last-good cache if one exists; otherwise
 * rethrow so cold-start callers can degrade. The cache age is left untouched so
 * a later successful refresh still happens once TTL has elapsed.
 */
function serveStaleOrThrow(error: unknown): CatalogModel[] {
  if (cache) {
    return cache.models;
  }
  throw error;
}
