// The provider router: one InferenceProvider per gateway, chosen at start from config.ts. `tinycloud-hosted` is the
// zero-config default and keeps today's upstream request exactly.

import { AnthropicProvider } from "./anthropic";
import { loopbackBaseUrl } from "./loopback";
import { OLLAMA_DEFAULT_URL, OllamaProvider } from "./ollama";
import { googleGemini, localOpenAICompat, openai, openrouter, tinycloudHosted } from "./openai-compat";
import type { InferenceProvider, ProviderKind, ProviderSettings } from "./types";

export { isProviderKind, PROVIDER_KINDS, type InferenceProvider, type PrivacyRegime, type ProviderKind, type ProviderSettings } from "./types";
export { isLoopbackHost, loopbackBaseUrl } from "./loopback";

/** llama.cpp's `llama-server` default; MLX-LM and LM Studio users set their own port. */
export const LOCAL_OPENAI_COMPAT_DEFAULT_URL = "http://127.0.0.1:8080";

export const DEFAULT_PROVIDER: ProviderKind = "tinycloud-hosted";

/** Whether a provider's model calls are attested: only TinyCloud's hosted model is (InferenceProvider.attested). */
export function providerAttested(kind: ProviderKind): boolean {
  return kind === DEFAULT_PROVIDER;
}

/** BYO cloud providers need the owner's key; local ones need none; TinyCloud's needs its own. */
export function providerNeedsKey(kind: ProviderKind): boolean {
  return kind !== "local-ollama" && kind !== "local-openai-compat";
}

export function createProvider(settings: ProviderSettings): InferenceProvider {
  const { kind, apiKey } = settings;
  if (providerNeedsKey(kind) && !apiKey) throw new Error(`${kind} needs an API key`);
  switch (kind) {
    case "tinycloud-hosted":
      return tinycloudHosted(settings.upstream, apiKey);
    case "anthropic":
      return new AnthropicProvider(apiKey);
    case "openai":
      return openai(apiKey);
    case "openrouter":
      return openrouter(apiKey);
    case "google-gemini":
      return googleGemini(apiKey);
    case "local-ollama":
    case "local-openai-compat": {
      const base = loopbackBaseUrl(settings.baseUrl ?? (kind === "local-ollama" ? OLLAMA_DEFAULT_URL : LOCAL_OPENAI_COMPAT_DEFAULT_URL));
      if (base instanceof Error) throw base;
      return kind === "local-ollama" ? new OllamaProvider(base) : localOpenAICompat(base, apiKey);
    }
  }
}
