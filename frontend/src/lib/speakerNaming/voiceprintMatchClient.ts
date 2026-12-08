// Live Track 1 voiceprint match client for TinyCloud One's speaker-naming cascade.
//
// Calls `POST {ptxOrigin}/v1/biometrics/voiceprint/match` directly on the attested PTX CVM (never routing raw audio
// through the TinyChat backend), pre-filters active delegated voiceprints to <=30 via `selectVoiceprintCandidates`,
// and validates the match-only response shape (`{ track_id, delegate_id, display_name, confidence, matched, abstained }`).
import {
  MAX_VOICEPRINT_CANDIDATES,
  selectVoiceprintCandidates,
  type VoiceprintDelegationRef,
  type VoiceprintMatcher,
  type VoiceprintTrackMatchResult,
} from "./voiceprintCascade";

export interface VoiceprintDelegationCandidate extends VoiceprintDelegationRef {
  /** Opaque v1 or sealed template payload forwarded directly to the attested PTX CVM (never logged). */
  voiceprint: unknown;
  /** Optional ISO expiry timestamp for UI display (stripped before sending to PTX). */
  expiresAt?: string;
}

export interface VoiceprintAudioTrack {
  track_id: string;
  track_mode: "isolated_opted_in" | "mixed";
  encoding: "pcm_s16le" | "wav";
  sample_rate: 16000;
  audio_b64: string;
}

export interface VoiceprintMatchClientOptions {
  /** Base origin of the attested PTX biometrics service (e.g. `https://ptx.tinycloud.xyz`). Empty -> no-op. */
  ptxOrigin: string;
  /** Returns bearer credentials for `biometrics:match` scope, or null when unavailable. */
  getAuthToken: () => Promise<string | null>;
  /** Loads active delegated voiceprint refs for this account (metadata + opaque template handle). */
  loadDelegations: (signal: AbortSignal) => Promise<readonly VoiceprintDelegationCandidate[]>;
  /** Extracts short isolated audio tracks for the eligible speaker labels of `sourceId`. */
  loadTracks: (
    sourceId: string,
    eligibleLabels: readonly string[],
    signal: AbortSignal,
  ) => Promise<{ tracks: readonly VoiceprintAudioTrack[]; allParticipantsOptedIn?: boolean }>;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
}

const MAX_TRACKS = 8;

function isResultRow(raw: unknown): raw is VoiceprintTrackMatchResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return typeof r.track_id === "string"
    && (r.delegate_id === null || typeof r.delegate_id === "string")
    && (r.display_name === null || typeof r.display_name === "string")
    && typeof r.confidence === "number" && Number.isFinite(r.confidence)
    && typeof r.matched === "boolean"
    && typeof r.abstained === "boolean";
}

function parseMatchResults(raw: unknown): VoiceprintTrackMatchResult[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const list = (raw as { results?: unknown }).results;
  if (!Array.isArray(list)) return [];
  const out: VoiceprintTrackMatchResult[] = [];
  for (const item of list) {
    if (!isResultRow(item)) continue;
    // Rebuild strictly field-by-field so no unexpected fields ever propagate into the UI layer.
    out.push({
      track_id: item.track_id,
      delegate_id: item.delegate_id,
      display_name: item.display_name,
      confidence: item.confidence,
      matched: item.matched,
      abstained: item.abstained,
    });
  }
  return out;
}

/**
 * Builds a `VoiceprintMatcher` backed by `POST {ptxOrigin}/v1/biometrics/voiceprint/match`.
 * Returns `[]` cleanly (letting Calendar + Kimi take over) when PTX origin, auth token, delegations, or tracks
 * are unavailable or when PTX answers 404 `biometrics_disabled`.
 */
export function createPtxVoiceprintMatcher(options: VoiceprintMatchClientOptions): VoiceprintMatcher {
  const fetcher = options.fetchImpl ?? fetch;
  const origin = options.ptxOrigin.trim().replace(/\/+$/, "");

  return async ({ sourceId, eligibleLabels, candidateNames }, signal) => {
    if (!origin || eligibleLabels.length === 0) return [];
    const token = await options.getAuthToken();
    if (!token) return [];

    const allDelegations = await options.loadDelegations(signal);
    const selected = selectVoiceprintCandidates(allDelegations, candidateNames, MAX_VOICEPRINT_CANDIDATES);
    if (selected.length === 0) return [];

    const { tracks, allParticipantsOptedIn } = await options.loadTracks(sourceId, eligibleLabels, signal);
    // PTX validates `track_id` against `/^[A-Za-z0-9._:-]{1,128}$/` (no spaces), whereas TinyChat speaker labels
    // include spaces (e.g. "Them 1", "Speaker 2"). Map non-REF labels to collision-free wire IDs and restore on reply.
    const PTX_TRACK_REF = /^[A-Za-z0-9._:-]{1,128}$/;
    const slicedTracks = tracks.slice(0, MAX_TRACKS);
    const usedWireIds = new Set<string>(slicedTracks.map((t) => t.track_id).filter((id) => PTX_TRACK_REF.test(id)));
    const wireToLabel = new Map<string, string>();
    let seq = 0;
    const boundedTracks = slicedTracks.map((t) => {
      let wireId = t.track_id;
      if (!PTX_TRACK_REF.test(wireId)) {
        do { wireId = `track_${seq++}`; } while (usedWireIds.has(wireId));
        usedWireIds.add(wireId);
      }
      wireToLabel.set(wireId, t.track_id);
      return { ...t, track_id: wireId };
    });
    if (boundedTracks.length === 0) return [];

    const payload: Record<string, unknown> = {
      tracks: boundedTracks,
      candidates: selected.map((c) => ({
        delegate_id: c.delegateId,
        display_name: c.displayName,
        voiceprint: c.voiceprint,
      })),
    };
    if (allParticipantsOptedIn === true) payload.all_participants_opted_in = true;

    let bodyJson: string;
    try {
      bodyJson = JSON.stringify(payload);
    } finally {
      // Clear base64 audio references from the transient track objects as soon as serialized.
      for (const track of boundedTracks) track.audio_b64 = "";
    }

    const response = await fetcher(`${origin}/v1/biometrics/voiceprint/match`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: bodyJson,
      cache: "no-store",
      signal,
    });

    if (response.status === 404) return [];
    if (!response.ok) throw new Error(`voiceprint match failed (${response.status})`);
    return parseMatchResults(await response.json()).map((row) => ({
      ...row,
      track_id: wireToLabel.get(row.track_id) ?? row.track_id,
    }));
  };
}
