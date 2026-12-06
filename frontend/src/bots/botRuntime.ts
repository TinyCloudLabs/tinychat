// TrustBot's runtime as the owner is told it (TC-4558): from the non-secret settings in `trustbot/v1/config.json`
// (packages/core trustbot-config.ts) to the regime, provider name and runner the chat header and panel show.
import { privacyRegimeFor, type TrustbotConfigV1, type TrustbotProvider } from "@tinyboilerplate/core";

import { BYO_VENDORS, LOCAL_SERVERS, MODEL_RUNTIME_STRINGS, type BotRuntime } from "./botsStrings";

/** The provider's display name: "Anthropic", "Ollama", or "TinyCloud (Confidential)". */
export function providerName(provider: TrustbotProvider): string {
  if (provider.kind === "tinycloud-hosted") return MODEL_RUNTIME_STRINGS.options["tinycloud-hosted"].label;
  if (provider.kind === "local-ollama" || provider.kind === "local-openai-compat") {
    return LOCAL_SERVERS[provider.preset ?? (provider.kind === "local-ollama" ? "ollama" : "local-openai-compat")];
  }
  return BYO_VENDORS[provider.kind].name;
}

/**
 * The runtime for the settings in use. `runner` is where TrustBot itself runs: the desktop runner ("device") or
 * TinyCloud's hosted service ("cloud").
 */
export function runtimeFromConfig(config: Pick<TrustbotConfigV1, "provider">, runner: "device" | "cloud"): BotRuntime {
  const regime = privacyRegimeFor(config.provider.kind);
  if (regime === "byo-cloud") return { regime, provider: providerName(config.provider), runner };
  return { regime };
}
