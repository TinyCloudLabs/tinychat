// Providers that already speak OpenAI chat completions: TinyCloud's hosted upstream (unchanged), OpenAI, OpenRouter,
// Google Gemini's OpenAI-compatible endpoint, and a local OpenAI-compatible server (MLX-LM, llama.cpp, LM Studio).

import { isRecord } from "../guards";
import { errorResponse } from "./sse";
import type { InferenceProvider, PrivacyRegime, ProviderKind, UpstreamRequest } from "./types";

export const OPENAI_ORIGIN = "https://api.openai.com/v1";
export const OPENROUTER_ORIGIN = "https://openrouter.ai/api/v1";
export const GEMINI_OPENAI_ORIGIN = "https://generativelanguage.googleapis.com/v1beta/openai";

interface CompatOptions {
  kind: ProviderKind;
  regime: PrivacyRegime;
  /** Up to and including the API version, e.g. `https://api.openai.com/v1`. */
  base: string;
  apiKey: string;
  attested?: boolean;
  /** Keeps the `provider` routing block chatBody adds for TinyCloud's hosted upstream. */
  keepRouting?: boolean;
  /** OpenAI's current models take `max_completion_tokens`. */
  completionTokens?: boolean;
  /** Gemini lists models as `models/<id>`. */
  modelPrefix?: string;
  /** Vendor errors are reshaped to `{ error: { message } }`; TinyCloud's own pass through as before. */
  reshapeErrors?: boolean;
}

export class OpenAICompatProvider implements InferenceProvider {
  readonly kind: ProviderKind;
  readonly regime: PrivacyRegime;
  readonly attested: boolean;
  readonly #options: CompatOptions;

  constructor(options: CompatOptions) {
    this.#options = options;
    this.kind = options.kind;
    this.regime = options.regime;
    this.attested = options.attested === true;
  }

  #headers(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.#options.apiKey) headers.authorization = `Bearer ${this.#options.apiKey}`;
    return headers;
  }

  chatRequest(body: Record<string, unknown>): UpstreamRequest {
    const out: Record<string, unknown> = { ...body };
    if (!this.#options.keepRouting) delete out.provider;
    if (this.#options.completionTokens && typeof out.max_tokens === "number") {
      out.max_completion_tokens = out.max_tokens;
      delete out.max_tokens;
    }
    return { url: `${this.#options.base}/chat/completions`, method: "POST", headers: this.#headers(), body: JSON.stringify(out) };
  }

  chatResponse(response: Response): Response {
    if (!response.ok && this.#options.reshapeErrors) return errorResponse(response, "Model provider refused the request.");
    return response;
  }

  modelsRequest(): UpstreamRequest {
    return { url: `${this.#options.base}/models`, method: "GET", headers: this.#headers() };
  }

  modelEntries(parsed: unknown): Array<Record<string, unknown>> | null {
    if (!isRecord(parsed) || !Array.isArray(parsed.data)) return null;
    const prefix = this.#options.modelPrefix;
    return parsed.data.flatMap(model => {
      if (!isRecord(model) || typeof model.id !== "string") return [];
      return [prefix && model.id.startsWith(prefix) ? { ...model, id: model.id.slice(prefix.length) } : model];
    });
  }
}

/** Today's path, byte for byte: `<upstream>/v1/...`, the RedPill key, the `provider` block, attested fetch. */
export function tinycloudHosted(upstream: string, apiKey: string): OpenAICompatProvider {
  return new OpenAICompatProvider({ kind: "tinycloud-hosted", regime: "tee", base: `${upstream}/v1`, apiKey, attested: true, keepRouting: true });
}

export function openai(apiKey: string): OpenAICompatProvider {
  return new OpenAICompatProvider({ kind: "openai", regime: "byo-cloud", base: OPENAI_ORIGIN, apiKey, completionTokens: true, reshapeErrors: true });
}

export function openrouter(apiKey: string): OpenAICompatProvider {
  return new OpenAICompatProvider({ kind: "openrouter", regime: "byo-cloud", base: OPENROUTER_ORIGIN, apiKey, reshapeErrors: true });
}

export function googleGemini(apiKey: string): OpenAICompatProvider {
  return new OpenAICompatProvider({
    kind: "google-gemini", regime: "byo-cloud", base: GEMINI_OPENAI_ORIGIN, apiKey, modelPrefix: "models/", reshapeErrors: true,
  });
}

/** `baseUrl` is already checked by loopback.ts; it names the server root, and `/v1` is added here. */
export function localOpenAICompat(baseUrl: string, apiKey: string): OpenAICompatProvider {
  const base = baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
  return new OpenAICompatProvider({ kind: "local-openai-compat", regime: "local", base, apiKey, reshapeErrors: true });
}
