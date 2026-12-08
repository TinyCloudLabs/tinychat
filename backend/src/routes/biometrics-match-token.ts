// Server-to-server broker that mints short-lived, match-only PTX capabilities (`tcbm_*`) so TinyChat's browser
// client can send isolated voiceprint tracks directly to the attested PTX CVM without holding a long-lived API key
// or routing raw audio through the TinyChat backend.
import { Router } from "express";

export const BIOMETRICS_MATCH_TOKEN_MOUNT = "/api/transcriber/private-cloud/biometrics";
const DEFAULT_TTL_SECONDS = 300;
const REQUEST_TIMEOUT_MS = 10_000;

export type BiometricsMatchTokenConfig =
  | { enabled: false }
  | { enabled: true; baseUrl: string; apiKey: string };

function parseOrigin(raw: string): string {
  const url = new URL(raw);
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("PRIVATE_CLOUD_BIOMETRICS_API_URL must be https (http only for loopback)");
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("PRIVATE_CLOUD_BIOMETRICS_API_URL must be a bare origin");
  }
  return url.origin;
}

/**
 * Reads `PRIVATE_CLOUD_BIOMETRICS_API_KEY` (a dedicated `biometrics:*` PTX key, never reusing `transcriptions:*`)
 * and `PRIVATE_CLOUD_BIOMETRICS_API_URL` (falling back to `PRIVATE_CLOUD_TRANSCRIPTION_API_URL` when unset).
 */
export function biometricsMatchTokenConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): BiometricsMatchTokenConfig {
  const apiKey = env.PRIVATE_CLOUD_BIOMETRICS_API_KEY?.trim() ?? "";
  const rawUrl = (env.PRIVATE_CLOUD_BIOMETRICS_API_URL ?? env.PRIVATE_CLOUD_TRANSCRIPTION_API_URL)?.trim() ?? "";
  if (!apiKey) return { enabled: false };
  if (!rawUrl || /\s/.test(apiKey)) {
    throw new Error("PRIVATE_CLOUD_BIOMETRICS_API_KEY requires a valid PRIVATE_CLOUD_BIOMETRICS_API_URL (or PRIVATE_CLOUD_TRANSCRIPTION_API_URL)");
  }
  const transcriptionKey = env.PRIVATE_CLOUD_TRANSCRIPTION_API_KEY?.trim();
  if (transcriptionKey && apiKey === transcriptionKey) {
    throw new Error("PRIVATE_CLOUD_BIOMETRICS_API_KEY must be distinct from PRIVATE_CLOUD_TRANSCRIPTION_API_KEY");
  }
  return { enabled: true, baseUrl: parseOrigin(rawUrl), apiKey };
}

export interface BiometricsMatchTokenRouterOptions {
  config: BiometricsMatchTokenConfig;
  fetchImpl?: typeof fetch;
}

export function createBiometricsMatchTokenRouter(options: BiometricsMatchTokenRouterOptions): Router {
  const router = Router();
  const fetcher = options.fetchImpl ?? fetch;

  router.post("/match-token", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!options.config.enabled) {
      res.status(503).json({
        error: { code: "biometrics_unconfigured", message: "Voiceprint matching is not configured." },
      });
      return;
    }

    try {
      const upstream = await fetcher(`${options.config.baseUrl}/v1/biometrics/voiceprint/match-token`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${options.config.apiKey}`,
        },
        body: JSON.stringify({ ttl_seconds: DEFAULT_TTL_SECONDS }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (upstream.status === 404) {
        res.status(404).json({
          error: { code: "biometrics_disabled", message: "Voiceprint matching is disabled." },
        });
        return;
      }
      if (!upstream.ok) {
        res.status(502).json({
          error: { code: "biometrics_token_unavailable", message: "Could not obtain a voiceprint match token." },
        });
        return;
      }

      const raw = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
      const token = typeof raw?.token === "string" && raw.token.startsWith("tcbm_") ? raw.token : null;
      const expiresAt = typeof raw?.expires_at === "string" ? raw.expires_at : null;
      const ttlSeconds = typeof raw?.ttl_seconds === "number" && Number.isFinite(raw.ttl_seconds) ? raw.ttl_seconds : null;
      if (!token || !expiresAt || ttlSeconds === null) {
        res.status(502).json({
          error: { code: "biometrics_token_unavailable", message: "Could not obtain a voiceprint match token." },
        });
        return;
      }

      res.status(201).json({
        ptx_origin: options.config.baseUrl,
        token,
        expires_at: expiresAt,
        ttl_seconds: ttlSeconds,
      });
    } catch {
      res.status(502).json({
        error: { code: "biometrics_token_unavailable", message: "Could not obtain a voiceprint match token." },
      });
    }
  });

  return router;
}
