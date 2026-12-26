import {
  selectVoiceprintCandidates,
  type VoiceprintDelegationRef,
  type VoiceprintMatcher,
  type VoiceprintTrackMatchResult,
} from "./voiceprintCascade";

export interface VoiceprintDelegationCandidate extends VoiceprintDelegationRef {
  ownerDid: string;
  expiresAt: string;
  family?: true;
  editableLabel?: boolean;
}

export interface VoiceprintAudioTrack {
  track_id: string;
  pcm: Float32Array;
}

export interface VoiceprintMatchClientOptions {
  openkeyApiUrl: string;
  getAuthToken: () => Promise<string | null>;
  loadDelegations: (signal: AbortSignal, token: string) => Promise<readonly VoiceprintDelegationCandidate[]>;
  /** Extracts short isolated audio tracks for the eligible speaker labels of `sourceId`. */
  loadTracks: (
    sourceId: string,
    eligibleLabels: readonly string[],
    signal: AbortSignal,
  ) => Promise<{ tracks: readonly VoiceprintAudioTrack[] }>;
  embed: (pcm: Float32Array, signal: AbortSignal) => Promise<string>;
  onModelMismatch?: (delegateId: string) => void;
  // Record that a request answered at headers; only a conclusive body updates the line.
  beginEnrollmentCheck?: (delegateId: string) => (missing?: boolean) => void;
  fetchImpl?: typeof fetch;
}

const MAX_TRACKS = 8;

/** Only commit a unique hit after checking every remaining peer. A partial scan cannot rule out a tie. */
export function createOpenKeyVoiceprintMatcher(options: VoiceprintMatchClientOptions): VoiceprintMatcher {
  const fetcher = options.fetchImpl ?? fetch;
  const endpoint = `${options.openkeyApiUrl.replace(/\/+$/, "")}/api/biometrics/match`;

  return async ({ sourceId, eligibleLabels, candidateNames }, signal) => {
    if (!eligibleLabels.length || signal.aborted) return [];
    const token = await options.getAuthToken();
    if (!token || signal.aborted) return [];
    const peers = selectVoiceprintCandidates(await options.loadDelegations(signal, token), candidateNames);
    if (!peers.length || signal.aborted) return [];

    const { tracks } = await options.loadTracks(sourceId, eligibleLabels.slice(0, MAX_TRACKS), signal);
    const results: VoiceprintTrackMatchResult[] = [];
    const skip = new Set<string>();
    try {
      for (const { track_id, pcm } of tracks) {
        signal.throwIfAborted();
        if (skip.size === peers.length) break;
        const embedding = await options.embed(pcm, signal);
        if (pcm.byteLength) pcm.fill(0);
        let hit: VoiceprintDelegationCandidate | undefined;
        let abstainedMerged = false;
        for (const peer of peers) {
          if (skip.has(peer.delegateId)) continue;
          signal.throwIfAborted();
          const enrollment = options.beginEnrollmentCheck?.(peer.delegateId);
          const response = await fetcher(endpoint, {
            method: "POST",
            credentials: "omit",
            redirect: "error",
            cache: "no-store",
            signal,
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify({
              delegationCid: peer.delegateId,
              embedding_fp32_b64: embedding,
              dim: 192,
              model_id: "nemo-titanet-large",
            }),
          });
          enrollment?.();
          // A legacy grant or one issued to another OAuth client is hidden as delegation_not_found.
          // A disabled endpoint also returns 404, but must stop this run.
          const missing = response.status === 404 && (await response.json())?.error === "delegation_not_found";
          if (missing || response.status === 403 || response.status === 409 || response.status === 422) {
            if (response.status === 422) options.onModelMismatch?.(peer.delegateId);
            skip.add(peer.delegateId);
            if (response.status === 409 && enrollment) {
              void response.json().then((body) => {
                if (body?.error === "template_not_enrolled") enrollment(true);
              }, () => undefined);
            }
            continue;
          }
          if (!response.ok) return results;
          const body = await response.json();
          if (typeof body?.match !== "boolean") return results;
          enrollment?.(false);
          if (!body.match) continue;
          if (hit) {
            abstainedMerged = true;
            break;
          }
          hit = peer;
        }
        if (!hit) continue;
        if (!abstainedMerged) skip.add(hit.delegateId);
        results.push({
          track_id,
          delegate_id: abstainedMerged ? null : hit.delegateId,
          display_name: abstainedMerged ? null : hit.displayName,
          matched: !abstainedMerged,
          abstained: abstainedMerged,
        });
      }
    } catch (error) {
      if (signal.aborted) throw error;
      // Offline, invalid reply or unavailable WASM: keep only fully checked tracks.
    } finally {
      for (const { pcm } of tracks) if (pcm.byteLength) pcm.fill(0);
    }
    return results;
  };
}
