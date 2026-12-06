// The gateway's model providers (TC-4558). The sandbox keeps calling its gateway socket with the OpenAI-compatible
// `/v1/chat/completions` and `/v1/models` routes; a provider turns the gateway's rebuilt chat body into its own
// upstream request and turns the upstream's answer back into that same contract. Keys live only in the gateway.

/** Where a model runs, as the owner is told (see the privacy regimes in frontend/src/bots/botsStrings.ts). */
export type PrivacyRegime = "local" | "tee" | "byo-cloud";

export const PROVIDER_KINDS = [
  "tinycloud-hosted",
  "anthropic",
  "google-gemini",
  "openai",
  "openrouter",
  "local-ollama",
  "local-openai-compat",
] as const;

export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export function isProviderKind(value: unknown): value is ProviderKind {
  return typeof value === "string" && (PROVIDER_KINDS as readonly string[]).includes(value);
}

/** An upstream call, before the gateway adds its deadlines, `redirect: "error"` and abort signal. */
export interface UpstreamRequest {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
}

export interface InferenceProvider {
  readonly kind: ProviderKind;
  readonly regime: PrivacyRegime;
  /** Calls go through the gateway's attested (ACI) fetch when it has one. Only TinyCloud's hosted upstream is. */
  readonly attested: boolean;
  /** The upstream request for the gateway's rebuilt OpenAI-compatible chat body (gateway.ts chatBody). */
  chatRequest(body: Record<string, unknown>): UpstreamRequest;
  /** The upstream's answer in the OpenAI chat-completions contract: SSE chunks when `streamed`, else one JSON body. */
  chatResponse(response: Response, streamed: boolean, model: string): Response;
  modelsRequest(): UpstreamRequest;
  /** The upstream's model list as OpenAI model entries (each with a string `id`), or null when it is not one. */
  modelEntries(parsed: unknown): Array<Record<string, unknown>> | null;
}

/** What the gateway needs to build a provider. `apiKey` is held in gateway memory only. */
export interface ProviderSettings {
  kind: ProviderKind;
  /** TinyCloud's hosted upstream origin (config.ts PINNED_UPSTREAM, or a loopback mock). */
  upstream: string;
  /** Local providers only, and only a loopback address (loopback.ts). */
  baseUrl?: string;
  apiKey: string;
}
