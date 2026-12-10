// Composes TinyChat's live browser VoiceprintMatcher:
//   - mints short-lived `tcbm_*` capabilities via `POST {backendUrl}/api/transcriber/private-cloud/biometrics/match-token`
//     (or uses `VITE_PTX_BIOMETRICS_ORIGIN` + `VITE_PTX_BIOMETRICS_TOKEN` in local dev),
//   - loads active match-only delegations from `tcw.kv`,
//   - clips isolated speaker tracks from the voice note's stored audio via WebAudio,
//   - posts tracks + sealed templates directly to the attested PTX CVM.
import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { AudioDecoder } from "@/lib/voiceNotes/voiceNoteAudio";
import type { VoiceprintMatcher } from "./voiceprintCascade";
import { loadActiveVoiceprintDelegations } from "./voiceprintDelegationStore";
import { createPtxVoiceprintMatcher } from "./voiceprintMatchClient";
import { createSpaceVoiceprintTrackLoader } from "./voiceprintTrackLoader";

const MATCH_TOKEN_PATH = "/api/transcriber/private-cloud/biometrics/match-token";
const TOKEN_REFRESH_BUFFER_MS = 30_000;

interface CachedToken {
  ptxOrigin: string;
  token: string;
  expiresAtMs: number;
}

export interface LiveVoiceprintMatcherOptions {
  tcw: TinyCloudWeb;
  backendUrl: string;
  sessionStore: SessionStore;
  /** Optional local-dev override (e.g. `VITE_PTX_BIOMETRICS_ORIGIN`). */
  devPtxOrigin?: string;
  /** Optional local-dev token override (e.g. `VITE_PTX_BIOMETRICS_TOKEN`). */
  devToken?: string;
  fetchImpl?: typeof fetch;
  decode?: AudioDecoder;
  now?: () => number;
}

function envString(key: "VITE_PTX_BIOMETRICS_ORIGIN" | "VITE_PTX_BIOMETRICS_TOKEN"): string {
  try {
    const val = (import.meta.env as Record<string, unknown>)[key];
    return typeof val === "string" ? val.trim() : "";
  } catch {
    return "";
  }
}

export function createLiveVoiceprintMatcher(options: LiveVoiceprintMatcherOptions): VoiceprintMatcher {
  const fetcher = options.fetchImpl ?? fetch.bind(globalThis);
  const now = options.now ?? (() => Date.now());
  const backendOrigin = options.backendUrl.trim().replace(/\/+$/, "");
  const devOrigin = (options.devPtxOrigin ?? envString("VITE_PTX_BIOMETRICS_ORIGIN")).trim().replace(/\/+$/, "");
  const devToken = (options.devToken ?? envString("VITE_PTX_BIOMETRICS_TOKEN")).trim();
  const loadTracks = createSpaceVoiceprintTrackLoader(options.tcw, { decode: options.decode });

  let cached: CachedToken | null = null;

  async function resolveCredentials(signal: AbortSignal): Promise<{ ptxOrigin: string; token: string } | null> {
    if (devOrigin && devToken) {
      return { ptxOrigin: devOrigin, token: devToken };
    }
    if (cached && cached.expiresAtMs - TOKEN_REFRESH_BUFFER_MS > now()) {
      return { ptxOrigin: cached.ptxOrigin, token: cached.token };
    }
    const sessionToken = options.sessionStore.getToken();
    if (!backendOrigin || !sessionToken || options.sessionStore.isExpired()) return null;

    const response = await fetcher(`${backendOrigin}${MATCH_TOKEN_PATH}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${sessionToken}`,
        "X-Requested-With": "XMLHttpRequest",
      },
      cache: "no-store",
      signal,
    });
    if (response.status === 404 || response.status === 503) return null;
    if (!response.ok) throw new Error(`biometrics match-token failed (${response.status})`);

    const body = (await response.json()) as { ptx_origin?: unknown; token?: unknown; expires_at?: unknown };
    if (typeof body.ptx_origin !== "string" || typeof body.token !== "string" || typeof body.expires_at !== "string") {
      return null;
    }
    const expiresAtMs = Date.parse(body.expires_at);
    if (!Number.isFinite(expiresAtMs)) return null;
    cached = {
      ptxOrigin: body.ptx_origin.trim().replace(/\/+$/, ""),
      token: body.token,
      expiresAtMs,
    };
    return { ptxOrigin: cached.ptxOrigin, token: cached.token };
  }

  return async (request, signal) => {
    const creds = await resolveCredentials(signal);
    if (!creds) return [];
    const matcher = createPtxVoiceprintMatcher({
      ptxOrigin: creds.ptxOrigin,
      getAuthToken: async () => creds.token,
      loadDelegations: (s) => loadActiveVoiceprintDelegations(options.tcw, { signal: s, nowMs: now() }),
      loadTracks,
      fetchImpl: fetcher,
    });
    return matcher(request, signal);
  };
}
